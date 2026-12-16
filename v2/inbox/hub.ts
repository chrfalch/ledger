import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { checkLabel, day, encode, initialize, transaction } from './note.js';
import type { Address, Grant, Note, Receipt, Status } from './note.js';

const schema = `
  CREATE TABLE directory (
    installation TEXT PRIMARY KEY, host TEXT NOT NULL, active INTEGER NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX current_host ON directory(host) WHERE active = 1;
  CREATE TABLE messages (
    id TEXT PRIMARY KEY, digest TEXT NOT NULL, body TEXT,
    sender TEXT NOT NULL, installation TEXT NOT NULL,
    acceptedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN
      ('queued','attempting','unknown','expired','delivered','denied','failed')),
    token TEXT UNIQUE,
    CHECK ((token IS NULL) = (state IN ('queued', 'expired')))
  ) STRICT;
`;

type Message = Status & {
  sender: string;
  installation: string;
  body: string | null;
  token: string | null;
};

function status({ id, digest, acceptedAt, expiresAt, state }: Message): Status {
  return { id, digest, acceptedAt, expiresAt, state };
}

function grant({ id, digest, installation, expiresAt, token }: Message): Grant {
  if (!token) throw new Error('No grant');
  return { id, digest, installation, expiresAt, token };
}

// The caller supplies the authenticated installation in this in-process trial.
export class Hub {
  constructor(private db: DatabaseSync, private now: () => number) {
    initialize(db, 'hub-v1', schema);
  }

  enroll({ host, installation }: Address) {
    checkLabel(host);
    checkLabel(installation);
    transaction(this.db, () => {
      this.db.prepare('UPDATE directory SET active = 0 WHERE host = ?').run(host);
      this.db.prepare('INSERT INTO directory VALUES (?, ?, 1)').run(installation, host);
    });
  }

  private host(installation: string): string {
    const row = this.db.prepare('SELECT host FROM directory WHERE active = 1 AND installation = ?')
      .get(installation);
    if (!row) throw new Error('Inactive installation');
    return String(row.host);
  }

  resolve(actor: string, host: string): Address {
    this.host(actor);
    const row = this.db.prepare('SELECT installation FROM directory WHERE active = 1 AND host = ?')
      .get(host);
    if (!row) throw new Error('Unknown host');
    return { host, installation: String(row.installation) };
  }

  // Sample time after taking the writer lock. A refused attempt must still
  // commit its expiry transition, so return undefined on a missed deadline.
  private run<T>(actor: string, work: (host: string, now: number) => T): T {
    return transaction(this.db, () => {
      const host = this.host(actor);
      const now = this.now();
      this.db.prepare(`UPDATE messages SET
          state = CASE state WHEN 'queued' THEN 'expired' ELSE 'unknown' END,
          body = CASE WHEN state = 'queued' THEN NULL ELSE body END
        WHERE state IN ('queued', 'attempting') AND expiresAt <= ?`).run(now);
      return work(host, now);
    });
  }

  private find(id: string) {
    return this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Message | undefined;
  }

  private addressed(actor: string, id: string) {
    const row = this.find(id);
    if (row?.installation !== actor) throw new Error('Wrong recipient');
    return row;
  }

  post(actor: string, note: Note): Status {
    const { body, digest } = encode(note);
    return this.run(actor, (host, now) => {
      const known = this.find(note.id);
      if (known) {
        if (known.sender !== actor || known.digest !== digest) throw new Error('ID conflict');
        return status(known);
      }
      if (note.from.host !== host) throw new Error('Wrong sender');
      if (this.host(note.to.installation) !== note.to.host) throw new Error('Wrong binding');
      const created = Date.parse(note.createdAt);
      if (created < now - day || created > now + 300_000) throw new Error('Outside creation window');
      this.db.prepare(`INSERT INTO messages
        (id, digest, body, sender, installation, acceptedAt, expiresAt, state)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'queued')`)
        .run(note.id, digest, body, actor, note.to.installation, now, now + day);
      return status(this.find(note.id)!);
    });
  }

  status(actor: string, id: string): Status {
    return this.run(actor, () => {
      const row = this.find(id);
      if (!row || (actor !== row.sender && actor !== row.installation)) throw new Error('No access');
      return status(row);
    });
  }

  pending(actor: string): Note[] {
    return this.run(actor, () => this.db.prepare(
      "SELECT body FROM messages WHERE installation = ? AND state = 'queued' ORDER BY rowid")
      .all(actor).map(row => JSON.parse(String(row.body))));
  }

  unresolved(actor: string): string[] {
    return this.run(actor, () => this.db.prepare(
      "SELECT id FROM messages WHERE installation = ? AND state IN ('attempting','unknown')")
      .all(actor).map(row => String(row.id)));
  }

  attempt(actor: string, id: string, digest: string): Grant | undefined {
    return this.run(actor, () => {
      const row = this.addressed(actor, id);
      if (row.digest !== digest) throw new Error('Wrong digest');
      if (row.state === 'attempting') return grant(row);
      if (row.state !== 'queued') return undefined;
      const token = randomUUID();
      this.db.prepare("UPDATE messages SET state = 'attempting', token = ? WHERE id = ?")
        .run(token, id);
      return grant({ ...row, token });
    });
  }

  lookup(actor: string, id: string): Grant | undefined {
    return this.run(actor, () => {
      const row = this.addressed(actor, id);
      if (row.state === 'attempting' || row.state === 'unknown') return grant(row);
    });
  }

  acknowledge(actor: string, receipt: Receipt): Status {
    return this.run(actor, () => {
      const row = this.addressed(actor, receipt.id);
      const { outcome, token, digest, installation, expiresAt } = receipt;
      if (!row.token || row.token !== token || row.digest !== digest ||
          installation !== actor || expiresAt !== row.expiresAt ||
          !['delivered', 'denied', 'failed'].includes(outcome)) throw new Error('Invalid receipt');
      if (row.state === outcome) return status(row);
      if (row.state !== 'attempting' && row.state !== 'unknown') throw new Error('Receipt conflict');
      this.db.prepare('UPDATE messages SET state = ?, body = NULL WHERE id = ?').run(outcome, row.id);
      return status({ ...row, state: outcome });
    });
  }
}

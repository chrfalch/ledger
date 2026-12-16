import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Hub } from './hub.js';
import { checkLabel, encode, initialize, transaction } from './note.js';
import type { Address, Grant, Note, Outcome, Receipt, Status } from './note.js';

const schema = `
  CREATE TABLE outbox (id TEXT PRIMARY KEY, body TEXT NOT NULL, acceptance TEXT) STRICT;
  CREATE TABLE journal (
    id TEXT PRIMARY KEY, body TEXT NOT NULL, digest TEXT NOT NULL, installation TEXT NOT NULL,
    token TEXT, expiresAt INTEGER, outcome TEXT CHECK (outcome IN ('delivered', 'failed')),
    uploaded INTEGER NOT NULL DEFAULT 0,
    CHECK ((token IS NULL) = (expiresAt IS NULL)),
    CHECK (outcome IS NULL OR token IS NOT NULL),
    CHECK (uploaded = 0 OR outcome IS NOT NULL)
  ) STRICT;
  CREATE TABLE inbox (id TEXT PRIMARY KEY REFERENCES journal(id), body TEXT NOT NULL) STRICT;
`;

type Entry = {
  id: string;
  body: string;
  digest: string;
  installation: string;
  token: string | null;
  expiresAt: number | null;
  outcome: Outcome | null;
  uploaded: number;
};

export class Mailbox {
  private readonly actor: string;
  private readonly host: string;

  constructor(private db: DatabaseSync, address: Address, private now: () => number) {
    this.actor = address.installation;
    this.host = address.host;
    checkLabel(this.actor);
    checkLabel(this.host);
    initialize(db, JSON.stringify(['mailbox-v1', this.host, this.actor]), schema);
  }

  prepare(hub: Hub, target: string, text: string): string {
    const to = hub.resolve(this.actor, target);
    const id = randomUUID();
    const { body } = encode({
      version: 1, type: 'machine.note', id, createdAt: new Date(this.now()).toISOString(),
      from: { host: this.host }, to, payload: { text },
    });
    this.db.prepare('INSERT INTO outbox (id, body) VALUES (?, ?)').run(id, body);
    return id;
  }

  outbox(): { note: Note; acceptance: Status | null }[] {
    return this.db.prepare('SELECT * FROM outbox ORDER BY rowid').all().map(row => ({
      note: JSON.parse(String(row.body)),
      acceptance: row.acceptance === null ? null : JSON.parse(String(row.acceptance)),
    }));
  }

  send(hub: Hub, id: string): Status {
    const row = this.db.prepare('SELECT body FROM outbox WHERE id = ?').get(id);
    if (!row) throw new Error('No saved request');
    const result = hub.post(this.actor, JSON.parse(String(row.body)));
    this.db.prepare('UPDATE outbox SET acceptance = ? WHERE id = ?').run(JSON.stringify(result), id);
    return result;
  }

  inbox(): Note[] {
    return this.db.prepare('SELECT body FROM inbox ORDER BY rowid').all()
      .map(row => JSON.parse(String(row.body)));
  }

  private entry(id: string) {
    return this.db.prepare('SELECT * FROM journal WHERE id = ?').get(id) as Entry | undefined;
  }

  receive(hub: Hub, note: Note) {
    const { body, digest } = encode(note);
    if (note.to.host !== this.host || note.to.installation !== this.actor) {
      throw new Error('Wrong recipient');
    }
    const request = transaction(this.db, () => {
      const prior = this.entry(note.id);
      if (prior && prior.digest !== digest) throw new Error('Journal conflict');
      if (prior?.outcome) return false;
      // A stale fetch cannot reconstruct missing history for an existing grant.
      const status = hub.status(this.actor, note.id);
      if (status.digest !== digest) throw new Error('Wrong digest');
      if (status.state !== 'queued') return false;
      if (!prior) {
        this.db.prepare('INSERT INTO journal (id, body, digest, installation) VALUES (?, ?, ?, ?)')
          .run(note.id, body, digest, this.actor);
      }
      return true;
    });
    if (request) {
      const grant = hub.attempt(this.actor, note.id, digest);
      if (grant) this.complete(hub, note.id, grant);
    }
  }

  private complete(hub: Hub, id: string, grant: Grant) {
    // Local history cannot verify the first token. Confirm it before a
    // corrupt reply can poison the durable journal and every later retry.
    const current = hub.lookup(this.actor, id);
    if (!current) return;
    const { token, expiresAt } = grant;
    if (current.token !== token || current.expiresAt !== expiresAt) {
      throw new Error('Grant does not match hub');
    }
    const saved = transaction(this.db, () => {
      const row = this.entry(id);
      if (!row || row.outcome) return false;
      if (grant.id !== id || row.installation !== grant.installation || grant.installation !== this.actor ||
          row.digest !== grant.digest || encode(JSON.parse(row.body)).digest !== grant.digest ||
          (row.token !== null && (row.token !== token || row.expiresAt !== expiresAt))) {
        throw new Error('Grant does not match journal');
      }
      this.db.prepare('UPDATE journal SET token = ?, expiresAt = ? WHERE id = ?')
        .run(token, expiresAt, id);
      return true;
    });
    if (!saved) return;

    // The grant survives a rollback here. The same write lock protects both
    // delivery and proof that an intact journal has no corresponding insertion.
    transaction(this.db, () => {
      const row = this.entry(id);
      if (!row || row.outcome || row.token !== token) return;
      // A slow receiver clock cannot reopen an attempt closed by the hub.
      const { state } = hub.status(this.actor, id);
      if (state !== 'attempting' && state !== 'unknown') return;
      let outcome: Outcome;
      if (state === 'attempting' && this.now() < expiresAt) {
        this.db.prepare('INSERT INTO inbox VALUES (?, ?)').run(id, row.body);
        outcome = 'delivered';
      } else {
        if (this.db.prepare('SELECT 1 FROM inbox WHERE id = ?').get(id)) {
          throw new Error('Inconsistent inbox history');
        }
        outcome = 'failed';
      }
      this.db.prepare('UPDATE journal SET outcome = ?, uploaded = 0 WHERE id = ?').run(outcome, id);
    });
  }

  pendingReceipts(): Receipt[] {
    return this.db.prepare(`SELECT id, digest, installation, token, expiresAt, outcome
      FROM journal WHERE outcome IS NOT NULL AND uploaded = 0`).all() as Receipt[];
  }

  flush(hub: Hub) {
    for (const receipt of this.pendingReceipts()) {
      hub.acknowledge(this.actor, receipt);
      this.db.prepare('UPDATE journal SET uploaded = 1 WHERE id = ?').run(receipt.id);
    }
  }

  reconnect(hub: Hub) {
    this.flush(hub);
    const unresolved = new Set(hub.unresolved(this.actor));
    const journal = this.db.prepare('SELECT id FROM journal WHERE outcome IS NULL').all();
    for (const { id } of journal) {
      if (!unresolved.has(String(id))) continue;
      const grant = hub.lookup(this.actor, String(id));
      if (grant) this.complete(hub, String(id), grant);
    }
    for (const note of hub.pending(this.actor)) this.receive(hub, note);
    this.flush(hub);
  }
}

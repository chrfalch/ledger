import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { checkLabel, encode, initialize, transaction } from './note.js';
import type { Address, Grant, Note, Outcome, Receipt, Status } from './note.js';
import { maxPageSize, type InboxTransport } from './transport.js';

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

export type ReceiverEvidence = Omit<Entry, 'uploaded'> & { inboxBody: string | null };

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

  async prepare(hub: InboxTransport, target: string, text: string): Promise<string> {
    const to = await hub.resolve(this.actor, target);
    if (to.host !== target) throw new Error('Wrong host');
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

  async send(hub: InboxTransport, id: string): Promise<Status> {
    const row = this.db.prepare('SELECT body FROM outbox WHERE id = ?').get(id);
    if (!row) throw new Error('No saved request');
    const note: Note = JSON.parse(String(row.body));
    const result = await hub.post(this.actor, note);
    checkStatus(result, id, encode(note).digest);
    this.db.prepare('UPDATE outbox SET acceptance = ? WHERE id = ?').run(JSON.stringify(result), id);
    return result;
  }

  inbox(): Note[] {
    return this.db.prepare('SELECT body FROM inbox ORDER BY rowid').all()
      .map(row => JSON.parse(String(row.body)));
  }

  // Call only after stopping mailbox workers. Include receipts already uploaded.
  restoreEvidence() {
    return transaction(this.db, () => {
      // A journal-led join alone would silently discard surviving inbox rows
      // after partial recovery and make delivered notes look untouched.
      if (this.db.prepare('PRAGMA foreign_key_check(inbox)').get()) {
        throw new Error('Missing receiver journal for an inbox entry');
      }
      return {
        address: { host: this.host, installation: this.actor },
        outbox: this.outbox(),
        journal: this.db.prepare(`SELECT journal.id, journal.body, digest, installation, token,
          expiresAt, outcome, inbox.body AS inboxBody
          FROM journal LEFT JOIN inbox ON journal.id = inbox.id ORDER BY journal.rowid`)
          .all() as ReceiverEvidence[],
      };
    });
  }

  private entry(id: string) {
    return this.db.prepare('SELECT * FROM journal WHERE id = ?').get(id) as Entry | undefined;
  }

  async receive(hub: InboxTransport, note: Note) {
    const { body, digest } = encode(note);
    const { id } = note;
    if (note.to.host !== this.host || note.to.installation !== this.actor) {
      throw new Error('Wrong recipient');
    }
    const existing = this.entry(id);
    if (existing && existing.digest !== digest) throw new Error('Journal conflict');
    if (existing?.outcome) return;
    // A stale fetch cannot reconstruct missing history for an existing grant.
    const status = await hub.status(this.actor, id);
    checkStatus(status, id, digest);
    if (status.state !== 'queued') return;

    const request = transaction(this.db, () => {
      const prior = this.entry(id);
      if (prior && prior.digest !== digest) throw new Error('Journal conflict');
      if (prior?.outcome) return false;
      if (!prior) {
        this.db.prepare('INSERT INTO journal (id, body, digest, installation) VALUES (?, ?, ?, ?)')
          .run(id, body, digest, this.actor);
      }
      return true;
    });
    if (request) {
      const grant = await hub.attempt(this.actor, id, digest);
      if (grant) await this.complete(hub, id, grant);
    }
  }

  private async complete(hub: InboxTransport, id: string, grant: Grant) {
    // Local history cannot verify the first token. Confirm it before a
    // corrupt reply can poison the durable journal and every later retry.
    const current = await hub.lookup(this.actor, id);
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

    const status = await hub.status(this.actor, id);
    checkStatus(status, id, grant.digest);
    const { state } = status;
    if (status.expiresAt !== expiresAt) throw new Error('Grant expiry does not match status');
    if (state !== 'attempting' && state !== 'unknown') return;

    // The grant survives a rollback here. The same write lock protects both
    // delivery and proof that an intact journal has no corresponding insertion.
    transaction(this.db, () => {
      const row = this.entry(id);
      if (!row || row.outcome || row.token !== token) return;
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

  async flush(hub: InboxTransport) {
    for (const receipt of this.pendingReceipts()) {
      const status = await hub.acknowledge(this.actor, receipt);
      checkStatus(status, receipt.id, receipt.digest);
      if (status.state !== receipt.outcome || status.expiresAt !== receipt.expiresAt) {
        throw new Error('Receipt does not match hub');
      }
      this.db.prepare('UPDATE journal SET uploaded = 1 WHERE id = ?').run(receipt.id);
    }
  }

  async reconnect(hub: InboxTransport, pageSize = maxPageSize) {
    await this.flush(hub);
    let after = 0;
    while (true) {
      const { items, next } = await hub.unresolvedPage(this.actor, after, pageSize);
      for (const id of items) {
        const entry = this.entry(id);
        if (!entry || entry.outcome) continue;
        const grant = await hub.lookup(this.actor, id);
        if (grant) await this.complete(hub, id, grant);
      }
      if (next === null) break;
      after = next;
    }
    after = 0;
    while (true) {
      const { items, next } = await hub.pendingPage(this.actor, after, pageSize);
      for (const note of items) await this.receive(hub, note);
      if (next === null) break;
      after = next;
    }
    await this.flush(hub);
  }
}

function checkStatus(status: Status, id: string, digest: string) {
  if (status.id !== id || status.digest !== digest) throw new Error('Status does not match request');
}

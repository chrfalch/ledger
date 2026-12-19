import { createHash, randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

type Entry = { seq: number; previous: string; changes: Uint8Array; digest: string };
type Head = { seq: number; digest: string };
type Role = 'hub-v1' | 'witness-v1';

const schema = `
  CREATE TABLE recovery (store TEXT PRIMARY KEY, role TEXT NOT NULL, confirmed INTEGER NOT NULL) STRICT;
  CREATE TABLE history (
    seq INTEGER PRIMARY KEY, previous TEXT NOT NULL, changes BLOB NOT NULL, digest TEXT NOT NULL
  ) STRICT;
`;

function write<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction !== false) db.exec('ROLLBACK');
    throw error;
  }
}

function digest(store: string, seq: number, previous: string, changes: Uint8Array) {
  return createHash('sha256').update(JSON.stringify([store, seq, previous])).update(changes).digest('hex');
}

function insert(db: DatabaseSync, entry: Entry) {
  db.prepare('INSERT INTO history VALUES (?, ?, ?, ?)')
    .run(entry.seq, entry.previous, entry.changes, entry.digest);
}

// Small fixtures can afford to check the entire prefix, including the stored payloads.
function read(db: DatabaseSync, store: string, role: Role) {
  const confirmed = db.prepare('SELECT confirmed FROM recovery WHERE store = ? AND role = ?')
    .get(store, role)?.confirmed;
  if (typeof confirmed !== 'number') throw Error('Wrong recovery store');
  let head: Head = { seq: 0, digest: store };
  let tail: Entry | undefined;
  for (const row of db.prepare('SELECT * FROM history ORDER BY seq').all() as Entry[]) {
    if (row.seq !== head.seq + 1 || row.previous !== head.digest ||
        row.digest !== digest(store, row.seq, row.previous, row.changes)) {
      throw Error('Invalid recovery chain');
    }
    head = { seq: row.seq, digest: row.digest };
    tail = row;
  }
  return { head, confirmed, tail };
}

function initialize(db: DatabaseSync, store: string, role: Role) {
  db.exec(schema);
  db.prepare('INSERT INTO recovery VALUES (?, ?, 0)').run(store, role);
}

// Deliberately reopen the independent file for verification. A missing file
// must never be recreated and trusted as a new witness for an existing store.
export class FixtureWitness {
  constructor(private readonly path: string) {}

  bind(store: string) {
    closeSync(openSync(this.path, 'wx', 0o600));
    const db = new DatabaseSync(this.path);
    try {
      write(db, () => initialize(db, store, 'witness-v1'));
    } finally {
      db.close();
    }
  }

  head(store: string): Head {
    const db = new DatabaseSync(this.path, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000; BEGIN');
      const { confirmed, head } = read(db, store, 'witness-v1');
      if (head.seq !== confirmed) throw Error('Witness gap');
      return head;
    } finally {
      db.close();
    }
  }

  append(store: string, entry: Entry) {
    const db = new DatabaseSync(this.path);
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL');
      write(db, () => {
        const { head, confirmed } = read(db, store, 'witness-v1');
        if (head.seq !== confirmed) throw Error('Witness gap');
        if (entry.seq === head.seq && entry.digest === head.digest) return;
        if (entry.seq !== head.seq + 1 || entry.previous !== head.digest ||
            entry.digest !== digest(store, entry.seq, entry.previous, entry.changes)) {
          throw Error('Conflicting witness append');
        }
        insert(db, entry);
        db.prepare('UPDATE recovery SET confirmed = ?').run(entry.seq);
      });
    } finally {
      db.close();
    }
  }
}

export class Unconfirmed extends Error {
  constructor(cause?: unknown) {
    super('Execution journal unconfirmed', { cause });
  }
}

export class Barrier {
  private readonly store: string;

  constructor(private db: DatabaseSync, private witness: FixtureWitness, createSchema?: string) {
    if (!db.location() || db.isTransaction) throw Error('Expected idle disk fixture');
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL');
    if (['off', 'memory'].includes(String(db.prepare('PRAGMA journal_mode').get()?.journal_mode))) {
      throw Error('Expected durable journal mode');
    }
    if (createSchema) {
      this.store = randomUUID();
      write(db, () => {
        if (db.prepare('SELECT 1 FROM sqlite_schema').get()) throw Error('Expected empty execution fixture');
        initialize(db, this.store, 'hub-v1');
        db.exec(createSchema);
      });
      witness.bind(this.store);
    } else {
      const store = db.prepare('SELECT store FROM recovery').get()?.store;
      if (typeof store !== 'string') throw Error('Invalid execution fixture');
      this.store = store;
      this.recover();
    }
  }

  // Read the witness outside the hub lock. A concurrent commit invalidates
  // this observation under BEGIN IMMEDIATE and the caller can retry safely.
  run<T>(work: () => T): T {
    let remote: Head;
    try {
      remote = this.witness.head(this.store);
    } catch (error) {
      throw new Unconfirmed(error);
    }
    const { result, changed } = write(this.db, () => {
      const { head, confirmed } = read(this.db, this.store, 'hub-v1');
      if (head.seq !== confirmed || head.seq !== remote.seq || head.digest !== remote.digest) {
        throw new Unconfirmed();
      }
      // Capture all participating tables, including transaction-local subscription pins.
      const session = this.db.createSession();
      try {
        const result = work();
        const changes = session.changeset();
        if (changes.length) {
          const seq = head.seq + 1;
          insert(this.db, { seq, previous: head.digest, changes,
            digest: digest(this.store, seq, head.digest, changes) });
        }
        return { result, changed: changes.length > 0 };
      } finally {
        session.close();
      }
    });
    if (changed) this.recover();
    return result;
  }

  recover() {
    try {
      const { head, confirmed, tail } = write(this.db, () => read(this.db, this.store, 'hub-v1'));
      let remote = this.witness.head(this.store);
      if (tail && confirmed === head.seq - 1 && remote.seq === confirmed && remote.digest === tail.previous) {
        try {
          this.witness.append(this.store, tail);
        } catch {
          // A lost reply and a failed append are distinguishable only by readback.
        }
        remote = this.witness.head(this.store);
      }
      if (remote.seq !== head.seq || remote.digest !== head.digest ||
          (confirmed !== head.seq && confirmed !== head.seq - 1)) throw Error('Recovery mismatch');
      if (confirmed !== head.seq) {
        this.db.prepare('UPDATE recovery SET confirmed = ? WHERE confirmed = ?').run(head.seq, confirmed);
      }
    } catch (error) {
      throw new Unconfirmed(error);
    }
  }
}

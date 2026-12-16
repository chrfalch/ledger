import { DatabaseSync } from 'node:sqlite';

export type Item = { id: string; kind: 'idea' | 'task'; title: string; revision: number };
export type Command = { operation: string; id: string } & (
  | { action: 'create'; kind: Item['kind']; title: string }
  | { action: 'rename'; revision: number; title: string }
  | { action: 'promote'; revision: number }
);

function validate(command: Command) {
  for (const value of [command.operation, command.id]) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw Error('Invalid ID');
  }
  if (command.action !== 'promote' && (typeof command.title !== 'string' ||
      !command.title.trim() || command.title.includes('\0'))) throw Error('Invalid title');
  if (command.action === 'create') {
    if (command.kind !== 'idea' && command.kind !== 'task') throw Error('Invalid kind');
  } else if (command.action !== 'rename' && command.action !== 'promote') {
    throw Error('Invalid action');
  } else if (!Number.isSafeInteger(command.revision) || command.revision < 1) {
    throw Error('Invalid revision');
  }
}

// Synthetic planning fixtures only. No binding to the installed Ledger home.
export class PlanningStore {
  readonly #db: DatabaseSync;

  constructor(file = ':memory:') {
    this.#db = new DatabaseSync(file);
    try {
      this.#transaction(() => {
        const schema = this.#db.prepare('SELECT name FROM sqlite_schema LIMIT 1').get();
        if (schema) {
          const marker = this.#db.prepare('PRAGMA application_id').get();
          const version = this.#db.prepare('PRAGMA user_version').get();
          if (marker?.application_id !== 0x4c563250 || version?.user_version !== 1)
            throw Error('Expected a v2 planning fixture');
          return;
        }
        this.#db.exec(`
          PRAGMA application_id = 0x4c563250;
          PRAGMA user_version = 1;
          CREATE TABLE items (
            id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, revision INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE events (
            sequence INTEGER PRIMARY KEY, operation TEXT UNIQUE NOT NULL,
            item TEXT NOT NULL REFERENCES items(id), revision INTEGER NOT NULL,
            request TEXT NOT NULL, result TEXT NOT NULL, UNIQUE(item, revision)
          ) STRICT;
        `);
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  #transaction<T>(execute: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = execute();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.#db.exec('ROLLBACK'); } catch { // SQLite may already have rolled back.
      }
      throw error;
    }
  }

  apply(command: Command): Item {
    validate(command);
    const request = JSON.stringify(command, Object.keys(command).sort());
    const { operation, id } = command;
    return this.#transaction(() => {
      const prior = this.#db.prepare('SELECT request, result FROM events WHERE operation=?').get(operation);
      if (prior) {
        if (prior.request !== request) throw Error('Operation reused with different inputs');
        return JSON.parse(String(prior.result)) as Item;
      }
      const before = this.get(id);
      let item: Item;
      if (command.action === 'create') {
        if (before) throw Error('Item already exists');
        item = { id, kind: command.kind, title: command.title, revision: 1 };
        this.#db.prepare('INSERT INTO items VALUES (?,?,?,?)').run(id, item.kind, item.title, 1);
      } else {
        if (!before) throw Error('Unknown item');
        if (before.revision !== command.revision) throw Error('Stale revision');
        if (command.action === 'promote' && before.kind !== 'idea') throw Error('Expected an idea');
        item = { ...before, revision: before.revision + 1 };
        if (command.action === 'rename') item.title = command.title;
        else item.kind = 'task';
        this.#db.prepare('UPDATE items SET kind=?, title=?, revision=? WHERE id=?')
          .run(item.kind, item.title, item.revision, id);
      }
      this.#db.prepare('INSERT INTO events(operation,item,revision,request,result) VALUES (?,?,?,?,?)')
        .run(operation, id, item.revision, request, JSON.stringify(item));
      return item;
    });
  }

  get(id: string): Item | undefined {
    const row = this.#db.prepare('SELECT * FROM items WHERE id=?').get(id);
    return row && { ...row } as Item;
  }

  history(id: string): Item[] {
    return this.#db.prepare('SELECT result FROM events WHERE item=? ORDER BY revision').all(id)
      .map(row => JSON.parse(String(row.result)) as Item);
  }

  close() { this.#db.close(); }
}

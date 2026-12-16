import { closeSync, openSync } from 'node:fs';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';

export type Item = { id: string; kind: 'idea' | 'task'; title: string; revision: number };
export type Space = { id: string; title: string; revision: number };
export type Position = { x: number; y: number };
export type Layout = { position: Position | null; folded: boolean; bookmarked: boolean };
type PlacementKey = { spaceId: string; itemId: string };
export type Placement = PlacementKey & Layout & { revision: number };
export type RemovedPlacement = PlacementKey & { revision: number; removed: true };
export type SpaceView = { space: Space; entries: { item: Item; placement: Placement }[] };

export type ItemCommand = { operation: string; id: string } & (
  | { action: 'create'; kind: Item['kind']; title: string }
  | { action: 'rename'; revision: number; title: string }
  | { action: 'promote'; revision: number }
);
export type SpaceCommand = { operation: string; spaceId: string; title: string } & (
  | { action: 'create-space' }
  | { action: 'rename-space'; revision: number }
);
type PlacementEdit = { operation: string; revision: number } & PlacementKey;
export type PlacementCommand = PlacementEdit & (
  // Use revision 0 for a new pair, or the removal revision to re-add it.
  | { action: 'add-placement' }
  // Supply the full layout. A null position leaves placement to the canvas.
  | ({ action: 'update-placement' } & Layout)
  | { action: 'remove-placement' }
);
export type Command = ItemCommand | SpaceCommand | PlacementCommand;
type Result = Item | Space | Placement | RemovedPlacement;

function canonical(input: Command): Command {
  const { operation, action } = input;
  let command: Command;
  switch (action) {
    case 'create': command = { operation, id: input.id, action, kind: input.kind, title: input.title }; break;
    case 'rename': command = { operation, id: input.id, action, revision: input.revision, title: input.title }; break;
    case 'promote': command = { operation, id: input.id, action, revision: input.revision }; break;
    case 'create-space': command = { operation, spaceId: input.spaceId, action, title: input.title }; break;
    case 'rename-space':
      command = { operation, spaceId: input.spaceId, action, revision: input.revision, title: input.title };
      break;
    case 'add-placement':
    case 'remove-placement':
      command = { operation, spaceId: input.spaceId, itemId: input.itemId, action, revision: input.revision };
      break;
    case 'update-placement':
      command = {
        operation, spaceId: input.spaceId, itemId: input.itemId, action, revision: input.revision,
        position: canonicalPosition(input.position), folded: input.folded, bookmarked: input.bookmarked,
      };
      if (typeof command.folded !== 'boolean' || typeof command.bookmarked !== 'boolean') {
        throw Error('Invalid layout flags');
      }
      break;
    default: throw Error('Invalid action');
  }
  if (Object.keys(input).some(key => !Object.hasOwn(command, key))) throw Error('Unexpected field');
  const ids = [operation];
  if ('id' in command) ids.push(command.id);
  if ('spaceId' in command) ids.push(command.spaceId);
  if ('itemId' in command) ids.push(command.itemId);
  for (const value of ids) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw Error('Invalid ID');
  }
  if ('title' in command && (typeof command.title !== 'string' ||
      !command.title.trim() || /[\uD800-\uDFFF]/u.test(command.title) || command.title.includes('\0'))) throw Error('Invalid title');
  if (command.action === 'create' && command.kind !== 'idea' && command.kind !== 'task') throw Error('Invalid kind');
  if ('revision' in command && (!Number.isSafeInteger(command.revision) ||
      command.revision < (command.action === 'add-placement' ? 0 : 1))) {
    throw Error('Invalid revision');
  }
  return command;
}

function canonicalPosition(position: Position | null): Position | null {
  if (position === null) return null;
  if (typeof position !== 'object' || !position) throw Error('Invalid position');
  const { x, y } = position;
  if (!Number.isFinite(x) || !Number.isFinite(y) || Object.keys(position).some(key => key !== 'x' && key !== 'y')) {
    throw Error('Invalid position');
  }
  return { x: x === 0 ? 0 : x, y: y === 0 ? 0 : y };
}

function placementFromRow(row: Record<string, SQLOutputValue>): Placement {
  return {
    spaceId: row.spaceId as string,
    itemId: row.itemId as string,
    revision: row.revision as number,
    position: row.x === null ? null : { x: row.x as number, y: row.y as number },
    folded: row.folded === 1,
    bookmarked: row.bookmarked === 1,
  };
}

const fixtureVersion = 2;

// Synthetic planning fixtures only. No binding to the installed Ledger home.
export class PlanningStore {
  readonly #db: DatabaseSync;

  static create(file: string) {
    closeSync(openSync(file, 'wx', 0o600));
    return new PlanningStore(file, true);
  }

  static open(file: string) {
    const probe = new DatabaseSync(file, { readOnly: true });
    try {
      PlanningStore.#verify(probe);
    } finally {
      probe.close();
    }
    return new PlanningStore(file, false);
  }

  static memory() { return new PlanningStore(':memory:', true); }

  static #verify(db: DatabaseSync) {
    if (db.prepare('PRAGMA application_id').get()?.application_id !== 0x4c563250 ||
        db.prepare('PRAGMA user_version').get()?.user_version !== fixtureVersion)
      throw Error('Expected a v2 planning fixture');
  }

  private constructor(file: string, create: boolean) {
    this.#db = new DatabaseSync(file);
    try {
      if (!create) {
        PlanningStore.#verify(this.#db);
        return;
      }
      this.#transaction(() => {
        this.#db.exec(`
          PRAGMA application_id = 0x4c563250;
          PRAGMA user_version = ${fixtureVersion};
          CREATE TABLE items (
            id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, revision INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE spaces (
            id TEXT PRIMARY KEY, title TEXT NOT NULL, revision INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE placements (
            spaceId TEXT NOT NULL REFERENCES spaces(id),
            itemId TEXT NOT NULL REFERENCES items(id),
            revision INTEGER NOT NULL, x REAL, y REAL,
            folded INTEGER NOT NULL CHECK (folded IN (0, 1)),
            bookmarked INTEGER NOT NULL CHECK (bookmarked IN (0, 1)),
            removed INTEGER NOT NULL CHECK (removed IN (0, 1)),
            PRIMARY KEY (spaceId, itemId),
            CHECK ((x IS NULL) = (y IS NULL)),
            CHECK (removed = 0 OR (x IS NULL AND folded = 0 AND bookmarked = 0))
          ) STRICT;
          CREATE TABLE events (
            sequence INTEGER PRIMARY KEY, operation TEXT UNIQUE NOT NULL,
            item TEXT REFERENCES items(id), space TEXT REFERENCES spaces(id), revision INTEGER NOT NULL,
            request TEXT NOT NULL, result TEXT NOT NULL,
            CHECK (item IS NOT NULL OR space IS NOT NULL),
            FOREIGN KEY (space, item) REFERENCES placements(spaceId, itemId)
          ) STRICT;
          CREATE UNIQUE INDEX item_event_revision ON events(item, revision) WHERE space IS NULL;
          CREATE UNIQUE INDEX space_event_revision ON events(space, revision) WHERE item IS NULL;
          CREATE UNIQUE INDEX placement_event_revision ON events(space, item, revision)
            WHERE space IS NOT NULL AND item IS NOT NULL;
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

  apply(input: ItemCommand): Item;
  apply(input: SpaceCommand): Space;
  apply(input: Exclude<PlacementCommand, { action: 'remove-placement' }>): Placement;
  apply(input: Extract<PlacementCommand, { action: 'remove-placement' }>): RemovedPlacement;
  apply(input: PlacementCommand): Placement | RemovedPlacement;
  apply(input: Command): Result;
  apply(input: Command): Result {
    const command = canonical(input);
    const request = JSON.stringify(command);
    const { operation } = command;
    return this.#transaction(() => {
      const prior = this.#db.prepare('SELECT request, result FROM events WHERE operation=?').get(operation);
      if (prior) {
        if (prior.request !== request) throw Error('Operation reused with different inputs');
        return JSON.parse(String(prior.result)) as Result;
      }
      let item: string | null = null;
      let space: string | null = null;
      let result: Result;
      if ('id' in command) {
        item = command.id;
        result = this.#applyItem(command);
      } else if ('itemId' in command) {
        item = command.itemId;
        space = command.spaceId;
        result = this.#applyPlacement(command);
      } else {
        space = command.spaceId;
        result = this.#applySpace(command);
      }
      this.#db.prepare('INSERT INTO events(operation,item,space,revision,request,result) VALUES (?,?,?,?,?,?)')
        .run(operation, item, space, result.revision, request, JSON.stringify(result));
      return result;
    });
  }

  #applyItem(command: ItemCommand): Item {
    const { id } = command;
    const before = this.get(id);
    if (command.action === 'create') {
      if (before) throw Error('Item already exists');
      const item = { id, kind: command.kind, title: command.title, revision: 1 };
      this.#db.prepare('INSERT INTO items VALUES (?,?,?,?)').run(id, item.kind, item.title, item.revision);
      return item;
    }
    if (!before) throw Error('Unknown item');
    if (before.revision !== command.revision) throw Error('Stale revision');
    if (command.action === 'promote' && before.kind !== 'idea') throw Error('Expected an idea');
    const item = { ...before, revision: before.revision + 1 };
    if (command.action === 'rename') item.title = command.title;
    else item.kind = 'task';
    this.#db.prepare('UPDATE items SET kind=?, title=?, revision=? WHERE id=?')
      .run(item.kind, item.title, item.revision, id);
    return item;
  }

  #applySpace(command: SpaceCommand): Space {
    const { spaceId: id, title } = command;
    const before = this.#db.prepare('SELECT revision FROM spaces WHERE id=?').get(id);
    if (command.action === 'create-space') {
      if (before) throw Error('Space already exists');
      this.#db.prepare('INSERT INTO spaces VALUES (?,?,1)').run(id, title);
      return { id, title, revision: 1 };
    }
    if (!before) throw Error('Unknown space');
    if (before.revision !== command.revision) throw Error('Stale revision');
    const revision = command.revision + 1;
    this.#db.prepare('UPDATE spaces SET title=?, revision=? WHERE id=?').run(title, revision, id);
    return { id, title, revision };
  }

  #applyPlacement(command: PlacementCommand): Placement | RemovedPlacement {
    const { spaceId, itemId } = command;
    const before = this.getPlacement(spaceId, itemId);
    if ((before?.revision ?? 0) !== command.revision) throw Error('Stale revision');
    const revision = command.revision + 1;
    if (command.action === 'add-placement') {
      if (before && !('removed' in before)) throw Error('Placement already exists');
      if (!this.#db.prepare('SELECT 1 FROM spaces WHERE id=?').get(spaceId)) throw Error('Unknown space');
      if (!this.get(itemId)) throw Error('Unknown item');
      this.#db.prepare(`
        INSERT INTO placements VALUES (?,?,?,NULL,NULL,0,0,0)
        ON CONFLICT (spaceId, itemId) DO UPDATE SET revision=excluded.revision, removed=0
      `).run(spaceId, itemId, revision);
      return { spaceId, itemId, revision, position: null, folded: false, bookmarked: false };
    }
    if (!before || 'removed' in before) throw Error('Unknown placement');
    if (command.action === 'remove-placement') {
      this.#db.prepare(`
        UPDATE placements SET revision=?, x=NULL, y=NULL, folded=0, bookmarked=0, removed=1
        WHERE spaceId=? AND itemId=?
      `).run(revision, spaceId, itemId);
      return { spaceId, itemId, revision, removed: true };
    }
    const { position, folded, bookmarked } = command;
    this.#db.prepare(`
      UPDATE placements SET revision=?, x=?, y=?, folded=?, bookmarked=? WHERE spaceId=? AND itemId=?
    `).run(revision, position?.x ?? null, position?.y ?? null, Number(folded), Number(bookmarked), spaceId, itemId);
    return { spaceId, itemId, revision, position, folded, bookmarked };
  }

  get(id: string): Item | undefined {
    const row = this.#db.prepare('SELECT * FROM items WHERE id=?').get(id);
    return row && { ...row } as Item;
  }

  history(id: string): Item[] {
    return this.#db.prepare('SELECT result FROM events WHERE item=? AND space IS NULL ORDER BY revision').all(id)
      .map(row => JSON.parse(String(row.result)) as Item);
  }

  listSpaces(): Space[] {
    return this.#db.prepare('SELECT id, title, revision FROM spaces ORDER BY id').all()
      .map(row => ({ ...row }) as Space);
  }

  view(spaceId: string): SpaceView | undefined {
    const rows = this.#db.prepare(`
      SELECT s.id AS spaceId, s.title AS spaceTitle, s.revision AS spaceRevision,
             i.id AS itemId, i.kind, i.title, i.revision AS itemRevision,
             p.revision, p.x, p.y, p.folded, p.bookmarked
      FROM spaces s
      LEFT JOIN placements p ON p.spaceId=s.id AND p.removed=0
      LEFT JOIN items i ON i.id=p.itemId
      WHERE s.id=? ORDER BY i.id
    `).all(spaceId);
    const first = rows[0];
    if (!first) return undefined;
    const space: Space = { id: spaceId, title: first.spaceTitle as string, revision: first.spaceRevision as number };
    const entries = rows.filter(row => row.itemId !== null).map(row => ({
      item: {
        id: row.itemId as string,
        kind: row.kind as Item['kind'],
        title: row.title as string,
        revision: row.itemRevision as number,
      },
      placement: placementFromRow(row),
    }));
    return { space, entries };
  }

  // Removed placements retain their last revision so re-adds can reject stale writes.
  getPlacement(spaceId: string, itemId: string): Placement | RemovedPlacement | undefined {
    const row = this.#db.prepare(`
      SELECT spaceId, itemId, revision, x, y, folded, bookmarked, removed
      FROM placements WHERE spaceId=? AND itemId=?
    `).get(spaceId, itemId);
    if (!row) return undefined;
    if (row.removed === 1) return { spaceId, itemId, revision: row.revision as number, removed: true };
    return placementFromRow(row);
  }

  close() { this.#db.close(); }
}

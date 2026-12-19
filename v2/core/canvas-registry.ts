import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

type Selection = { revision: number; itemIds: string[] };
export type CanvasSnapshot = Selection & {
  number: number; identity: string; spaceId: string; cue: string | null;
};
type Row = Omit<CanvasSnapshot, 'itemIds'> & { ids: string; lastSeen: number; cueUntil: number };
const activeMs = 20_000;
const retainMs = 86_400_000;
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v);

export class CanvasError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function snapshot(row: Row, now: number): CanvasSnapshot {
  const { number, identity, spaceId, revision, ids, cue, cueUntil } = row;
  return { number, identity, spaceId, revision, itemIds: JSON.parse(ids), cue: cueUntil > now ? cue : null };
}

// Session tokens never leave the browser registration path. The public
// identity fences reuse of a number; neither is an access credential.
export class CanvasRegistry {
  constructor(private db: DatabaseSync, private clock = Date.now, private archived = (_id: string) => false) {}

  private write(fn: () => CanvasSnapshot) {
    const nested = this.db.isTransaction;
    this.db.exec(nested ? 'SAVEPOINT canvas_write' : 'BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec(nested ? 'RELEASE canvas_write' : 'COMMIT');
      return result;
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO canvas_write; RELEASE canvas_write' : 'ROLLBACK');
      throw error;
    }
  }

  private active(number: number, now: number) {
    if (!Number.isInteger(number) || number < 1 || number > 999) throw new CanvasError(400, 'Invalid canvas number');
    const exists = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='canvas_sessions'").get();
    const row = exists && this.db.prepare('SELECT * FROM canvas_sessions WHERE number=?').get(number) as Row | undefined;
    if (!row || this.archived(row.spaceId) || now - row.lastSeen >= activeMs || now < row.lastSeen)
      throw new CanvasError(404, 'Canvas unavailable');
    return row;
  }

  read(number: number) {
    const now = this.clock();
    return snapshot(this.active(number, now), now);
  }

  private change(row: Row, value: Selection) {
    const { revision, itemIds } = value;
    if (!Number.isSafeInteger(revision) || revision < 0 || !Array.isArray(itemIds) ||
        itemIds.length > 50 || new Set(itemIds).size !== itemIds.length || !itemIds.every(id))
      throw new CanvasError(400, 'Invalid canvas selection');
    if (row.revision !== revision) throw new CanvasError(409, 'Stale revision');
    const placed = this.db.prepare(`SELECT 1 FROM placements p JOIN items i ON i.id=p.itemId
      WHERE p.spaceId=? AND p.itemId=? AND p.removed=0 AND i.kind='task'`);
    if (itemIds.some(item => !placed.get(row.spaceId, item))) throw new CanvasError(400, 'Task unavailable in this space');
    row.ids = JSON.stringify(itemIds);
    row.revision++;
  }

  private save(row: Row, now: number) {
    this.db.prepare(`UPDATE canvas_sessions SET spaceId=?,revision=?,ids=?,lastSeen=?,cue=?,cueUntil=?
      WHERE number=?`).run(row.spaceId, row.revision, row.ids, row.lastSeen, row.cue, row.cueUntil, row.number);
    return snapshot(row, now);
  }

  sync(session: string, spaceId: string, update?: Selection) {
    if (typeof session !== 'string' || !/^[a-f0-9]{32}$/.test(session) || !id(spaceId))
      throw new CanvasError(400, 'Invalid canvas session');
    return this.write(() => {
      const now = this.clock();
      if (this.archived(spaceId) || !this.db.prepare('SELECT 1 FROM spaces WHERE id=?').get(spaceId)) throw new CanvasError(404, 'Unknown space');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS canvas_sessions (
          number INTEGER PRIMARY KEY CHECK(number BETWEEN 1 AND 999),
          session TEXT UNIQUE NOT NULL, identity TEXT UNIQUE NOT NULL,
          spaceId TEXT NOT NULL REFERENCES spaces(id), revision INTEGER NOT NULL,
          ids TEXT NOT NULL, lastSeen INTEGER NOT NULL, cue TEXT, cueUntil INTEGER NOT NULL
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS clearCanvasMember AFTER UPDATE OF removed ON placements
        WHEN NEW.removed=1 BEGIN
          UPDATE canvas_sessions SET revision=revision+1,
            ids=(SELECT json_group_array(value) FROM json_each(ids) WHERE value<>NEW.itemId)
          WHERE spaceId=NEW.spaceId AND NEW.itemId IN (SELECT value FROM json_each(ids));
        END;`);
      let row = this.db.prepare('SELECT * FROM canvas_sessions WHERE session=?').get(session) as Row | undefined;
      if (update && (!row || row.spaceId !== spaceId)) throw new CanvasError(409, 'Stale canvas session');
      if (!row) {
        this.db.prepare('DELETE FROM canvas_sessions WHERE lastSeen<=?').run(now - retainMs);
        const used = new Set(this.db.prepare('SELECT number FROM canvas_sessions').all().map(r => r.number));
        let number = 1;
        while (used.has(number)) number++;
        if (number > 999) throw new CanvasError(409, 'No canvas numbers available');
        row = { number, identity: randomUUID(), spaceId, revision: 0, ids: '[]', lastSeen: now, cue: null, cueUntil: 0 };
        this.db.prepare(`INSERT INTO canvas_sessions(number,session,identity,spaceId,revision,ids,lastSeen,cueUntil)
          VALUES(?,?,?,?,0,'[]',?,0)`).run(number, session, row.identity, spaceId, now);
        return snapshot(row, now);
      }
      if (row.spaceId !== spaceId) {
        row.spaceId = spaceId;
        row.revision++;
        row.ids = '[]';
        row.cue = null;
      }
      if (update) this.change(row, update);
      row.lastSeen = now;
      return this.save(row, now);
    });
  }

  send(number: number, input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 4)
      throw new CanvasError(400, 'Invalid canvas command');
    const command = input as Record<string, unknown>;
    return this.write(() => {
      const now = this.clock();
      const row = this.active(number, now);
      if (row.identity !== command.identity || row.spaceId !== command.spaceId)
        throw new CanvasError(409, 'Stale canvas target');
      if ('itemIds' in command) this.change(row, command as Selection);
      else {
        const { action, target } = command;
        if (!id(target) || (action !== 'open' && action !== 'highlight' && action !== 'focus'))
          throw new CanvasError(400, 'Invalid canvas command');
        const open = action === 'open';
        const found = open ? !this.archived(target) && this.db.prepare('SELECT 1 FROM spaces WHERE id=?').get(target)
          : this.db.prepare('SELECT 1 FROM placements WHERE spaceId=? AND itemId=? AND removed=0').get(row.spaceId, target);
        if (!found) throw new CanvasError(404, 'Unknown canvas target');
        row.cue = JSON.stringify({ action, space: open ? target : row.spaceId, id: open ? undefined : target, nonce: randomUUID() });
        row.cueUntil = now + 15_000;
      }
      // Only browser sync extends availability. CLI traffic cannot keep a closed tab alive.
      return this.save(row, now);
    });
  }
}

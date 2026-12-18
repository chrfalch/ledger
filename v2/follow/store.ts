import type { DatabaseSync } from 'node:sqlite';
import { parseReference } from './reference.js';

// Local GitHub observer. Identity survives repository renames. The caller
// verifies the repository ID and supplies fingerprints, never review bodies.
export type Key = { repoId: string; number: number };
export type Ref = Key & { repo: string };
export type Observation = {
  at: number; head: string; state: 'open' | 'closed' | 'merged';
  checks: string; reviews: string; comments: string;
};
export type Followed = Ref & {
  changes?: string[];
  standalone: boolean; tasks: string[]; active: boolean;
  observation: Observation | null; gapAt: number | null;
};
export type Change = {
  cursor: number; kind: 'follow' | 'unfollow' | 'observe' | 'gap' | 'reconnect'; record: Followed;
};

function natural(value: number) { return Number.isSafeInteger(value) && value >= 0; }
function id(value: string) { return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value); }
function keyOf({ repoId, number }: Key) {
  if (!id(repoId) || !natural(number) || !number) throw Error('Invalid PR identity');
  return repoId + '#' + number;
}
function decode(body: unknown): Followed { return JSON.parse(String(body)); }

// The change cursor is also the inbox identity, even for a PR linked to multiple tasks.
const inboxSource = `FROM github_changes c
  LEFT JOIN github_reads r ON r.reader=? AND r.cursor=c.cursor
  WHERE c.kind IN ('observe','gap','reconnect')`;

export class FollowStore {
  constructor(private readonly db: DatabaseSync, provision = true) {
    if (!provision) return;
    db.exec(`
      CREATE TABLE IF NOT EXISTS github_follows (id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS github_changes (
        cursor INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, body TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS github_reads (
        reader TEXT NOT NULL, cursor INTEGER NOT NULL REFERENCES github_changes(cursor),
        PRIMARY KEY(reader, cursor)
      ) STRICT;
    `);
  }

  get(key: Key): Followed | undefined {
    const row = this.db.prepare('SELECT body FROM github_follows WHERE id=?').get(keyOf(key));
    return row && decode(row.body);
  }

  list() {
    return this.db.prepare('SELECT body FROM github_follows ORDER BY id').all()
      .map(row => decode(row.body)).filter(record => record.active);
  }

  changes(after = 0, limit = 100) {
    if (!natural(after) || !natural(limit) || limit < 1 || limit > 1000) throw Error('Invalid change window');
    const events: Change[] = this.db.prepare(
      'SELECT * FROM github_changes WHERE cursor>? ORDER BY cursor LIMIT ?'
    ).all(after, limit).map(row => ({
      cursor: Number(row.cursor), kind: row.kind as Change['kind'], record: decode(row.body),
    }));
    return { cursor: events.at(-1)?.cursor ?? after, events };
  }

  unread(reader: string) {
    if (!id(reader)) throw Error('Invalid reader');
    const row = this.db.prepare(`SELECT count(*) AS unread ${inboxSource} AND r.cursor IS NULL`).get(reader)!;
    return { unread: Number(row.unread) };
  }

  inbox(reader: string, after = 0, limit = 100) {
    if (!id(reader) || !natural(after) || !natural(limit) || limit < 1 || limit > 100)
      throw Error('Invalid inbox window');
    const items = this.db.prepare(`SELECT c.cursor,c.kind,c.body ${inboxSource}
      AND r.cursor IS NULL AND c.cursor>? ORDER BY c.cursor LIMIT ?`).all(reader, after, limit).map(row => {
      const { repo, number, tasks, standalone, observation, gapAt } = decode(row.body);
      const { url } = parseReference(repo + '#' + number);
      return { cursor: Number(row.cursor), kind: String(row.kind), url, standalone, tasks,
        at: gapAt ?? observation?.at };
    });
    return { cursor: items.at(-1)?.cursor ?? after, items };
  }

  item(reader: string, cursor: number) {
    if (!id(reader) || !natural(cursor) || !cursor) throw Error('Invalid inbox item');
    const row = this.db.prepare(`SELECT c.kind,c.body,r.cursor AS seen ${inboxSource} AND c.cursor=?`)
      .get(reader, cursor);
    if (!row) throw Error('Unknown inbox item');
    const record = decode(row.body);
    const { url } = parseReference(record.repo + '#' + record.number);
    return { cursor, kind: String(row.kind), read: row.seen !== null, url, record };
  }

  markRead(reader: string, cursor: number) {
    this.item(reader, cursor);
    this.db.prepare('INSERT INTO github_reads VALUES (?,?) ON CONFLICT DO NOTHING').run(reader, cursor);
    return { cursor, read: true };
  }

  // Serialize read/modify/write across CLI processes. A freshness update
  // changes the projection without creating a new inbox item.
  private update(key: Key, edit: (current: Followed) => Change['kind'] | undefined, initial?: Followed) {
    const identity = keyOf(key);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const record = this.get(key) ?? initial;
      if (!record) throw Error('Unknown PR');
      const before = JSON.stringify(record);
      const kind = edit(record);
      const body = JSON.stringify(record);
      if (body !== before) {
        this.db.prepare('INSERT INTO github_follows VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
          .run(identity, body);
        if (kind) {
          const old = decode(before).observation;
          const fields = ['head', 'state', 'checks', 'reviews', 'comments'] as const;
          const changes = (kind === 'observe' || kind === 'reconnect') && old
            ? fields.filter(key => old[key] !== record.observation?.[key]) : undefined;
          this.db.prepare('INSERT INTO github_changes(kind,body) VALUES (?,?)')
            .run(kind, JSON.stringify({ ...record, changes }));
        }
      }
      this.db.exec('COMMIT');
      return record;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  follow({ repoId, number, repo }: Ref, task?: string) {
    if (typeof repo !== 'string' || (task !== undefined && !id(task))) throw Error('Invalid follow');
    const canonical = parseReference(repo + '#' + number);
    if (canonical.repo !== repo.toLowerCase()) throw Error('Invalid repository slug');
    const key = { repoId, number };
    return this.update(key, record => {
      record.repo = repo.toLowerCase();
      if (task === undefined) record.standalone = true;
      else if (!record.tasks.includes(task)) record.tasks.push(task);
      record.active = true;
      return 'follow';
    }, { ...key, repo, standalone: false, tasks: [], active: false, observation: null, gapAt: null });
  }

  unfollow(key: Key, task?: string) {
    if (task !== undefined && !id(task)) throw Error('Invalid task');
    return this.update(key, record => {
      if (task === undefined) record.standalone = false;
      record.tasks = task === undefined ? [] : record.tasks.filter(t => t !== task);
      record.active = record.standalone || record.tasks.length > 0;
      return 'unfollow';
    });
  }

  gap(key: Key, at: number) {
    if (!natural(at)) throw Error('Invalid timestamp');
    return this.update(key, record => {
      if (!record.active) throw Error('Inactive PR');
      if (at <= (record.observation?.at ?? -1)) return;
      const newGap = record.gapAt === null;
      record.gapAt = Math.max(at, record.gapAt ?? -1);
      return newGap ? 'gap' : undefined;
    });
  }

  observe(key: Key, { at, head, state, checks, reviews, comments }: Observation) {
    if (!natural(at) || !['open', 'closed', 'merged'].includes(state) ||
        ![head, checks, reviews, comments].every(s => typeof s === 'string' && /^[!-~]{1,256}$/.test(s)))
      throw Error('Invalid PR observation');
    return this.update(key, record => {
      if (!record.active) throw Error('Inactive PR');
      const old = record.observation;
      if (at <= (record.gapAt ?? -1) || (old && at < old.at)) return;
      const changed = !old || old.head !== head || old.state !== state || old.checks !== checks ||
        old.reviews !== reviews || old.comments !== comments;
      if (old && old.at === at && changed) throw Error('Conflicting observations at the same time');
      if (old?.state === 'merged' && state !== 'merged') throw Error('Cannot reopen a merged PR');
      record.observation = { at, head, state, checks, reviews, comments };
      if (record.gapAt !== null) {
        record.gapAt = null;
        return 'reconnect';
      }
      return changed ? 'observe' : undefined;
    });
  }
}

import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export type Notice = {
  id: string; space: string; task: string; kind: 'question' | 'instruction' | 'ready'; message: string;
};
type Row = Notice & { cursor: number; seen: number; answer: string | null };
const valid = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const content = (v: unknown) => typeof v === 'string' && v.length <= 1000 && !!v.trim();

export const noticeTimes = ['sentAt', 'receivedAt', 'answeredAt', 'appliedAt'] as const;

export function noticeColumns(db: DatabaseSync) {
  return new Set(db.prepare('PRAGMA table_info(notices)').all().map(row => row.name));
}

export function access<T>(path: string, mode: 'post' | 'write' | 'read', fn: (db: DatabaseSync) => T) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file && !file.isFile()) throw Error('Invalid inbox');
  if (!file && mode !== 'post') return null;
  const db = new DatabaseSync(path, { readOnly: mode === 'read' });
  try {
    db.exec('PRAGMA busy_timeout=500');
    db.exec(mode === 'read' ? 'BEGIN' : 'BEGIN IMMEDIATE');
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name NOT IN ('notices','sqlite_sequence')").get())
      throw Error('Use a dedicated work inbox');
    if (mode === 'post') db.exec(`CREATE TABLE IF NOT EXISTS notices(
      cursor INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, space TEXT NOT NULL,
      task TEXT NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 0,
      answer TEXT) STRICT`);
    if (mode !== 'read') {
      const columns = noticeColumns(db);
      for (const name of noticeTimes) {
        if (!columns.has(name)) db.exec(`ALTER TABLE notices ADD COLUMN ${name} INTEGER`);
      }
    }
    const value = fn(db);
    db.exec('COMMIT');
    return value;
  } finally { db.close(); }
}

export function postNotice(path: string, n: Notice) {
  if (!n || Object.keys(n).length !== 5 || !valid(n.id) || !valid(n.space) || !valid(n.task)
    || !['question','instruction','ready'].includes(n.kind) || !content(n.message)) throw Error('Invalid notice');
  return access(path, 'post', db => {
    db.prepare('INSERT INTO notices(id,space,task,kind,message,sentAt) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING')
      .run(n.id,n.space,n.task,n.kind,n.message,Date.now());
    const row = db.prepare('SELECT * FROM notices WHERE id=?').get(n.id)!;
    if (Object.entries(n).some(([k,v]) => row[k] !== v)) throw Error('Conflicting notice');
    return { cursor: row.cursor };
  });
}

export function pending(path: string | undefined, after = 0, visible: (n: Notice) => boolean = () => true) {
  const items: Array<Omit<Row,'answer'>> = [];
  let unread = 0, questions = 0, total = 0;
  if (path) access(path, 'read', db => {
    for (const data of db.prepare(`SELECT cursor,id,space,task,kind,message,seen,answer FROM notices WHERE seen=0 OR (kind='question' AND answer IS NULL)
      ORDER BY cursor`).iterate()) {
      const { answer, ...row } = data as Row;
      if (!visible(row)) continue;
      total++;
      if (!row.seen) unread++;
      if (row.kind === 'question' && answer === null) questions++;
      if (row.cursor > after && items.length < 25) items.push(row);
    }
  });
  return { unread, questions, total, items, cursor: items.at(-1)?.cursor ?? after };
}

export function see(path: string | undefined, cursor: number, visible: (n: Notice) => boolean) {
  if (!path) return null;
  return access(path, 'write', db => {
    const row = db.prepare('SELECT * FROM notices WHERE cursor=?').get(cursor) as Row | undefined;
    if (!row || !visible(row)) return null;
    db.prepare('UPDATE notices SET seen=1 WHERE cursor=?').run(cursor);
    return { cursor, read: true };
  });
}

export function answerNotice(path: string, id: string, answer: string) {
  if (!valid(id) || !content(answer)) throw Error('Invalid answer');
  return access(path, 'write', db => {
    if (!db.prepare(`UPDATE notices SET answeredAt=CASE WHEN answer IS NULL THEN ? ELSE answeredAt END,
      answer=? WHERE id=? AND kind='question' AND (answer IS NULL OR answer=?)`)
      .run(Date.now(),answer,id,answer).changes) throw Error('Unknown question or conflicting answer');
    return { id, answered: true };
  });
}

export function showNotice(path: string, key: string) {
  if (!valid(key)) throw Error('Invalid notice ID');
  return access(path, 'read', db => db.prepare('SELECT cursor,id,space,task,kind,message,seen,answer FROM notices WHERE id=?').get(key));
}

// Trusted local worker reports only. Reading or handling a notice is independent.
export function recordReceipt(path: string, space: string, task: string, cursor: number, phase: 'received' | 'applied') {
  if (!valid(space) || !valid(task) || !Number.isSafeInteger(cursor) || cursor < 1 ||
      (phase !== 'received' && phase !== 'applied')) throw Error('Invalid receipt');
  const unknown = 'Unknown question or instruction in this space and task';
  const result = access(path, 'write', db => {
    const row = db.prepare(`SELECT kind, answer IS NULL AS unanswered, receivedAt, appliedAt FROM notices
      WHERE space=? AND task=? AND cursor=? AND kind IN ('question','instruction')`).get(space,task,cursor);
    if (!row) throw Error(unknown);
    if (phase === 'applied') {
      if (row.receivedAt === null) throw Error('Notice must be received before applying');
      if (row.kind === 'question' && row.unanswered) throw Error('Question still unanswered');
    }
    const column = phase === 'received' ? 'receivedAt' : 'appliedAt';
    const at = row[column] === null ? Date.now() : Number(row[column]);
    if (row[column] === null) db.prepare(`UPDATE notices SET ${column}=? WHERE cursor=?`).run(at,cursor);
    return { cursor, phase, at };
  });
  if (!result) throw Error(unknown);
  return result;
}

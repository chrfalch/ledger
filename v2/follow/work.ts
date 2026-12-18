import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export type Notice = {
  id: string; space: string; task: string; kind: 'question' | 'instruction' | 'ready'; message: string;
};
type Row = Notice & { cursor: number; seen: number; answer: string | null };
const valid = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const content = (v: unknown) => typeof v === 'string' && v.length <= 1000 && !!v.trim();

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
    const value = fn(db);
    db.exec('COMMIT');
    return value;
  } finally { db.close(); }
}

export function postNotice(path: string, n: Notice) {
  if (!n || Object.keys(n).length !== 5 || !valid(n.id) || !valid(n.space) || !valid(n.task)
    || !['question','instruction','ready'].includes(n.kind) || !content(n.message)) throw Error('Invalid notice');
  return access(path, 'post', db => {
    db.prepare('INSERT INTO notices(id,space,task,kind,message) VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING')
      .run(n.id,n.space,n.task,n.kind,n.message);
    const row = db.prepare('SELECT * FROM notices WHERE id=?').get(n.id)!;
    if (Object.entries(n).some(([k,v]) => row[k] !== v)) throw Error('Conflicting notice');
    return { cursor: row.cursor };
  });
}

export function pending(path: string | undefined, after = 0, visible: (n: Notice) => boolean = () => true) {
  const items: Array<Omit<Row,'answer'>> = [];
  let unread = 0, questions = 0, total = 0;
  if (path) access(path, 'read', db => {
    for (const data of db.prepare(`SELECT * FROM notices WHERE seen=0 OR (kind='question' AND answer IS NULL)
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
    if (!db.prepare("UPDATE notices SET answer=? WHERE id=? AND kind='question' AND (answer IS NULL OR answer=?)")
      .run(answer,id,answer).changes) throw Error('Unknown question or conflicting answer');
    return { id, answered: true };
  });
}

export function showNotice(path: string, key: string) {
  if (!valid(key)) throw Error('Invalid notice ID');
  return access(path, 'read', db => db.prepare('SELECT * FROM notices WHERE id=?').get(key));
}

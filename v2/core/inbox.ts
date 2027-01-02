import type { DatabaseSync } from 'node:sqlite';
import * as graph from './graph-attention.js';
import { asksOperator } from './parent-progress.js';
import { hasTable, recent } from './progress.js';

// What an operator marks as done: one exact report, one ready signal or one reason.
export type InboxKey = { space: string; task: string } & ({ kind: 'report' | 'ready'; key: number } | { kind: 'reason'; key: string });
// Something Ledger observed that needs the operator, without a report that asks.
// It begins at `at` and is listed while its source still returns it. "key" names
// this one occurrence, so Done never covers a later one. The source records the
// answer itself when Done is not enough.
// @ref LLP 0014#operator-inbox
export type Reason = Task & { key: string; why: string; at: number; by?: string; pull?: { label: string; url: string } };
type Task = { space: string; task: string; title: string };
// Dismisses a ready card that no signal announced.
export const readyKey = 'ready';

const readySignal = (db: DatabaseSync, space: string, task: string) =>
  graph.signals(db, space).find(s => s.own && s.kind === 'ready' && s.task === task)?.id;

const doneBefore = (db: DatabaseSync, space: string, task: string, kind: string, key: number) =>
  hasTable(db, 'inbox_done') && !!db.prepare('SELECT 1 FROM inbox_done WHERE space=? AND task=? AND kind=? AND key=?').get(space, task, kind, key);
export const readyDismissed = (db: DatabaseSync, space: string, task: string, signal?: number) =>
  signal === undefined ? reasonDone(db, { space, task, key: readyKey }) : doneBefore(db, space, task, 'ready', signal);

export function reasonDone(db: DatabaseSync, { space, task, key }: Pick<Reason, 'space' | 'task' | 'key'>) {
  return hasTable(db, 'inbox_reasons_done') &&
    !!db.prepare('SELECT 1 FROM inbox_reasons_done WHERE space=? AND task=? AND key=?').get(space, task, key);
}

export function markDone(db: DatabaseSync, { space, task, kind, key }: InboxKey) {
  const placed = db.prepare('SELECT 1 FROM placements WHERE spaceId=? AND itemId=? AND removed=0').get(space, task);
  if (!placed) throw Error('Inbox entry changed');
  if (kind === 'reason') {
    db.exec(`CREATE TABLE IF NOT EXISTS inbox_reasons_done (
      space TEXT NOT NULL, task TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (space,task,key)) STRICT`);
    db.prepare('INSERT OR IGNORE INTO inbox_reasons_done VALUES (?,?,?,?)').run(space, task, key, Date.now());
    return [];
  }
  const report = recent(db, space, new Set([task]), 1).get(task)?.[0];
  const current = kind === 'report' ? report?.revision === key && asksOperator(report)
    : readySignal(db, space, task) === key || doneBefore(db, space, task, kind, key);
  if (!current) throw Error('Inbox entry changed');
  db.exec(`CREATE TABLE IF NOT EXISTS inbox_done (
    space TEXT NOT NULL, task TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('report','ready')),
    key INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (space,task,kind,key)
  ) STRICT`);
  db.prepare('INSERT OR IGNORE INTO inbox_done VALUES (?,?,?,?,?)').run(space, task, kind, key, Date.now());
  // The unread mark of the same signal has nothing left to say.
  const own = graph.signals(db, space).filter(s => s.own && !s.seen && s.task === task && (kind === 'report' || s.id === key)).map(s => s.id);
  return graph.acknowledgeAttention(db, task, own, space);
}

export function undoDone(db: DatabaseSync, { space, task, kind, key }: InboxKey, attention: number[]) {
  if (kind === 'reason') {
    if (hasTable(db, 'inbox_reasons_done')) db.prepare('DELETE FROM inbox_reasons_done WHERE space=? AND task=? AND key=?').run(space, task, key);
  } else if (hasTable(db, 'inbox_done'))
    db.prepare('DELETE FROM inbox_done WHERE space=? AND task=? AND kind=? AND key=?').run(space, task, kind, key);
  graph.restoreAttention(db, space, attention);
}

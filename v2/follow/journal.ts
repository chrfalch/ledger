import { statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { repeats, settled, type Checks } from './checks.js';

// What the routing and quiet rules need from one journal row.
export type Fact = {
  cursor: number; kind: string; subject: Subject; tasks: string[]; own: boolean;
  at: number; head?: string; ended: boolean; rerun: boolean;
  // The end is all that changed.
  only: boolean;
  // Set when an observation changed exactly one thing.
  change?: string;
};
// All rows of one PR or issue, in journal order.
export type Subject = {
  pull: string; entries: Fact[];
  // The last row that recorded an end, or 0.
  ended: number;
  // The last settled checks at the current head.
  result?: { head: string; last?: Checks };
};
export type Journal = { facts: Map<number, Fact>; subject(kind: unknown, pull: string): Subject | undefined };

type Kept = Journal & { last?: Record<string, unknown>; subjects: Map<string, Subject> };

const files = new Map<string, Kept & { state: string }>();
const limit = 4;
// Two writes this close together can carry the same time.
const tick = 100;
const subjectKey = (kind: unknown, pull: string) => (kind === 'issue' ? 'issue:' : 'pr:') + pull;

function add(kept: Kept, cursor: number, kind: string, body: string) {
  const r = JSON.parse(body);
  const pull = r.repoId + '#' + r.number;
  const key = subjectKey(kind, pull);
  let subject = kept.subjects.get(key);
  if (!subject) kept.subjects.set(key, subject = { pull, entries: [], ended: 0 });
  const o = r.observation;
  const state = o?.state ?? r.state;
  const change: string | undefined = kind === 'observe' && !r.reopened && r.changes?.length === 1 ? r.changes[0] : undefined;
  let rerun = false;
  // A gap repeats the observation before it, so it settles nothing.
  if (o && (kind === 'observe' || kind === 'reconnect')) {
    const result: Checks = { checks: o.checks, failed: o.failed, required: o.checksEvidence?.required };
    const last = subject.result?.head === o.head ? subject.result?.last : undefined;
    const repeated = repeats(result, last);
    rerun = repeated && change === 'checks';
    // News during a run, or an unknown result, ends the comparison.
    subject.result = { head: o.head, last: settled(result) ? result : repeated ? last : undefined };
  }
  const ended = (state === 'merged' || state === 'closed') && !!r.changes?.includes(kind === 'issue' ? 'closed' : 'state');
  const fact: Fact = { cursor, kind, subject, tasks: [...new Set<string>(r.tasks)], own: r.own === true, rerun, change,
    at: Number(r.gapAt ?? o?.at ?? r.at), head: o?.head, ended,
    only: ended && r.changes.every((c: string) => c === 'state' || (kind === 'issue' && (c === 'closed' || c === 'reason'))) };
  subject.entries.push(fact);
  if (ended) subject.ended = cursor;
  kept.facts.set(cursor, fact);
}

function parse(db: DatabaseSync): Kept {
  const subjects = new Map<string, Subject>();
  const kept: Kept = { facts: new Map(), subjects, subject: (kind, pull) => subjects.get(subjectKey(kind, pull)) };
  for (const row of db.prepare('SELECT cursor,kind,body FROM github_changes ORDER BY cursor').iterate()) {
    const kind = String(row.kind);
    if (['observe', 'gap', 'reconnect', 'issue'].includes(kind)) add(kept, Number(row.cursor), kind, String(row.body));
    kept.last = row;
  }
  return kept;
}

// Every write, replacement or restore of the file changes this. Only stat it:
// closing a second handle would drop the locks that SQLite holds on it.
function state(file: string) {
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && { text: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'), at: Number(stat.ctimeMs) };
}

// Parse the journal once and keep the result only while the file stays exactly
// the same. After any write, by any process, all rows are parsed again, and so
// they are when it is unclear that the file holds what this connection reads:
// inside a write that is not committed, with a write-ahead log, or just after a
// write. Receipts and links are never kept.
export function readJournal(db: DatabaseSync): Journal {
  const now = Date.now();
  const file = String(db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file ?? '');
  const plain = file && db.prepare('PRAGMA journal_mode').get()?.journal_mode === 'delete' &&
    !(db.isTransaction && db.prepare('SELECT total_changes() AS n').get()!.n);
  // Read first. Inside a transaction no other process can then change the file.
  const last = db.prepare('SELECT cursor,kind,body FROM github_changes ORDER BY cursor DESC LIMIT 1').get();
  const before = plain ? state(file) : undefined;
  if (!before) return parse(db);
  const kept = files.get(file);
  files.delete(file);
  const same = kept?.state === before.text && kept.last?.cursor === last?.cursor && kept.last?.kind === last?.kind && kept.last?.body === last?.body;
  const journal = same ? kept : { ...parse(db), state: before.text };
  if (state(file)?.text === before.text && now - before.at > tick) files.set(file, journal);
  // Forget the file that was used least recently.
  if (files.size > limit) files.delete(files.keys().next().value!);
  return journal;
}

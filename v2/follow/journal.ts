import { lstatSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { repeats, settled, type Checks } from './checks.js';

// What the routing and quiet rules need from one journal row.
export type Fact = {
  cursor: number; kind: string; subject: Subject; tasks: string[]; own: boolean;
  at: number; head?: string; ended: boolean; rerun: boolean;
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

type Kept = Journal & { inode?: string; last?: { cursor: number; kind: string; body: string }; subjects: Map<string, Subject> };

const files = new Map<string, Kept>();
const limit = 4;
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
    at: Number(r.gapAt ?? o?.at ?? r.at), head: o?.head, ended };
  subject.entries.push(fact);
  if (ended) subject.ended = cursor;
  kept.facts.set(cursor, fact);
}

function empty(inode?: string): Kept {
  const subjects = new Map<string, Subject>();
  return { inode, facts: new Map(), subjects, subject: (kind, pull) => subjects.get(subjectKey(kind, pull)) };
}

// Rows are only ever appended, and AUTOINCREMENT never reuses a cursor. So parse
// each row once per process and read only the rows after the last one. A replaced
// or shortened file, or a write that was rolled back, no longer has the last row
// as it was, and is read again from the start. Receipts and links are never kept.
export function readJournal(db: DatabaseSync): Journal {
  const file = String(db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file ?? '');
  const stat = file ? lstatSync(file, { throwIfNoEntry: false }) : undefined;
  const inode = stat && stat.dev + ':' + stat.ino;
  let kept = files.get(file);
  files.delete(file);
  if (kept?.last) {
    const row = db.prepare('SELECT kind,body FROM github_changes WHERE cursor=?').get(kept.last.cursor);
    if (row?.kind !== kept.last.kind || row.body !== kept.last.body) kept = undefined;
  }
  if (!kept || kept.inode !== inode) kept = empty(inode);
  for (const row of db.prepare('SELECT cursor,kind,body FROM github_changes WHERE cursor>? ORDER BY cursor').iterate(kept.last?.cursor ?? 0)) {
    const last = { cursor: Number(row.cursor), kind: String(row.kind), body: String(row.body) };
    if (['observe', 'gap', 'reconnect', 'issue'].includes(last.kind)) add(kept, last.cursor, last.kind, last.body);
    kept.last = last;
  }
  // Only a complete read is kept. Forget the file that was used least recently.
  if (stat) files.set(file, kept);
  if (files.size > limit) files.delete(files.keys().next().value!);
  return kept;
}

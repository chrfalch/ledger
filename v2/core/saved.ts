import type { DatabaseSync } from 'node:sqlite';
import { hasTable } from './progress.js';

// Longer texts on a task: the current draft and the operator's decisions. One
// row for each save and nothing is ever changed, so the rows are the history
// and also answer a retry.
// @ref LLP 0012#save-drafts-and-decisions-on-the-task [implements]

export const draftLimit = 20_000;
export const decisionLimit = 1000;
const shownHistory = 10;

export type SaveText = { spaceId: string; taskId: string; operation: string; agent: string } & (
  | { kind: 'draft'; text: string; head?: string }
  /** `id` is the draft's save operation, so that a newer draft is never closed by mistake. */
  | { kind: 'posted' | 'dropped'; id: string }
  | { kind: 'decision'; text: string });
export type SavedReceipt = { taskId: string; operation: string; kind: SaveText['kind']; agent: string; at: number; head?: string };
export type SavedDraft = { id: string; text: string; head: string | null; agent: string; at: number; state: 'waiting' | 'posted' | 'dropped'; closedAt?: number };
export type SavedDecision = { text: string; agent: string; at: number };
type Row = { operation: string; kind: SaveText['kind']; text: string | null; head: string | null; agent: string; at: number };
export type SavedTexts = { taskId: string; draft: SavedDraft | null; decisions: SavedDecision[]; history?: Row[];
  /** Saves that `history` leaves out. */ older?: number };
/** What a task shows about its saved texts. No text, so that reads stay small. Only `draftId` tells two drafts apart. */
export type SavedSummary = { draft?: string; draftId?: string; decisions?: number; decidedAt?: string };

const validId = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

function authorize(db: DatabaseSync, spaceId: string, taskId: string) {
  const removed = hasTable(db, 'removed_spaces') && db.prepare('SELECT 1 FROM removed_spaces WHERE id=?').get(spaceId);
  if (removed || !db.prepare(`SELECT 1 FROM placements p JOIN items i ON i.id=p.itemId
    WHERE p.spaceId=? AND p.itemId=? AND p.removed=0 AND i.kind='task'`).get(spaceId, taskId)) throw Error('Expected a placed task');
}

function body(value: unknown, kind: 'draft' | 'decision') {
  if (typeof value !== 'string' || !value.trim() || /[^\P{Cc}\n\r\t]|\p{Cs}/u.test(value)) throw Error('Invalid text');
  const text = value.replace(/\r\n?/g, '\n').trimEnd();
  const limit = kind === 'draft' ? draftLimit : decisionLimit;
  if (text.length > limit) throw Error(`${kind === 'draft' ? 'Draft' : 'Decision'} exceeds ${limit} characters`);
  return text;
}

const rowsOf = (db: DatabaseSync, taskId: string, where = '1', limit = -1) => (hasTable(db, 'saved_texts')
  ? db.prepare(`SELECT operation, kind, text, head, agent, at FROM saved_texts WHERE itemId=? AND ${where} ORDER BY sequence DESC LIMIT ?`)
    .all(taskId, limit) : []) as Row[];

/** Call inside a planning transaction. */
export function saveText(db: DatabaseSync, input: SaveText): SavedReceipt {
  const { spaceId, taskId, operation, agent, kind } = input;
  for (const [key, value] of Object.entries({ spaceId, taskId, operation })) if (!validId(value)) throw Error('Invalid ID: ' + key);
  if (!['draft', 'posted', 'dropped', 'decision'].includes(kind)) throw Error('Invalid kind');
  if (typeof agent !== 'string' || !/^[a-zA-Z0-9 ._-]{1,24}$/.test(agent) || !agent.trim()) throw Error('Invalid agent');
  const fields = ['spaceId', 'taskId', 'operation', 'agent', 'kind', ...(kind === 'draft' ? ['text', 'head'] : kind === 'decision' ? ['text'] : ['id'])];
  if (Object.entries(input).some(([key, value]) => value !== undefined && !fields.includes(key))) throw Error('Unexpected field');
  const text = kind === 'draft' || kind === 'decision' ? body(input.text, kind) : null;
  const head = (kind === 'draft' && input.head) || null;
  if (head !== null && !/^[a-f0-9]{40}$/.test(head)) throw Error('Invalid head');
  const closes = kind === 'posted' || kind === 'dropped' ? input.id : null;
  if (kind !== 'draft' && kind !== 'decision' && !validId(closes)) throw Error('Invalid ID: id');
  authorize(db, spaceId, taskId);
  // The index answers a summary without the rows, and the text comes last, so
  // that reading dates never walks through long drafts.
  db.exec(`CREATE TABLE IF NOT EXISTS saved_texts (
    sequence INTEGER PRIMARY KEY, itemId TEXT NOT NULL REFERENCES items(id), operation TEXT UNIQUE NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('draft', 'posted', 'dropped', 'decision')),
    at INTEGER NOT NULL, agent TEXT NOT NULL, head TEXT, closes TEXT, text TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS saved_texts_item ON saved_texts(itemId, sequence, kind, at)`);
  const receipt = (at: number): SavedReceipt => ({ taskId, operation, kind, agent, at, ...(head && { head }) });
  const prior = db.prepare('SELECT itemId, kind, text, head, closes, agent, at FROM saved_texts WHERE operation=?').get(operation);
  if (prior) {
    if (prior.itemId !== taskId || prior.kind !== kind || prior.text !== text || prior.head !== head || prior.closes !== closes || prior.agent !== agent)
      throw Error('Operation reused with different inputs');
    return receipt(Number(prior.at));
  }
  if (closes !== null) {
    const [latest] = rowsOf(db, taskId, "kind!='decision'", 1);
    if (latest?.kind !== 'draft') throw Error('No draft is waiting on this task. Nothing was marked. Run read-saved to see its state.');
    if (latest.operation !== closes)
      throw Error('That ID is not the draft that waits now. Nothing was marked. Run read-saved and mark the newer draft only if its own text was posted or dropped.');
  }
  const at = Date.now();
  db.prepare('INSERT INTO saved_texts(itemId, operation, kind, at, agent, head, closes, text) VALUES(?,?,?,?,?,?,?,?)')
    .run(taskId, operation, kind, at, agent, head, closes, text);
  return receipt(at);
}

/** The latest draft with its state, and the decisions, newest first. `history` adds the newest saves, ten unless it is a number. */
export function readSaved(db: DatabaseSync, spaceId: string, taskId: string, history: boolean | number = false): SavedTexts {
  authorize(db, spaceId, taskId);
  const limit = history === true ? shownHistory : history;
  if (limit !== false && (!Number.isSafeInteger(limit) || limit < 1)) throw Error('Invalid history');
  const [draft] = rowsOf(db, taskId, "kind='draft'", 1);
  const [latest] = rowsOf(db, taskId, "kind!='decision'", 1);
  const closed = latest?.kind === 'posted' || latest?.kind === 'dropped' ? latest : undefined;
  const past = limit === false ? [] : rowsOf(db, taskId, '1', limit);
  const count = () => hasTable(db, 'saved_texts') ? Number(db.prepare('SELECT count(*) AS n FROM saved_texts WHERE itemId=?').get(taskId)!.n) : 0;
  return { taskId,
    draft: draft ? { id: draft.operation, text: draft.text!, head: draft.head, agent: draft.agent, at: draft.at,
      state: closed ? closed.kind as 'posted' | 'dropped' : 'waiting', ...(closed && { closedAt: closed.at }) } : null,
    decisions: rowsOf(db, taskId, "kind='decision'").map(({ text, agent, at }) => ({ text: text!, agent, at })),
    ...(limit !== false && { history: past.map(row => ({ ...row })), older: count() - past.length }) };
}

/** Summaries by task for a whole space. */
export function spaceSaved(db: DatabaseSync, spaceId: string) {
  const found = new Map<string, SavedSummary>();
  if (!hasTable(db, 'saved_texts')) return found;
  const iso = (at: unknown) => new Date(Number(at)).toISOString();
  for (const { itemId, draftAt, draftId, decisions, decidedAt } of db.prepare(`SELECT g.itemId, d.at AS draftAt, d.operation AS draftId, g.decisions, g.decidedAt FROM (
      SELECT itemId, max(CASE WHEN kind!='decision' THEN sequence END) AS latest, sum(kind='decision') AS decisions,
        max(CASE WHEN kind='decision' THEN at END) AS decidedAt
      FROM saved_texts JOIN placements p USING (itemId) WHERE p.spaceId=? AND p.removed=0 GROUP BY itemId
    ) g LEFT JOIN saved_texts d ON d.sequence=g.latest AND d.kind='draft'`).all(spaceId)) {
    if (draftAt === null && !decisions) continue;
    found.set(String(itemId), { ...(draftAt !== null && { draft: iso(draftAt), draftId: String(draftId) }),
      ...(decisions && { decisions: Number(decisions), decidedAt: iso(decidedAt) }) });
  }
  return found;
}

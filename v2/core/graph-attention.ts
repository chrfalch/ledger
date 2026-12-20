import type { DatabaseSync } from 'node:sqlite';
import { displayStage } from './parent-progress.js';
import type { SpaceView } from './planning.js';
import type { Report, Update } from './progress.js';

export type Attention = {
  id: number; task: string; space: string; kind: 'ready' | 'blocked' | 'decision'; text: string; at: number;
};

function exists(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='graph_attention'").get();
}

export function attention(db: DatabaseSync, space?: string): Attention[] {
  if (!exists(db)) return [];
  const archive = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='removed_spaces'").get();
  return db.prepare(`SELECT id,task,space,kind,text,at FROM graph_attention
    WHERE resolved=0 AND seen=0 AND (? IS NULL OR space=?)
    ${archive ? 'AND space NOT IN (SELECT id FROM removed_spaces)' : ''} ORDER BY id`)
    .all(space ?? null, space ?? null) as Attention[];
}

export function acknowledgeAttention(db: DatabaseSync, task: string, ids: number[], space?: string) {
  if (!ids.length || !exists(db)) return;
  if (!ids.every(id => Number.isSafeInteger(id) && id > 0)) throw Error('Invalid attention ID');
  db.prepare(`UPDATE graph_attention SET seen=1 WHERE task=? AND (? IS NULL OR space=?)
    AND id IN (SELECT value FROM json_each(?))`).run(task, space ?? null, space ?? null, JSON.stringify(ids));
}

function resolve(db: DatabaseSync, space: string, task: string) {
  if (exists(db)) db.prepare('UPDATE graph_attention SET resolved=1 WHERE space=? AND task=? AND resolved=0')
    .run(space, task);
}

type Cause = { id: string; reason: 'blocked' | 'regressed' };

function raise(db: DatabaseSync, space: string, task: string, kind: Attention['kind'], text: string, causes?: Cause[]) {
  resolve(db, space, task);
  db.exec(`CREATE TABLE IF NOT EXISTS graph_attention (
    id INTEGER PRIMARY KEY AUTOINCREMENT, space TEXT NOT NULL, task TEXT NOT NULL,
    kind TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, causes TEXT,
    seen INTEGER NOT NULL DEFAULT 0, resolved INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS graph_attention_current ON graph_attention(space,task) WHERE resolved=0`);
  db.prepare('INSERT INTO graph_attention(space,task,kind,text,at,causes) VALUES (?,?,?,?,?,?)')
    .run(space, task, kind, text, Date.now(), causes ? JSON.stringify(causes) : null);
}

type Stage = Update['stage'];
type Gate = { stage?: Stage; ready: boolean; blocked: Set<string>; pending: Set<string> };

// Use the same inherited stages as the canvas, including folded descendants.
// Keep missing targets as unsatisfied gates. Never include their names or IDs in messages.
export function gates(db: DatabaseSync, space: string, read: () => SpaceView) {
  const result = new Map<string, Gate>();
  const edges = db.prepare(`SELECT taskId,dependsOn FROM dependencies d JOIN placements p
    ON p.itemId=d.taskId WHERE p.spaceId=? AND p.removed=0 AND d.removed=0`).all(space);
  if (!edges.length) return result;
  const entries = new Map(read().entries.map(e => [e.item.id, e]));
  for (const edge of edges) {
    const task = String(edge.taskId);
    const target = String(edge.dependsOn);
    const entry = entries.get(target);
    const stage = entry && displayStage(entry);
    let gate = result.get(task);
    if (!gate) {
      const consumer = entries.get(task)!;
      gate = { stage: displayStage(consumer), ready: !consumer.delivery?.localWorkComplete,
        blocked: new Set(), pending: new Set() };
      result.set(task, gate);
    }
    if (stage !== 'Verified') {
      gate.ready = false;
      gate.pending.add(target);
    }
    if (stage === 'Blocked' || stage === 'Abandoned') gate.blocked.add(target);
  }
  return result;
}

function eligible(stage?: Stage) {
  return !stage || stage === 'Waiting';
}

// Compare both sides of a report in the writer transaction. Reads, first open
// after an upgrade, retries and unchanged reports never manufacture transitions.
export function reported(db: DatabaseSync, input: Report,
  before: Map<string, Gate>, after: Map<string, Gate>) {
  const { spaceId: space, itemId, stage } = input;
  if (stage === 'Blocked') raise(db, space, itemId, 'blocked', 'Task blocked · ' + input.note);
  else if (stage === 'Review') raise(db, space, itemId, 'decision', 'Review requested · ' + input.review!.check);
  else resolve(db, space, itemId);

  for (const [task, gate] of after) {
    const prior = before.get(task);
    if (!prior || task === itemId) continue;
    if (!eligible(gate.stage) && gate.stage !== 'Working') continue;
    if (gate.ready && !prior.ready && eligible(gate.stage)) {
      raise(db, space, task, 'ready', 'All prerequisite tasks verified', []);
    } else {
      const causes: Cause[] = [];
      for (const id of gate.pending) {
        if (gate.blocked.has(id) && !prior.blocked.has(id)) causes.push({ id, reason: 'blocked' });
        else if (!prior.pending.has(id)) causes.push({ id, reason: 'regressed' });
      }
      if (!causes.length) continue;
      // Carry forward unresolved regressions when a second prerequisite fails.
      const old = exists(db) && db.prepare(`SELECT causes FROM graph_attention
        WHERE space=? AND task=? AND resolved=0 AND seen=0`).get(space, task);
      if (old && old.causes) for (const cause of JSON.parse(String(old.causes)) as Cause[]) {
        if (activeCause(gate, cause) && !causes.some(c => c.id === cause.id)) causes.push(cause);
      }
      raise(db, space, task, 'blocked', 'A prerequisite is blocked or no longer verified', causes);
    }
  }
  if (exists(db)) retire(db, space, after);
}

function activeCause(gate: Gate, cause: Cause) {
  return (cause.reason === 'blocked' ? gate.blocked : gate.pending).has(cause.id);
}

// Empty causes identify readiness. Nonempty causes are the prerequisites
// that regressed. A different, still pending dependency cannot keep them alive.
function retire(db: DatabaseSync, space: string, gates: Map<string, Gate>) {
  const rows = db.prepare(`SELECT task,causes FROM graph_attention
    WHERE space=? AND causes IS NOT NULL AND resolved=0`).all(space);
  for (const row of rows) {
    const task = String(row.task), gate = gates.get(task);
    const causes = JSON.parse(String(row.causes)) as Cause[];
    const active = gate && (causes.length
      ? (eligible(gate.stage) || gate.stage === 'Working') && causes.some(cause => activeCause(gate, cause))
      : eligible(gate.stage) && gate.ready);
    if (!active) resolve(db, space, task);
  }
}

// Editing the plan is not a completion signal. Retire invalid prompts without
// creating new ones, including when the last edge is removed.
export function reconcileEdits(db: DatabaseSync, affected: string | null, read: (space: string) => Map<string, Gate>) {
  if (!exists(db)) return;
  db.exec(`UPDATE graph_attention SET resolved=1 WHERE resolved=0 AND NOT EXISTS
    (SELECT 1 FROM placements WHERE spaceId=space AND itemId=task AND removed=0)`);
  for (const row of db.prepare(`SELECT DISTINCT space FROM graph_attention
    WHERE causes IS NOT NULL AND resolved=0 AND (? IS NULL OR space=?)`).all(affected, affected)) {
    const space = String(row.space);
    retire(db, space, read(space));
  }
}

import { targetKey } from './delivery-order.js';
import type { DatabaseSync } from 'node:sqlite';
import { readNpmObservation } from '../follow/npm-observer.js';
import { awaitsOperator } from './step.js';
import { displayStage } from './parent-progress.js';
import type { SpaceView } from './planning.js';
import type { Report, Update } from './progress.js';

export type Attention = {
  id: number; task: string; space: string; kind: 'ready' | 'blocked' | 'decision'; text: string; at: number;
};

function exists(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='graph_attention'").get();
}

// What Ledger itself raised, whether seen, resolved or not. A signal without
// causes or a source only repeats a report.
export function raised(db: DatabaseSync) {
  if (!exists(db)) return;
  const source = supportsIncidents(db) ? 'source' : 'NULL';
  return `SELECT id, space, task, kind, text, at, ${source} AS source FROM graph_attention
    WHERE causes IS NOT NULL OR ${source} IS NOT NULL`;
}

// Since when a delivery step has been somebody's turn. Nothing when no host tick noted it.
export function raisedAt(db: DatabaseSync, space: string, task: string, source: string): number | undefined {
  if (!exists(db) || !supportsIncidents(db)) return;
  const row = db.prepare('SELECT at FROM graph_attention WHERE space=? AND task=? AND source=? AND resolved=0').get(space, task, source);
  return row && Number(row.at);
}

// Every open signal, seen or not. `own` marks a task's own signal, which has no
// separate source such as an npm incident or a delivery step.
export function signals(db: DatabaseSync, space?: string) {
  if (!exists(db)) return [];
  const archive = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='removed_spaces'").get();
  // A ready step of a pinned review is that review's own next step, not news.
  // The round and the run report it. Keep the ones that wait for the operator,
  // and every prompt from other workflows and hand-made tasks.
  const runs = db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name IN ('workflow_run_tasks','run_summary')").get()!;
  const member = runs.n === 2 ? `kind='ready' AND causes='[]' AND EXISTS (SELECT 1 FROM workflow_run_tasks t
    JOIN run_summary s ON s.run=t.run WHERE t.task=graph_attention.task AND t.space=graph_attention.space
      AND s.repoId IS NOT NULL)` : '0';
  return db.prepare(`SELECT id,task,space,kind,text,at,seen,(${member}) AS step,
      ${supportsIncidents(db) ? 'source IS NULL' : '1'} AS own FROM graph_attention
    WHERE resolved=0 AND (? IS NULL OR space=?)
    ${archive ? 'AND space NOT IN (SELECT id FROM removed_spaces)' : ''} ORDER BY id`)
    .all(space ?? null, space ?? null)
    .filter(row => !row.step || awaitsOperator(db, String(row.task))) as unknown as
      (Attention & { seen: number; step: number; own: number })[];
}

export function attention(db: DatabaseSync, space?: string): Attention[] {
  return signals(db, space).filter(row => !row.seen).map(({ step, seen, own, ...row }) => row);
}

// Returns the signals that this call changed, so exactly those can be undone.
export function acknowledgeAttention(db: DatabaseSync, task: string, ids: number[], space?: string): number[] {
  if (!ids.length || !exists(db)) return [];
  if (!ids.every(id => Number.isSafeInteger(id) && id > 0)) throw Error('Invalid attention ID');
  return db.prepare(`UPDATE graph_attention SET seen=1 WHERE task=? AND (? IS NULL OR space=?) AND seen=0
    AND id IN (SELECT value FROM json_each(?)) RETURNING id`)
    .all(task, space ?? null, space ?? null, JSON.stringify(ids)).map(row => Number(row.id));
}

export function restoreAttention(db: DatabaseSync, space: string, ids: number[]) {
  if (!ids.length || !exists(db)) return;
  db.prepare('UPDATE graph_attention SET seen=0 WHERE space=? AND id IN (SELECT value FROM json_each(?))')
    .run(space, JSON.stringify(ids));
}

function resolve(db: DatabaseSync, space: string, task: string) {
  if (!exists(db)) return;
  const filter = supportsIncidents(db) ? 'AND source IS NULL' : '';
  db.prepare(`UPDATE graph_attention SET resolved=1 WHERE space=? AND task=? AND resolved=0 ${filter}`)
    .run(space, task);
}

type Cause = { id: string; reason: 'blocked' | 'gone' | 'regressed' };

function supportsIncidents(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM pragma_table_info('graph_attention') WHERE name='source'").get();
}

function ensureAttention(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS graph_attention (
    id INTEGER PRIMARY KEY AUTOINCREMENT, space TEXT NOT NULL, task TEXT NOT NULL,
    kind TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, causes TEXT,
    seen INTEGER NOT NULL DEFAULT 0, resolved INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS graph_attention_current ON graph_attention(space,task) WHERE resolved=0`);
}

function raise(db: DatabaseSync, space: string, task: string, kind: Attention['kind'], text: string, causes?: Cause[]) {
  resolve(db, space, task);
  ensureAttention(db);
  db.prepare('INSERT INTO graph_attention(space,task,kind,text,at,causes) VALUES (?,?,?,?,?,?)')
    .run(space, task, kind, text, Date.now(), causes ? JSON.stringify(causes) : null);
}

type Stage = Update['stage'] | 'Skipped';
// `gone`: prerequisites that were archived or abandoned. `inside`: those that
// share a finished tree with the card. `quiet`: all of them do.
type Gate = { skipped?: boolean; stage?: Stage; ready: boolean; quiet: boolean;
  blocked: Set<string>; gone: Set<string>; pending: Set<string>; inside: Set<string> };
const ended: readonly (string | undefined)[] = ['Verified', 'Archived', 'Abandoned'];

// Use the same inherited stages as the canvas, including folded descendants.
// Keep missing targets as unsatisfied gates. Never include their names or IDs in messages.
export function gates(db: DatabaseSync, space: string, read: () => SpaceView) {
  const result = new Map<string, Gate>();
  const edges = db.prepare(`SELECT taskId,dependsOn FROM dependencies d JOIN placements p
    ON p.itemId=d.taskId WHERE p.spaceId=? AND p.removed=0 AND d.removed=0`).all(space);
  if (!edges.length) return result;
  const entries = new Map(read().entries.map(e => [e.item.id, e]));
  const finishedTrees = (id?: string): string[] => {
    const entry = id === undefined ? undefined : entries.get(id);
    return !entry ? [] : [...(ended.includes(displayStage(entry)) ? [entry.item.id] : []), ...finishedTrees(entry.item.parentId)];
  };
  for (const edge of edges) {
    const task = String(edge.taskId);
    const target = String(edge.dependsOn);
    const entry = entries.get(target);
    const stage = entry && displayStage(entry);
    let gate = result.get(task);
    if (!gate) {
      const consumer = entries.get(task)!;
      gate = { stage: displayStage(consumer), ready: !consumer.delivery?.localWorkComplete,
        quiet: true, blocked: new Set(), gone: new Set(), pending: new Set(), inside: new Set() };
      result.set(task, gate);
    }
    const around = finishedTrees(target);
    if (around.length && finishedTrees(task).some(id => around.includes(id))) gate.inside.add(target);
    else gate.quiet = false;
    if (stage === 'Skipped') gate.skipped = true;
    if (stage !== 'Verified' && stage !== 'Skipped') {
      gate.ready = false;
      gate.pending.add(target);
    }
    if (stage === 'Blocked') gate.blocked.add(target);
    if (stage === 'Archived' || stage === 'Abandoned') gate.gone.add(target);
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
  reportBatch(db, input.spaceId, [input], before, after, input.itemId);
}

// Handle all local decisions first and compare dependent gates only once.
// Replaying the same before/after pair per report would duplicate alerts.
export function reportBatch(db: DatabaseSync, space: string, inputs: Report[],
  before: Map<string, Gate>, after: Map<string, Gate>, manualTask?: string) {
  for (const input of inputs) {
    const { itemId, stage } = input;
    // An npm incident already has an independently acknowledgeable receipt.
    const incident = !manualTask && stage === 'Blocked' && supportsIncidents(db) &&
      db.prepare("SELECT 1 FROM graph_attention WHERE space=? AND task=? AND source LIKE 'npm:%' AND resolved=0")
        .get(space, itemId);
    if (stage === 'Blocked' && !incident) raise(db, space, itemId, 'blocked', 'Task blocked · ' + input.note);
    else if (stage === 'Review') raise(db, space, itemId, 'decision', 'Review requested · ' + input.review!.check);
    else resolve(db, space, itemId);
  }

  for (const [task, gate] of after) {
    const prior = before.get(task);
    if (!prior || task === manualTask) continue;
    if (!eligible(gate.stage) && gate.stage !== 'Working') continue;
    if (gate.ready && !gate.quiet && (!prior.ready || prior.quiet) && eligible(gate.stage)) {
      raise(db, space, task, 'ready', gate.skipped ? 'All prerequisite tasks verified or skipped' : 'All prerequisite tasks verified', []);
    } else {
      const causes: Cause[] = [];
      for (const id of gate.pending) {
        if (gate.inside.has(id)) continue;
        // A tree that opens again shows what its end kept quiet. So does a card
        // that was verified when its prerequisite went away.
        const news = (had: Set<string>) => !had.has(id) || prior.inside.has(id) || prior.stage === 'Verified';
        if (gate.gone.has(id) && news(prior.gone)) causes.push({ id, reason: 'gone' });
        else if (gate.blocked.has(id) && news(prior.blocked)) causes.push({ id, reason: 'blocked' });
        else if (!prior.pending.has(id)) causes.push({ id, reason: 'regressed' });
      }
      if (!causes.length) continue;
      // Carry forward unresolved regressions when a second prerequisite fails.
      const old = exists(db) && db.prepare(`SELECT causes FROM graph_attention
        WHERE space=? AND task=? AND resolved=0 AND seen=0 AND causes IS NOT NULL`).get(space, task);
      if (old && old.causes) for (const cause of JSON.parse(String(old.causes)) as Cause[]) {
        if (activeCause(gate, cause) && !causes.some(c => c.id === cause.id)) causes.push(cause);
      }
      raise(db, space, task, 'blocked', causes.every(c => c.reason === 'gone')
        ? 'A prerequisite was archived or abandoned' : 'A prerequisite is blocked or no longer verified', causes);
    }
  }
  if (exists(db)) retire(db, space, after);
}

function activeCause(gate: Gate, cause: Cause) {
  const { id, reason } = cause;
  if (gate.inside.has(id)) return false;
  // Older signals recorded an abandoned prerequisite as blocked.
  return reason === 'regressed' ? gate.pending.has(id) : gate.gone.has(id) || (reason === 'blocked' && gate.blocked.has(id));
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
      : eligible(gate.stage) && gate.ready && !gate.quiet);
    if (!active) resolve(db, space, task);
  }
}

// Editing the plan is not a completion signal. Retire invalid prompts without
// creating new ones, including when the last edge is removed.
export function reconcileEdits(db: DatabaseSync, affected: string | null, read: (space: string) => Map<string, Gate>) {
  if (!exists(db)) return;
  db.exec(`UPDATE graph_attention SET resolved=1 WHERE resolved=0 AND NOT EXISTS
    (SELECT 1 FROM placements WHERE spaceId=space AND itemId=task AND removed=0)`);
  if (supportsIncidents(db) && db.prepare("SELECT 1 FROM sqlite_schema WHERE name='npm_links'").get())
    db.exec(`UPDATE graph_attention SET resolved=1 WHERE resolved=0
    AND source LIKE 'npm:%' AND NOT EXISTS (
      SELECT 1 FROM npm_links n WHERE n.taskId=task AND n.removed=0 AND n.kind='delivery'
        AND source='npm:' || n.name || '@' || n.version)`);
  for (const row of db.prepare(`SELECT DISTINCT space FROM graph_attention
    WHERE causes IS NOT NULL AND resolved=0 AND (? IS NULL OR space=?)`).all(affected, affected)) {
    const space = String(row.space);
    retire(db, space, read(space));
  }
}

// Keep one independent receipt per required release and placement. Migrate
// only on the first incident, preserving every existing receipt ID and ack.
function ensureIncidents(db: DatabaseSync) {
  ensureAttention(db);
  db.exec(`ALTER TABLE graph_attention ADD COLUMN source TEXT;
    DROP INDEX graph_attention_current;
    CREATE UNIQUE INDEX graph_attention_current ON graph_attention(space,task) WHERE resolved=0 AND source IS NULL;
    CREATE UNIQUE INDEX graph_attention_incident ON graph_attention(space,task,source) WHERE resolved=0 AND source IS NOT NULL`);
}

// Replay the last fresh evidence on a host tick as well as new fetches, so a
// restart between caching and raising an incident cannot lose the signal.
export function reconcileNpmIncidents(db: DatabaseSync, now: number) {
  if (!db.isTransaction) throw Error('Expected an npm attention transaction');
  const removed = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='removed_spaces'").get();
  let initialized = supportsIncidents(db);
  // Avoid reading each package's metadata on idle ticks. Only a changed
  // version or an outstanding receipt can need a transition.
  const links = db.prepare(`SELECT n.name,n.version,n.taskId,p.spaceId FROM npm_links n
    JOIN placements p ON p.itemId=n.taskId AND p.removed=0
    JOIN npm_versions v ON v.name=n.name AND v.version=n.version
    WHERE n.kind='delivery' AND n.removed=0
    ${removed ? 'AND NOT EXISTS (SELECT 1 FROM removed_spaces WHERE id=p.spaceId)' : ''}
    AND (v.present=0 OR v.integrity IS NOT v.original ${initialized ? `OR EXISTS (
      SELECT 1 FROM graph_attention a WHERE a.space=p.spaceId AND a.task=n.taskId
        AND a.source='npm:' || n.name || '@' || n.version AND a.resolved=0)` : ''})`).all();
  const statuses = new Map<string,string>();
  for (const row of links) {
    const { name, version, taskId, spaceId } = row as Record<string,string>;
    const source = 'npm:' + name + '@' + version;
    const status = statuses.get(source) ?? readNpmObservation(db, name, version, now, 'delivery').status;
    statuses.set(source, status);
    if (status !== 'published' && status !== 'withdrawn' && status !== 'changed') continue;
    if (!initialized) {
      if (status === 'published') continue;
      ensureIncidents(db);
      initialized = true;
    }
    const current = db.prepare(`SELECT id,text FROM graph_attention
      WHERE space=? AND task=? AND source=? AND resolved=0`).get(spaceId, taskId, source);
    const text = status === 'published' ? null :
      'npm ' + name + '@' + version + (status === 'withdrawn' ? ' withdrawn' : ' integrity changed');
    if (current?.text === text) continue;
    if (current) db.prepare('UPDATE graph_attention SET resolved=1 WHERE id=?').run(current.id);
    if (text) db.prepare(`INSERT INTO graph_attention(space,task,source,kind,text,at)
      VALUES (?,?,?,'blocked',?,?)`).run(spaceId, taskId, source, text, now);
  }
}


// Each actionable link has its own acknowledgement. A quiet tick or a
// restart must never turn an acknowledged action back into a new prompt.
export function deliveryAttention(db: DatabaseSync, view: SpaceView) {
  const space = view.space.id;
  const active = new Map<string, {task: string; text: string}>();
  const uncertain = new Set<string>();
  for (const entry of view.entries) {
    if (!entry.deliverySteps?.length) continue;
    if (!['Working','Planned','Waiting'].includes(entry.completion?.stage ?? 'Planned')) continue;
    for (const step of entry.deliverySteps) {
      if (!step.fulfilment || step.fulfilment === 'automatic') continue;
      const source = 'order:' + targetKey(step.source);
      if (step.state === 'unknown') uncertain.add(source);
      if (step.state === 'ready') active.set(source, {task:entry.item.id, text:step.nextAction});
    }
  }
  if (!supportsIncidents(db)) {
    if (!active.size) return;
    ensureIncidents(db);
  }
  for (const row of db.prepare(`SELECT id,source,text,seen FROM graph_attention
      WHERE space=? AND resolved=0 AND source LIKE 'order:%'`).all(space)) {
    const key = String(row.source);
    // Suppress an obsolete prompt while evidence is stale. Keep a seen
    // receipt so the same action cannot reappear just because data refreshed.
    if (uncertain.has(key) && row.seen) continue;
    if (active.get(key)?.text === row.text) active.delete(key);
    else db.prepare('UPDATE graph_attention SET resolved=1 WHERE id=?').run(row.id);
  }
  for (const [source, {task,text}] of active)
    db.prepare(`INSERT INTO graph_attention(space,task,source,kind,text,at)
      VALUES (?,?,?,'ready',?,?)`).run(space, task, source, text, Date.now());
}

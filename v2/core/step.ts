import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ApprovalRequest, Run, StepRequest } from '../procedures/types.js';
import type { Followed } from '../follow/store.js';
import { readNpmObservation } from '../follow/npm-observer.js';
import { prSnapshot } from '../follow/merge.js';
import { evaluateReview } from '../follow/review-gate.js';
import type { PrLink } from './pr-requirements.js';
import type { SpaceView } from './planning.js';
import type { Report } from './progress.js';

export type StepRule = {
  when?: string;
  decider?: 'agent' | 'operator' | 'ledger';
  signal?: 'pr-approved' | 'pr-merged' | 'npm-published';
  approvalRequired?: boolean;
};
type Choice = StepRequest['decision'];
type Actor = 'agent' | 'operator';
export type ApprovalManifest = Pick<ApprovalRequest, 'summary' | 'targets'> & {
  id: string;
  runId: string;
  machine?: string;
};
export type StepState = {
  request?: ApprovalManifest;
  status: 'pending' | 'waiting' | 'ready' | 'skipped';
  reason: string;
  revision: number;
  decision?: 'apply' | 'skip';
  approval?: 'approved' | 'declined';
  actor?: string;
  available?: Choice[];
};
type Entry = SpaceView['entries'][number];
type Answer = { revision: number; decision: Choice | 'request'; request?: ApprovalManifest; reason: string; actor: Actor | 'Ledger'; scope: string };
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
function check(ok: unknown, message = 'Invalid workflow decision'): asserts ok {
  if (!ok) throw Error(message);
}
function line(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    v.trim().length > 0 &&
    v.length <= 240 &&
    !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff]/u.test(v)
  );
}
export function validateStep(value: unknown): StepRule | null {
  if (value === null) return null;
  const r = value as StepRule;
  const error = 'Invalid step rule';
  check(
    r &&
      typeof r === 'object' &&
      !Array.isArray(r) &&
      Object.keys(r).every((k) => ['when', 'decider', 'signal', 'approvalRequired'].includes(k)),
    error,
  );
  check(r.approvalRequired === undefined || typeof r.approvalRequired === 'boolean', error);
  const result: StepRule = r.approvalRequired ? { approvalRequired: true } : {};
  check(r.when === undefined || line(r.when), error);
  if (r.when !== undefined || r.decider !== undefined) {
    const when =
      r.when ??
      (r.decider === 'ledger' &&
        r.signal &&
        {
          'pr-approved': 'PR approved',
          'pr-merged': 'PR merged',
          'npm-published': 'npm published',
        }[r.signal]);
    check(line(when) && ['agent', 'operator', 'ledger'].includes(r.decider ?? ''), error);
    result.when = when.trim();
    result.decider = r.decider;
  } else check(r.approvalRequired, error);
  if (r.decider === 'ledger') {
    check(['pr-approved', 'pr-merged', 'npm-published'].includes(r.signal ?? ''), error);
    result.signal = r.signal;
  } else check(r.signal === undefined, error);
  return result;
}

function installed(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workflow_run_tasks'").get();
}
// Register membership in the same transaction as the tree, including its
// unconditional descendants. Never look up decisions by reusable template key.
export function registerRun(db: DatabaseSync, operator: string, run: Run) {
  db.exec(`CREATE TABLE IF NOT EXISTS workflow_run_tasks(
    task TEXT PRIMARY KEY, run TEXT NOT NULL, space TEXT NOT NULL, operator TEXT NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS workflow_run_space ON workflow_run_tasks(space,task);
    CREATE TABLE IF NOT EXISTS workflow_decisions(
      task TEXT NOT NULL, revision INTEGER NOT NULL, decision TEXT NOT NULL, reason TEXT NOT NULL,
      actor TEXT NOT NULL, scope TEXT NOT NULL, digest TEXT UNIQUE NOT NULL, intent TEXT NOT NULL,
      result TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(task,revision)) STRICT;`);
  const add = db.prepare('INSERT INTO workflow_run_tasks VALUES(?,?,?,?)');
  for (const key of Object.keys(run.keys)) add.run(key, run.id, run.spaceId, operator);
}
export function assertStepEditable(db: DatabaseSync, id: string) {
  if (installed(db))
    check(
      !db.prepare('SELECT 1 FROM workflow_run_tasks WHERE task=?').get(id),
      'Edit the workflow source instead of a run',
    );
}

// Read the recorded rule and latest answer only. A signal can be met at any
// time, so an unapproved step with one counts as waiting for the operator.
export function awaitsOperator(db: DatabaseSync, task: string): boolean {
  const row = db.prepare(`SELECT json_extract(result,'$.step') AS step,
    (SELECT decision FROM workflow_decisions WHERE task=events.item ORDER BY revision DESC LIMIT 1) AS decision
    FROM events WHERE item=? AND space IS NULL AND rowId IS NULL AND dependsOn IS NULL
      AND json_extract(request,'$.action')='set-step' ORDER BY revision DESC LIMIT 1`).get(task);
  if (!row?.step || row.decision === 'approve' || row.decision === 'skip') return false;
  const rule = JSON.parse(String(row.step)) as StepRule;
  if (rule.when && rule.decider === 'operator' && row.decision !== 'apply') return true;
  return !!rule.approvalRequired && (!rule.when || !!rule.signal || row.decision !== null);
}

// A cheap first filter for the inbox. The projection decides for certain.
export function operatorSteps(db: DatabaseSync, spaces: string[]) {
  if (!installed(db)) return [];
  const rows = db.prepare(`SELECT space, task FROM workflow_run_tasks JOIN placements p
    ON p.spaceId=space AND p.itemId=task AND p.removed=0 WHERE space IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(spaces)).filter(row => awaitsOperator(db, String(row.task)));
  return spaces.map(space => ({ space, tasks: rows.filter(r => r.space === space).map(r => String(r.task)) }))
    .filter(s => s.tasks.length);
}

// An approval is asked for by its request. A decision is asked for once the
// earlier work clears.
export function stepAskedAt(db: DatabaseSync, task: string): number | undefined {
  const request = db.prepare("SELECT at FROM workflow_decisions WHERE task=? AND decision='request' ORDER BY revision DESC LIMIT 1").get(task);
  if (request) return Number(request.at);
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='graph_attention'").get()) return;
  const at = db.prepare('SELECT max(at) AS at FROM graph_attention WHERE task=?').get(task)?.at;
  return at === null || at === undefined ? undefined : Number(at);
}

type Signal = { decision?: 'apply' | 'skip'; reason: string; identity?: unknown };
function evidence(db: DatabaseSync, entry: Entry, links: PrLink[], records: Followed[]): Signal {
  const signal = entry.item.step?.signal;
  const pending = { reason: 'Waiting for current evidence from one linked target' };
  if (signal === 'npm-published') {
    const active = entry.npmLinks?.filter((l) => !l.removed) ?? [];
    if (active.length !== 1 || active[0].status !== 'published') return pending;
    const l = active[0];
    // Delivery retains a historical publication through outages. Deciding
    // whether to begin a new step requires a current observation.
    if (readNpmObservation(db, l.name, l.version, Date.now()).status !== 'published') return pending;
    return {
      decision: 'apply',
      reason: l.name + '@' + l.version + ' published',
      identity: [l.name, l.version, l.integrity, l.revision],
    };
  }
  // A reviewer signal consumes the tracking card's evidence. It is not a
  // delivery requirement and can never follow another head by accident.
  const binding = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='run_summary'").get()
    ? db.prepare(`SELECT s.repoId,s.num,s.head,s.tracking,s.superseded FROM workflow_run_tasks t
      JOIN run_summary s ON s.run=t.run WHERE t.task=? AND s.repoId IS NOT NULL`).get(entry.item.id)
    : undefined;
  let active = links.filter((l) => l.taskId === entry.item.id && !l.removed);
  if (binding) {
    if (binding.superseded || active.some(l => l.pr.repoId !== binding.repoId || l.pr.number !== binding.num))
      return pending;
    // A run launched before registration can use one later, unambiguous
    // link in this space. Never substitute another card for a pinned one.
    active = links.filter(l => !l.removed && (!binding.tracking || l.taskId === binding.tracking)
      && l.pr.repoId === binding.repoId && l.pr.number === binding.num);
  }
  if (active.length !== 1) return pending;
  const { pr, base, revision } = active[0];
  const matching = records.filter((r) => r.repoId === pr.repoId && r.number === pr.number);
  if (matching.length !== 1) return pending;
  const record = matching[0];
  const snap = prSnapshot(record);
  if (!snap.fresh || !snap.base || (binding && binding.head!==snap.head) || (base && base !== snap.base)) return pending;
  const identity = [pr.repoId, pr.number, snap.base, snap.head, revision];
  if (binding && !binding.tracking) identity.push(active[0].taskId);
  const label = pr.repo + '#' + pr.number;
  if (signal === 'pr-merged' && snap.state === 'merged')
    return { decision: 'apply', reason: label + ' merged', identity };
  if (signal === 'pr-approved') {
    const review = evaluateReview(record, { ...pr, base: snap.base, condition: 'approval', baseline: 0 });
    if (review.outcome === 'satisfied') return { decision: 'apply', reason: label + ' approved', identity };
    if (review.outcome === 'unknown') return pending;
  }
  // An open PR can still satisfy the condition. Never infer a skip from
  // an absence of reviews, an unfinished check or a missing observation.
  if (snap.state === 'closed')
    return { decision: 'skip', reason: label + ' closed without meeting the condition', identity };
  return { reason: label + ' · waiting for ' + (signal === 'pr-approved' ? 'approval' : 'merge'), identity };
}

const scopes = new WeakMap<Entry, string>();
const signals = new WeakMap<Entry, Signal>();
const newSkips = new WeakSet<Entry>();
function stateFor(e: Entry, answers: Answer[], signal?: Signal): StepState {
  const rule = e.item.step!;
  if (signal) signals.set(e, signal);
  const scope = hash([
    e.item.id,
    e.item.revision,
    e.rows?.map((r) => [r.rowId, r.title, r.link, r.childId]),
    signal?.identity,
  ]);
  scopes.set(e, scope);
  const revision = answers.at(-1)?.revision ?? 0;
  const last = answers.at(-1);
  // A skip is final for this run. Approval, in contrast, must still match
  // both the reviewed work and current positive evidence.
  const latest =
    last?.decision === 'skip' || (last?.scope === scope && (!signal || signal.decision === 'apply'))
      ? last
      : undefined;
  if (last?.decision === 'decline' && signal && signal.decision !== 'apply') {
    return {
      revision,
      actor: last.actor,
      status: 'waiting',
      approval: 'declined',
      reason: 'Approval declined · ' + last.reason + ' · ' + signal.reason,
      available: ['skip'],
    };
  }
  const actor = latest?.actor ?? (signal?.decision ? 'Ledger' : undefined);
  const common = { revision, actor, ...(latest?.request && { request: latest.request }) };
  if (signal?.decision === 'skip' && latest?.decision !== 'skip') newSkips.add(e);
  if (latest?.decision === 'skip' || signal?.decision === 'skip')
    return {
      ...common,
      status: 'skipped',
      decision: 'skip',
      reason: latest?.decision === 'skip' ? latest.reason : signal!.reason,
      available: [],
    };
  if (rule.when && !latest && signal?.decision !== 'apply')
    return {
      ...common,
      status: 'pending',
      reason: signal?.reason ?? 'Awaiting ' + rule.decider + ' decision · ' + rule.when,
      available: rule.decider === 'operator' ? ['apply', 'skip'] : ['skip'],
    };
  const decision = rule.when ? ('apply' as const) : undefined;
  if (rule.approvalRequired && latest?.decision !== 'approve') {
    const declined = latest?.decision === 'decline';
    return {
      ...common,
      status: 'waiting',
      decision,
      approval: declined ? 'declined' : undefined,
      reason: declined
        ? 'Approval declined · ' + latest.reason
        : 'Awaiting operator approval' + (latest || signal ? ' · ' + (latest?.reason ?? signal?.reason) : ''),
      available: declined ? ['approve', 'skip'] : ['approve', 'decline', 'skip'],
    };
  }
  return {
    ...common,
    status: 'ready',
    decision,
    approval: rule.approvalRequired ? 'approved' : undefined,
    reason: latest?.reason ?? signal?.reason ?? 'Applicable',
    available: [],
  };
}

export function projectSteps(db: DatabaseSync, view: SpaceView, links: PrLink[] = [], records: Followed[] = []) {
  if (!installed(db)) return;
  const external = new Set<string>();
  const members = new Map<string, Answer[]>();
  const rows = db
    .prepare(
      `SELECT m.task,m.space,d.revision,d.decision,d.reason,d.actor,d.scope,
      json_extract(d.result,'$.request') AS manifest FROM workflow_run_tasks m
    JOIN placements p ON p.itemId=m.task AND p.removed=0
    LEFT JOIN workflow_decisions d ON d.task=m.task AND m.space=p.spaceId
      AND d.revision=(SELECT max(revision) FROM workflow_decisions WHERE task=m.task)
    WHERE p.spaceId=? ORDER BY m.task`,
    )
    .all(view.space.id);
  for (const row of rows) {
    const key = String(row.task),
      answers = members.get(key) ?? [];
    if (row.space !== view.space.id) external.add(key);
    if (row.revision !== null) {
      const answer = row as unknown as Answer;
      if (row.manifest) answer.request = JSON.parse(String(row.manifest));
      answers.push(answer);
    }
    members.set(key, answers);
  }
  const entries = new Map(view.entries.map((e) => [e.item.id, e]));
  const resolved = new Set<string>();
  function visit(e: Entry) {
    if (resolved.has(e.item.id)) return;
    resolved.add(e.item.id);
    const answers = members.get(e.item.id);
    if (!answers) return;
    e.workflowRun = true;
    if (external.has(e.item.id)) {
      e.stepState = {
        revision: 0,
        status: 'waiting',
        available: [],
        reason: 'Open the original workflow space to check this step',
      };
      return;
    }
    const parent = e.item.parentId && entries.get(e.item.parentId);
    if (parent) {
      visit(parent);
      if (parent.stepState && parent.stepState.status !== 'ready') {
        const skipped = parent.stepState.status === 'skipped';
        e.stepState = {
          revision: answers.at(-1)?.revision ?? 0,
          status: skipped ? 'skipped' : 'waiting',
          available: [],
          reason: (skipped ? 'Parent skipped · ' : 'Waiting for parent · ') + parent.item.title,
        };
        return;
      }
    }
    if (e.item.step)
      e.stepState = stateFor(e, answers, e.item.step.signal ? evidence(db, e, links, records) : undefined);
  }
  for (const e of view.entries) visit(e);
}

function prerequisites(view: SpaceView, e: Entry) {
  const ids = e.dependencyIds ?? [];
  check(
    !e.missingDependency &&
      ids.every((id) => {
        const stage = view.entries.find((x) => x.item.id === id)?.completion?.stage;
        return stage === 'Verified' || stage === 'Skipped';
      }),
    'Finish prerequisites first',
  );
}
export function assertStepReport(db: DatabaseSync, input: Report, load: () => SpaceView) {
  if (!installed(db)) return;
  const member = db.prepare('SELECT space FROM workflow_run_tasks WHERE task=?').get(input.itemId);
  if (!member) return;
  check(member.space === input.spaceId, 'Report in the original workflow space');
  const view = load();
  const e = view.entries.find((x) => x.item.id === input.itemId);
  check(e, 'Unknown workflow task');
  check(e.stepState?.status !== 'skipped', 'Step already skipped');
  if (['Working', 'Review', 'Verified'].includes(input.stage)) {
    prerequisites(view, e);
    check(!e.stepState || e.stepState.status === 'ready', 'Step decision or approval required');
    if (input.stage === 'Verified')
      for (const row of e.rows ?? [])
        if (row.promoted) {
          const child = view.entries.find((x) => x.item.id === row.childId);
          check(
            child?.completion?.stage === 'Verified' || child?.completion?.stage === 'Skipped',
            'Finish workflow children first',
          );
        }
  }
}

export function decideStep(db: DatabaseSync, view: SpaceView, operator: string, raw: unknown, channel: Actor) {
  const r = raw as StepRequest | ApprovalRequest;
  check(r && typeof r === 'object' && !Array.isArray(r));
  const allowed = ['action', 'taskId', 'revision', 'confirm'];
  if (r.action === 'request-approval') {
    allowed.push('summary', 'targets');
    const literal = (v: unknown) => line(v) && v === v.trim() && !/[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u.test(v);
    check(
      channel === 'agent' && literal(r.summary) && Array.isArray(r.targets) &&
      r.targets.length > 0 && r.targets.length <= 50 && r.targets.every(literal) &&
      new Set(r.targets).size === r.targets.length && Buffer.byteLength(JSON.stringify(r)) <= 16 * 1024,
      'Invalid approval request',
    );
  } else {
    allowed.push('decision', 'reason', 'requestId');
    check(r.action === 'decide' && ['apply', 'skip', 'approve', 'decline'].includes(r.decision) && line(r.reason));
    check(r.requestId === undefined || (typeof r.requestId === 'string' && /^[a-f0-9]{64}$/.test(r.requestId)));
  }
  check(Object.keys(r).every(k => allowed.includes(k)) &&
    typeof r.taskId === 'string' && Number.isSafeInteger(r.revision) && r.revision >= 0);
  check(r.confirm === undefined || (typeof r.confirm === 'string' && /^[a-f0-9]{64}$/.test(r.confirm)));
  const e = view.entries.find((x) => x.item.id === r.taskId);
  check(e?.stepState && e.item.step && installed(db), 'Expected a conditional workflow step');
  const member = db
    .prepare('SELECT run FROM workflow_run_tasks WHERE operator=? AND task=? AND space=?')
    .get(operator, r.taskId, view.space.id);
  check(member, 'Unknown workflow task');
  const identity = [operator, view.space.id, member.run, channel, r.taskId, r.revision];
  const intent = r.action === 'request-approval'
    ? hash([...identity, r.action, r.summary, r.targets])
    : hash([...identity, r.decision, r.reason, ...(r.requestId ? [r.requestId] : [])]);
  if (r.confirm) {
    const receipt = db.prepare('SELECT intent,result FROM workflow_decisions WHERE digest=?').get(r.confirm);
    if (receipt) {
      check(receipt.intent === intent, 'Workflow changed. Preview again.');
      const result = JSON.parse(String(receipt.result)) as StepState;
      // Never replay a superseded approval as current permission.
      if (result.request)
        check(e.stepState.request?.id === result.request.id && e.stepState.revision === result.revision,
          'Approval request changed. Reconcile this step.');
      return { stepState: result };
    }
  }
  const state = e.stepState;
  check(r.revision === state.revision, 'Workflow changed. Preview again.');
  prerequisites(view, e);
  check(
    !['Verified', 'Archived', 'Abandoned'].includes(e.updates?.[0]?.stage ?? ''),
    'Workflow step already finished',
  );
  const scope = scopes.get(e);
  check(scope, 'Decision unavailable');
  const digest = hash([intent, scope, state, e.dependencyIds, e.updates?.[0]?.revision]);
  let request = state.request;
  if (r.action === 'request-approval') {
    check(e.item.step.approvalRequired && state.approval !== 'declined' &&
      (state.available?.includes('approve') || state.approval === 'approved'), 'Step is not awaiting approval');
    check(!request || request.summary !== r.summary || hash(request.targets) !== hash(r.targets),
      'Approval request already current');
    // Load the target from the immutable run rather than accepting a machine from the agent.
    const run = db.prepare(`SELECT json_extract(body,'$.inputs.machine') AS machine
      FROM repeatable_records WHERE operator=? AND kind='run' AND id=?`).get(operator, member.run);
    check(run, 'Unknown workflow task');
    request = {
      id: hash(['approval', digest]), runId: String(member.run),
      ...(typeof run.machine === 'string' && { machine: run.machine }),
      summary: r.summary, targets: r.targets,
    };
    if (!r.confirm) return { digest, request, notice: 'Request operator review only. Wait for approval before work.' };
  } else {
    check(r.requestId === request?.id, 'Approval request changed. Reconcile this step.');
    if (channel === 'agent')
      check(
        e.item.step.decider === 'agent' && state.status === 'pending' && ['skip', 'apply'].includes(r.decision),
        'Operator decision required',
      );
    else check(channel === 'operator' && state.available?.includes(r.decision), 'Decision unavailable');
    const notice = e.item.title + ' · ' + r.decision + ' · ' + r.reason.trim() +
      '. Records a planning decision only. No actions are executed.';
    if (!r.confirm) return { digest, notice };
  }
  check(r.confirm === digest, 'Workflow changed. Preview again.');
  const answer: Answer = {
    revision: r.revision + 1,
    decision: r.action === 'request-approval' ? 'request' : r.decision,
    reason: r.action === 'request-approval' ? r.summary : r.reason.trim(),
    ...(request && { request }),
    actor: channel,
    scope,
  };
  const stepState = JSON.parse(JSON.stringify(stateFor(e, [answer], signals.get(e)))) as StepState;
  db.prepare('INSERT INTO workflow_decisions VALUES(?,?,?,?,?,?,?,?,?,?)').run(
    r.taskId,
    answer.revision,
    answer.decision,
    answer.reason,
    channel,
    scope,
    digest,
    intent,
    JSON.stringify(stepState),
    Date.now(),
  );
  return { stepState };
}

// Only the host tick records a conclusive negative observation. Reads are
// side-effect free, and positive evidence must stay current until work is done.
export function hasNewSkip(e: Entry) {
  return newSkips.has(e) && e.completion?.stage === 'Skipped';
}
export function settleSkips(db: DatabaseSync, view: SpaceView) {
  for (const e of view.entries) {
    if (!hasNewSkip(e)) continue;
    const state = e.stepState!;
    const scope = scopes.get(e)!;
    const revision = state.revision + 1;
    const digest = hash([e.item.id, scope, revision, 'Ledger', state.reason]);
    db.prepare('INSERT INTO workflow_decisions VALUES(?,?,?,?,?,?,?,?,?,?)').run(
      e.item.id,
      revision,
      'skip',
      state.reason,
      'Ledger',
      scope,
      digest,
      digest,
      JSON.stringify({ ...state, revision }),
      Date.now(),
    );
  }
}

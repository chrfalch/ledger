import type { SpaceView } from './planning.js';
import type { Update } from './progress.js';

type Entry = SpaceView['entries'][number];
type Stage = Update['stage'];
export type Completion = {
  stage: Stage | 'Planned' | 'Skipped';
  eligible: boolean;
  automatic: boolean;
  needsLocalWork: boolean;
  reasons: string[];
  proof?: string;
};
export type CompletionContext = {
  resolve?: ReturnType<typeof import('./delivery-steps.js').deliveryResolver>;
  reports: Map<string, {revision: number; stage: string; proof?: string}>;
  protectedTask: (id: string) => boolean;
  proofs: Map<string, string>;
};

// What counts as finished, for a run, its steps and every request about them.
const over: readonly string[] = ['Skipped', 'Verified', 'Archived', 'Abandoned'];
export const isFinished = (stage?: string) => stage !== undefined && over.includes(stage);
export function effectiveStage(entry: Entry): Completion['stage'] {
  return entry.stepState?.status === 'skipped' ? 'Skipped' : entry.completion?.stage ?? entry.foldedState?.stage ?? entry.updates?.[0]?.stage ?? 'Planned';
}
// A step asks nothing once its whole run is finished, whatever its own state.
export function inFinishedRun(entry: Entry, byId: ReadonlyMap<string, Entry>): boolean {
  if (!entry.workflowRun) return false;
  let top = entry;
  const seen = new Set([entry]);
  for (let at = byId.get(entry.item.parentId ?? ''); at?.workflowRun && !seen.has(at); at = byId.get(at.item.parentId ?? '')) seen.add(top = at);
  return top !== entry && isFinished(effectiveStage(top));
}

// A skipped task still sits in its original position in the dependency
// chain. Never let a skip bypass an unresolved upstream prerequisite.
export function gatedStep(entry: Entry, unmet: number): (Completion & { stage: 'Skipped' | 'Waiting' }) | undefined {
  const state = entry.stepState;
  if (!state || state.status === 'ready') return;
  const reasons = [state.reason];
  if (unmet) reasons.push(unmet === 1 ? '1 unmet prerequisite' : unmet + ' unmet prerequisites');
  return {
    stage: state.status === 'skipped' && !unmet ? 'Skipped' : 'Waiting',
    automatic: false, eligible: false, needsLocalWork: false, reasons,
  };
}

// A completed prerequisite enables work. It cannot stand in for doing it.
// An explicit human or agent decision always wins over derived evidence.
export function completion(entry: Entry, context: CompletionContext, automatic: boolean,
  report: Stage | undefined, projected: Stage | 'Skipped' | undefined, children: number,
  unfinished: number, unmet: number): Completion {
  const { item, delivery } = entry;
  const reasons: string[] = [];
  const result = (stage: Completion['stage'], eligible = false, needsLocalWork = false): Completion =>
    ({ stage, eligible, automatic, needsLocalWork, reasons });
  const gate = gatedStep(entry, unmet);
  if (gate) return { ...gate, automatic };
  if (report && report !== 'Working' && report !== 'Waiting') return result(report);

  const checks = entry.rows?.filter(row => !row.promoted) ?? [];
  const remaining = checks.filter(row => !row.completed).length;
  const prs = delivery?.requirements ?? [];
  const releases = entry.npmLinks?.filter(link => !link.removed && link.kind === 'delivery') ?? [];
  const external = !!(prs.length || releases.length);
  const handedOff = delivery?.localWorkComplete === true;
  const hasWork = external || children > 0 || checks.length > 0;
  const local = !handedOff && (external || !!delivery || item.containerOnly === false ||
    (item.containerOnly !== true && (!!item.requirements?.length || (!!children && !!report))));
  if (unfinished) reasons.push(unfinished === 1 ? '1 unfinished subtask' : unfinished + ' unfinished subtasks');
  if (remaining) reasons.push(remaining === 1 ? '1 unchecked item' : remaining + ' unchecked items');
  if (unmet) reasons.push(unmet === 1 ? '1 unmet prerequisite' : unmet + ' unmet prerequisites');
  if (!hasWork && !automatic) {
    if (delivery && local) reasons.push('Local work is not marked complete');
    return result(projected ?? 'Planned', false, !!delivery && local);
  }

  const proof = context.proofs.get(item.id);
  const previous = automatic && context.reports.get(item.id);
  const confirmed = previous && previous.stage === 'Verified' && !!proof && previous.proof === proof;
  let blocked = false;
  for (const pr of prs) {
    if (pr.outcome === 'satisfied' || (confirmed && pr.outcome === 'unknown')) continue;
    reasons.push(pr.repo + '#' + pr.number + ' · ' + pr.reason);
    if (pr.outcome === 'blocked') blocked = true;
  }
  for (const release of releases) {
    if (release.status === 'published' || (confirmed && ['stale','unavailable'].includes(release.status))) continue;
    reasons.push(release.name + '@' + release.version + ' · ' + release.status);
    if (release.status === 'withdrawn' || release.status === 'changed') blocked = true;
  }
  for (const step of entry.deliverySteps ?? []) {
    if (!step.reasons.length) continue;
    // The direct gate above already checks the source observation. Only
    // the additional prerequisites can delay it here.
    if (confirmed && step.state === 'unknown') continue;
    reasons.push(step.nextAction);
    if (step.state === 'blocked') blocked = true;
  }
  if (local) reasons.push('Local work is not marked complete');
  if (context.protectedTask(item.id)) reasons.push('Coordinator verification required');
  if (!hasWork) reasons.push('No remaining completion evidence');
  const eligible = reasons.length === 0;
  let stage = projected;
  if (blocked) stage = 'Blocked';
  else if (eligible) stage = 'Verified';
  else if (stage === 'Verified' || (!stage && (automatic || handedOff))) stage = 'Waiting';
  return { ...result(stage ?? 'Planned', eligible, local), ...(proof && {proof}) };
}

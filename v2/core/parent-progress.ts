import { completion, gatedStep, type CompletionContext } from './completion.js';
import type { SpaceView } from './planning.js';
import type { Update } from './progress.js';

type Entry = SpaceView['entries'][number];
type Stage = Update['stage'];
type Path = { stage?: Stage | 'Skipped'; incomplete?: boolean; ready?: boolean };

function decision(report?: Stage) {
  return report === 'Archived' || report === 'Abandoned' || report === 'Blocked' || report === 'Review' || report === 'Deferred' || report === 'Verified';
}

// A report belongs to the planning journal. External observations are a
// reversible projection, never a new report or a reason to release dependents.
function ownPath(entry: Entry, report?: Stage): Path {
  const delivery = entry.delivery;
  const releases = entry.npmLinks?.filter(link => link.kind === 'delivery') ?? [];
  if (!delivery || !(delivery.requirements.length || releases.length) || decision(report)) return { stage: report };
  if (releases.some(link => link.status === 'withdrawn' || link.status === 'changed')) return { stage: 'Blocked' };
  if (delivery.requirements.some(r => r.outcome === 'blocked')) return { stage: 'Blocked' };
  if (!delivery.localWorkComplete) return { stage: report };
  return { stage: 'Waiting', ready: releases.every(link => link.status === 'published') && delivery.requirements.every(r => r.outcome === 'satisfied') };
}

function derives(entry: Entry, report?: Stage) {
  if (entry.item.containerOnly === true) return !decision(report);
  return entry.item.containerOnly === undefined && !report &&
    !entry.rows?.some(row => !row.promoted) && !entry.item.requirements?.length;
}

export function usesChildProgress(entry: Entry): boolean {
  return !!entry.childrenProgress && derives(entry, entry.completion?.automatic ? undefined : entry.updates?.[0]?.stage);
}

export function displayStage(entry: Entry) {
  if (entry.completion) return entry.completion.stage === 'Planned' ? undefined : entry.completion.stage;
  if (entry.foldedState) return entry.foldedState.stage === 'Planned' ? undefined : entry.foldedState.stage;
  return usesChildProgress(entry) ? entry.childrenProgress?.inherited : ownPath(entry, entry.updates?.[0]?.stage).stage;
}

export function readyForVerification(entry: Entry): boolean {
  if (entry.completion) return false;
  if (entry.foldedState) return !!entry.foldedState.ready;
  return usesChildProgress(entry) ? !!entry.childrenProgress?.ready : !!ownPath(entry, entry.updates?.[0]?.stage).ready;
}

function unresolved(path: Path) {
  return path.incomplete || (path.stage !== 'Verified' && path.stage !== 'Skipped');
}

function aggregate(paths: Path[]): Stage | undefined {
  if (paths.some(path => path.stage === 'Blocked')) return 'Blocked';
  if (paths.some(path => path.stage === 'Working')) return 'Working';
  if (paths.some(path => path.stage === 'Review')) return 'Review';
  if (paths.some(path => !path.stage || path.incomplete)) return undefined;
  const pending = paths.filter(unresolved);
  if (!pending.length) return 'Verified';
  if (pending.every(path => path.stage === 'Waiting')) return 'Waiting';
  if (pending.every(path => path.stage === 'Deferred')) return 'Deferred';
}

// Resolve the complete space before filtering or folding. Never turn visual
// progress into a report, a completed checklist row or a dependency release.
export function parentProgress(entries: Entry[], reports: Map<string, Update[]>, visible: Set<string>,
  dependencies: ReadonlyMap<string, string> = new Map(), context?: CompletionContext, journal = false) {
  const byId = new Map(entries.map(entry => [entry.item.id, entry]));
  const resolved = new Map<string, Path>();
  const unknown: Path = { incomplete: true };

  // A planned task is still planned. Only its contribution to an ancestor's
  // wait can follow prerequisite paths. Never infer verification this way.
  function prerequisites(entry: Entry): Path[] {
    const json = dependencies.get(entry.item.id);
    const ids = json ? (JSON.parse(json) as [string | null, number, number][])
      .filter(([, , removed]) => !removed).map(([id]) => id) : entry.dependencyIds ?? [];
    return ids.map(id => id ? visit(byId.get(id)) : unknown);
  }
  function planned(entry: Entry): Path {
    const paths = prerequisites(entry);
    if (paths.some(path => path.incomplete)) return unknown;
    const stage = aggregate(paths);
    return stage === 'Waiting' || stage === 'Blocked' ? { stage } : {};
  }

  function visit(entry?: Entry): Path {
    if (!entry) return unknown;
    const id = entry.item.id;
    const cached = resolved.get(id);
    if (cached) return cached;
    resolved.set(id, unknown); // Do not claim a wait through a cyclic path.
    const latest = reports.get(id)?.[0];
    const automatic = !!context && !!latest && context.reports.get(id)?.revision === latest.revision;
    const report = automatic ? undefined : latest?.stage;
    let unfinished = 0;
    const own = ownPath(entry, report);
    const children = entry.rows?.filter(row => row.promoted);
    let result: Path;
    if (children?.length) {
      const paths = children.map(row => {
        const child = row.childId && byId.get(row.childId);
        return child && child.item.parentId === id ? visit(child) : unknown;
      });
      const total = paths.length;
      const verified = paths.filter(path => path.stage === 'Verified').length;
      const skipped = paths.filter(path => path.stage === 'Skipped').length;
      unfinished = total - verified - skipped;
      const incomplete = paths.some(path => path.incomplete);
      const inherit = derives(entry, report);
      // A parent's own delivery is a separate gate, never an extra child.
      // A ready child can be verified even while a sibling waits, but a
      // parent's own delivery cannot be ready before all children finish.
      const gates = entry.delivery?.requirements.length || entry.npmLinks?.some(link => link.kind === 'delivery') ? [...paths, own] : paths;
      // For attention, only pure grouping parents inherit a journal
      // transition immediately. Other parents settle on their own tick.
      const independent = journal && (entry.delivery || entry.rows?.some(row => !row.promoted)
        || prerequisites(entry).some(unresolved) || entry.item.requirements?.length);
      const inherited = inherit && !independent ? aggregate(gates) : undefined;
      const ready = inherited === 'Waiting' &&
        (paths.some(path => path.ready) || (!unfinished && !!own.ready));
      if (visible.has(id)) entry.childrenProgress = {
        verified, ...(skipped && { skipped }), total, inherited, ...(incomplete && { incomplete: true }), ...(ready && { ready: true }),
      };
      result = inherit ? { stage: inherited, incomplete, ready } : own.stage ? own : planned(entry);
    } else {
      result = own.stage ? own : planned(entry);
    }
    if (journal && entry.stepState) {
      const gate = gatedStep(entry, prerequisites(entry).filter(unresolved).length);
      if (gate) {
        entry.completion = gate;
        result = { stage: gate.stage };
      }
    }
    // A folded task can still be opened, from search or What's New. Keep only its
    // state, without projecting hidden reports, PRs or prerequisite details.
    const fold = (state: NonNullable<Entry['foldedState']>) => { if (!visible.has(id)) entry.foldedState = state; };
    if (context && entry.item.kind === 'task') {
      const inherit = children?.length && derives(entry, report);
      const unmet = prerequisites(entry).filter(unresolved).length;
      const steps = context.resolve?.(id, taskId => visit(byId.get(taskId)).stage);
      if (steps?.length) entry.deliverySteps = steps;
      const state = completion(entry, context, automatic, report, inherit ? result.stage : own.stage,
        children?.length ?? 0, unfinished, unmet);
      const stage = state.stage === 'Planned' ? undefined : state.stage;
      if (visible.has(id)) entry.completion = state;
      fold({ stage: state.stage });
      if (inherit && entry.childrenProgress) {
        entry.childrenProgress.inherited = stage;
        delete entry.childrenProgress.ready;
      }
      result = stage ? { stage, incomplete: result.incomplete } : planned(entry);
    } else if (entry.delivery || entry.stepState) {
      const status = children?.length && derives(entry, report) ? result : own;
      fold({ stage: status.stage, ready: status.ready });
    }
    resolved.set(id, result);
    return result;
  }

  for (const entry of entries) if (visible.has(entry.item.id)) visit(entry);
  if (context) for (const entry of entries) visit(entry);
}

// What the inbox lists under "Needs you".
export const asksOperator = (report?: Update) =>
  !!report && (report.needs !== undefined || (report.stage === 'Review' && report.review?.reviewer === 'operator'));

// Only an operator can answer these, and only once earlier work is done.
export function needsOperator(entry: Entry, byId: ReadonlyMap<string, Entry>): 'Approval' | 'Decision' | undefined {
  const { stepState: state, item: { step } } = entry;
  if (!state || !step || entry.missingDependency) return;
  const stage = displayStage(entry);
  if (stage === 'Verified' || ['Archived', 'Abandoned', 'Skipped'].includes(stage ?? '')) return;
  if (entry.dependencyIds?.some(id => {
    const other = byId.get(id)?.completion?.stage;
    return other !== 'Verified' && other !== 'Skipped';
  })) return;
  if (state.status === 'pending') return step.decider === 'operator' ? 'Decision' : undefined;
  if (state.status === 'waiting' && state.approval !== 'declined' && state.available?.includes('approve')) return 'Approval';
}

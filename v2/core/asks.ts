import { effectiveStage, inFinishedRun, isFinished } from './completion.js';
import { asksOperator } from './parent-progress.js';
import type { SpaceView } from './planning.js';
import type { Update } from './progress.js';

type Entry = SpaceView['entries'][number];
export type Ask = 'Report' | 'Decision' | 'Approval' | 'Merge' | 'Publish';

/**
 * What a task asks the operator now, in the order in which its card says it.
 * The card, the run rows and the inbox all read this, so they cannot disagree.
 * @ref LLP 0014#operator-inbox [implements]
 */
export const asks = (entry: Entry, byId: ReadonlyMap<string, Entry>): readonly Ask[] =>
  entry.foldedState ? entry.foldedState.asks ?? [] : asking(entry, byId);

/** The same for an entry that still has all its details, which a folded one loses. */
export function asking(entry: Entry, byId: ReadonlyMap<string, Entry>, report: Update | undefined = entry.updates?.[0]): Ask[] {
  const { stepState: state, item: { kind, step } } = entry;
  const stage = effectiveStage(entry);
  // A finished step that was renamed waits for an approval that decideStep no longer takes.
  if (kind !== 'task' || entry.template || isFinished(stage) || isFinished(report?.stage) || inFinishedRun(entry, byId)) return [];
  const found: Ask[] = [];
  if (asksOperator(report) && !report!.operatorDone && ['Working', 'Review', 'Waiting', 'Blocked'].includes(report!.stage)) found.push('Report');
  if (entry.unmetPrerequisites) return found;
  if (step && state?.status === 'pending' && step.decider === 'operator') found.push('Decision');
  if (step && state?.status === 'waiting' && state.approval !== 'declined' && state.available?.includes('approve')) found.push('Approval');
  const delivery = stage === 'Waiting' && (!state || state.status === 'ready') && operatorDelivery(entry);
  if (delivery) found.push('pr' in delivery ? 'Merge' : 'Publish');
  return found;
}

/** The merge or publication whose turn it is, when the rules name the operator for it. */
export function operatorDelivery({ deliverySteps, delivery, npmLinks }: Entry) {
  for (const { source, state, fulfilment } of deliverySteps ?? []) {
    if (state !== 'ready' || fulfilment !== 'operator') continue;
    if (source.type === 'pr') {
      const pr = delivery?.requirements.find(r => r.repoId === source.repoId && r.number === source.number && r.reason.startsWith('Waiting for merge into '));
      if (pr) return { pr, source };
    } else {
      const release = npmLinks?.find(l => !l.removed && l.kind === 'delivery' && l.name === source.name && l.version === source.version && l.status === 'missing');
      if (release) return { release, source };
    }
  }
}

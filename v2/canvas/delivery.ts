import { displayStage, readyForVerification, usesChildProgress } from '../core/parent-progress.js';
import type { SpaceView } from '../core/planning.js';

type Entry = SpaceView['entries'][number];

export function stateLabel(entry: Entry) {
  if (entry.template) return entry.template === 'root' ? 'Template' : 'Template step';
  if (!readyForVerification(entry)) return displayStage(entry) ?? 'Planned';
  const progress = entry.childrenProgress;
  return usesChildProgress(entry) && progress && progress.verified + (progress.skipped ?? 0) < progress.total
    ? 'Child ready for verification' : 'Ready for verification';
}

export function deliveryNote(entry: Entry) {
  return entry.delivery?.requirements.map(r => r.repo + '#' + r.number + ' · ' + r.reason).join('\n');
}

export function pendingDelivery(entry: Entry, stage: 'Blocked' | 'Waiting') {
  const delivery = entry.delivery;
  return delivery?.requirements.filter(r => stage === 'Blocked'
    ? r.outcome === 'blocked'
    : delivery.localWorkComplete && (r.outcome === 'waiting' || r.outcome === 'unknown'));
}

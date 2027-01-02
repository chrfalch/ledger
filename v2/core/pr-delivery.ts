import type { PrCondition, PrLink, PrRequirements } from './pr-requirements.js';
import type { Followed } from '../follow/store.js';
import { evaluateMerge, type MergeEvaluation } from '../follow/merge.js';
import { evaluateChecks } from '../follow/checks-gate.js';
import { evaluateReview } from '../follow/review-gate.js';

export type Delivery = {
  localWorkComplete: boolean;
  requirements: {
    repo: string; repoId: string; number: number; condition: PrCondition;
    outcome: MergeEvaluation['outcome']; reason: string;
  }[];
};

export function evaluateDelivery(link: PrLink, record: Followed | undefined, now: number): MergeEvaluation {
  const { base, condition, baseline, stacked } = link;
  if (base && !link.removed && link.kind === 'delivery') {
    const expected = { ...link.pr, base };
    if (condition === 'merge') return evaluateMerge(record, { ...expected, stacked }, now);
    if (condition === 'checks') return evaluateChecks(record, expected, now);
    if (condition === 'approval' || (condition === 'review' && baseline !== undefined))
      return evaluateReview(record, { ...expected, condition, baseline: baseline ?? 0 }, now);
  }
  return { state: 'unknown', fresh: false, outcome: 'unknown', reason: 'Missing delivery requirement or baseline' };
}

export function deliveries({ links, handoffs }: PrRequirements, records: Followed[], now: number) {
  const result = new Map<string, Delivery>();
  const complete = new Map(handoffs.map(h => [h.taskId, h.localWorkComplete]));
  const byKey = new Map(records.map(r => [r.repoId + '#' + r.number, r]));
  for (const link of links) {
    if (link.removed || link.kind !== 'delivery' || !link.condition) continue;
    const { taskId, pr, condition } = link;
    const record = byKey.get(pr.repoId + '#' + pr.number);
    const { outcome, reason } = evaluateDelivery(link, record, now);
    const entry: Delivery = result.get(taskId) ?? { localWorkComplete: complete.get(taskId) === true, requirements: [] };
    entry.requirements.push({ repo: record?.repo ?? pr.repo, repoId: pr.repoId, number: pr.number, condition, outcome, reason });
    result.set(taskId, entry);
  }
  return result;
}

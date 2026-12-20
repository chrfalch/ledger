import type { SQLOutputValue } from 'node:sqlite';
import { evaluateDelivery } from '../core/pr-delivery.js';
import type { PrLink } from '../core/pr-requirements.js';
import type { Followed } from './store.js';

// The same observation may be expected by one task and news to another.
// Evaluate the journal entry at observation time so rereading it later cannot
// resurrect a badge when the freshness window expires. Never write a receipt.
export function quietDelivery(n: Record<string, SQLOutputValue>, links: PrLink[]): boolean {
  if (n.kind !== 'observe' || !links.length) return false;
  const record: Followed = JSON.parse(String(n.body));
  const { observation, changes, changedReviews } = record;
  if (!observation || record.reopened || changes?.length !== 1) return false;

  return links.some(link => {
    if (link.taskId !== n.task || link.removed || link.kind !== 'delivery' ||
        link.pr.repoId !== record.repoId || link.pr.number !== record.number ||
        !(Number(n.cursor) > (link.afterCursor ?? 0))) return false;

    switch (link.condition) {
      case 'merge':
        if (changes[0] !== 'state') return false;
        break;
      case 'checks':
        // Required checks can pass while other checks fail.
        if (changes[0] !== 'checks' || !/^(success|passed)$/i.test(observation.checks)) return false;
        break;
      case 'review':
      case 'approval':
        // A submitted review can satisfy the gate while requesting changes.
        if (changes[0] !== 'reviews' || !changedReviews?.length ||
            !changedReviews.every(state => state === 'APPROVED') ||
            observation.reviewEvidence?.decision !== 'APPROVED') return false;
        break;
      default:
        return false;
    }
    return evaluateDelivery(link, record, observation.at).outcome === 'satisfied';
  });
}

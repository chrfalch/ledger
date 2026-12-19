import type { PrCondition, PrLink } from './pr-requirements.js';
import type { Followed } from '../follow/store.js';
import { prSnapshot } from '../follow/merge.js';

export type PrNode = {
  repoId: string; repo: string; number: number; title?: string;
  state: 'open' | 'draft' | 'closed' | 'merged' | 'unknown';
  checks?: string; reviews?: string; observedAt?: number; fresh: boolean;
  links: { taskId: string; condition: PrCondition | null }[];
};

export function projectPrNodes(links: PrLink[], observations: Followed[], now = Date.now()): PrNode[] {
  const records = new Map(observations.map(record => [record.repoId + '#' + record.number, record]));
  const nodes = new Map<string, PrNode>();
  for (const { pr, taskId, removed, condition } of links) {
    if (removed) continue;
    const key = pr.repoId + '#' + pr.number;
    let node = nodes.get(key);
    if (!node) {
      const record = records.get(key);
      const { title, state, checks, reviews, observedAt, fresh } = prSnapshot(record, now);
      node = { repoId: pr.repoId, repo: record?.repo ?? pr.repo, number: pr.number,
        title, state, checks, reviews, observedAt, fresh, links: [] };
      nodes.set(key, node);
    }
    node.links.push({ taskId, condition });
  }
  return [...nodes.values()];
}

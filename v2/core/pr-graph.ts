import type { PrCondition, PrLink } from './pr-requirements.js';
import type { Followed } from '../follow/store.js';
import { prSnapshot } from '../follow/merge.js';
import type { Decisions } from '../follow/evidence.js';

export type PrNode = {
  repoId: string; repo: string; number: number; title?: string; author?: string;
  state: 'open' | 'draft' | 'closed' | 'merged' | 'unknown';
  checks?: string; observedAt?: number; fresh: boolean;
  lastKnown?: { state: PrNode['state']; checks?: string } & Partial<Decisions>;
  links: { taskId: string; condition: PrCondition | null }[];
} & Partial<Decisions>;

export function projectPrNodes(links: PrLink[], observations: Followed[], now = Date.now(),
  internal: (login: string) => boolean = () => false): PrNode[] {
  // A space's list names team members GitHub does not report. Team first.
  const decisions = ({ approvals, changesRequested }: Partial<Decisions>) => ({
    ...(approvals && { approvals: approvals.map(({ login, team }) => ({ login, team: team || internal(login) }))
      .sort((a, b) => Number(b.team) - Number(a.team)) }),
    ...(changesRequested && { changesRequested }),
  });
  const records = new Map(observations.map(record => [record.repoId + '#' + record.number, record]));
  const nodes = new Map<string, PrNode>();
  for (const { pr, taskId, removed, condition } of links) {
    if (removed) continue;
    const key = pr.repoId + '#' + pr.number;
    let node = nodes.get(key);
    if (!node) {
      const record = records.get(key);
      const current = prSnapshot(record, now);
      const { title, author, state, checks, observedAt, fresh } = current;
      node = { repoId: pr.repoId, repo: record?.repo ?? pr.repo, number: pr.number,
        title, ...(author && { author }), state, checks, observedAt, fresh, ...decisions(current), links: [] };
      // Display aged results only if the original observation was complete.
      // Only the pinned merge condition can outlive the freshness window.
      if (!fresh && observedAt !== undefined && observedAt < now) {
        const past = prSnapshot(record, observedAt);
        if (past.fresh) node.lastKnown = { state: past.state, checks: past.checks, ...decisions(past) };
      }
      nodes.set(key, node);
    }
    node.links.push({ taskId, condition });
  }
  return [...nodes.values()];
}

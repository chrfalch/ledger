import type { PrCondition, PrLink } from './pr-requirements.js';
import type { Followed } from '../follow/store.js';
import { prSnapshot } from '../follow/merge.js';
import type { Decisions, Failed } from '../follow/evidence.js';

/** What a check of a PR found, apart from who decided what. */
type Results = { checks?: string; failed?: Failed; passed?: number };

export type PrNode = {
  repoId: string; repo: string; number: number; title?: string; author?: string;
  state: 'open' | 'draft' | 'closed' | 'merged' | 'unknown';
  observedAt?: number; fresh: boolean;
  lastKnown?: { state: PrNode['state'] } & Results & Partial<Decisions>;
  links: { taskId: string; condition: PrCondition | null }[];
} & Results & Partial<Decisions>;

export function projectPrNodes(links: PrLink[], observations: Followed[], now = Date.now(),
  internal: (login: string) => boolean = () => false): PrNode[] {
  // A space's list names team members GitHub does not report. Team first.
  const decisions = ({ approvals, changesRequested }: Partial<Decisions>) => ({
    ...(approvals && { approvals: approvals.map(({ login, team }) => ({ login, team: team || internal(login) }))
      .sort((a, b) => Number(b.team) - Number(a.team)) }),
    ...(changesRequested && { changesRequested }),
  });
  const results = ({ checks, failed, passed }: Results) => ({ checks, ...(failed && { failed }), ...(passed !== undefined && { passed }) });
  const records = new Map(observations.map(record => [record.repoId + '#' + record.number, record]));
  const nodes = new Map<string, PrNode>();
  for (const { pr, taskId, removed, condition } of links) {
    if (removed) continue;
    const key = pr.repoId + '#' + pr.number;
    let node = nodes.get(key);
    if (!node) {
      const record = records.get(key);
      const current = prSnapshot(record, now);
      const { title, author, state, observedAt, fresh } = current;
      node = { repoId: pr.repoId, repo: record?.repo ?? pr.repo, number: pr.number,
        title, ...(author && { author }), state, ...results(current), observedAt, fresh, ...decisions(current), links: [] };
      // Display aged results only if the original observation was complete.
      // Only the pinned merge condition can outlive the freshness window.
      if (!fresh && observedAt !== undefined && observedAt < now) {
        const past = prSnapshot(record, observedAt);
        if (past.fresh) node.lastKnown = { state: past.state, ...results(past), ...decisions(past) };
      }
      nodes.set(key, node);
    }
    node.links.push({ taskId, condition });
  }
  return [...nodes.values()];
}

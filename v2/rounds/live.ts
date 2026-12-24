import { withObserverState } from '../follow/observer-state.js';
import { isInternal } from '../core/planning.js';
import type { Sources } from '../server/changes.js';
import { discoverWithBudget, type Discovery, type ReadOptions, type Scan } from './discovery.js';
import { inventory } from './inventory.js';

type Discover = (repo: string, since: number, until: number, options?: ReadOptions) => Promise<Discovery>;

// Budget bookkeeping is the only durable side effect. No round checkpoint,
// follow registration, workflow save or change receipt is created here.
export function hostDiscovery(inbox: string, transport?: (args: string[]) => Promise<string>): Discover {
  return (repo, since, until, options) =>
    withObserverState(inbox, ({ budget }, persist) =>
      discoverWithBudget(repo, since, until, 6, budget, persist, transport, undefined, options),
    );
}

export class PreviewError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function previewService(sources: Sources, discover: Discover, clock = Date.now) {
  // Cache only forge evidence. Never reuse another space's board matching
  // or the previous unread snapshot. Concurrent identical calls share a read.
  const cache = new Map<string, { until: number; read: Promise<Discovery> }>();
  const registered = (space: string, repo: string) =>
    sources.store
      .listSpaces()
      .find((s) => s.id === space)
      ?.repositories?.some((r) => r.toLowerCase() === repo);

  const preview = async (space: string, query: string, includeUpdates = false, options?: ReadOptions) => {
    const params = new URLSearchParams(query);
    const repo = params.get('repo')?.toLowerCase();
    const start = params.get('since') ?? '';
    const since = Number(start);
    const now = clock();
    if (
      params.size !== 2 ||
      !repo ||
      repo.length > 256 ||
      !/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(repo) ||
      !/^(0|[1-9]\d*)$/.test(start) ||
      !Number.isSafeInteger(since) ||
      since > now
    )
      throw new PreviewError(400, 'Expected repo=owner/name and a non-future since in epoch milliseconds');
    if (!registered(space, repo)) throw new PreviewError(404, 'Repository is not registered in this space');
    const key = repo + ':' + since;
    for (const [k, v] of cache) if (v.until > now || now - v.until >= 60_000) cache.delete(k);
    let entry = includeUpdates ? undefined : cache.get(key);
    const cached = !!entry;
    if (!entry) {
      if (!includeUpdates && cache.size >= 32)
        throw new PreviewError(429, 'Preview capacity reached. Try again in a minute.');
      const until = options?.scan?.until ?? now;
      if (until > now) throw new PreviewError(409, 'Round cutoff is in the future');
      entry = { until, read: discover(repo, since, until, includeUpdates ? (options ?? {}) : undefined) };
      if (!includeUpdates) cache.set(key, entry);
    }
    let data: Discovery;
    try {
      data = await entry.read;
    } catch {
      if (cache.get(key) === entry) cache.delete(key);
      throw new PreviewError(503, 'GitHub discovery unavailable or observer busy. Retry later.');
    }
    if (!registered(space, repo)) throw new PreviewError(409, 'Repository registration changed');
    const { until } = entry;
    const gaps = new Set(data.gaps);
    if (!data.repoId) gaps.add('repository-identity');
    const board = inventory(sources, space, repo, data.repoId);
    for (const gap of board.gaps) gaps.add(gap);
    const links = new Map<string, typeof board.links>();
    for (const link of board.links) {
      const id = link.kind + ':' + link.number;
      const list = links.get(id) ?? [];
      list.push(link);
      links.set(id, list);
    }
    // GitHub hides private memberships, so the space can name its colleagues.
    // Leave the shared read and any saved scan as GitHub reported them.
    const settings = sources.store.listSpaces().find((s) => s.id === space);
    const classify = (item: Discovery['prs'][number]) =>
      item.kind === 'pr' && isInternal(settings, item.author) ? { ...item, external: false } : item;
    const prs = data.prs.map(classify);
    const updated = (data.updated ?? []).map(classify);
    const excluded = {
      draft: prs.filter((item) => item.draft).length,
      internal: prs.filter((item) => !item.draft && item.external === false).length,
      unknownAuthor: prs.filter((item) => !item.draft && item.external === null).length,
    };
    // Only a shared round includes older, already tracked PRs with a new update.
    const updates = includeUpdates
      ? updated.filter((i) => links.get('pr:' + i.number)?.some((l) => !l.passive))
      : [];
    const queue = [...prs, ...updates, ...data.issues]
      .filter(
        (item) =>
          (item.arrivalAt ?? item.at) >= since &&
          (item.arrivalAt ?? item.at) <= until &&
          item.open &&
          (item.kind === 'issue' || (item.external === true && item.draft === false)),
      )
      .sort((a, b) => a.at - b.at || a.number - b.number || a.kind.localeCompare(b.kind))
      .map((item) => {
        const matches = links.get(item.kind + ':' + item.number) ?? [];
        const linked = [
          ...new Set(matches.filter((link) => !link.passive).map((link) => link.taskId)),
        ].sort();
        const references = [...new Set(matches.map((link) => link.taskId))].sort();
        const reconciliation =
          linked.length > 1
            ? 'ambiguous'
            : linked.length
              ? 'existing'
              : references.length
                ? 'passive'
                : gaps.size
                  ? 'unresolved'
                  : 'new';
        return {
          ...item,
          fetchedAt: item.fetchedAt ?? until,
          linked,
          references,
          reconciliation,
          stale: matches.some((link) => link.stale),
          url: 'https://github.com/' + repo + (item.kind === 'pr' ? '/pull/' : '/issues/') + item.number,
        };
      });
    // A board-only gap must not force a second traversal or lose the
    // final page. Resume with the same observations and rejoin locally.
    let scan: Scan | undefined = data.scan;
    if (includeUpdates && gaps.size && !data.gaps.length && data.repoId) {
      const done = { phase: 'done' as const, oldest: since, cursors: [], restarted: false };
      scan = {
        repo,
        repoId: data.repoId,
        since,
        until,
        gaps: [...gaps],
        stopped: false,
        positions: { prs: done, issues: done },
        rows: [...data.prs, ...data.issues, ...(data.updated ?? [])],
      };
    }
    return {
      ...(scan ? { scan } : {}),
      authority: 'none',
      space,
      repo,
      repoId: data.repoId,
      since,
      until,
      cached,
      requests: cached ? 0 : data.requests,
      complete: gaps.size === 0,
      gaps: [...gaps],
      queue,
      excluded,
      changes: board.unread,
    };
  };
  // Facts for the questions of one round. The caller checks the registration
  // again in the transaction that uses them.
  const pulls = async (repo: string, request: NonNullable<ReadOptions['pulls']>) => {
    try {
      return await discover(repo, 0, clock(), { pulls: request });
    } catch {
      return { repoId: '', prs: [], issues: [], requests: 0, gaps: ['pulls'] } satisfies Discovery as Discovery;
    }
  };
  return Object.assign(preview, { pulls });
}

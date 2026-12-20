import type { FollowStore } from '../follow/store.js';
import type { PlanningStore } from '../core/planning.js';
import type { PrCommand } from '../core/pr-requirements.js';
import { evaluateDelivery } from '../core/pr-delivery.js';
import { prSnapshot, resolvePr } from '../follow/merge.js';
import { access, observedPrs } from '../server/pr-inbox.js';

export function applyPrEdit(store: PlanningStore, spaceId: string, raw: Record<string, unknown>, file?: string, current?: FollowStore) {
  if ('spaceId' in raw) throw Error('Unexpected PR command fields');
  const input = { ...raw, spaceId } as PrCommand;
  if (input.action !== 'set-pr-handoff') {
    if (!input.pr || typeof input.pr !== 'object' || Array.isArray(input.pr) || Object.hasOwn(input.pr, 'forge'))
      throw Error('Invalid PR identity');
    input.pr = { ...input.pr, forge: 'github.com' };
  }
  return store.applyPrRequirement(input, link => {
    if (link.kind === 'delivery' && !link.base) throw Error('Delivery requires base');
    let ref;
    try {
      const lookup = (inbox:FollowStore) => {
        const resolved = resolvePr(inbox, link.pr.repo + '#' + link.pr.number);
        return { ...resolved, record: inbox.get(resolved), afterCursor: inbox.cursor() };
      };
      ref = current ? lookup(current) : access(file,false,lookup);
    } catch { ref = null; }
    if (!ref) throw Error('Refresh the followed PR before linking');
    if (ref.repoId !== link.pr.repoId || (link.kind === 'delivery' && ref.base !== link.base))
      throw Error('PR identity or base differs from the latest observation');
    if (link.condition && link.condition !== 'merge') {
      // Probe support against the current observation. The actual review
      // baseline is stamped exactly once when the registration is committed.
      const evidence = evaluateDelivery({ ...link, condition: link.condition, removed: false, baseline: 0 },
        ref.record, Date.now());
      if (evidence.outcome === 'unknown') throw Error(link.condition === 'checks'
        ? 'Refresh required checks with check-required before linking'
        : 'Refresh complete review evidence before linking');
    }
    return ref.afterCursor;
  });
}

export function inspectPrLinks(store: PlanningStore, spaceId: string, taskId: string, file?: string) {
  const { links, handoffs } = store.readPrRequirements(spaceId, taskId);
  const observations = observedPrs(file, links);
  const now = Date.now();
  return { taskId, handoffs, links: links.map(link => {
    if (link.removed) return link;
    const record = observations.find(o => o.repoId === link.pr.repoId && o.number === link.pr.number);
    const evidence = link.kind === 'delivery'
      ? evaluateDelivery(link, record, now)
      : prSnapshot(record, now);
    return { ...link, evidence };
  }) };
}

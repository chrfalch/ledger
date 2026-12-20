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
  return withEvidence(taskId, store.readPrRequirements(spaceId, taskId), file);
}

function withEvidence(taskId: string, { links, handoffs }: ReturnType<PlanningStore['readPrRequirements']>, file?: string) {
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

// Only assess registered requirements. Intent and independent acceptance
// criteria need the caller's judgement, even when every link is satisfied.
export function reconcile(store: PlanningStore, spaceId: string, taskId: string, file?: string) {
  const { pr, ...task } = store.handoffSnapshot(spaceId, taskId);
  const { links: prLinks, handoffs } = withEvidence(taskId, pr, file);
  const localWorkComplete = handoffs[0]?.localWorkComplete ?? false;
  const outcomes = prLinks.flatMap(link =>
    !link.removed && link.kind === 'delivery' && 'evidence' in link && 'outcome' in link.evidence
      ? [link.evidence.outcome] : []);
  for (const link of task.npmLinks) {
    if (link.removed || link.kind !== 'delivery') continue;
    outcomes.push(link.status === 'published' ? 'satisfied' : link.status === 'missing' ? 'waiting'
      : link.status === 'changed' || link.status === 'withdrawn' ? 'blocked' : 'unknown');
  }
  const advisories: string[] = [];
  if (task.missingLlps?.length) {
    const references = task.missingLlps.map(id => 'LLP ' + id).join(', ');
    advisories.push('Missing document links for ' + references + '. Confirm the relevant sections and add them to description.links on the governing task.');
  }
  if (!task.reportRevision) advisories.push('No progress report. Record the evidenced stage for work already underway.');
  if (!outcomes.length) {
    if (prLinks.length || task.npmLinks.length) advisories.push('No active delivery requirement. If delivery is intended, confirm registration and read back the condition. Tracking never gates delivery.');
  } else {
    if (task.stage === 'Verified' && outcomes.some(outcome => outcome !== 'satisfied'))
      advisories.push('Verified conflicts with current delivery evidence. Check for changed conditions or an incorrect report.');
    if (!localWorkComplete) advisories.push('Local work is incomplete or unconfirmed. Use set-pr-handoff only when all local work is complete.');
    if (outcomes.includes('blocked')) advisories.push('Delivery is blocked. Check the cause and record a resume condition.');
    if (outcomes.includes('unknown')) advisories.push('Delivery evidence is unknown or stale. Recheck before claiming completion.');
    if (outcomes.includes('waiting')) advisories.push('Delivery is pending. Use Waiting if only external work remains.');
    if (outcomes.every(outcome => outcome === 'satisfied') && task.stage !== 'Verified')
      advisories.push('Delivery conditions are satisfied. Check remaining acceptance criteria and read back the resulting stage.');
  }
  return { ...task, prLinks, localWorkComplete, handoffRevision: handoffs[0]?.revision ?? 0, advisories };
}

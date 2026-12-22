import type { Followed, FollowStore } from '../follow/store.js';
import type { PlanningStore } from '../core/planning.js';
import type { PrCommand, PrLink } from '../core/pr-requirements.js';
import { evaluateDelivery } from '../core/pr-delivery.js';
import { notMerged } from '../core/evidence-age.js';
import { prSnapshot, resolvePr, type MergeEvaluation, type PrSnapshot } from '../follow/merge.js';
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
        const resolved = resolvePr(inbox, link.pr.repo + '#' + link.pr.number, undefined,
          link.kind === 'tracking');
        return { ...resolved, record: inbox.get(resolved), afterCursor: inbox.cursor() };
      };
      ref = current ? lookup(current) : access(file,false,lookup);
    } catch { ref = null; }
    if (!ref) throw Error('Refresh the followed PR before linking');
    if (ref.repoId !== link.pr.repoId || (link.kind === 'delivery' && !link.stacked && ref.base !== link.base))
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

// When a required merge was last seen open. Undefined once it merged, closed or
// moved to another base.
function openAt(link: PrLink, record?: Followed) {
  const o = record?.active ? record.observation : undefined;
  return link.kind === 'delivery' && link.condition === 'merge' && o?.state === 'open' &&
    (link.stacked || o.base === link.base) ? o.at : undefined;
}

function withEvidence(taskId: string, { links, handoffs }: ReturnType<PlanningStore['readPrRequirements']>, file?: string,
  observations = observedPrs(file, links)) {
  const now = Date.now();
  return { taskId, handoffs, links: links.map(link => {
    if (link.removed) return link;
    const record = observations.find(o => o.repoId === link.pr.repoId && o.number === link.pr.number);
    const evidence: PrSnapshot & Partial<MergeEvaluation> = link.kind === 'delivery'
      ? evaluateDelivery(link, record, now)
      : prSnapshot(record, now);
    const at = openAt(link, record);
    return { ...link, evidence: { ...evidence, ...(at !== undefined && { lastCheck: notMerged(at, now) }) } };
  }) };
}

// Only assess registered requirements. Intent and independent acceptance
// criteria need the caller's judgement, even when every link is satisfied.
export function reconcile(store: PlanningStore, spaceId: string, taskId: string, file?: string) {
  let observations: ReturnType<typeof observedPrs> | undefined;
  const { pr, ...task } = store.handoffSnapshot(spaceId, taskId, links => {
    observations = observedPrs(file, links);
    return observations;
  });
  const stage = task.completion?.stage ?? task.stage;
  const reportedStage = task.report?.stage ?? null;
  const { links: prLinks, handoffs } = withEvidence(taskId, pr, file, observations);
  const localWorkComplete = handoffs[0]?.localWorkComplete ?? false;
  const outcomes: string[] = [];
  // Required merges that Ledger last saw open before the latest report.
  const unread: string[] = [];
  const lastChecks = new Map<string, string>();
  for (const link of prLinks) {
    if (link.removed || !('evidence' in link)) continue;
    const { outcome, reason, lastCheck } = link.evidence;
    if (!outcome) continue;
    outcomes.push(outcome);
    const record = observations?.find(o => o.repoId === link.pr.repoId && o.number === link.pr.number);
    const label = (record?.repo ?? link.pr.repo) + '#' + link.pr.number;
    if (lastCheck) lastChecks.set(label + ' · ' + reason, lastCheck);
    const at = openAt(link, record);
    if (outcome !== 'satisfied' && at !== undefined && task.report && at < task.report.at) unread.push(label);
  }
  const completion = task.completion && { ...task.completion, reasons: task.completion.reasons.map(reason => {
    const age = lastChecks.get(reason);
    return age ? reason + ' · ' + age : reason;
  }) };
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
  if (task.stepState && task.stepState.status !== 'ready') {
    if (task.stepState.status !== 'skipped') advisories.push(task.stepState.reason);
    return { ...task, completion, stage, reportedStage, prLinks, localWorkComplete, handoffRevision: handoffs[0]?.revision ?? 0, advisories };
  }
  if (stage === 'Planned' && !task.reportRevision) advisories.push('No progress report. Record the evidenced stage for work already underway.');
  const localOnly = task.completion?.needsLocalWork && task.completion.reasons.length === 1;
  if ((localOnly || outcomes.length) && !localWorkComplete && stage !== 'Verified')
    advisories.push('Local work is incomplete or unconfirmed. Use set-pr-handoff only when all local work is complete.');
  if (!outcomes.length) {
    if (prLinks.length || task.npmLinks.length) advisories.push('No active delivery requirement. If delivery is intended, confirm registration and read back the condition. Tracking never gates delivery.');
  } else {
    const early = reportedStage === 'Verified' && !task.completion?.automatic;
    const unmet = outcomes.filter(outcome => outcome !== 'satisfied').length;
    const mergeUnread = early && unmet > 0 && unmet === unread.length;
    if (mergeUnread) advisories.push('Ledger has not read a merge of ' + unread.join(', ') +
      ' yet. Its last read was before the Verified report. Use refresh-pr ' + taskId + ' REF to request a new one.');
    else if (early && unmet)
      advisories.push('Verified conflicts with current delivery evidence. Check for changed conditions or an incorrect report.');
    if (outcomes.includes('blocked')) advisories.push('Delivery is blocked. Check the cause and record a resume condition.');
    if (outcomes.includes('unknown') && !mergeUnread && !(stage === 'Verified' && task.completion?.automatic)) advisories.push('Delivery evidence is unknown or stale. Recheck before claiming completion.');
    if (outcomes.includes('waiting') && (stage === 'Planned' || stage === 'Working')) advisories.push('Delivery is pending. Use Waiting if only external work remains.');
    if (outcomes.every(outcome => outcome === 'satisfied') && stage !== 'Verified')
      advisories.push('Delivery conditions are satisfied. Check remaining acceptance criteria and read back the resulting stage.');
  }
  return { ...task, completion, stage, reportedStage, prLinks, localWorkComplete, handoffRevision: handoffs[0]?.revision ?? 0, advisories };
}

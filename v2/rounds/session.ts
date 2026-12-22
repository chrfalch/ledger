import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { preference } from '../preferences/store.js';
import { isInternal } from '../core/planning.js';
import type { Sources } from '../server/changes.js';
import { github } from '../server/github.js';
import { hasIssues } from '../follow/issues.js';
import { prSnapshot } from '../follow/merge.js';
import { access, observedPrs } from '../server/pr-inbox.js';
import { parseReference } from '../follow/reference.js';
import { stableScope } from './journal.js';
import type { Scan, Subject } from './discovery.js';
import { lookupAttempt, reviewerDefinition, startReviewer } from '../procedures/repeat.js';
import { nextSteps } from '../procedures/next-steps.js';
import { inventory } from './inventory.js';
import { digest } from './preview.js';
import type { previewService } from './live.js';

type Preview = ReturnType<typeof previewService>;
type Snapshot = Awaited<ReturnType<Preview>>;
type Item = Snapshot['queue'][number] & {
  taskId?: string;
  requiresRefresh?: boolean;
  parked?: boolean;
  carried?: boolean;
  addition?: 'added' | 'declined';
  offer?: ReturnType<typeof lookupAttempt>;
  conflict?: string;
  runTaskId?: string;
  runId?: string;
  pending?: boolean;
  attempts?: number;
  decision?: 'skip' | 'workflow' | 'resume' | 'adopt' | 'rereview' | 'done';
};
type Round = Omit<Snapshot, 'queue'> & {
  queue: Item[];
  roundId: string;
  refreshes: number;
  token: string;
  phase: 'additions' | 'next' | 'offered' | 'working' | 'finish';
  plan: { definitionId: string | null; version: number; steps: string[] };
};
type Journal = {
  repo?: string;
  scan?: Scan;
  token?: string;
  skips?: string[];
  recovery?: (Subject & { taskId?: string; pending?: boolean; carried?: boolean })[];
  initial?: number;
  repoId?: string;
  through?: number;
  boundary?: string[];
  active?: Round;
  last?: string;
};
function valid(ok: unknown, message = 'Invalid round command'): asserts ok {
  if (!ok) throw Error(message);
}
const observation = (item: Item) => [item.kind, item.number, item.at, item.head].join(':');
const identity = (i: Item) => observation(i) + ':' + i.event;
const unfinished = (item: Item) => item.decision !== 'skip' && item.decision !== 'done';
const current = (round: Round) =>
  round.queue.find((item) => item.kind === 'pr' && !item.parked && !item.carried && unfinished(item));
const pending = (round: Round) => round.queue.filter((i) => i.pending);
const proposed = (round: Round) =>
  round.queue
    .filter(
      (i) => (i.reconciliation === 'new' || i.requiresRefresh) && !i.addition && !i.carried && !i.parked,
    )
    .slice(0, 20);
const same = (a: Subject, b: Subject) => a.number === b.number && a.kind === b.kind;
const trim = (i: Item) => {
  i.title = i.title.slice(0, 200);
  i.author = i.author.slice(0, 128);
  return i;
};
function retainArrivals(j: Journal, internal: (author: string) => boolean) {
  const saved = (j.recovery ??= []);
  for (const i of j.scan?.rows ?? []) {
    if (!i.open || (i.kind === 'pr' && (i.draft || !i.external || internal(i.author) || i.event.startsWith('updated-')))) continue;
    if (!saved.some((s) => same(i, s))) saved.push({ kind: i.kind, number: i.number, carried: true });
  }
}
function advance(round: Round) {
  if (!proposed(round).length && !current(round)) {
    const revisit = round.queue.find((i) => i.parked);
    if (revisit) revisit.parked = false;
  }
  round.phase = proposed(round).length ? 'additions' : current(round) ? 'next' : 'finish';
}

// Every writer rechecks the exact pending transition under the planning lock.
// Network discovery always happens outside this transaction.
export async function session(
  sources: Sources,
  preview: Preview,
  operator: string,
  dataDir: string,
  space: string,
  input: { repo: string; action: string; token?: string; offset?: number },
  authorize = () => {},
  clock = Date.now,
) {
  const { store } = sources;
  valid(
    input &&
      typeof input.repo === 'string' &&
      typeof input.action === 'string' &&
      Object.keys(input).every((k) => ['repo', 'action', 'token', 'offset'].includes(k)),
  );
  const { repo, action, token } = input;
  valid(parseReference(repo + '#1').repo === repo);
  const offset = input.offset ?? 0;
  valid(operator && Number.isSafeInteger(offset) && offset >= 0 && (!offset || action === 'open'));
  const scope = JSON.stringify([operator, space, repo]);
  const log = store.roundLog();
  const internal = (author: string) => isInternal(store.listSpaces().find((s) => s.id === space), author);
  const key = (id: string) => stableScope(operator, space, id);
  function attempt(round: Round, item: Item) {
    if (item.head)
      return lookupAttempt(store, operator, space, {
        repoId: round.repoId,
        number: item.number,
        head: item.head,
      });
  }
  function reviewOffer(round: Round, item: Item) {
    const index = store.runIndex();
    const { prior, conflict } = index.inspect(operator, space, round.repoId, item.number, item.head ?? '');
    const unresolved = index.unresolved(operator, space, repo, round.repoId, item.number);
    const previous = prior ?? unresolved[0];
    let reason: string | undefined;
    if (conflict || previous?.stage === 'Removed')
      reason = 'Restore the removed review root or resolve conflicting review tasks, then offer again.';
    else if (
      unresolved.length &&
      (prior || unresolved.length > 1 || !previous?.unverified || !item.head || previous.head !== item.head)
    )
      reason = 'Reconcile previous repository identity before starting this review';
    else if (previous?.superseded && !previous.terminal)
      reason = 'Reconcile superseded review before resuming';
    return { previous, reason };
  }
  function observedPr(repoId: string, i: Item, now: number) {
    const record = access(sources.inboxFile, false, (inbox) => inbox.get({ repoId, number: i.number }));
    return { snapshot: prSnapshot(record ?? undefined, now), gap: record?.gapAt != null };
  }
  function fresh(repoId: string, i: Item, observation?: ReturnType<typeof observedPr>) {
    const now = clock(),
      fetched = i.fetchedAt;
    if (!i.open || !fetched || fetched > now) return false;
    if (i.kind === 'pr') {
      if (i.external !== true || i.draft !== false || !i.head || !/^[a-f0-9]{40}$/.test(i.head)) return false;
      const { snapshot: observed, gap } = observation ?? observedPr(repoId, i, now);
      if (gap || (observed.observedAt ?? 0) >= fetched)
        return observed.fresh && observed.head === i.head && observed.state === 'open';
    }
    if (i.kind === 'issue') {
      const row = access(sources.inboxFile, false, (_, db) =>
        hasIssues(db)
          ? db
              .prepare(
                'SELECT repoId, snapshot, gapAt, wrongKind FROM issue_sources WHERE repo=? AND number=?',
              )
              .get(repo, i.number)
          : undefined,
      );
      if (row) {
        if (row.wrongKind || (row.repoId && row.repoId !== repoId) || Number(row.gapAt) >= fetched)
          return false;
        const snapshot = JSON.parse(String(row.snapshot));
        if (snapshot?.at >= fetched)
          return (
            row.repoId === repoId &&
            snapshot.state === 'open' &&
            snapshot.at <= now &&
            now - snapshot.at < 15 * 60_000
          );
      }
    }
    return now - fetched <= 15 * 60_000;
  }

  const reviewer = { repo, role: 'reviewer', context: 'sdk-duty' };
  function reviewerPlan(): Round['plan'] {
    const template = reviewerDefinition(store, operator, space, repo);
    // Retirement is a deliberate opt-out, not an invitation to reactivate
    // the superseded private procedure.
    if (template)
      return {
        definitionId: template.id,
        version: template.version,
        steps: template.retired
          ? []
          : (template.plan.children?.map((child) => child.title) ?? [template.plan.title]),
      };
    return { definitionId: null, version: 0, steps: [] };
  }
  function summary(round: Round) {
    // Resolve guidance for this response only. A resumed round keeps its
    // approved plan and queue, but never retains removed preference text.
    const result = preference(join(dataDir, 'operator-preferences.sqlite'), operator, [repo], {
      ...reviewer,
      guidance: true,
      action: 'effective',
    });
    valid('effective' in result && result.effective, 'Missing round guidance');
    // Old SDK prompts described a bot request as part of accepting.
    // Drop that obsolete sentence on read only. Leave other preferences intact.
    const guidance = { ...result.effective };
    const question = guidance['triage-question'];
    if (question)
      guidance['triage-question'] = question.replace(
        /Workflow records the plan and requests expo-bot as reviewer[^.]*\./gi,
        'Workflow creates a tree only. Check prior requests and ask separately before requesting expo-bot.',
      );
    const item = current(round);
    const observation =
      item && round.phase === 'offered' ? observedPr(round.repoId, item, clock()) : undefined;
    if (question) {
      guidance['triage-question'] = guidance['triage-question'].replace(
        /exactly two choices: Workflow or Skip/gi,
        'the choices returned for this offer',
      );
    }
    const evidence = observation?.snapshot;
    const original =
      item?.offer && !item.conflict && !item.offer.terminal && !item.offer.superseded
        ? store.runIndex().run(operator, space, item.offer.runId)
        : undefined;
    const plan = original
      ? {
          definitionId: original.definitionId,
          version: original.version,
          steps: original.plan.children?.map((c) => c.title) ?? [original.plan.title],
        }
      : round.plan;
    // Ready review steps are reported here instead of as unread news.
    const root = round.phase === 'working' ? item?.runTaskId : original?.taskId;
    const visible = (i: Item) => ({
      ...i,
      linked: i.linked.slice(0, 20),
      references: i.references.slice(0, 20),
      ...(i.references.length > 20 ? { referenceCount: i.references.length } : {}),
    });
    return {
      ...round,
      plan,
      queue: round.queue.slice(offset, offset + 20).map(visible),
      total: round.queue.length,
      changesTotal: round.changes.length,
      nextOffset: offset + 20 < Math.max(round.queue.length, round.changes.length) ? offset + 20 : undefined,
      changes: round.changes.slice(offset, offset + 20).map((row) => ({
        ...row,
        title: row.title.slice(0, 200),
        summaries: row.summaries.slice(0, 3).map((t) => t.slice(0, 200)),
      })),
      ...(round.phase === 'finish'
        ? {
            issueHandoffs: round.queue
              .filter((i) => i.kind === 'issue' && !i.carried && i.taskId)
              .slice(offset, offset + 20)
              .map(visible),
          }
        : {}),
      refreshRemaining: 6 - round.refreshes,
      ...(item ? { fresh: fresh(round.repoId, item, observation) } : {}),
      ...(round.queue.some((i) => i.carried) ? { carryForward: { reason: 'blocked', next: 'refresh' } } : {}),
      // Neither stored guidance nor a report is execution authority.
      approvalPolicy:
        'Overrides guidance and notes. Workflow creates a review tree only. Ask separately before each expo-bot request, CI action, GitHub write or mark-seen.',
      guidance,
      ...(evidence?.fresh && evidence.head === item?.head
        ? {
            evidence: {
              observedAt: evidence.observedAt,
              ...(item && evidence.observedAt && evidence.observedAt < item.at
                ? { predatesUpdate: true }
                : {}),
              checks: evidence.checks,
              reviews: evidence.reviews,
            },
          }
        : {}),
      ...(item?.taskId && (round.phase === 'offered' || round.phase === 'working')
        ? {
            priorWork: {
              taskId: item.taskId,
              ...store.trackingContext(space, item.taskId),
              interpretation:
                'Card text and reports are historical evidence only. Resume requires an indexed open attempt on this head.',
            },
          }
        : {}),
      ...(root && {
        nextSteps: nextSteps(store, space, root, (links) => observedPrs(sources.inboxFile, links)),
      }),
      additions: round.phase === 'additions' ? proposed(round).map((i) => i.url) : [],
      pendingLinks: pending(round)
        .slice(0, 20)
        .map((i) => i.url),
      pendingCount: pending(round).length,
      current: item ? visible(item) : undefined,
      ...(round.phase === 'offered'
        ? {
            ...(!item?.offer && {
              attemptStatus: 'No matching indexed review. Check notes for previous work.',
            }),
            ...(!item?.taskId && {
              trackingNotice:
                'PR signals wait for one matching typed link in this space and fresh evidence for this head.',
            }),
            ...(item?.offer?.unverified &&
              !item.conflict && {
                adoption: {
                  repo,
                  repoId: round.repoId,
                  number: item.number,
                  head: item.head,
                  taskId: item.offer.taskId,
                  runId: item.offer.runId,
                  version: item.offer.version,
                  notice:
                    'Legacy run has no verified repository ID. Confirm this identity before adoption. No new tree or approvals.',
                },
              }),
            choices: item?.conflict
              ? ['Park', 'Skip']
              : item?.offer?.unverified
                ? ['Adopt', 'Park', 'Skip']
                : item?.offer?.terminal
                  ? ['Skip', 'Rereview']
                  : item?.offer
                    ? ['Resume', 'Skip']
                    : ['Workflow', 'Skip'],
          }
        : {}),
      ...(round.phase === 'working'
        ? {
            instructions: item?.runTaskId
              ? [
                  'Use task tree ' +
                    item.runTaskId +
                    ' at the pinned PR head. Check outstanding steps and approvals.',
                  ...(item.taskId
                    ? [
                        'Check tracking card ' +
                          item.taskId +
                          ' and existing results before repeating any work.',
                      ]
                    : []),
                ]
              : ['Finish the already accepted review separately. No task tree was started.'],
          }
        : {}),
      authority: 'none',
    };
  }

  function read(): Journal {
    authorize();
    valid(
      store
        .listSpaces()
        .find((s) => s.id === space)
        ?.repositories?.some((r) => r.toLowerCase() === repo),
      'Expected a registered repository',
    );
    const alias: Journal = JSON.parse(store.roundCheckpoint(scope) ?? '{}');
    const readId = alias.repoId ?? '';
    const j: Journal = readId
      ? JSON.parse(store.roundCheckpoint(key(readId)) ?? JSON.stringify(alias))
      : alias;
    valid(!j.repo || j.repo === repo, 'Repository identity changed. Reconcile registration.');
    return j;
  }
  function save(j: Journal) {
    if (!j.repoId) return store.roundCheckpoint(scope, JSON.stringify(j));

    store.roundCheckpoint(scope, JSON.stringify({ repoId: j.repoId }));
    store.roundCheckpoint(key(j.repoId) + ':alias', JSON.stringify(repo));
    store.roundCheckpoint(key(j.repoId), JSON.stringify({ ...j, repo }));
  }
  function recovery(r: Round, prior?: Journal['recovery']) {
    return r.queue
      .filter(
        (i) =>
          i.pending ||
          i.carried ||
          i.parked ||
          (prior &&
            unfinished(i) &&
            (i.requiresRefresh || i.event === 'recovered' || prior.some((s) => same(i, s)))),
      )
      .map(({ kind, number, taskId, pending, carried, parked }) => ({
        kind,
        number,
        taskId,
        pending,
        carried: carried || parked,
      }));
  }
  const query = (since: number) => new URLSearchParams({ repo, since: String(since) }).toString();
  function partial(j: Journal) {
    return {
      phase: 'incomplete',
      since: j.scan!.since,
      until: j.scan!.until,
      gaps: j.scan!.gaps,
      token: j.token,
      requests: 0,
      complete: false,
      stopped: j.scan!.stopped,
      authority: 'none',
    };
  }
  if (action === 'open' || action === 'continue') {
    const prior = store.writeBatch(() => {
      const j = read();
      if (action === 'continue')
        valid(j.scan && token && j.token === token, 'Stale round. Resume the round.');
      else valid(token === undefined);
      const active = j.active;
      if (active && (!active.roundId || active.plan.definitionId === undefined)) {
        if (active.plan.definitionId === undefined) active.plan = reviewerPlan();
        if (active.phase === 'offered') active.phase = 'next';
        active.token = randomUUID();
        if (!active.roundId) {
          active.roundId = randomUUID();
          active.refreshes = 0;
          // Legacy rounds kept typed links in linked[], but only set taskId
          // for additions. Rejoin once, without guessing from notes or URLs.
          const board = inventory(sources, space, repo, active.repoId);
          for (const i of active.queue) {
            trim(i);
            i.fetchedAt ??= active.until;
            if (board.gaps.length) {
              i.reconciliation = 'unresolved';
              continue;
            }
            const matches = board.links.filter((l) => same(l, i));
            const typed = matches.filter((l) => !l.passive);
            const saved = i.taskId ?? (i.linked.length === 1 ? i.linked[0] : undefined);
            if (typed.length === 1 && (!saved || saved === typed[0].taskId)) {
              i.taskId = typed[0].taskId;
              i.linked = [i.taskId];
              i.references = matches.map((l) => l.taskId);
              i.reconciliation = 'existing';
              if (i.pending) i.pending = false;
            } else if (saved && !i.pending) {
              // Preserve the known card, but never authorize a changed link.
              i.taskId = saved;
              i.reconciliation = 'unresolved';
            }
            if (i.pending) i.addition = 'added';
            else if (active.phase !== 'additions' && i.reconciliation === 'new') i.addition = 'declined';
          }
          log.open(key(active.repoId), active, clock(), 'import');
          // Import actual dispositions only. Never fabricate a run or proof.
          for (const i of active.queue) {
            if (i.decision) log.append(active.roundId, clock(), i.decision, i, 'legacy');
            if (i.decision === 'skip') (j.skips ??= []).push(identity(i));
          }
        }
        save(j);
      }
      if (j.initial === undefined && j.through === undefined) {
        j.initial = Math.max(0, clock() - 86400000);
        save(j);
      }
      return j;
    });
    if (prior.active) return { ...summary(prior.active), resumed: true, requests: 0 };
    if (prior.scan && action === 'open') return partial(prior);
    const since = prior.through === undefined ? prior.initial! : Math.floor(prior.through / 1000) * 1000;
    const snapshot = await preview(space, query(since), true, {
      scan: prior.scan?.stopped ? undefined : prior.scan,
    });
    return store.writeBatch(() => {
      const journal = read();
      if (journal.active && action === 'open')
        return { ...summary(journal.active), resumed: true, requests: 0 };
      valid(
        !journal.active &&
          journal.last === prior.last &&
          journal.token === prior.token &&
          snapshot.until >= (journal.through ?? since) &&
          (!journal.repoId || !snapshot.repoId || journal.repoId === snapshot.repoId),
        'Round scope changed',
      );
      if (journal.scan?.stopped) retainArrivals(journal, internal);
      if (snapshot.repoId && !journal.repoId) {
        const existing = store.roundCheckpoint(key(snapshot.repoId));
        if (existing) {
          const old: Journal = JSON.parse(existing);
          valid(
            !old.active && !old.scan && reviewerPlan().steps.length,
            'Repository changed. Revalidate reviewer binding and resolve previous round.',
          );
          save(old);
          return { phase: 'revalidated', authority: 'none' };
        }
        journal.repoId = snapshot.repoId;
      }
      if (!snapshot.complete) {
        if (snapshot.scan) {
          journal.scan = snapshot.scan;
          journal.token = randomUUID();
          save(journal);
          return { ...partial(journal), requests: snapshot.requests };
        }
        return { ...snapshot, queue: [], changes: [], phase: 'incomplete' };
      }
      delete journal.scan;
      delete journal.token;
      const seen = new Set(journal.boundary);
      const skipped = new Set(journal.skips);
      const queue: Item[] = snapshot.queue
        .filter((i) => !seen.has(observation(i)))
        .map((i) => trim({ ...i, fetchedAt: i.fetchedAt ?? snapshot.until }));
      for (const i of queue) {
        if (i.linked.length === 1) i.taskId = i.linked[0];
        if (skipped.has(identity(i))) {
          i.decision = 'skip';
          if (i.reconciliation === 'new') i.addition = 'declined';
        }
      }
      for (const saved of journal.recovery ?? []) {
        let i = queue.find((i) => same(saved, i));
        if (!i) {
          i = {
            kind: saved.kind,
            number: saved.number,
            at: 0,
            event: 'recovered',
            fetchedAt: 0,
            requiresRefresh: true,
            author: '',
            title: '',
            external: null,
            open: false,
            linked: [],
            references: [],
            reconciliation: 'unresolved',
            stale: true,
            url: 'https://github.com/' + repo + (saved.kind === 'pr' ? '/pull/' : '/issues/') + saved.number,
          };
          queue.push(i);
        }
        if (saved.pending) {
          i.pending = true;
          i.taskId = saved.taskId;
          i.addition = 'added';
        }
      }
      if (space === 'sdk-on-call' && repo === 'expo/expo') {
        const priority = (i: Item) => Number(i.author.toLowerCase() === 'juliusmarminge');
        queue.sort((a, b) => priority(b) - priority(a));
      }
      const round: Round = {
        ...snapshot,
        queue,
        plan: reviewerPlan(),
        token: randomUUID(),
        roundId: randomUUID(),
        phase: 'additions',
        refreshes: 0,
      };
      advance(round);
      log.open(key(round.repoId), round, clock());
      journal.initial = since;
      journal.repoId = round.repoId;
      journal.active = round;
      save(journal);
      return summary(round);
    });
  }
  let refreshed: Snapshot | undefined;
  if (action === 'refresh') {
    // Debit before I/O. Lost replies and concurrent submissions count against the cap.
    const batch = store.writeBatch(() => {
      const j = read(),
        r = j.active;
      valid(r && r.roundId && token === r.token, 'Stale round. Resume the round.');
      valid(r.refreshes < 6, 'Refresh limit reached. Park or carry blocked items.');
      const first = r.phase === 'additions' ? proposed(r) : [current(r)].filter((i): i is Item => !!i);
      const rows = [
        ...new Set([
          ...first,
          ...r.queue.filter(
            (i) => !i.decision && !i.carried && (!i.fetchedAt || clock() - i.fetchedAt > 15 * 60_000),
          ),
        ]),
      ]
        .filter((i) => !i.decision)
        .slice(0, 50);
      valid(rows.length, 'No subjects to refresh');
      r.refreshes++;
      log.append(r.roundId, clock(), 'refresh-request');
      save(j);
      return { since: r.since, refresh: rows.map(({ kind, number }) => ({ kind, number })) };
    });
    refreshed = await preview(space, query(batch.since), true, { refresh: batch.refresh });
  }
  return store.writeBatch(() => {
    const journal = read();
    if (action === 'cancel' && journal.scan && token && journal.token === token) {
      retainArrivals(journal, internal);
      delete journal.scan;
      delete journal.token;
      journal.last = randomUUID();
      save(journal);
      return { phase: 'cancelled', through: journal.through, authority: 'none' };
    }
    const round = journal.active;
    valid(
      round && round.roundId && typeof token === 'string' && token === round.token,
      'Stale round. Resume the round.',
    );
    valid(round.plan.definitionId !== undefined || action === 'cancel', 'Stale round. Resume the round.');
    const item = current(round);
    if (action === 'cancel') {
      const unresolved = pending(round).map(({ taskId, url }) => ({ taskId, url }));
      log.append(round.roundId, clock(), 'cancel');
      journal.recovery = recovery(round, journal.recovery ?? []);
      delete journal.active;
      journal.last = randomUUID();
      save(journal);
      return {
        phase: 'cancelled',
        unresolved: unresolved.slice(0, 20),
        unresolvedCount: unresolved.length,
        through: journal.through,
        authority: 'none',
      };
    }
    if (action === 'finish') {
      valid(round.phase === 'finish' && !pending(round).length, 'Finish decisions and links first');
      const floor = Math.floor(round.until / 1000) * 1000;
      const boundary = round.queue.filter((i) => i.at >= floor).map(observation);
      if (journal.through !== undefined && journal.through >= floor)
        boundary.push(...(journal.boundary ?? []));
      valid(!round.queue.some((i) => i.parked), 'Revisit parked items first');
      const issues = round.queue.filter((i) => i.kind === 'issue' && !i.carried && i.taskId);
      for (const i of issues) log.append(round.roundId, clock(), 'handoff', i, 'tracking');
      log.append(round.roundId, clock(), 'finish');
      save({
        repoId: round.repoId,
        through: round.until,
        boundary: [...new Set(boundary)],
        last: randomUUID(),
        recovery: recovery(round),
      });
      return {
        phase: 'finished',
        through: round.until,
        authority: 'none',
        roundId: round.roundId,
        issueHandoffCount: issues.length,
        issueHandoffs: issues.slice(0, 20).map(({ taskId, url, number }) => ({ taskId, url, number })),
      };
    }
    if (round.phase === 'additions' && (action === 'add' || action === 'decline')) {
      for (const i of proposed(round)) {
        if (action === 'add')
          valid(fresh(round.repoId, i), 'Round preview expired or changed. Refresh and reconfirm.');
        else {
          i.addition = 'declined';
          log.append(round.roundId, clock(), 'decline', i);
        }
      }
      if (action === 'add') {
        const board = inventory(sources, space, repo, round.repoId);
        valid(!board.gaps.length, 'Round evidence incomplete');
        for (const i of proposed(round)) {
          valid(
            !board.links.some((l) => l.kind === i.kind && l.number === i.number),
            'Board links changed. Cancel and reopen.',
          );
          const id = 'round-' + digest([key(round.repoId), i.kind, i.number]).slice(0, 32);
          valid(!store.get(id), 'Board links changed. Cancel and reopen.');
          store.createAndPlace(
            {
              action: 'create',
              operation: 'create-' + id,
              id,
              kind: 'task',
              title: '#' + i.number + ' ' + i.title.trim(),
              description: {
                context: '',
                goal: '',
                acceptanceCriteria: '',
                repository: repo,
                links: [i.url],
              },
            },
            space,
            'place-' + id,
          );
          i.taskId = id;
          i.pending = true;
          i.addition = 'added';
          log.append(round.roundId, clock(), 'add', i);
        }
      }
      advance(round);
    } else if (action === 'link' && pending(round).length) {
      // Use one durable operation per task. The observer can need a later
      // retry to resolve first-use links. Never recreate the task on retry.
      const i = pending(round).sort((a, b) => (a.attempts ?? 0) - (b.attempts ?? 0))[0];
      i.attempts = (i.attempts ?? 0) + 1;
      const board = inventory(sources, space, repo, round.repoId);
      const placement = store.getPlacement(space, i.taskId!);
      valid(
        !board.gaps.length && placement && !('removed' in placement),
        'Reconcile missing registration or placement',
      );
      const matches = board.links.filter((l) => l.kind === i.kind && l.number === i.number && !l.passive);
      valid(
        matches.every((l) => l.taskId === i.taskId),
        'Board links changed. Cancel and reopen.',
      );
      const command = {
        action: i.kind === 'pr' ? 'link-pr' : 'link-issue',
        taskId: i.taskId,
        revision: 0,
        operation: 'follow-' + i.taskId,
        ref: i.url,
        ...(i.kind === 'pr' ? { kind: 'tracking' } : {}),
      };
      const receipt = matches.length
        ? { status: 'linked' }
        : (github(sources, space, 'round-' + digest(scope).slice(0, 32), command) as { status: string });
      i.pending = receipt.status !== 'linked';
      if (!i.pending) {
        const typed = inventory(sources, space, repo, round.repoId).links.filter(
          (l) => same(l, i) && !l.passive,
        );
        i.pending = typed.length !== 1 || typed[0].taskId !== i.taskId;
        if (!i.pending) {
          i.linked = [i.taskId!];
          i.reconciliation = 'existing';
        }
      }
      log.append(round.roundId, clock(), 'link', i, i.pending ? 'pending' : 'linked');
    } else if (action === 'refresh' && refreshed) {
      valid(refreshed.repoId === round.repoId && refreshed.complete, 'Incomplete refresh. Retry or park.');
      for (const row of refreshed.queue) {
        const i = round.queue.find((i) => same(i, row));
        if (!i || i.decision || i.carried) continue;
        Object.assign(
          i,
          trim({ ...row, event: i.requiresRefresh ? row.event : i.event, requiresRefresh: false }),
        );
        if (!i.pending) i.taskId = i.linked.length === 1 ? i.linked[0] : undefined;
        if (!i.open || (i.kind === 'pr' && (i.draft || !i.external))) i.addition = 'declined';
        delete i.offer;
        log.append(round.roundId, clock(), 'refresh', i, fresh(round.repoId, i) ? 'fresh' : 'blocked');
      }
      if (round.phase !== 'working') advance(round);
    } else if (action === 'repin' && round.phase !== 'working') {
      round.plan = reviewerPlan();
      valid(round.plan.steps.length, 'No saved SDK reviewer workflow');
      log.append(
        round.roundId,
        clock(),
        'repin',
        undefined,
        round.plan.definitionId + '@' + round.plan.version,
      );
      advance(round);
    } else if (action === 'reconcile') {
      const i = pending(round)[0] ?? item;
      valid(i);
      const board = inventory(sources, space, repo, round.repoId);
      const typed = board.links.filter((l) => same(l, i) && !l.passive);
      valid(!board.gaps.length && typed.length === 1, 'Resolve tracking links on the board first');
      i.taskId = typed[0].taskId;
      i.pending = false;
      i.linked = [i.taskId];
      i.reconciliation = 'existing';
      log.append(round.roundId, clock(), 'reconcile', i);
    } else if ((action === 'park' || action === 'carry') && round.phase !== 'working') {
      const i = round.phase === 'additions' ? proposed(round)[0] : item;
      valid(i);
      i.parked = action === 'park';
      i.carried = action === 'carry';
      delete i.offer;
      log.append(round.roundId, clock(), action, i, 'blocked-refresh');
      round.queue.splice(round.queue.indexOf(i), 1);
      round.queue.push(i);
      advance(round);
    } else if (
      item &&
      ((action === 'offer' && round.phase === 'next') || (action === 'reoffer' && round.phase === 'offered'))
    ) {
      const { previous, reason } = reviewOffer(round, item);
      item.conflict = reason;
      item.offer = previous ? { ...previous, title: previous.title.slice(0, 200) } : undefined;
      log.append(round.roundId, clock(), 'offer', { ...item, runId: item.offer?.runId }, item.offer?.stage);
      round.phase = 'offered';
    } else if (
      item &&
      round.phase === 'offered' &&
      ['skip', 'workflow', 'resume', 'rereview', 'adopt'].includes(action)
    ) {
      if (action === 'skip') {
        item.decision = 'skip';
        (journal.skips ??= []).push(identity(item));
        log.append(round.roundId, clock(), 'skip', item);
        advance(round);
      } else {
        valid(fresh(round.repoId, item) && item.head, 'PR changed. Refresh and offer again.');
        const { previous, reason } = reviewOffer(round, item);
        valid(
          !reason &&
            !item.conflict &&
            previous?.unverified === item.offer?.unverified &&
            previous?.runId === item.offer?.runId &&
            previous?.terminal === item.offer?.terminal,
          'Attempt changed. Refresh and offer again.',
        );
        valid(
          item.pending || item.reconciliation === 'existing' || item.reconciliation === 'new',
          'Reconcile tracking links before starting.',
        );
        const board = inventory(sources, space, repo, round.repoId);
        const matches = board.links.filter((l) => same(l, item));
        const typed = matches.filter((l) => !l.passive);
        valid(
          !board.gaps.length &&
            (item.pending
              ? matches.every((l) => l.taskId === item.taskId)
              : item.taskId
                ? typed.length === 1 && typed[0].taskId === item.taskId
                : !matches.length),
          'Tracking links changed. Reconcile before starting.',
        );
        if (previous && !previous.terminal) {
          if (previous.unverified) {
            valid(action === 'adopt', 'Confirm adoption of the legacy review first');
            store.runIndex().adopt(operator, space, previous.runId, round.repoId, item.taskId);
            item.offer = attempt(round, item);
          } else valid(action === 'resume', 'Resume existing run ' + previous.runId);
          item.runTaskId = previous.taskId;
          item.runId = previous.runId;
        } else {
          valid(previous ? action === 'rereview' : action === 'workflow', 'Request re-review explicitly');
          valid(round.plan.definitionId && round.plan.steps.length, 'No saved SDK reviewer workflow');
          const run = startReviewer(
            store,
            operator,
            space,
            round.plan.definitionId,
            round.plan.version,
            { repo, pr: item.url, head: item.head },
            'round-' + digest([scope, token]).slice(0, 32),
            {
              repoId: round.repoId,
              number: item.number,
              roundId: round.roundId,
              trackingTaskId: item.taskId,
            },
          );
          item.runTaskId = run.taskId;
          item.runId = run.id;
        }
        log.append(round.roundId, clock(), action, item);
        item.decision = action as Item['decision'];
        round.phase = 'working';
      }
    } else if (item && action === 'done' && round.phase === 'working') {
      item.decision = 'done';
      log.append(
        round.roundId,
        clock(),
        'done',
        item,
        !item.runId ? 'legacy' : attempt(round, item)?.terminal ? 'terminal' : 'handoff',
      );
      advance(round);
    } else throw Error('Unexpected round step. Resume the round.');
    round.token = randomUUID();
    save(journal);
    return { ...summary(round), requests: refreshed?.requests ?? 0 };
  });
}

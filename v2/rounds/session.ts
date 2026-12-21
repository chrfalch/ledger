import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { preference } from '../preferences/store.js';
import type { Sources } from '../server/changes.js';
import { github } from '../server/github.js';
import { prSnapshot } from '../follow/merge.js';
import { access } from '../server/pr-inbox.js';
import { parseReference } from '../follow/reference.js';
import { workflow } from '../procedures/shared.js';
import { steps } from '../procedures/steps.js';
import { reviewerDefinition, startReviewer } from '../procedures/repeat.js';
import { inventory } from './inventory.js';
import { digest } from './preview.js';
import type { previewService } from './live.js';

type Preview = ReturnType<typeof previewService>;
type Snapshot = Awaited<ReturnType<Preview>>;
type Item = Snapshot['queue'][number] & {
  taskId?: string;
  runTaskId?: string;
  runId?: string;
  pending?: boolean;
  attempts?: number;
  decision?: 'skip' | 'workflow' | 'done';
};
type Round = Omit<Snapshot, 'queue'> & {
  queue: Item[];
  token: string;
  phase: 'additions' | 'next' | 'offered' | 'working' | 'finish';
  plan:
    | { definitionId: string; version: number; steps: string[] }
    | { version: number; steps: (keyof typeof steps)[] };
};
type Journal = {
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
const identity = (item: Item) => [item.kind, item.number, item.at, item.head].join(':');
const current = (round: Round) =>
  round.queue.find((item) => item.kind === 'pr' && (!item.decision || item.decision === 'workflow'));
const pending = (round: Round) => round.queue.filter((i) => i.pending);
const proposed = (round: Round) => round.queue.filter((i) => i.reconciliation === 'new');

// Every writer rechecks the exact pending transition under the planning lock.
// Network discovery always happens outside this transaction.
export async function session(
  sources: Sources,
  preview: Preview,
  operator: string,
  file: string,
  space: string,
  input: { repo: string; action: string; token?: string },
  authorize = () => {},
  clock = Date.now,
) {
  const { store } = sources;
  valid(
    input &&
      typeof input.repo === 'string' &&
      typeof input.action === 'string' &&
      Object.keys(input).every((k) => ['repo', 'action', 'token'].includes(k)),
  );
  const { repo, action, token } = input;
  valid(parseReference(repo + '#1').repo === repo);
  const scope = JSON.stringify([operator, space, repo]);
  const reviewer = { repo, role: 'reviewer', context: 'sdk-duty' };
  function reviewerPlan(): Round['plan'] {
    const template = reviewerDefinition(store, operator, space, repo);
    // Retirement is a deliberate opt-out, not an invitation to reactivate
    // the superseded private procedure.
    if (template) return {
      definitionId: template.id,
      version: template.version,
      steps: template.retired ? [] : template.plan.children?.map(child => child.title) ?? [template.plan.title],
    };
    return workflow(file, operator, [repo], { ...reviewer, action: 'history' }).current!;
  }
  function summary(round: Round, prompt = false) {
    // Resolve guidance for this response only. A resumed round keeps its
    // approved plan and queue, but never retains removed preference text.
    const result = preference(join(dirname(file), 'operator-preferences.sqlite'), operator, [repo], {
      ...reviewer,
      guidance: true,
      action: 'effective',
    });
    valid('effective' in result && result.effective, 'Missing round guidance');
    const item = current(round);
    return {
      ...round,
      guidance: result.effective,
      additions: round.phase === 'additions' ? proposed(round).map((i) => i.url) : [],
      pendingLinks: pending(round).map((i) => i.url),
      current: item,
      ...(prompt ? { choices: ['Workflow', 'Skip'] } : {}),
      ...(round.phase === 'working' ? {
        instructions: item?.runTaskId
          ? ['Resume task tree ' + item.runTaskId + ' at the pinned PR head. Check outstanding steps and approvals.']
          : 'definitionId' in round.plan ? [] : round.plan.steps.map((s) => steps[s]),
      } : {}),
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
    return JSON.parse(store.roundCheckpoint(scope) ?? '{}');
  }
  const save = (j: Journal) => store.roundCheckpoint(scope, JSON.stringify(j));
  if (action === 'open') {
    valid(token === undefined);
    const prior = store.writeBatch(() => {
      const journal = read();
      if (journal.initial === undefined && journal.through === undefined) {
        journal.initial = Math.max(0, clock() - 86400000);
        save(journal);
      }
      return journal;
    });
    if (prior.active) return { ...summary(prior.active), resumed: true, requests: 0 };
    // GitHub timestamps have whole-second precision. Re-read the boundary
    // second and suppress only the exact observations already handled.
    const since = prior.through === undefined ? prior.initial! : Math.floor(prior.through / 1000) * 1000;
    const snapshot = await preview(
      space,
      new URLSearchParams({ repo, since: String(since) }).toString(),
      true,
    );

    return store.writeBatch(() => {
      const journal = read();
      if (journal.active) return { ...summary(journal.active), resumed: true, requests: 0 };
      if (!snapshot.complete) {
        return { ...snapshot, phase: 'incomplete' };
      }
      valid(
        journal.last === prior.last &&
          snapshot.until >= (journal.through ?? since) &&
          (!journal.repoId || journal.repoId === snapshot.repoId),
        'Round scope changed',
      );
      const seen = new Set(journal.boundary);
      const queue: Item[] = snapshot.queue.filter((i) => !seen.has(identity(i)));
      if (space === 'sdk-on-call' && repo === 'expo/expo') {
        const priority = (i: Item) => Number(i.author.toLowerCase() === 'juliusmarminge');
        queue.sort((a, b) => priority(b) - priority(a));
      }
      const plan = reviewerPlan();
      const round: Round = { ...snapshot, queue, plan, token: randomUUID(), phase: 'additions' };
      if (!proposed(round).length) round.phase = current(round) ? 'next' : 'finish';
      journal.initial = since;
      journal.repoId = round.repoId;
      journal.active = round;
      save(journal);
      return summary(round);
    });
  }
  return store.writeBatch(() => {
    const journal = read();
    const round = journal.active;
    valid(round && typeof token === 'string' && token === round.token, 'Stale round. Resume the round.');
    const item = current(round);
    if (action === 'cancel') {
      const unresolved = pending(round).map(({ taskId, url }) => ({ taskId, url }));
      delete journal.active;
      journal.last = randomUUID();
      save(journal);
      return { phase: 'cancelled', unresolved, through: journal.through, authority: 'none' };
    }
    if (action === 'finish') {
      valid(round.phase === 'finish' && !pending(round).length, 'Finish decisions and links first');
      const floor = Math.floor(round.until / 1000) * 1000;
      const boundary = round.queue.filter((i) => i.at >= floor).map(identity);
      if (journal.through !== undefined && journal.through >= floor)
        boundary.push(...(journal.boundary ?? []));
      save({ repoId: round.repoId, through: round.until, boundary, last: token });
      return { phase: 'finished', through: round.until, authority: 'none' };
    }
    if (round.phase === 'additions' && (action === 'add' || action === 'decline')) {
      if (action === 'add') {
        valid(clock() - round.until <= 15 * 60_000, 'Round preview expired. Cancel and reopen.');
        const board = inventory(sources, space, repo, round.repoId);
        valid(!board.gaps.length, 'Round evidence incomplete');
        for (const i of proposed(round)) {
          valid(
            !board.links.some((l) => l.kind === i.kind && l.number === i.number),
            'Board links changed. Cancel and reopen.',
          );
          const id = 'round-' + digest([scope, round.repoId, i.kind, i.number]).slice(0, 32);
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
        }
      }
      round.phase = item ? 'next' : 'finish';
    } else if (action === 'link' && pending(round).length) {
      // Use one durable operation per task. The observer can need a later
      // retry to resolve first-use links. Never recreate the task on retry.
      const i = pending(round).sort((a, b) => (a.attempts ?? 0) - (b.attempts ?? 0))[0];
      i.attempts = (i.attempts ?? 0) + 1;
      const matches = inventory(sources, space, repo, round.repoId).links.filter(
        (l) => l.kind === i.kind && l.number === i.number && !l.passive,
      );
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
    } else if (item && action === 'offer' && round.phase === 'next') {
      round.phase = 'offered';
    } else if (item && round.phase === 'offered' && (action === 'skip' || action === 'workflow')) {
      if (action === 'workflow') {
        valid(round.plan.steps.length, 'No saved SDK reviewer workflow');
        // Existing private checkpoints keep their original semantics. An
        // older offer cannot implicitly authorise creation of a board tree.
        if ('definitionId' in round.plan) {
          const latest = reviewerDefinition(store, operator, space, repo);
          valid(latest && !latest.retired && latest.id === round.plan.definitionId &&
            latest.version === round.plan.version, 'Workflow changed. Cancel and reopen.');
        } else {
          const latest = workflow(file, operator, [repo], { ...reviewer, action: 'history' });
          valid(latest.current?.version === round.plan.version, 'Workflow changed. Cancel and reopen.');
        }
        const record = access(sources.inboxFile, false, (inbox) =>
          inbox.get({ repoId: round.repoId!, number: item.number }),
        );
        const observed = prSnapshot(record ?? undefined, clock());
        const newer = record?.gapAt != null || (observed.observedAt ?? 0) > round.until;
        valid(
          newer
            ? observed.fresh && observed.head === item.head && observed.state === 'open'
            : clock() - round.until <= 15 * 60_000 && clock() >= round.until,
          'PR changed. Cancel and reopen.',
        );
        if ('definitionId' in round.plan) {
          valid(item.head && /^[a-f0-9]{40}$/.test(item.head), 'PR changed. Cancel and reopen.');
          // The run and journal commit under one writer lock. On an
          // uncertain reply, resume the saved run rather than starting over.
          const run = startReviewer(store, operator, space, round.plan.definitionId, round.plan.version,
            { repo, pr: item.url, head: item.head }, 'round-' + digest([scope, token]).slice(0, 32));
          item.runTaskId = run.taskId;
          item.runId = run.id;
        }
      }
      item.decision = action;
      round.phase = action === 'workflow' ? 'working' : current(round) ? 'next' : 'finish';
    } else if (item && action === 'done' && round.phase === 'working') {
      item.decision = 'done';
      round.phase = current(round) ? 'next' : 'finish';
    } else throw Error('Unexpected round step. Resume the round.');
    round.token = randomUUID();
    save(journal);
    return summary(round, action === 'offer');
  });
}

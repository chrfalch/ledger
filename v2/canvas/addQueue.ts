import { useSyncExternalStore } from 'react';
import { parseReference } from '../follow/reference.js';
import type { Add } from './addInput.js';
import { editGithub, loadEntry, loadIssues, loadNpm, loadPrLinks, prerequisite, Rejected, resolvePr, send, sendNpm, sendPr, uuid, type ResolvedPr } from './api.js';
import { keep, recover } from './drafts.js';

// What the operator chose to add. A choice can wait for GitHub or fail on its
// own. It outlives the panel, and it is never added twice.
export type AddJob = Add & {
  space: string; for: string; to: string;
  key: string; operation: string; base?: string; tries: number;
  status: 'waiting' | 'failed'; error?: string;
  /** It may have been saved. A reload also ends up here. */
  unsure?: boolean;
};
type Of<T extends Add['type']> = Extract<AddJob, { type: T }>;

let jobs: readonly AddJob[] = [];
const active = new Set<string>();
const resting = new Set<string>();
let timer: number | undefined;
const listeners = new Set<() => void>();
const readers = new Set<(job: AddJob) => void>();
export const useAddJobs = () => useSyncExternalStore(listener => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}, () => jobs);
export function onAdded(reader: (job: AddJob) => void) {
  readers.add(reader);
  return () => { readers.delete(reader); };
}

function set(next: readonly AddJob[]) {
  jobs = next;
  keep('pr-links', jobs.length ? jobs : undefined);
  listeners.forEach(listener => listener());
}
const patch = (job: AddJob, change: Partial<Pick<AddJob, 'status' | 'error' | 'tries' | 'base' | 'operation' | 'unsure'>>) =>
  set(jobs.map(other => other.key === job.key ? { ...other, ...change } : other));

export function addAll(scope: Pick<AddJob, 'space' | 'for' | 'to'>, added: Add[]) {
  set([...jobs, ...added.map((add): AddJob => ({ ...add, ...scope, key: uuid(), operation: uuid(), tries: 0, status: 'waiting' }))]);
  run();
}
export const dropAdd = (job: AddJob) => set(jobs.filter(other => other.key !== job.key));
export function retryAdd(job: AddJob) {
  patch(job, { status: 'waiting', error: undefined, unsure: undefined, tries: 0 });
  run();
}

/** False while GitHub evidence is pending. */
async function pull(job: Of<'pull'>): Promise<boolean> {
  const { space, for: task, url, kind, condition = 'merge' } = job;
  const { repo, number } = parseReference(url);
  const find = (links: Awaited<ReturnType<typeof loadPrLinks>>) => links.links.find(({ pr }) => pr.number === number && pr.repo.toLowerCase() === repo);
  let state = await loadPrLinks(space, task);
  const old = find(state);
  if (!old || old.removed) {
    const revision = old?.revision ?? 0;
    const known = await resolvePr(space, task, url).catch(error => {
      if (error instanceof Rejected && error.message.startsWith('Follow or refresh')) return undefined;
      throw error;
    });
    const local = ({ base, ...pr }: ResolvedPr) => sendPr(space, { action: 'link-pr', operation: job.operation, taskId: task, revision, pr,
      ...(kind === 'delivery' ? { kind, condition, base } : { kind }) }).then(() => true, error => {
      // What Ledger has can lack the reviews or checks this needs. Then GitHub is asked.
      if (error instanceof Rejected && error.message.startsWith('Refresh ')) return false;
      throw error;
    });
    if (!known || !await local(known)) {
      const ask = (base = job.base) => editGithub(space, task, { action: 'link-pr', operation: job.operation, revision, ref: url, kind,
        ...(kind === 'delivery' && { condition, ...(base && { base }) }) });
      let answer = await ask();
      // The operator chose what the task waits for. GitHub names the branch.
      if (answer.status === 'pending' && kind === 'delivery' && answer.base && !job.base) {
        patch(job, { base: answer.base });
        answer = await ask(answer.base);
      }
      if (answer.status === 'pending') return false;
    }
    state = await loadPrLinks(space, task);
  } else if (job.localWork && (old.kind !== kind || (kind === 'delivery' && old.condition !== condition)))
    throw new Rejected('It is already on the task. Change it in the list above');
  // "Merging it finishes this task" also says that no other work is left. An
  // open task can have more to do, so there the operator says so separately.
  const handoff = state.handoffs[0];
  if (kind === 'delivery' && !job.localWork && !handoff?.localWorkComplete) await sendPr(space, { action: 'set-pr-handoff', operation: uuid(),
    taskId: task, revision: handoff?.revision ?? 0, localWorkComplete: true });
  return true;
}

async function issue({ space, for: task, ref, operation }: Of<'issue'>) {
  const old = (await loadIssues(space, task)).find(link => link.repo.toLowerCase() + '#' + link.number === ref);
  if (old && !old.removed) return true;
  return (await editGithub(space, task, { action: 'link-issue', operation, ref, revision: old?.revision ?? 0 })).status !== 'pending';
}

async function npm({ space, for: task, name, version, kind, operation }: Of<'npm'>) {
  const old = (await loadNpm(space, task)).find(link => link.name === name && link.version === version);
  if (old && !old.removed) {
    if (old.kind !== kind) throw new Rejected('It is already on the task. Change it in the list above');
    return;
  }
  await sendNpm(space, { action: 'link-npm', operation, taskId: task, name, version, kind, revision: old?.revision ?? 0 });
}

// Someone else may save between the read and the write. Reading again is safe,
// since the read shows whether this change is there already.
async function latest(attempt: () => Promise<void>) {
  for (let left = 4; ; left--) try { return await attempt(); } catch (error) {
    if (!(error instanceof Rejected) || error.message !== 'Stale revision' || !left) throw error;
  }
}

const link = ({ space, for: task, url }: Of<'link'>) => latest(async () => {
  const item = (await loadEntry(space, task))?.item;
  if (!item) throw new Rejected('This task is no longer in this space');
  const description = item.description ?? { goal: '', context: '', acceptanceCriteria: '', links: [] };
  if (description.links.includes(url)) return;
  await send({ action: 'set-description', operation: uuid(), id: task, revision: item.revision, description: { ...description, links: [...description.links, url] } });
});

const order = ({ space, task, after }: Of<'order'>) => latest(async () => {
  const entry = await loadEntry(space, task);
  if (!entry) throw new Rejected('That task is no longer in this space');
  if (!entry.dependencyIds?.includes(after)) await send(prerequisite('add-dependency', entry, after));
});

async function perform(job: AddJob): Promise<boolean | void> {
  switch (job.type) {
    case 'pull': return pull(job);
    case 'issue': return issue(job);
    case 'npm': return npm(job);
    case 'link': return link(job);
    case 'order': return order(job);
    // The same operation and row cannot make a second subtask.
    case 'subtask': await send({ action: 'create-row', operation: job.operation, parentId: job.for, rowId: job.key, revision: 0, title: job.title, link: null });
  }
}

async function start(job: AddJob, lane: string) {
  active.add(lane);
  try {
    if (await perform(job) !== false) {
      dropAdd(job);
      readers.forEach(reader => reader(job));
    } else if (job.tries >= 8) patch(job, { status: 'failed', error: 'GitHub has not answered yet.' });
    else {
      resting.add(job.key);
      patch(job, { tries: job.tries + 1 });
    }
  } catch (error) {
    const reason = (error as Error).message.replace(/\.?$/, '.');
    patch(job, { status: 'failed', ...(error instanceof Rejected ? { operation: uuid(), base: undefined, error: plain(reason) } :
      { unsure: true, error: `Not confirmed. ${reason} Trying again will not add it twice.` }) });
  }
  active.delete(lane);
  run();
}
const plain = (reason: string) => reason.includes('would create a cycle') ? 'The two tasks would wait for each other.' :
  reason.startsWith('Register this repository') ? 'Add its repository to this space first.' : reason;

// One slow answer must not hold back the rest. Subtasks keep their order, and
// links share one description.
function run() {
  for (const job of jobs) {
    const lane = job.type === 'subtask' || job.type === 'link' ? job.type + job.for : job.key;
    if (job.status === 'waiting' && !resting.has(job.key) && !active.has(lane)) void start(job, lane);
  }
  // GitHub is read about once a minute.
  if (resting.size) timer ??= window.setTimeout(() => { timer = undefined; resting.clear(); run(); }, 15_000);
}

// The new-task window used to keep only pull requests here.
type OldPull = Omit<Of<'pull'>, 'type' | 'key' | 'for' | 'to'> & { task: string; name: string };
const restore = () => recover<(AddJob | OldPull)[]>('pr-links', found => {
  const known = found.map((job): AddJob => ({ ...'type' in job ? job : { ...job, type: 'pull' as const, for: job.task, to: job.name, key: job.operation },
    ...(job.unsure && { status: 'waiting', unsure: undefined }) }));
  set([...jobs, ...known.filter(job => !jobs.some(other => other.key === job.key))]);
  run();
  return true;
});
void restore();
setTimeout(restore, 3000);

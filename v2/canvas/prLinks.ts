import { useSyncExternalStore } from 'react';
import { parseReference } from '../follow/reference.js';
import { editGithub, loadPrLinks, Rejected, resolvePr, sendPr, uuid } from './api.js';
import { keep, recover } from './drafts.js';

// PR choices made in the new-task window. The task exists first. Linking can
// wait for GitHub or fail on its own, and never takes the task with it.
export type PullJob = {
  space: string; task: string; name: string; url: string; kind: 'delivery' | 'tracking';
  operation: string; base?: string; tries: number;
  status: 'waiting' | 'failed'; error?: string;
};

let jobs: readonly PullJob[] = [];
let running = false;
let timer: number | undefined;
const listeners = new Set<() => void>();
export const usePullJobs = () => useSyncExternalStore(listener => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}, () => jobs);

const same = (a: PullJob, b: PullJob) => a.task === b.task && a.url === b.url;
function set(next: readonly PullJob[]) {
  jobs = next;
  keep('pr-links', jobs.length ? jobs : undefined);
  listeners.forEach(listener => listener());
}
const patch = (job: PullJob, change: Partial<PullJob>) =>
  set(jobs.map(other => same(other, job) ? { ...other, ...change } : other));

export function linkPulls(added: Pick<PullJob, 'space' | 'task' | 'name' | 'url' | 'kind'>[]) {
  set([...jobs, ...added.map((job): PullJob => ({ ...job, operation: uuid(), tries: 0, status: 'waiting' }))]);
  void run();
}
export const dropPull = (job: PullJob) => set(jobs.filter(other => !same(other, job)));
export function retryPull(job: PullJob) {
  patch(job, { status: 'waiting', error: undefined, tries: 0 });
  void run();
}

/** False while GitHub evidence is pending. Reads first, so a repeat after a lost reply is safe. */
async function link(job: PullJob): Promise<boolean> {
  const { space, task, url, kind } = job;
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
    if (known) {
      const { base, ...pr } = known;
      await sendPr(space, { action: 'link-pr', operation: job.operation, taskId: task, revision, pr,
        ...(kind === 'delivery' ? { kind, condition: 'merge', base } : { kind }) });
    } else {
      const ask = (base = job.base) => editGithub(space, task, { action: 'link-pr', operation: job.operation, revision, ref: url, kind,
        ...(kind === 'delivery' && { condition: 'merge' as const, ...(base && { base }) }) });
      let answer = await ask();
      // The operator chose to finish on merge. GitHub names the branch.
      if (answer.status === 'pending' && kind === 'delivery' && answer.base && !job.base) {
        patch(job, { base: answer.base });
        answer = await ask(answer.base);
      }
      if (answer.status === 'pending') return false;
    }
    state = await loadPrLinks(space, task);
  }
  // "Merging it finishes this task" also says that no other work is left.
  const handoff = state.handoffs[0];
  if (kind === 'delivery' && !handoff?.localWorkComplete) await sendPr(space, { action: 'set-pr-handoff', operation: uuid(),
    taskId: task, revision: handoff?.revision ?? 0, localWorkComplete: true });
  return true;
}

async function run() {
  if (running) return;
  running = true;
  clearTimeout(timer);
  for (const job of jobs.filter(other => other.status === 'waiting')) {
    try {
      if (await link(job)) dropPull(job);
      else if (job.tries >= 8) patch(job, { status: 'failed', error: 'GitHub has not answered yet.' });
      else patch(job, { tries: job.tries + 1 });
    } catch (error) {
      patch(job, { status: 'failed', error: (error as Error).message.replace(/\.?$/, '.'), ...(error instanceof Rejected && { operation: uuid(), base: undefined }) });
    }
  }
  running = false;
  // GitHub is read about once a minute.
  if (jobs.some(job => job.status === 'waiting')) timer = window.setTimeout(run, 15_000);
}

const restore = () => recover<PullJob[]>('pr-links', found => {
  set([...jobs, ...found.filter(job => !jobs.some(other => same(other, job)))]);
  void run();
  return true;
});
void restore();
setTimeout(restore, 3000);

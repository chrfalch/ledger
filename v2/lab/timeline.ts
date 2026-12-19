import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { Result, ReviewedDelivery } from './types.js';

const labels = {
  preflight: 'Worker checks confirmed', admit: 'Capacity reserved', consume: 'Dispatch permit consumed',
  'record-dispatch': 'Recorded the worker thread', claim: 'Claimed the task',
  progress: 'Worker reported progress', deliver: 'Local commit submitted for review',
  blocked: 'Worker needs help', decide: 'Parent reviewed delivery', revoke: 'Operator stopped the run',
};
const sources = ['ledger','operator','worker','parent'];
const states = ['approved','reserved','dispatched','claimed','blocked','review','accepted','escalated','revoked'];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// Reconstruct the public fields on both sides. Never copy free-form worker text.
type Names = { parentName: string; workerName: string };
type Context = Names & { parent: string; worker: string; provider: string; model: string; thread?: string };

function publicContext(value?: Context) {
  if (value === undefined) return;
  const { parent, worker, parentName, workerName, provider, model, thread } = value;
  if (![parent, worker].every(id => typeof id === 'string' && uuid.test(id)) ||
      ![parentName, workerName, provider, model].every(name => typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,79}$/.test(name)) ||
      (thread !== undefined && (typeof thread !== 'string' || !/^mcp:launch:[a-f0-9]{64}$/.test(thread)))) {
    throw Error('Invalid execution context');
  }
  return { parent, worker, parentName, workerName, provider, model, thread };
}

// A decision can describe only the submitted head in this run. Reconstruct
// each field on snapshot read as well as publication. Never expose the patch.
function reviewedDelivery(value: unknown, submitted?: string): ReviewedDelivery | undefined {
  if (!value || typeof value !== 'object' || !submitted) return;
  const { base, head, digest, files, bytes, tests, openIssues } = value as ReviewedDelivery;
  if (head !== submitted || typeof base !== 'string' || !/^[a-f0-9]{40}$/.test(base) || head === base ||
      typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) ||
      !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 262144 ||
      !Number.isSafeInteger(files) || files <= 0 || files > bytes ||
      (tests !== undefined && !['passed', 'failed', 'not-run'].includes(tests)) ||
      (openIssues !== undefined && (!Number.isSafeInteger(openIssues) || openIssues < 0))) return;
  return { base, head, digest, files, bytes, tests, openIssues };
}

export function project(input: { run: string; events: unknown[]; context?: Context }) {
  if (typeof input.run !== 'string' || !uuid.test(input.run) || !Array.isArray(input.events)) throw Error('Invalid run');
  let submitted: string | undefined;
  const events = input.events.map((e: unknown, i) => {
    if (!e || typeof e !== 'object') throw Error('Invalid event');
    const { sequence, at, source, action, state, commit, publicNote } = e as Record<string, unknown>;
    if (sequence !== i + 1 || typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0 || at > 8.64e15 ||
        typeof source !== 'string' || typeof state !== 'string' || !sources.includes(source) || !states.includes(state) ||
        typeof action !== 'string' || !Object.hasOwn(labels, action)) throw Error('Invalid event');
    if (action === 'deliver') submitted = source === 'worker' && state === 'review' &&
      typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit) ? commit : undefined;
    const reviewed = action === 'decide' && source === 'parent' && ['accepted', 'escalated'].includes(state)
      ? reviewedDelivery((e as Record<string, unknown>).reviewed, submitted) : undefined;
    return { sequence, at, source, action, ...(reviewed && { reviewed }),
      state, label: action === 'decide' ? (state === 'accepted' ? 'Delivery accepted' : 'Delivery escalated') : labels[action as keyof typeof labels],
      publicNote: ['progress', 'blocked', 'decide'].includes(action) && typeof publicNote === 'string' &&
        Buffer.byteLength(publicNote) <= 320 && !/[\u0000-\u001f\u007f]/.test(publicNote) ? publicNote : undefined,
      commit: action === 'deliver' && typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit) ? commit : undefined };
  });
  return { run: input.run, events, context: publicContext(input.context) };
}
export type Timeline = ReturnType<typeof project>;

function paths(directory: string, space: string, item: string) {
  if (![space, item].every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id))) throw Error('Invalid canvas destination');
  const folder = join(directory, space);
  const archive = join(folder, item + '.runs');
  return { latest: join(folder, item + '.json'), archive, file: (run: string) => {
    if (typeof run !== 'string' || !uuid.test(run)) throw Error('Invalid run');
    return join(archive, run.toLowerCase() + '.json');
  } };
}

function readSnapshot(file: string): Timeline | undefined {
  try {
    return project(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function writeSnapshot(file: string, timeline: Timeline) {
  const temp = file + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify(timeline), { flag: 'wx', mode: 0o600 });
  try {
    renameSync(temp, file);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

export function readRunTimeline(directory: string, space: string, item: string, run: string): Timeline | undefined {
  const { file, latest } = paths(directory, space, item);
  const saved = readSnapshot(file(run));
  if (saved && saved.run.toLowerCase() !== run.toLowerCase()) throw Error('Mismatched timeline run');
  if (saved) return saved;
  const current = readSnapshot(latest);
  if (current?.run.toLowerCase() === run.toLowerCase()) return current;
}

export function publish(directory: string, space: string, item: string, history: Result, names?: Names) {
  const { parent, worker, provider, model, run } = history.plan;
  if (!history.events) throw Error('Missing history');
  const thread = history.events.find(e => e.action === 'claim')?.reason;
  const context = names ? { parent, worker, provider, model, parentName: names.parentName, workerName: names.workerName,
    thread: thread && /^mcp:launch:[a-f0-9]{64}$/.test(thread) ? thread : undefined } : undefined;
  const output = project({ run, context, events: history.events.map(e => ({
    ...e, commit: e.action === 'deliver' ? e.reason.split(' ')[0] : undefined,
  })) });
  const { latest, archive, file } = paths(directory, space, item);
  mkdirSync(archive, { recursive: true, mode: 0o700 });
  // SQLite releases this per-item writer lock even if the publisher dies.
  // Snapshot files still use independent atomic renames.
  const lock = new DatabaseSync(join(archive, 'publisher.sqlite'));
  try {
    lock.exec('PRAGMA busy_timeout = 500; BEGIN IMMEDIATE');
    const current = readSnapshot(latest);
    const same = current && file(current.run) === file(run);
    // Re-project legacy data before archiving it. Never copy the raw file.
    if (current && !same) {
      const previous = readSnapshot(file(current.run));
      if (!previous || previous.events.length < current.events.length) writeSnapshot(file(current.run), current);
    }
    const saved = readRunTimeline(directory, space, item, run);
    let best = saved && saved.events.length > output.events.length ? saved : output;
    if (same && current.events.length > best.events.length) best = current;
    writeSnapshot(file(run), best);

    // Init has no events. Keep the incumbent on ties until a later start
    // is known. A resumed run's last update says nothing about its age.
    if (!current || same || (best.events[0]?.at ?? -1) > (current.events[0]?.at ?? -1)) {
      writeSnapshot(latest, best);
    }
  } finally {
    lock.close();
  }
}

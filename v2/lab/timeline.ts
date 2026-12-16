import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Result } from './types.js';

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

export function project(input: { run: string; events: unknown[]; context?: Context }) {
  if (typeof input.run !== 'string' || !uuid.test(input.run) || !Array.isArray(input.events)) throw Error('Invalid run');
  const events = input.events.map((e: unknown, i) => {
    if (!e || typeof e !== 'object') throw Error('Invalid event');
    const { sequence, at, source, action, state, commit, publicNote } = e as Record<string, unknown>;
    if (sequence !== i + 1 || typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0 || at > 8.64e15 ||
        typeof source !== 'string' || typeof state !== 'string' || !sources.includes(source) || !states.includes(state) ||
        typeof action !== 'string' || !Object.hasOwn(labels, action)) throw Error('Invalid event');
    return { sequence, at, source, action,
      state, label: action === 'decide' ? (state === 'accepted' ? 'Delivery accepted' : 'Delivery escalated') : labels[action as keyof typeof labels],
      publicNote: ['progress', 'blocked', 'decide'].includes(action) && typeof publicNote === 'string' &&
        Buffer.byteLength(publicNote) <= 320 && !/[\u0000-\u001f\u007f]/.test(publicNote) ? publicNote : undefined,
      commit: action === 'deliver' && typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit) ? commit : undefined };
  });
  return { run: input.run, events, context: publicContext(input.context) };
}
export type Timeline = ReturnType<typeof project>;

export function publish(directory: string, space: string, item: string, history: Result, names?: Names) {
  if (![space,item].every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id))) throw Error('Invalid canvas destination');
  const { parent, worker, provider, model, run } = history.plan;
  if (!history.events) throw Error('Missing history');
  const thread = history.events.find(e => e.action === 'claim')?.reason;
  const context = names ? { parent, worker, provider, model, parentName: names.parentName, workerName: names.workerName,
    thread: thread && /^mcp:launch:[a-f0-9]{64}$/.test(thread) ? thread : undefined } : undefined;
  const output = project({ run, context, events: history.events.map(e => ({
    ...e, commit: e.action === 'deliver' ? e.reason.split(' ')[0] : undefined,
  })) });
  const folder = join(directory, space);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const temp = join(folder, randomUUID());
  writeFileSync(temp, JSON.stringify(output), { flag: 'wx', mode: 0o600 });
  renameSync(temp, join(folder, item + '.json'));
}

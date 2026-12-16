import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Result } from './types.js';

const labels = {
  preflight: 'Worker checks confirmed', admit: 'Capacity reserved', consume: 'Dispatch permit consumed',
  'record-dispatch': 'Parent recorded the worker thread', claim: 'Worker claimed the task',
  progress: 'Worker reported progress', deliver: 'Local commit submitted for review',
  blocked: 'Worker needs help', decide: 'Parent reviewed delivery', revoke: 'Operator stopped the run',
};
const sources = ['ledger','operator','worker','parent'];
const states = ['approved','reserved','dispatched','claimed','blocked','review','accepted','escalated','revoked'];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// Reconstruct the public fields on both sides. Never copy free-form worker text.
export function project(input: { run: string; events: unknown[] }) {
  if (typeof input.run !== 'string' || !uuid.test(input.run) || !Array.isArray(input.events)) throw Error('Invalid run');
  const events = input.events.map((e: unknown, i) => {
    if (!e || typeof e !== 'object') throw Error('Invalid event');
    const { sequence, at, source, action, state, commit } = e as Record<string, unknown>;
    if (sequence !== i + 1 || typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0 || at > 8.64e15 ||
        typeof source !== 'string' || typeof state !== 'string' || !sources.includes(source) || !states.includes(state) ||
        typeof action !== 'string' || !Object.hasOwn(labels, action)) throw Error('Invalid event');
    return { sequence, at, source, action,
      state, label: labels[action as keyof typeof labels],
      commit: action === 'deliver' && typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit) ? commit : undefined };
  });
  return { run: input.run, events };
}
export type Timeline = ReturnType<typeof project>;

export function publish(directory: string, space: string, item: string, history: Result) {
  if (![space,item].every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id))) throw Error('Invalid canvas destination');
  const output = project({ run: history.plan.run, events: history.events!.map(e => ({
    ...e, commit: e.action === 'deliver' ? e.reason.split(' ')[0] : undefined,
  })) });
  const folder = join(directory, space);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const temp = join(folder, randomUUID());
  writeFileSync(temp, JSON.stringify(output), { flag: 'wx', mode: 0o600 });
  renameSync(temp, join(folder, item + '.json'));
}

import { constants, openSync, closeSync, fstatSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { requirements, meetsRequirement } from '../core/requirements.js';
import { rank } from '../orchestration/rank.js';
import type { Fleet } from '../server/fleet.js';
import { pickSubscription, validatePool, type Binding, type Pool } from '../subscriptions/pick.js';
import { freshness } from './advice.js';

type Machine = Pick<Fleet['machines'][number], 'id' | 'lastSeen' | 'capabilities' | 'runningTasks'> & {
  freeBytes: number | null; maxRuns: number; models?: string[];
};
type Task = {
  id: string; required: string[]; diskBytes: number; provider?: string; machine?: string; model?: string;
  priority?: number; priorityUntil?: number;
  budget?: { dispatchAllowed: boolean; validUntil: number };
};
export type ParallelInput = {
  machines: Machine[]; tasks: Task[]; pool: Pool; verified: (Binding & { at: number })[];
};

const age = 60_000;
const count = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
function label(v: string) {
  if (typeof v !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(v)) throw Error('Invalid planning label');
}
function validate({ machines, tasks, pool, verified }: ParallelInput) {
  for (const rows of [machines, tasks, verified, pool.subscriptions, pool.bindings, pool.reservations, pool.reports])
    if (!Array.isArray(rows)) throw Error('Expected planning rows');
  if (!tasks.length || new Set(machines.map(m => m.id)).size !== machines.length)
    throw Error('Expected tasks and distinct machines');
  for (const m of machines) {
    label(m.id);
    if (!count(m.lastSeen) || !Array.isArray(m.capabilities) || (m.models && !Array.isArray(m.models)) ||
        (m.runningTasks !== null && !count(m.runningTasks)))
      throw Error('Invalid machine observation');
  }
  for (const t of tasks) {
    label(t.id);
    if (t.provider !== undefined) label(t.provider);
    if (t.machine !== undefined) label(t.machine);
    if (t.model !== undefined) label(t.model);
    if (!count(t.diskBytes)) throw Error('Expected task disk requirement');
  }
  for (const b of [...pool.bindings, ...pool.reservations, ...verified])
    [b.machine, b.instance, b.subscription, b.provider].forEach(label);
  for (const s of pool.subscriptions) [s.id, s.provider].forEach(label);
  for (const pin of pool.reservations) label(pin.session);
  for (const r of pool.reports) {
    label(r.subscription);
    if (!count(r.at) || !Number.isFinite(r.remaining) || r.remaining < 0 || r.remaining > 100)
      throw Error('Invalid quota observation');
  }
}

// Input order is enqueue order. Only consider independent, ready tasks, with
// each id denoting a fresh session. No reservation leaves this function.
export function parallelAdvice(input: ParallelInput, now = Date.now()) {
  validate(input);
  const { pool, machines, tasks, verified } = input;
  const jobs = rank(tasks.map(t => ({ operation: t.id, priority: t.priority === undefined ? 0 : t.priority,
    priorityUntil: t.priorityUntil, dependsOn: [], deadline: 0 })), now);
  const reservations = [...pool.reservations];
  const hosts = machines.map(m => ({ ...m }));
  // Never let filtering conceal duplicate or conflicting enrolments.
  const request = { now, maxAgeMs: age - 1 };
  validatePool(pool);
  const bindings = pool.bindings.filter(b => {
    const matches = verified.filter(v => v.machine === b.machine && v.instance === b.instance);
    return matches.length === 1 && matches[0].subscription === b.subscription &&
      matches[0].provider === b.provider && count(matches[0].at) &&
      matches[0].at <= now && now - matches[0].at < age;
  });
  const decisions = jobs.map(job => {
    const task = tasks.find(t => t.id === job.operation)!;
    const required = requirements(task.required);
    // Parent identity never determines the requested worker or its quota.
    const provider = task.provider;
    const ranked = hosts.map(m => {
      const choice = provider && pickSubscription({ ...pool, bindings, reservations },
        { ...request, provider, machine: m.id, session: task.id });
      const missing = required.filter(label => !meetsRequirement(m.capabilities, label));
      const reason = freshness(m.lastSeen, now) !== 'current' ? 'Machine observation not current'
        : missing.length ? 'Unverified: ' + missing.join(', ')
        : m.runningTasks === null ? 'Load unknown'
        : task.machine && task.machine !== m.id ? 'Different machine requested'
        : task.model && !m.models?.includes(task.model) ? 'Model unverified'
        : !count(m.maxRuns) || m.runningTasks >= m.maxRuns ? 'No confirmed host slot'
        : !count(m.freeBytes) ? 'Disk unknown'
        : m.freeBytes < task.diskBytes ? 'Insufficient disk' : undefined;
      return { id: m.id, reason, load: m.runningTasks, choice, quota: choice && choice.kind === 'proposed' ? choice.remaining : 0 };
    }).sort((a, b) => (a.load ?? Infinity) - (b.load ?? Infinity) ||
      b.quota - a.quota || a.id.localeCompare(b.id));
    const blocked = !provider ? 'Worker provider unspecified' : task.budget?.dispatchAllowed !== true || !count(task.budget.validUntil) ||
      task.budget.validUntil <= now ? 'Budget unavailable, denied or expired'
      : reservations.some(r => r.session === task.id) ? 'Session already pinned' : undefined;
    const candidates = ranked.map(row => {
      const machine = row.id;
      if (row.reason) return { machine, reason: row.reason };
      if (!row.choice) return { machine, reason: 'Worker provider unspecified' };
      if (!bindings.some(b => b.machine === machine && b.provider === provider))
        return { machine, reason: 'Local binding missing, stale or changed' };
      const choice = row.choice;
      if (choice.kind !== 'proposed') return { machine, reason: choice.kind === 'pinned' ? 'Session already pinned' : choice.reason };
      return { machine, instance: choice.instance, subscription: choice.subscription,
        load: row.load!, remaining: choice.remaining, free: choice.free };
    });
    const best = blocked ? undefined : candidates.find(c => c.subscription !== undefined);
    const common = { task: task.id, rankedHosts: ranked.filter(r => !r.reason).map(r => r.id), candidates };
    if (!provider || !best) return { ...common, assignment: undefined, reason: blocked ?? 'No verified capacity' };
    const host = hosts.find(m => m.id === best.machine)!;
    host.runningTasks = host.runningTasks! + 1;
    host.freeBytes = host.freeBytes! - task.diskBytes;
    const assignment = { machine: best.machine, provider, subscription: best.subscription!,
      instance: best.instance!, session: task.id };
    reservations.push(assignment);
    return { ...common, reason: undefined, assignment: { ...assignment, model: task.model } };
  });
  return { advisoryOnly: true, evaluatedAt: now, decisions };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw Error();
    const fd = openSync(process.argv[2], constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > 1024 * 1024) throw Error();
      const result = parallelAdvice(JSON.parse(readFileSync(fd, 'utf8')));
      console.log(JSON.stringify(result));
      if (result.decisions.some(d => !d.assignment)) process.exitCode = 2;
    } finally { closeSync(fd); }
  } catch {
    console.error('Invalid parallel advice input. Expected a regular JSON file. See v2/placement/README.md');
    process.exitCode = 1;
  }
}

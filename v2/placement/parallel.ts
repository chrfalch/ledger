import { constants, openSync, closeSync, fstatSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { requirements, meetsRequirement, validXcodeVersion } from '../core/requirements.js';
import { rank } from '../orchestration/rank.js';
import type { Fleet } from '../server/fleet.js';
import { pickSubscription, validatePool, type Binding, type Pool } from '../subscriptions/pick.js';
import { freshness } from './advice.js';

type Machine = Pick<Fleet['machines'][number], 'id' | 'lastSeen' | 'capabilities' | 'runningTasks'> & {
  freeBytes: number | null; maxRuns: number; models?: string[];
};
type Task = {
  id: string; required: string[]; diskBytes: number; provider?: string; machine?: string; model?: string;
  account?: string; // Opaque enrolled subscription ID. Never a login or token.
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
    if (t.account !== undefined) label(t.account);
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
    // A pin filters local bindings, never reservations or the authoritative pool.
    const allowed = bindings.filter(b => b.provider === provider &&
      (task.account === undefined || b.subscription === task.account));
    const ranked = hosts.map(m => {
      const choice = provider && pickSubscription({ ...pool, bindings: allowed, reservations },
        { ...request, provider, machine: m.id, session: task.id });
      const missing = required.filter(label => !meetsRequirement(m.capabilities, label));
      const status = freshness(m.lastSeen, now);
      const reason = task.machine && task.machine !== m.id ? 'Different machine requested'
        : status === 'ahead' ? 'Machine clock ahead'
        : status === 'stale' ? 'Machine observation stale'
        : missing.length ? 'Unverified: ' + missing.join(', ')
        : m.runningTasks === null ? 'Load unknown'
        : task.model && !m.models?.includes(task.model) ? 'Model unverified'
        : !count(m.maxRuns) || m.runningTasks >= m.maxRuns ? 'No confirmed host slot'
        : !count(m.freeBytes) ? 'Disk unknown'
        : m.freeBytes < task.diskBytes ? 'Insufficient disk' : undefined;
      const xcode = m.capabilities.filter(c => typeof c === 'string' && c.startsWith('tool.xcode.'))
        .map(c => c.slice('tool.xcode.'.length));
      const evidence = { lastSeen: m.lastSeen, runningTasks: m.runningTasks,
        xcode: xcode.length === 1 && validXcodeVersion(xcode[0]) ? xcode[0] : null };
      return { id: m.id, reason, evidence, load: m.runningTasks, choice, quota: choice && choice.kind === 'proposed' ? choice.remaining : 0 };
    }).sort((a, b) => (a.load ?? Infinity) - (b.load ?? Infinity) ||
      b.quota - a.quota || a.id.localeCompare(b.id));
    const blocked = !provider ? 'Worker provider unspecified' : task.budget?.dispatchAllowed !== true || !count(task.budget.validUntil) ||
      task.budget.validUntil <= now ? 'Budget unavailable, denied or expired'
      : reservations.some(r => r.session === task.id) ? 'Session already pinned' : undefined;
    type Candidate = {
      machine: string; evidence: typeof ranked[number]['evidence']; reason?: string;
      instance?: string; subscription?: string; bindingAt?: number; quotaAt?: number;
      load?: number; remaining?: number; free?: number;
    };
    const candidates = ranked.map((row): Candidate => {
      const machine = row.id;
      const host = { machine, evidence: row.evidence };
      if (row.reason) return { ...host, reason: row.reason };
      if (!row.choice) return { ...host, reason: 'Worker provider unspecified' };
      const local = allowed.filter(b => b.machine === machine);
      if (!local.length) {
        const reason = task.account ? 'Requested account binding missing, stale or changed'
          : 'Local binding missing, stale or changed';
        return { ...host, reason };
      }
      const choice = row.choice;
      if (choice.kind !== 'proposed') {
        const reports = pool.reports.filter(r => local.some(b => b.subscription === r.subscription));
        const fresh = reports.filter(r => r.at <= now && now - r.at < age);
        const reason = choice.kind === 'pinned' ? 'Session already pinned'
          : !reports.length ? 'Provider quota missing'
          : !fresh.length ? (reports.some(r => r.at > now) ? 'Quota clock ahead' : 'Provider quota stale')
          : local.every(b => fresh.some(r => r.subscription === b.subscription && !r.remaining))
            ? 'Provider quota exhausted' : choice.reason;
        return { ...host, reason };
      }
      const bindingAt = verified.find(v => v.machine === machine && v.instance === choice.instance)!.at;
      // Attribute the effective minimum to its newest matching, valid report.
      const quotaAt = pool.reports.reduce((at, r) => r.subscription === choice.subscription &&
        r.remaining === choice.remaining && r.at <= now ? Math.max(at, r.at) : at, 0);
      return { ...host, instance: choice.instance, subscription: choice.subscription, bindingAt, quotaAt,
        load: row.load!, remaining: choice.remaining, free: choice.free };
    });
    const best = blocked ? undefined : candidates.find(c => c.subscription !== undefined);
    const picks = best ? candidates.filter(c => c.load === best.load && c.remaining === best.remaining)
      .map(c => c.machine) : [];
    const common = { task: task.id, provider, picks,
      rankedHosts: ranked.filter(r => !r.reason).map(r => r.id), candidates };
    if (!provider || !best) {
      const pin = candidates.find(c => c.machine === task.machine);
      const reason = blocked ?? (task.machine ? pin?.reason ?? 'Requested machine absent'
        : task.account ? 'No verified capacity for requested account' : 'No verified capacity');
      return { ...common, assignment: undefined, reason };
    }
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

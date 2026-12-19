import { rank, type Job } from '../orchestration/rank.js';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Reservation } from '../subscriptions/pick.js';
import { Barrier, type FixtureWitness } from './barrier.js';

export { FixtureWitness, Unconfirmed } from './barrier.js';

export type Settings = { provider: string; model: string; runtime: string; policyRevision: string };
export type Start = {
  operation: string; caller: string; task: string; repo: string; host: string; installation: string;
  parentRun: string | null; session: string | null;
  provider: string | null; model: string | null; runtime: string | null;
};
export type TreeLimits = { concurrency: number; deadline: number };
export type Scheduled = { start: Start; settings: Settings; job: Job };
export type Operation = {
  replaces?: string;
  replacementApproval?: string;
  schedule?: { batch: string; sequence: number; job: Job; limits?: TreeLimits };
  start: Start; digest: string; settings: Settings; pin: Reservation | null;
  state: 'registered' | 'refused' | 'queued' | 'uncertain' | 'unused' | 'stopped' | 'finished';
  detail: string | null;
};

export type Inspection =
  | { kind: 'deferred' | 'refused'; reason: string }
  | { kind: 'ready'; policyRevision: string; validUntil: number;
      hostLimit: number; outside: number; parentLimit?: number; approvedReplacement?: string };
type Inspect = (operation: Operation) => Inspection;
type Reserve = (db: DatabaseSync, start: Start, settings: Settings) => Reservation | { kind: 'blocked'; reason: string };
type Release = (db: DatabaseSync, pin: Reservation) => boolean;

// Compare against the exact replacement the operator approved before this
// transaction. Never derive approval from the candidate during admission.
export function replacementDigest(previous: Operation, next: Pick<Operation, 'start' | 'settings' | 'pin'>) {
  if (previous.state !== 'stopped' || !previous.detail || !previous.pin || !next.pin ||
      previous.start.task !== next.start.task || previous.start.repo !== next.start.repo ||
      previous.pin.session === next.pin.session) throw Error('Invalid replacement');
  const binding = (p: Reservation) => [p.session, p.machine, p.instance, p.subscription, p.provider];
  const { provider, model, runtime, policyRevision } = next.settings;
  return createHash('sha256').update(JSON.stringify(['replacement-v1', previous.digest, previous.detail,
    binding(previous.pin), identity(next.start).digest, provider, model, runtime, policyRevision,
    binding(next.pin)])).digest('hex');
}

const live = "state IN ('queued','uncertain')";
const schema = `
  CREATE TABLE starts (
    operation TEXT PRIMARY KEY, task TEXT NOT NULL, host TEXT NOT NULL, parentRun TEXT,
    state TEXT NOT NULL, snapshot TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX live_task ON starts(task) WHERE ${live};
`;

function label(value: string) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || /[\uD800-\uDFFF]/u.test(value)) {
    throw Error('Invalid start field');
  }
  return value;
}

function identity(input: Start) {
  const { operation, caller, task, repo, host, installation, parentRun, session, provider, model, runtime } = input;
  const start = { operation, caller, task, repo, host, installation, parentRun, session, provider, model, runtime };
  if (Object.keys(input).some(key => !Object.hasOwn(start, key))) throw Error('Unexpected start field');
  for (const value of [operation, caller, task, repo, host, installation]) label(value);
  for (const value of [parentRun, session, provider, model, runtime]) if (value !== null) label(value);
  return { start, digest: createHash('sha256').update(JSON.stringify(start)).digest('hex') };
}

function count(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw Error('Invalid capacity observation');
  return n;
}

export class ExecutionJournal {
  private constructor(private db: DatabaseSync, private barrier: Barrier) {}

  static create(db: DatabaseSync, witness: FixtureWitness) {
    return new ExecutionJournal(db, new Barrier(db, witness, schema));
  }

  static open(db: DatabaseSync, witness: FixtureWitness) {
    return new ExecutionJournal(db, new Barrier(db, witness));
  }

  recover() { this.barrier.recover(); }

  private find(operation: string): Operation | undefined {
    const row = this.db.prepare('SELECT snapshot FROM starts WHERE operation=?').get(label(operation));
    return row && JSON.parse(String(row.snapshot));
  }

  private save(op: Operation) {
    const { operation, task, host, parentRun } = op.start;
    this.db.prepare(`INSERT INTO starts VALUES (?,?,?,?,?,?) ON CONFLICT(operation)
      DO UPDATE SET state=excluded.state, snapshot=excluded.snapshot`)
      .run(operation, task, host, parentRun, op.state, JSON.stringify(op));
    return op;
  }

  status(operation: string, caller: string) {
    return this.barrier.run(() => {
      const op = this.find(operation);
      if (!op || op.start.caller !== caller) throw Error('Unknown start');
      return op;
    });
  }

  register(input: Start, defaults: Settings) {
    const { start, digest } = identity(input);
    return this.barrier.run(() => this.registerOne(start, digest, defaults));
  }

  private registerOne(start: Start, digest: string, defaults: Settings, schedule?: Operation['schedule']) {
    const prior = this.find(start.operation);
    if (prior) {
      if (prior.digest !== digest || prior.schedule?.batch !== schedule?.batch) throw Error('Conflicting start');
      return prior;
    }
    if (!schedule && start.parentRun && this.db.prepare(
      "SELECT 1 FROM starts WHERE parentRun=? AND json_extract(snapshot, '$.schedule.limits') IS NOT NULL"
    ).get(start.parentRun)) throw Error('Scheduled tree requires its pinned limits');
    const settings = {
      provider: label(start.provider ?? defaults.provider),
      model: label(start.model ?? defaults.model),
      runtime: label(start.runtime ?? defaults.runtime),
      policyRevision: label(defaults.policyRevision),
    };
    return this.save({ start, digest, settings, state: 'registered', pin: null, detail: null, ...(schedule && { schedule }) });
  }

  // One approved tree per submission. Array order is the enqueue order.
  schedule(input: readonly Scheduled[], terms?: TreeLimits) {
    const limits = terms === undefined ? undefined :
      { concurrency: count(terms.concurrency), deadline: count(terms.deadline) };
    const rows = structuredClone(input).map(({ start, settings, job }) => ({
      ...identity(start),
      settings: { provider: settings.provider, model: settings.model, runtime: settings.runtime,
        policyRevision: settings.policyRevision },
      job: { operation: job.operation, dependsOn: job.dependsOn, priority: job.priority,
        priorityUntil: job.priorityUntil, deadline: job.deadline }, limits,
    }));
    rank(rows.map(row => row.job), Date.now());
    if (!rows.length || !rows[0].start.parentRun || rows.some(({ start, job }) =>
      start.operation !== job.operation || start.parentRun !== rows[0].start.parentRun ||
      start.caller !== rows[0].start.caller)) throw Error('Invalid scheduled tree');
    const batch = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    return this.barrier.run(() => {
      const existing = this.db.prepare('SELECT snapshot FROM starts WHERE parentRun=?').all(rows[0].start.parentRun);
      for (const row of existing) {
        const prior = JSON.parse(String(row.snapshot)) as Operation;
        if (JSON.stringify(prior.schedule?.limits) !== JSON.stringify(limits)) throw Error('Conflicting tree limits');
      }
      const offset = Number(this.db.prepare('SELECT count(*) AS n FROM starts').get()!.n);
      return rows.map(({ start, digest, settings, job }, index) =>
        this.registerOne(start, digest, settings, { batch, sequence: offset + index, job, ...(limits && { limits }) }));
    });
  }

  private expired(op: Operation) {
    return op.schedule && Date.now() >= Math.min(op.schedule.job.deadline, op.schedule.limits?.deadline ?? Infinity);
  }

  // Trusted fixture coordinator only. Scan every tree under the same writer
  // lock so a lower priority admission cannot take the final slot first.
  scan(inspect: Inspect, reserveSubscription?: Reserve, release?: Release) {
    return this.barrier.run(() => {
      const jobs = this.db.prepare('SELECT snapshot FROM starts').all()
        .flatMap(row => (JSON.parse(String(row.snapshot)) as Operation).schedule ?? [])
        .sort((a, b) => a.sequence - b.sequence).map(s => s.job);
      const ordered = rank(jobs, Date.now());
      // A queued permit can expire before pickup. Never release uncertain work.
      for (const job of ordered) {
        const op = this.find(job.operation)!;
        if (op.state === 'queued' && this.expired(op)) {
          if (op.pin && release?.(this.db, { ...op.pin }) !== true) throw Error('Pin release failed');
          this.save({ ...op, state: 'unused', detail: 'Expired before pickup' });
        }
      }
      return ordered.map(job => {
        const op = this.find(job.operation)!;
        if (op.state !== 'registered') return op;
        if (this.expired(op))
          return this.save({ ...op, state: 'refused', detail: 'Deadline reached' });
        const waiting = job.dependsOn.filter(id => this.find(id)!.state !== 'finished');
        if (waiting.length) return { ...op, detail: 'Waiting for ' + waiting.join(', ') };
        return this.admit(op, inspect, op.start.session === null ? undefined : reserveSubscription);
      });
    });
  }

  // Exclude this operation at pickup. Outside load already excludes all hub reservations.
  private blocked(op: Operation, inspection: Inspection) {
    if (this.expired(op)) return 'Deadline reached';
    if (inspection.kind !== 'ready') return label(inspection.reason);
    if (op.replaces && (!op.replacementApproval || op.replacementApproval !== inspection.approvedReplacement))
      return 'Replacement approval unavailable';
    const { operation, host, parentRun } = op.start;
    if (inspection.policyRevision !== op.settings.policyRevision ||
        count(inspection.validUntil) <= Date.now()) return 'Stale preflight';
    const used = (column: 'host' | 'parentRun', value: string) => Number(this.db.prepare(
      `SELECT count(*) AS n FROM starts WHERE ${live} AND ${column}=? AND operation<>?`
    ).get(value, operation)!.n);
    if (used('host', host) + count(inspection.outside) >= count(inspection.hostLimit)) return 'Host full';
    if (parentRun && used('parentRun', parentRun) >= Math.min(count(inspection.parentLimit!), op.schedule?.limits?.concurrency ?? Infinity)) return 'Parent full';
  }

  reserve(input: Start, inspect: Inspect, reserveSubscription?: Reserve) {
    const { start, digest } = identity(input);
    return this.barrier.run(() => {
      const op = this.find(start.operation);
      if (!op || op.digest !== digest) throw Error('Unknown or conflicting start');
      if (op.schedule) throw Error('Scheduled operations require a queue scan');
      return this.admit(op, inspect, reserveSubscription);
    });
  }

  private admit(op: Operation, inspect: Inspect, reserveSubscription?: Reserve) {
    const { start } = op;
    if (op.state !== 'registered') return op;
    const owner = this.db.prepare(`SELECT operation FROM starts WHERE ${live} AND task=?`).get(start.task);
    if (owner) return { ...op, detail: 'Task reserved', owner: String(owner.operation) };
    const inspection = inspect(structuredClone(op));
    const detail = this.blocked(op, inspection);
    if (inspection.kind === 'refused') return this.save({ ...op, state: 'refused', detail: inspection.reason });
    if (detail) return { ...op, detail };

    // An interrupted session must not silently migrate to another account.
    // A replacement which expired unused never superseded the stopped run.
    const stopped = this.db.prepare(`SELECT snapshot FROM starts old WHERE task=? AND state='stopped'
      AND json_extract(snapshot, '$.pin') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM starts newer WHERE json_extract(newer.snapshot, '$.replaces')=old.operation
        AND newer.state IN ('finished','stopped'))`).all(start.task);
    if (stopped.length && (stopped.length !== 1 || !start.session || inspection.kind !== 'ready' ||
        !inspection.approvedReplacement)) return { ...op, detail: 'Replacement approval required' };

    if (start.session !== null) {
      if (!reserveSubscription) throw Error('Subscription reservation required');
      if (stopped.length) this.db.exec('SAVEPOINT replacement');
      const pin = reserveSubscription(this.db, structuredClone(start), { ...op.settings });
      if ('kind' in pin) {
        if (stopped.length) this.db.exec('ROLLBACK TO replacement; RELEASE replacement');
        return { ...op, detail: label(pin.reason) };
      }
      if (pin.session !== start.session || pin.provider !== op.settings.provider || pin.machine !== start.host) {
        throw Error('Wrong subscription pin');
      }
      op.pin = { session: pin.session, provider: pin.provider, machine: pin.machine,
        instance: label(pin.instance), subscription: label(pin.subscription) };
      if (stopped.length) {
        const previous = JSON.parse(String(stopped[0].snapshot)) as Operation;
        if (inspection.kind !== 'ready' || previous.start.repo !== start.repo || previous.pin?.session === pin.session ||
            replacementDigest(previous, op) !== inspection.approvedReplacement) {
          this.db.exec('ROLLBACK TO replacement; RELEASE replacement');
          return { ...op, pin: null, detail: 'Replacement approval mismatch' };
        }
        this.db.exec('RELEASE replacement');
        op.replaces = previous.start.operation;
        op.replacementApproval = inspection.approvedReplacement;
      }
    } else if (reserveSubscription) throw Error('Missing subscription session');
    // A slow binding check must not outlive the approved time box.
    if (this.expired(op) || (inspection.kind === 'ready' && Date.now() >= inspection.validUntil))
      throw Error('Admission expired during reservation');
    return this.save({ ...op, state: 'queued' });
  }

  private assigned(operation: string, installation: string) {
    const op = this.find(operation);
    if (!op || op.start.installation !== installation) throw Error('Wrong installation');
    return op;
  }

  // A fixture pickup simulates crossing the effect boundary. Never repeat an
  // uncertain pickup, even after an interrupted acknowledgement.
  pickup(operation: string, installation: string, inspect: (op: Operation, db: DatabaseSync) => Inspection) {
    return this.barrier.run(() => {
      const op = this.assigned(operation, installation);
      if (op.state !== 'queued') return { picked: false, op };
      const detail = this.blocked(op, inspect(structuredClone(op), this.db));
      if (detail) return { picked: false, op: { ...op, detail } };
      return { picked: true, op: this.save({ ...op, state: 'uncertain' }) };
    });
  }

  reconcile(operation: string, installation: string, outcome: 'unused' | 'stopped' | 'finished',
            evidence: string, releaseSubscription?: Release) {
    return this.barrier.run(() => {
      const op = this.assigned(operation, installation);
      label(evidence);
      if (op.state === outcome && op.detail === evidence) return op;
      if ((outcome !== 'unused' && outcome !== 'stopped' && outcome !== 'finished') ||
          (op.state !== 'uncertain' && !(op.state === 'queued' && outcome === 'unused'))) {
        throw Error('Invalid reconciliation');
      }
      if (op.pin && releaseSubscription?.(this.db, { ...op.pin }) !== true) throw Error('Pin release failed');
      return this.save({ ...op, state: outcome, detail: evidence });
    });
  }
}

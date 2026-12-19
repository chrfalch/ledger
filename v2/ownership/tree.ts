import { startDeadline, extendDeadline, type Deadline } from './deadline.js';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export type Event = { operation?: string; incarnation?: string; revision: number; actor: string; generation: number; action: string; args: string[] };
type Instruction = { relay: Event; acknowledgements: Event[]; outcome?: Event };
type Question = { asked: Event; decision?: Event; consumed?: Event };
export type Handoff = { intent: Event; report?: Event; supervision?: Event[]; resolution?: Event };
export type Mandate = {
  granted: number; revision: number; suspended: boolean; limit: number | null; scope: { task: string; repo: string }[];
  used: string[]; revoked: boolean;
};
type Tree = {
  mandate?: Mandate;
  lastStop?: Event;
  handoffs: Handoff[];
  deadline?: Deadline;
  checkpoint?: Event;
  resumed?: Event;
  paused: boolean;
  root: string; revision: number; owner: string; generation: number; lost: boolean;
  repositories: string[]; instructions: Instruction[]; questions: Question[];
};
const id = (s: string) => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(s);
const operator = 'operator';

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}

export function project(events: Event[]) {
  const start = events[0];
  check(start?.action === 'init', 'Expected an ownership trial');
  const [root, owner, ...repositories] = start.args;
  const tree: Tree = { root, owner, repositories, generation: 1, lost: false, paused: false,
    revision: 1, instructions: [], questions: [], handoffs: [] };
  for (const event of events.slice(1)) transition(tree, event);
  return {
    ...tree,
    pending: tree.instructions.filter(i => !i.outcome).map(i => ({
      instruction: i.relay.revision,
      needsAck: !i.acknowledgements.some(a => a.generation === tree.generation),
    })),
    unconsumed: tree.deadline || tree.mandate ? tree.questions.filter(q => q.decision && !q.consumed).map(q => q.asked.revision) : [],
    unanswered: tree.questions.filter(q => !q.decision).map(q => q.asked.revision),
    transfers: events.filter(e => e.action === 'lost' || e.action === 'succeed' || e.action === 'transfer'),
  };
}

function blocks(tree: Tree, question: Question, task: string) {
  const answered = tree.deadline || tree.mandate ? question.consumed : question.decision;
  const affected = question.asked.args.slice(2);
  return !answered && (!affected.length || affected.includes(task));
}

// A read can narrow the set to inspect, never grant a reservation. The owner
// supplies fresh readiness and capacity evidence separately at admission.
export function nextWork(view: ReturnType<typeof project>, now: number) {
  const m = view.mandate;
  if (!m) return null;
  const remaining = m.limit === null ? null : m.limit - m.used.length;
  const hold = view.lost ? 'ownership' : m.revoked ? 'revoked' : m.suspended || view.paused ? 'paused'
    : view.deadline && (!Number.isSafeInteger(now) || now < view.deadline.firstExecutionAt ||
      now >= view.deadline.deadline) ? 'deadline'
    : view.pending.some(i => i.needsAck) ? 'guidance' : null;
  const candidates: string[] = [], blocked: string[] = [], review: string[] = [];
  for (const { task } of m.scope) {
    if (view.questions.some(q => blocks(view, q, task))) blocked.push(task);
    else if (m.used.includes(task)) review.push(task);
    else if (!hold && remaining !== 0) candidates.push(task);
  }
  return { mandate: m, remaining, hold, candidates, blocked, review, lastStop: view.lastStop ?? null };
}

function transition(tree: Tree, e: Event) {
  const { actor, action, args, generation } = e;
  const [target] = args;
  check(e.revision === tree.revision + 1 && generation === tree.generation, 'Stale tree or generation');
  if (action === 'mandate') {
    check(actor === operator && !tree.mandate && tree.handoffs.every(h => h.resolution) &&
      args.length >= 3 && args.length % 2 === 1, 'Expected initial mandate and settled handoffs');
    check(!tree.questions.some(q => q.decision && !q.consumed &&
      tree.instructions.some(i => i.outcome && String(i.relay.revision) === q.asked.args[0])),
      'Closed legacy answer requires a fresh tree');
    const limit = target === '*' ? null : Number(target);
    check(limit === null || (Number.isSafeInteger(limit) && limit > 0 && String(limit) === target), 'Invalid task limit');
    const scope: Mandate['scope'] = [];
    for (let n = 1; n < args.length; n += 2) {
      const task = args[n], repo = args[n + 1];
      check(id(task) && tree.repositories.includes(repo) && !scope.some(s => s.task === task), 'Invalid mandate scope');
      scope.push({ task, repo });
    }
    tree.mandate = { granted: e.revision, revision: e.revision, suspended: false, scope, limit, used: [], revoked: false };
  } else if (action === 'pause' || action === 'unpause') {
    check(actor === operator && tree.mandate && !tree.mandate.revoked && !args.length &&
      tree.mandate.suspended === (action === 'unpause'), 'Expected operator pause or release');
    tree.mandate.suspended = action === 'pause';
    tree.mandate.revision = e.revision;
  } else if (action === 'revoke') {
    check(actor === operator && tree.mandate && !tree.mandate.revoked && !args.length, 'Expected active mandate');
    tree.mandate.revoked = true;
    tree.mandate.revision = e.revision;
  } else if (action === 'budget' || action === 'extend') {
    check(actor === operator && args.length === 2, 'Operator choice required');
    if (action === 'budget') {
      check(!tree.deadline && !tree.questions.some(q => q.decision), 'Budget must precede decisions');
      tree.deadline = startDeadline(target, args[1]);
    } else {
      check(tree.deadline, 'Missing budget');
      tree.deadline = extendDeadline(tree.deadline, target, args[1]);
    }
  } else if (action === 'stop') {
    check(tree.mandate && actor === tree.owner && !tree.lost && args.length === 2 &&
      ['complete', 'waiting', 'architecture', 'paused', 'revoked', 'deadline', 'limit'].includes(target),
      'Expected owner stop reason and continuation conditions');
    if (target === 'complete') check(tree.handoffs.every(h => h.resolution) &&
      tree.questions.every(q => q.consumed), 'Outstanding work');
    tree.lastStop = e;
  } else if (action === 'checkpoint' || action === 'consume' || action === 'resume') {
    check(!tree.lost && actor === tree.owner, 'Owner unavailable or fenced');
    check(tree.deadline || tree.mandate, 'Missing budget or mandate');
    if (action !== 'checkpoint') check(!tree.mandate?.revoked && !tree.mandate?.suspended, 'Inactive mandate');
    if (action === 'checkpoint') {
      check(!tree.paused && id(target) && (args.length === 1 || args.length === 4), 'Invalid checkpoint');
      tree.checkpoint = e;
      tree.paused = true;
      delete tree.resumed;
      tree.generation++;
    } else if (action === 'consume') {
      const q = tree.questions.find(q => String(q.asked.revision) === target);
      check(q?.decision && !q.consumed && args.length === 4 && String(q.decision.revision) === args[1] &&
        q.decision.args[1] === args[2] && id(args[3]) && !tree.questions.some(other => other.consumed?.args[3] === args[3]),
        'Expected unconsumed decision and unique receipt');
      const instruction = tree.instructions.find(i => String(i.relay.revision) === q.asked.args[0]);
      check(instruction?.acknowledgements.some(a => a.generation === generation), 'Acknowledge before consuming');
      q.consumed = e;
    } else {
      check(tree.paused && args.length === 1 && tree.checkpoint?.args[0] === target, 'Expected paused checkpoint');
      check(tree.instructions.every(i => i.outcome || i.acknowledgements.some(a => a.generation === generation)),
        'Review pending instructions first');
      check(tree.questions.every(q => q.consumed), 'Pending question or unconsumed decision');
      check(tree.handoffs.every(h => h.resolution), 'Unresolved handoff');
      tree.paused = false;
      tree.resumed = e;
    }
  } else if (action === 'transfer') {
    check(args.length === 3 && target === tree.owner && actor !== target && actor !== operator &&
      actor === args[1] && args[2] === 'confirmed-in-conversation', 'Expected confirmed incoming owner');
    tree.owner = actor;
    tree.generation++;
    tree.lost = false;
  } else if (action === 'lost' || action === 'succeed' || action === 'decision') {
    check(actor === operator, 'Operator choice required');
    if (action === 'lost') {
      check(!tree.lost && args.length === 1 && target === tree.owner, 'Expected current owner');
      tree.lost = true;
    } else if (action === 'succeed') {
      check(tree.lost && args.length === 1 && id(target) && !['operator', 'init', 'show', tree.owner].includes(target),
        'Expected fenced owner and explicit successor');
      tree.owner = target;
      tree.generation++;
      tree.lost = false;
    } else {
      const q = tree.questions.find(q => String(q.asked.revision) === target);
      check(q && !q.decision && args.length === 2 && id(args[1]), 'Expected pending question and decision reference');
      q.decision = e;
    }
  } else if (action === 'intent' || action === 'self') {
    const [task, repo, worker, digest] = args;
    check(!tree.lost && actor === tree.owner, 'Owner unavailable or fenced');
    check(!tree.paused, 'Checkpoint paused');
    check(args.length === 4 && id(task) && tree.repositories.includes(repo) && id(worker) &&
      worker !== operator && (action === 'self' ? !!tree.mandate && worker === actor : worker !== actor) && /^[0-9a-f]{64}$/.test(digest), 'Invalid handoff scope');
    check(!tree.handoffs.some(h => h.intent.args[3] === digest), 'Reservation already recorded');
    check(!tree.handoffs.some(h => h.intent.args[0] === task && !h.resolution), 'Task held for reconciliation');
    check(tree.instructions.every(i => i.outcome || i.acknowledgements.some(a => a.generation === generation)) &&
      tree.questions.every(q => !blocks(tree, q, task)), 'Pending guidance');
    const mandate = tree.mandate;
    if (mandate) {
      check(!mandate.revoked && !mandate.suspended && mandate.scope.some(s => s.task === task && s.repo === repo), 'Outside active mandate');
      if (!mandate.used.includes(task)) {
        check(mandate.limit === null || mandate.used.length < mandate.limit, 'Task limit reached');
        mandate.used.push(task);
      }
    }
    tree.handoffs.push({ intent: e });
  } else if (action === 'supervise') {
    check(!tree.lost && actor === tree.owner, 'Owner unavailable or fenced');
    const handoff = tree.handoffs.find(h => String(h.intent.revision) === target);
    const [, operation, worker, digest, outcome, reference] = args;
    check(handoff && !handoff.resolution && args.length === 6 && id(operation) &&
      operation === handoff.intent.operation && worker === handoff.intent.args[2] &&
      digest === handoff.intent.args[3] && id(reference), 'Expected exact held assignment and review reference');
    check(['uncertain', 'running', 'finished', 'stopped', 'never-started'].includes(outcome),
      'Unknown supervision outcome');
    check(outcome !== 'never-started' || !handoff.report &&
      !handoff.supervision?.some(entry => entry.args[4] === 'running'), 'Conflicting start evidence');
    (handoff.supervision ??= []).push(e);
    if (outcome !== 'uncertain' && outcome !== 'running') handoff.resolution = e;
  } else if (action === 'report' || action === 'reconcile') {
    const handoff = tree.handoffs.find(h => String(h.intent.revision) === target);
    check(handoff && !handoff.resolution && args.length === 2 && id(args[1]), 'Expected held intent and evidence reference');
    if (action === 'report') {
      check(!handoff.report && actor === handoff.intent.args[2], 'Expected assigned worker');
      handoff.report = e;
    } else {
      check(!tree.lost && actor === tree.owner, 'Owner unavailable or fenced');
      handoff.resolution = e;
    }
  } else if (action === 'relay') {
    check(args.length === 2 && (target === '*' || tree.repositories.includes(target)), 'Outside tree scope');
    tree.instructions.push({ relay: e, acknowledgements: [] });
  } else {
    check(!tree.lost && actor === tree.owner, 'Owner unavailable or fenced');
    const i = tree.instructions.find(i => String(i.relay.revision) === target);
    check(i && !i.outcome, 'Expected pending instruction');
    const acknowledged = i.acknowledgements.some(a => a.generation === generation);
    if (action === 'ack') {
      check(!acknowledged && args.length === 1, 'Expected unacknowledged instruction');
      i.acknowledgements.push(e);
    } else if (action === 'ask') {
      check(acknowledged && args.length >= 2 && args.slice(2).every(task =>
        tree.mandate?.scope.some(s => s.task === task)), 'Acknowledge before asking or invalid affected tasks');
      tree.questions.push({ asked: e });
    } else {
      check(!tree.paused && !tree.mandate?.suspended && !tree.mandate?.revoked, 'Checkpoint paused');
      check(action === 'outcome' && args.length === 2, 'Expected outcome and summary');
      check(tree.instructions.every(i => i.outcome || i.acknowledgements.some(a => a.generation === generation)),
        'Review pending instructions first');
      check(tree.questions.every(q => tree.deadline || tree.mandate ? q.consumed : q.decision), 'Unanswered question');
      i.outcome = e;
    }
  }
  // Only an explicitly established non-start gives back a place. Earlier
  // attempts at the same task may already have consumed it permanently.
  if (tree.mandate && action === 'supervise' && args[4] === 'never-started') {
    const since = tree.mandate.granted;
    tree.mandate.used = tree.mandate.used.filter(task =>
      tree.handoffs.some(h => h.intent.revision > since && h.intent.args[0] === task &&
        !(h.resolution?.action === 'supervise' && h.resolution.args[4] === 'never-started')));
  }
  tree.revision = e.revision;
}

export function checkSetup(root: string, owner: string, repos: string[]) {
  check(id(root), 'Expected a tree ID');
  check(id(owner) && !['operator', 'init', 'show'].includes(owner) && repos.length && new Set(repos).size === repos.length &&
      repos.every(repo => /^[a-z0-9-]+\/[a-z0-9._-]+$/.test(repo)), 'Expected owner and distinct owner/repo names');
}

// One private, synthetic fixture per parent. Actor names model roles on the
// trusted host. No command grants access to a checkout or execution service.
export function ownership(file: string, root: string, ...command: string[]) {
  const [verb, ...rest] = command;
  check(id(root) && file && file !== ':memory:', 'Expected database path and tree ID');
  if (verb === 'init') {
    const [owner, ...repos] = rest;
    checkSetup(root, owner, repos);
    closeSync(openSync(file, 'wx', 0o600));
  }
  check(lstatSync(file).isFile(), 'Expected a regular trial database');
  const read = verb === 'show';
  const db = new DatabaseSync(file, { readOnly: read });
  try {
    db.exec('PRAGMA busy_timeout=1000');
    db.exec(read ? 'BEGIN' : 'BEGIN IMMEDIATE');
    if (verb === 'init') {
      db.exec('CREATE TABLE ownership(revision INTEGER PRIMARY KEY, event TEXT NOT NULL) STRICT');
      const first: Event = { incarnation: randomUUID(), revision: 1, generation: 1, actor: operator, action: 'init', args: [root, ...rest] };
      db.prepare('INSERT INTO ownership VALUES(1,?)').run(JSON.stringify(first));
    }
    const events = readEvents(db);
    const view = project(events);
    check(view.root === root, 'Wrong tree');
    if (read) check(!rest.length, 'Unexpected arguments');
    else if (verb !== 'init') {
      const [revision, generation, action, ...args] = rest;
      check(!['stop', 'mandate', 'pause', 'unpause', 'revoke', 'self', 'intent', 'report', 'reconcile', 'transfer', 'supervise', 'checkpoint', 'consume', 'resume', 'budget', 'extend'].includes(action), 'Signed handoff required');
      check(id(verb) && args.every(a => a.trim() && a.length <= 2000), 'Expected actor and nonempty fields');
      check(String(view.generation) === generation, 'Stale generation');
      check(!view.transfers.some(e => e.action === 'lost' && e.args[0] === verb) || (verb === view.owner && !view.lost),
        'Owner unavailable or fenced');
      const event: Event = { revision: Number(revision) + 1, actor: verb, generation: view.generation, action, args };
      const prior = events[event.revision - 1];
      if (prior) {
        check(JSON.stringify(prior) === JSON.stringify(event), 'Stale revision');
      } else {
        check(revision === String(view.revision), 'Stale revision');
        transition(view, event);
        db.prepare('INSERT INTO ownership VALUES(?,?)').run(event.revision, JSON.stringify(event));
        events.push(event);
      }
    }
    db.exec('COMMIT');
    return project(events);
  } finally {
    db.close();
  }
}

function readEvents(db: DatabaseSync) {
  return db.prepare('SELECT event FROM ownership ORDER BY revision').all()
    .map(row => JSON.parse(String(row.event)) as Event);
}

export type OwnerGuard = { file: string; root: string; owner: string; generation: number; revision: number };

// Acquire this lock before any journal lock. No ownership mutations occur
// here, so a lost reply cannot roll back an ownership change separately
// from a committed journal pickup. Only synchronous fixture calls belong here.
export function withOwner<T>(guard: OwnerGuard,
  run: (view: ReturnType<typeof project>, incarnation: string) => T extends PromiseLike<unknown> ? never : T): T {
  check(lstatSync(guard.file).isFile(), 'Expected a regular trial database');
  const db = new DatabaseSync(guard.file);
  try {
    db.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE');
    const events = readEvents(db);
    const view = project(events);
    const incarnation = events[0].incarnation;
    check(incarnation && view.root === guard.root, 'Wrong tree or missing incarnation');
    check(!view.lost && view.owner === guard.owner && view.generation === guard.generation, 'Owner unavailable or fenced');
    check(view.revision === guard.revision, 'Stale ownership revision');
    const result = run(view, incarnation);
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

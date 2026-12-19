// Trusted, single-host experiment. Worker names are routing labels, not credentials.
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ExecutionJournal, FixtureWitness } from '../execution/journal.js';
import { Coordinator } from './coordinator.js';
import type { Report } from '../core/progress.js';

type Assignment = { worker: string; card: string; after: string[] };
type Board = {
  revision(card: string): number;
  report(update: Omit<Report, 'spaceId'>): void;
};
type Row = Omit<Assignment, 'after'> & { revision: number; review: number; sent: number };
type Action = 'init' | 'claim' | 'review' | 'verify' | 'sync';

export class PendingReports extends Error {
  constructor(readonly states: { worker: string; card: string; state: string }[], failures: unknown[]) {
    super('Action committed. Do not repeat pickup. Run sync to retry canvas reports. ' +
      failures.map(String).join(' | '));
  }
}

export function handoff(dir: string, board: Board, action: Action, worker = '', jobs: Assignment[] = []) {
  const init = action === 'init';
  if (init) mkdirSync(dir, { mode: 0o700 });
  else if (!['control', 'execution', 'witness'].every(file => existsSync(join(dir, file))))
    throw Error('Incomplete local run');
  const control = new DatabaseSync(join(dir, 'control'));
  const db = new DatabaseSync(join(dir, 'execution'));
  try {
    control.exec('PRAGMA busy_timeout=10000; BEGIN IMMEDIATE');
    const witness = new FixtureWitness(join(dir, 'witness'));
    const journal = init ? ExecutionJournal.create(db, witness) : ExecutionJournal.open(db, witness);
    const inspect = () => ({ kind: 'ready' as const, hostLimit: 2, parentLimit: 2, outside: 0,
      policyRevision: 'trusted-local', validUntil: Date.now() + 30000 });
    const queue = new Coordinator(journal, inspect);
    if (init) {
      control.exec('CREATE TABLE jobs(worker TEXT PRIMARY KEY, card TEXT UNIQUE, revision INTEGER, review INTEGER DEFAULT 0, sent INTEGER DEFAULT 0) STRICT');
      const deadline = Date.now() + 1800000;
      queue.submit(jobs.map(({ worker, card, after }) => {
        if (!/^[a-zA-Z0-9_-]{1,24}$/.test(worker)) throw Error('Invalid worker');
        control.prepare('INSERT INTO jobs(worker,card,revision) VALUES (?,?,?)').run(worker, card, board.revision(card));
        return {
          start: { operation: worker, caller: 'parent', task: card, repo: 'ledger', host: 'local',
            installation: worker, parentRun: 'local', session: null, provider: null, model: null, runtime: null },
          settings: { provider: 'external', model: 'unverified', runtime: 'trusted', policyRevision: 'trusted-local' },
          job: { operation: worker, priority: 0, dependsOn: after, deadline },
        };
      }), { concurrency: 2, deadline });
    }
    const row = (name: string) => control.prepare('SELECT * FROM jobs WHERE worker=?').get(name) as Row | undefined;
    if (action !== 'init' && action !== 'sync') {
      const target = row(worker);
      if (!target) throw Error('Unknown worker');
      if (action === 'claim') {
        if (!queue.next(worker, inspect)) throw Error('No available assignment');
      } else if (action === 'review') {
        if (journal.status(worker, 'parent').state !== 'uncertain') throw Error('Expected pickup');
        control.prepare('UPDATE jobs SET review=1 WHERE worker=?').run(worker);
      } else if (action === 'verify') {
        if (!target.review) throw Error('Expected review');
        queue.resolve(worker, worker, 'finished', 'Parent verified local result');
      } else throw Error('Unknown action');
    }
    const operations = queue.refresh();
    control.exec('COMMIT');
    // Deliver after commit. Fixed revisions make a lost reply replayable without
    // overwriting an intervening operator report. Serialize concurrent flushes.
    control.exec('BEGIN IMMEDIATE');
    const failures: unknown[] = [];
    for (const { start, state } of operations) {
      const record = row(start.operation)!;
      const steps: [Report['stage'], string][] = [];
      if (state === 'refused' || state === 'unused') {
        steps.push(['Blocked', 'Local assignment expired or refused before pickup.']);
      } else if (state === 'uncertain' || state === 'finished' || state === 'stopped') {
        steps.push(['Working', 'Local pickup recorded. Awaiting worker result.']);
        if (record.review) steps.push(['Review', 'Worker submitted a result for parent review.']);
        if (state === 'stopped') steps.push(['Blocked', 'Worker stopped before completing this assignment.']);
        if (state === 'finished') steps.push(['Verified', 'Parent verified the local result.']);
      }
      for (let i = record.sent; i < steps.length; i++) {
        const [stage, note] = steps[i]!;
        try {
          const update = { itemId: record.card, agent: record.worker, note, revision: record.revision + i };
          if (stage === 'Review') {
            board.report({ ...update, stage, review: {
              reviewer: 'orchestrator',
              check: 'Inspect the worker result against the task acceptance criteria before releasing dependents.',
              evidence: `Local handoff for ${record.worker} recorded a review request. Retrieve the result from the worker separately.`,
            } });
          } else board.report({ ...update, stage });
        } catch (error) {
          failures.push(error);
          break; // A conflict on one card must not suppress other workers.
        }
        control.prepare('UPDATE jobs SET sent=? WHERE worker=?').run(i + 1, record.worker);
        control.exec('COMMIT; BEGIN IMMEDIATE');
      }
    }
    control.exec('COMMIT');
    const states = operations.map(({ start, state }) => ({ worker: start.operation, card: start.task, state }));
    if (failures.length) throw new PendingReports(states, failures);
    return states;
  } finally {
    control.close();
    db.close();
  }
}

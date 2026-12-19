// Replay the shape of the search feature with recording-only workers.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ExecutionJournal, FixtureWitness, type Scheduled } from '../execution/journal.js';
import { Coordinator } from './coordinator.js';

const directory = mkdtempSync(join(tmpdir(), 'ledger-parallel-'));
const path = join(directory, 'journal');
const witness = new FixtureWitness(join(directory, 'witness'));
const deadline = Date.now() + 60000;
const inspect = () => ({ kind: 'ready' as const, hostLimit: 1, outside: 0, parentLimit: 2,
  validUntil: deadline, policyRevision: 'demo' });
function job(task: string, host: string, dependsOn: string[] = []): Scheduled {
  return {
    start: { operation: task, caller: 'fixture', task, repo: 'ledger', host, installation: host,
      session: null, parentRun: 'canvas-search', provider: null, model: null, runtime: null },
    settings: { provider: 'fixture', model: 'recording', runtime: 'simulation', policyRevision: 'demo' },
    job: { operation: task, priority: 0, dependsOn, deadline },
  };
}
let db = new DatabaseSync(path);
try {
  const first = new Coordinator(ExecutionJournal.create(db, witness), inspect);
  const jobs = first.submit([job('match','one'), job('navigation','two'), job('integrate','one',['match','navigation'])]);
  console.log('Simulation only');
  console.table(jobs.map(op => ({ task: op.start.task, state: op.state, reason: op.detail })));
  for (const host of ['one', 'two']) console.log('Picked up', first.next(host, inspect)!.start.task);
  first.resolve('match', 'one', 'finished', 'recorded matcher checks');
  db.close();
  db = new DatabaseSync(path);
  const resumed = new Coordinator(ExecutionJournal.open(db, witness), inspect);
  console.log('After restart', resumed.refresh().map(op => [op.start.task, op.state, op.detail]));
  resumed.resolve('navigation','two','finished','recorded navigation checks');
  const next = resumed.next('one', inspect)!;
  console.log('Next task', next.start.task, next.start.repo, next.schedule?.job.dependsOn, next.settings);
  resumed.resolve('integrate','one','finished','recorded combined checks');
  console.log('Final states', resumed.refresh().map(op => [op.start.task, op.state]));
} finally {
  if (db.isOpen) db.close();
  rmSync(directory, { recursive: true, force: true });
}

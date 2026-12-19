import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { handoff } from './local.js';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ledger-handoff-'));
  const dir = join(root, 'run');
  const store = PlanningStore.memory();
  t.after(() => { store.close(); rmSync(root, { recursive: true }); });
  const spaceId = 'trial';
  store.apply({ action: 'create-space', operation: 'space', spaceId, title: 'Trial' });
  const jobs = [
    { worker: 'A', card: 'first', after: [] },
    { worker: 'B', card: 'second', after: [] },
    { worker: 'C', card: 'integration', after: ['A', 'B'] },
  ];
  for (const { card } of jobs) {
    store.createAndPlace({ action: 'create', operation: card, id: card, kind: 'task', title: card },
      spaceId, 'place-' + card);
  }
  const history = (card: string) =>
    store.view(spaceId)!.entries.find(entry => entry.item.id === card)!.updates ?? [];
  const board: Parameters<typeof handoff>[1] = {
    revision: card => history(card)[0]?.revision ?? 0,
    report: update => store.report({ ...update, spaceId }),
  };
  const run = (action: Parameters<typeof handoff>[2], worker = '') => handoff(dir, board, action, worker, jobs);
  return { board, run, history };
}

test('only verified results release a dependent worker across separate handoffs', t => {
  const { run, history } = fixture(t);
  assert.deepEqual(run('init').map(op => op.state), ['queued', 'queued', 'registered']);
  assert.throws(() => run('review', 'A'), /Expected pickup/);
  for (const worker of ['A', 'B']) {
    run('claim', worker);
    assert.throws(() => run('claim', worker), /No available assignment/);
    assert.throws(() => run('verify', worker), /Expected review/);
    run('review', worker);
    assert.throws(() => run('claim', 'C'), /No available assignment/);
    run('verify', worker);
  }
  assert.equal(run('claim', 'C')[2].state, 'uncertain');
  assert.deepEqual(history('first').map(u => u.stage), ['Verified', 'Review', 'Working']);
  assert.equal(history('integration')[0].agent, 'C');
});

test('lost canvas reply replays the same revision without another pickup', t => {
  const { run, board, history } = fixture(t);
  board.report({ itemId: 'first', stage: 'Working', agent: 'Parent', revision: 0, note: 'Prepared' });
  run('init');
  const send = board.report;
  board.report = update => { send(update); throw Error('Lost reply'); };
  assert.throws(() => run('claim', 'A'), /Lost reply/);
  board.report = send;
  assert.equal(run('sync')[0].state, 'uncertain');
  assert.throws(() => run('claim', 'A'), /No available assignment/);
  const requests: Parameters<typeof send>[0][] = [];
  board.report = update => { requests.push(update); send(update); throw Error('Lost review reply'); };
  assert.throws(() => run('review', 'A'), /Lost review reply/);
  board.report = update => { requests.push(update); send(update); };
  run('sync');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[0].review?.reviewer, 'orchestrator');
  assert.match(requests[0].review!.check, /acceptance criteria/);
  assert.match(requests[0].review!.evidence, /handoff for A/);
  assert.deepEqual(history('first').map(u => [u.agent, u.revision]), [['A', 3], ['A', 2], ['Parent', 1]]);
});

test('stale reports preserve operator changes and allow unrelated deliveries', t => {
  const { run, board, history } = fixture(t);
  run('init');
  board.report({ itemId: 'first', stage: 'Blocked', agent: 'Parent', revision: 0, note: 'Check manually' });
  assert.throws(() => run('claim', 'A'), /Stale progress revision/);
  assert.throws(() => run('claim', 'B'), /Stale progress revision/);
  assert.throws(() => run('sync'), /Stale progress revision/);
  assert.deepEqual(history('first').map(u => u.stage), ['Blocked']);
  assert.deepEqual(history('second').map(u => u.stage), ['Working']);
});

test('expiry blocks unclaimed assignments but keeps outstanding pickup under review', t => {
  const { run, history } = fixture(t);
  run('init');
  run('claim', 'A');
  const later = Date.now() + 31 * 60000;
  t.mock.method(Date, 'now', () => later);
  assert.deepEqual(run('sync').map(op => op.state), ['uncertain', 'unused', 'refused']);
  run('sync');
  assert.deepEqual(history('second').map(u => u.stage), ['Blocked']);
  assert.equal(history('first')[0].stage, 'Working');
});

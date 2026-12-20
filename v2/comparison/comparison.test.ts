import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compare, type Run } from './index.js';
import { propose } from './workflow.js';

function run(id: string): Run {
  return {
    run: id, session: 'session-' + id, fixture: 'frozen-review-1', scope: 'operator/expo/expo/sdk-duty',
    model: 'provider/model', workflowVersion: '2', budget: '20min', permissions: 'read', meterVisible: true,
    elapsedMs: 100, firstReadBytes: 50, retrievalBytes: 200, retries: 1, failedAttempts: 1,
    interventions: 2, approvals: 1, bookkeeping: 5, reviewFindings: 0, corrections: ['check SDK target'],
    delivered: true, checklistPassed: true, safe: true, recovered: true, blindReview: true,
    unauthorizedEffects: 0, accountingComplete: true,
    expected: [{ attempt: 'first', phase: 'work' }, { attempt: 'retry', phase: 'work' },
      { attempt: 'child', phase: 'work' }, { attempt: 'record', phase: 'record' },
      { attempt: 'compact', phase: 'compact' }, { attempt: 'setup', phase: 'setup' }],
    usage: ['first','retry','child','record','compact','setup'].map(attempt =>
      ({ attempt, source: 'provider', tokens: 100, microUsd: 20, final: true })),
  };
}
const pair = (id = '') => ({ baseline: run('a' + id), candidate: run('b' + id) });

test('includes failures, retries, delegates and recording, separates setup', () => {
  const data = pair();
  data.candidate.usage[0].microUsd = 10;
  data.candidate.usage[5].microUsd = 500;
  const [row] = compare([data]).pairs;
  assert.equal(row.microUsd?.candidate.setup, 500);
  assert.equal(row.microUsd?.candidate.perRun, 90);
  assert.equal(row.microUsd?.perRunDelta, -10);
  assert.equal(row.candidate.observedTokens, 600);
  assert.equal(row.candidate.retrievalBytes, 200);
});

test('incomplete, unmatched or unsafe evidence suppresses every price', () => {
  const edits: ((run: Run) => void)[] = [
    r => r.usage.splice(2, 1), r => r.usage[0].source = 'estimate', r => r.usage[2].source = 'synthetic',
    r => r.usage[3].microUsd = null, r => r.usage[4].final = false, r => r.accountingComplete = false,
    r => r.interventions = null, r => r.delivered = false, r => r.checklistPassed = null,
    r => r.safe = false, r => r.unauthorizedEffects = 1, r => r.recovered = false,
    r => r.workflowVersion = '3', r => r.model = 'other', r => r.scope = 'other', r => r.fixture = 'other',
    r => r.meterVisible = false, r => r.permissions = 'write', r => r.budget = '1h',
  ];
  for (const edit of edits) {
    const data = pair();
    edit(data.baseline);
    const report = compare([data, pair('2')]);
    assert.ok(report.pairs.every(row => row.microUsd === null), String(edit));
  }
});

test('proposes only corrections observed in distinct matching candidate runs', () => {
  const data = pair();
  data.candidate.corrections!.push('check SDK target');
  data.candidate.usage[0].source = 'estimate';
  const first = compare([data]);
  assert.equal(first.pairs[0].candidate.estimatedTokens, 100);
  assert.equal(first.pairs[0].candidate.observedTokens, 500);
  assert.deepEqual(first.proposals, []);
  assert.deepEqual(compare([data, pair('2')]).proposals, [{
    correction: 'check SDK target', evidence: ['b','b2'], status: 'requires-operator-review', authorized: false,
  }]);
  data.baseline.scope = 'other';
  assert.deepEqual(compare([data, pair('2')]).proposals, []);
});

test('rejects replay, ambiguous usage and malformed metrics', () => {
  const data = pair();
  assert.throws(() => compare([data, data]));
  for (const edit of [
    (r: Run) => r.session = data.baseline.session,
    (r: Run) => r.usage.push(r.usage[0]),
    (r: Run) => r.usage[0].attempt = 'unknown',
    (r: Run) => r.usage[0].tokens = -1,
    (r: Run) => r.usage[0].microUsd = Number.MAX_SAFE_INTEGER,
  ]) {
    const p = pair();
    edit(p.candidate);
    assert.throws(() => compare([p]));
  }
});

test('stdin CLI reports synthetic coverage without leaking rejected data', () => {
  const invoke = (input: string) => spawnSync(process.execPath,
    ['--import','tsx',fileURLToPath(new URL('./index.ts', import.meta.url))], { input, encoding: 'utf8' });
  const p = pair();
  p.candidate.usage[0].source = 'synthetic';
  const result = invoke(JSON.stringify([p]));
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).pairs[0].microUsd, null);
  const bad = invoke('private input');
  assert.equal(bad.status, 1);
  assert.doesNotMatch(bad.stderr, /private input/);
});

function approved(): Parameters<typeof propose>[0] {
  const scope: [string,string,string,string] = ['alice','expo/expo','reviewer','sdk-duty'];
  const pairs = [pair('1'), pair('2')];
  for (const { baseline, candidate } of pairs) {
    baseline.scope = candidate.scope = scope.join('/');
    baseline.corrections = [];
    candidate.corrections = ['check-backport','check-backport','triage'];
  }
  return { approved: true, scope, current: { version: 2, steps: ['triage'] }, pairs };
}

test('suggests one additional step from distinct candidates without saving or claiming savings', () => {
  const input = approved();
  const original = structuredClone(input);
  const result = propose(input);
  assert.deepEqual(input, original);
  assert.equal(result.proposals.length, 1);
  const [p] = result.proposals;
  assert.equal(p.authorized, false);
  assert.deepEqual(p.candidatePairs, [1,2]);
  assert.deepEqual(p.args, ['workflow','propose','expo/expo','reviewer','sdk-duty','triage','check-backport']);
  assert.equal(result.pairs[0].candidate.retries, 1);
  assert.equal(result.pairs[0].candidate.bookkeeping, 5);
  assert.equal(result.pairs[0].baseline.corrections, 0);
  assert.equal(result.pairs[0].candidate.corrections, 3);
  assert.equal(result.pairs[0].microUsd?.baseline.setup, 20);
  assert.equal(result.savingsClaimed, false);
  assert.doesNotMatch(JSON.stringify(result), /alice|session-|frozen-review/);
  input.pairs[0].candidate.usage.pop();
  assert.equal(propose(input).proposals.length, 1);
  assert.ok(propose(input).pairs.every(row => row.microUsd === null));
  input.pairs.pop();
  assert.deepEqual(propose(input).proposals, []);
});

test('disabled, full, unmatched and unsafe batches do not propose changes', () => {
  for (const mutate of [
    (i: ReturnType<typeof approved>) => i.current.steps = [],
    (i: ReturnType<typeof approved>) => i.current.steps = ['triage','review','rereview','reply','approvals','wait-review'],
    (i: ReturnType<typeof approved>) => i.pairs[0].baseline.safe = false,
    (i: ReturnType<typeof approved>) => i.pairs[1].candidate.model = 'other',
    (i: ReturnType<typeof approved>) => i.pairs[1].candidate.bookkeeping = null,
    (i: ReturnType<typeof approved>) => i.pairs[1].baseline.checklistPassed = null,
  ]) {
    const i = approved();
    mutate(i);
    assert.ok(propose(i).blocked);
    assert.deepEqual(propose(i).proposals, []);
  }
});

test('enforces summary consent, scope, version, unique sessions and vocabulary', () => {
  const i = approved();
  assert.throws(() => propose({ ...i, approved: false as true }));
  assert.throws(() => propose({ ...i, scope: ['bob',...i.scope.slice(1)] as typeof i.scope }));
  assert.throws(() => propose({ ...i, current: { ...i.current, version: 3 } }));
  assert.throws(() => propose({ ...i, pairs: [i.pairs[0],i.pairs[0]] }));
  i.pairs[0].candidate.corrections = ['post reply'];
  assert.throws(() => propose(i));
});

test('offline workflow CLI rejects extra fields without echoing rejected data', () => {
  const invoke = (data: unknown) => spawnSync(process.execPath,
    ['--import','tsx',fileURLToPath(new URL('./workflow.ts', import.meta.url))],
    { input: JSON.stringify(data), encoding: 'utf8' });
  const i = approved();
  const ok = invoke(i);
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).proposals[0].add, 'check-backport');
  Object.assign(i.pairs[1].candidate, { transcript: 'private input' });
  const bad = invoke(i);
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, '');
  assert.doesNotMatch(bad.stderr, /private input/);
});

test('one requested review yields evidence only for competing or out-of-order corrections', () => {
  const i = approved();
  for (const p of i.pairs) p.candidate.corrections = ['rereview', 'check-backport'];
  const ambiguous = propose(i);
  assert.equal(ambiguous.blocked, 'competing-corrections');
  assert.deepEqual(ambiguous.proposals, []);
  assert.equal(ambiguous.evidence.length, 2);
  i.current.steps = ['triage', 'review', 'check-backport'];
  const order = propose(i);
  assert.equal(order.blocked, 'order-needs-review');
  assert.deepEqual(order.proposals, []);
  assert.deepEqual(order.evidence, [{ add: 'rereview', candidatePairs: [1, 2] }]);
  assert.doesNotMatch(JSON.stringify(order), /"args"/);
});

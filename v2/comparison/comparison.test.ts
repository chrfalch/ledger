import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compare, type Run } from './index.js';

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

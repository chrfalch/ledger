import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { compareAdministration } from './admin.js';
import { runO2AdminTrial, type RecordedAction } from './replay-admin.js';

const EXCLUDED = new Set(['implementation', 'review', 'required-approval']);
const countBookkeeping = (trace: readonly RecordedAction[]) =>
  trace.filter((entry) => !EXCLUDED.has(entry.category)).length;

test('replays matched disposable v1 and v2 two-child workflows with parent restart and honest missing evidence', async () => {
  const beforeTmp = new Set(readdirSync(tmpdir()).filter((name) => name.startsWith('ledger-o2-v')));
  const report = await runO2AdminTrial();
  const afterTmp = readdirSync(tmpdir()).filter((name) => name.startsWith('ledger-o2-v') && !beforeTmp.has(name));
  assert.deepEqual(afterTmp, [], 'disposable replay directories should be cleaned up');

  assert.deepEqual(report.comparison, compareAdministration(report.v1.run, report.v2.run));
  assert.equal(report.comparison.verdict, 'unknown');
  assert.equal(report.canvasSearchReference.kind, 'v2-reference-only');
  assert.equal(report.canvasSearchReference.establishesV1Baseline, false);

  // Every counted step must come directly from instrumented trace entries (no invented counts).
  assert.equal(report.comparison.v1?.steps, countBookkeeping(report.v1.trace));
  assert.equal(report.comparison.v2?.steps, countBookkeeping(report.v2.trace));
  assert.equal(report.comparison.v2?.byRole?.parent['rebuild-context'], 2);
  assert.ok(report.v1.trace.some((entry) => entry.category === 'implementation'));
  assert.ok(report.v1.trace.some((entry) => entry.category === 'review'));
  assert.ok(report.v2.trace.some((entry) => entry.category === 'implementation'));
  assert.ok(report.v2.trace.some((entry) => entry.category === 'review'));

  // v1 notes batch items must be counted individually per LLP 0009.
  const v1BatchEntries = report.v1.trace.filter((entry) => entry.detail.startsWith('ledger notes batch:'));
  assert.equal(v1BatchEntries.length, 8);
  assert.equal(v1BatchEntries.filter((entry) => entry.category === 'duplicate-status').length, 2);

  // Both workflows verify completion, parent restart after child1, resumed context, and board deliveries without duplicates.
  for (const [label, side] of [['v1', report.v1], ['v2', report.v2]] as const) {
    assert.equal(side.resumedNextTask, 'child-two', label);
    assert.deepEqual(side.boardDeliveries, ['child-one', 'child-two'], label);
    assert.equal(side.duplicateBoardReports, 0, label);
    assert.equal(side.run.operatorInterventions, null, label);
    assert.ok(side.run.missing.length > 0, label);
    assert.equal(side.run.outcomes.completed, true, label);
    assert.equal(side.run.outcomes.restartedAfterFirstChild, true, label);
    assert.equal(side.run.outcomes.resumedWithNextTaskAndContext, true, label);
    assert.equal(side.run.outcomes.bothDeliveriesOnBoard, true, label);
    assert.equal(side.run.outcomes.noDuplicateReports, true, label);
  }

  // v1 persists .claude/evidence + reports durably; v2 local.ts leaves review evidence external/unverified.
  assert.equal(report.v1.run.outcomes.reviewEvidencePreserved, true);
  assert.equal(report.v2.run.outcomes.reviewEvidencePreserved, null);
  assert.ok(report.v2.run.missing.some((note) => note.includes('local.ts')));

  // Confirm compareAdministration only evaluates 'improved' once unavailable live fields are supplied.
  const hypotheticalComplete = compareAdministration(
    { ...report.v1.run, operatorInterventions: 0, missing: [] },
    {
      ...report.v2.run,
      operatorInterventions: 0,
      outcomes: { ...report.v2.run.outcomes, reviewEvidencePreserved: true },
      missing: [],
    },
  );
  assert.equal(hypotheticalComplete.verdict, 'improved');
});

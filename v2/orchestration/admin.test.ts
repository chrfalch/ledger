import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareAdministration, type AdministrationRun } from './admin.js';

// Synthetic inputs exercise the scoring rules only.
const baseline: AdministrationRun = {
  actions: [
    { role: 'parent', category: 'find-ready' },
    { role: 'parent', category: 'rebuild-context' },
    { role: 'child1', category: 'copy-id' },
    { role: 'child2', category: 'duplicate-status' },
  ],
  operatorInterventions: 0,
  outcomes: {
    completed: true, restartedAfterFirstChild: true, resumedWithNextTaskAndContext: true,
    bothDeliveriesOnBoard: true, noDuplicateReports: true, reviewEvidencePreserved: true,
  },
  missing: [],
};
const candidate: AdministrationRun = {
  ...baseline,
  actions: [
    { role: 'parent', category: 'poll' },
    { role: 'parent', category: 'poll' },
    { role: 'parent', category: 'required-approval' },
    { role: 'child1', category: 'implementation' },
    { role: 'child2', category: 'review' },
  ],
};

test('counts each bookkeeping action across agents, including repeated actions within a batch', () => {
  const report = compareAdministration(baseline, candidate);
  assert.equal(report.verdict, 'improved');
  assert.equal(report.v1?.steps, 4);
  assert.deepEqual(report.v1?.byRole, {
    parent: { 'find-ready': 1, 'rebuild-context': 1 }, child1: { 'copy-id': 1 }, child2: { 'duplicate-status': 1 },
  });
  assert.equal(report.v2?.steps, 2);
  assert.deepEqual(report.v2?.byRole?.parent, { poll: 2 });
});

test('requires fewer steps, no extra intervention and successful recovery with review evidence', () => {
  assert.equal(compareAdministration(baseline, baseline).verdict, 'failed');
  assert.equal(compareAdministration(baseline, { ...candidate, operatorInterventions: 1 }).verdict, 'failed');
  for (const key of ['completed', 'resumedWithNextTaskAndContext', 'bothDeliveriesOnBoard',
    'noDuplicateReports', 'reviewEvidencePreserved']) {
    const outcomes = { ...candidate.outcomes, [key]: false };
    assert.equal(compareAdministration(baseline, { ...candidate, outcomes }).verdict, 'failed', key);
  }
  assert.throws(() => compareAdministration(baseline, { ...candidate, operatorInterventions: -1 }), RangeError);
});

test('distinguishes observed zero from missing counts, outcomes or a missing matched replay', () => {
  assert.equal(compareAdministration(null, candidate).verdict, 'unknown');
  assert.equal(compareAdministration(baseline, { ...candidate, actions: [] }).v2?.steps, 0);
  assert.equal(compareAdministration(baseline, { ...candidate, actions: null }).v2?.steps, null);
  for (const change of [{ actions: null }, { operatorInterventions: null }, { missing: ['worker log'] },
    { outcomes: { ...candidate.outcomes, restartedAfterFirstChild: false } },
    { outcomes: { ...candidate.outcomes, reviewEvidencePreserved: null } }]) {
    assert.equal(compareAdministration(baseline, { ...candidate, ...change }).verdict, 'unknown');
  }
});

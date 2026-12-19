import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { DraftRequest } from './draft.js';
import { EvidenceStore, type EvidenceRevision } from './evidence.js';
import {
  draftRequestDigest,
  prepareDraftHandoff,
  type PrepareDraftInput,
  type TestOutcome,
} from './prepare.js';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const OTHER_BASE = 'c'.repeat(40);
const OTHER_HEAD = 'd'.repeat(40);
const DIFF = 'diff --git a/feature.ts b/feature.ts\n+export const ready = true;\n';
const TAP_PASS = 'TAP version 13\nok 1 - combined\n# tests 1\n# pass 1\n# fail 0\n';
const TAP_FAIL = 'TAP version 13\nnot ok 1 - combined\n# tests 1\n# pass 0\n# fail 1\n';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

function setup(t: TestContext, review = { diff: DIFF, tests: TAP_PASS }) {
  const dir = mkdtempSync(join(tmpdir(), 'prepare-draft-'));
  const hub = join(dir, 'hub');
  const replica = join(dir, 'replica');
  const readers = new Set(['parent-t3']);
  const open = () => new EvidenceStore(hub, replica, (principal, action, r) =>
    action === 'upload' ? principal === r.installation : readers.has(principal));
  let store = open();
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const revision: EvidenceRevision = {
    run: 'run-1', task: 'parent', attempt: 'combined-1',
    installation: 'm5-1', base: BASE, head: HEAD,
  };
  const manifest = store.publish('m5-1', 'combined-review', revision, review);
  const request: DraftRequest = {
    operation: 'draft-1', principal: 'operator', account: 'bot', repo: 'chrfalch/ledger',
    run: 'run-1', task: 'parent', owner: 'm5-1', branch: 'ledger/run-1',
    destination: 'feature/ledger-v2', base: BASE, head: HEAD,
    manifest: manifest.digest, title: 'Combined delivery', body: 'Verified two-child change',
    action: 'draft',
  };
  const tests: TestOutcome = {
    status: 'passed', command: 'node --import tsx --test v2/delivery/*.test.ts',
    passed: 1, failed: 0, skipped: 0, exitCode: 0,
    base: BASE, head: HEAD, outputSha256: sha256(review.tests),
  };
  const input = (): PrepareDraftInput => ({
    evidence: { store, reader: 'parent-t3', upload: 'combined-review', revision },
    request,
    pinned: { base: BASE, head: HEAD, destination: 'feature/ledger-v2', branch: 'ledger/run-1', diff: review.diff },
    tests,
  });

  return {
    hub, replica, readers, revision, manifest, request, tests, input,
    get store() { return store; },
    reopen(loseHub = false) {
      store.close();
      if (loseHub) rmSync(hub);
      store = open();
      return store;
    },
  };
}

test('generates deterministic, immutable T3 draft handoff when verified and unchanged', t => {
  const f = setup(t);
  const first = prepareDraftHandoff(f.input());
  assert.equal(first.ok, true);
  if (!first.ok) return;

  assert.equal(first.handoff.kind, 't3.draft-handoff');
  assert.equal(first.handoff.version, 1);
  assert.equal(first.handoff.publish, false);
  assert.equal(first.handoff.requestDigest, draftRequestDigest(f.request));
  assert.equal(first.handoff.evidence.manifestDigest, f.manifest.digest);
  assert.equal(first.handoff.evidence.diff.sha256, sha256(DIFF));
  assert.equal(first.handoff.evidence.diff.bytes, Buffer.byteLength(DIFF));
  assert.equal(first.handoff.evidence.tests.sha256, sha256(TAP_PASS));
  assert.equal(first.handoff.tests.outputSha256, sha256(TAP_PASS));
  assert.equal(Object.isFrozen(first.handoff), true);
  assert.equal(Object.isFrozen(first.handoff.request), true);
  assert.equal(Object.isFrozen(first.handoff.evidence.revision), true);

  // Permuted input key order must yield byte-identical JSON and identical handoffDigest.
  const permutedRequest = {
    action: f.request.action, body: f.request.body, title: f.request.title, manifest: f.request.manifest,
    head: f.request.head, base: f.request.base, destination: f.request.destination, branch: f.request.branch,
    owner: f.request.owner, task: f.request.task, run: f.request.run, repo: f.request.repo,
    account: f.request.account, principal: f.request.principal, operation: f.request.operation,
  } as DraftRequest;
  const permutedRevision = {
    head: HEAD, base: BASE, installation: 'm5-1', attempt: 'combined-1', task: 'parent', run: 'run-1',
  } as EvidenceRevision;
  const second = prepareDraftHandoff({
    ...f.input(),
    request: permutedRequest,
    evidence: { store: f.store, reader: 'parent-t3', upload: 'combined-review', revision: permutedRevision },
  });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.deepEqual(second.handoff, first.handoff);
  assert.equal(JSON.stringify(second.handoff), JSON.stringify(first.handoff));
  assert.equal(second.handoff.handoffDigest, first.handoff.handoffDigest);

  // Mutating caller inputs after preparation does not affect the frozen handoff.
  const mutableRequest = { ...f.request };
  const third = prepareDraftHandoff({ ...f.input(), request: mutableRequest });
  assert.equal(third.ok, true);
  mutableRequest.title = 'Mutated';
  if (third.ok) assert.equal(third.handoff.request.title, f.request.title);
});

test('blocks on missing evidence, hub loss before restore, wrong manifest or revoked reader', t => {
  const f = setup(t);
  const baseline = prepareDraftHandoff(f.input());
  assert.equal(baseline.ok, true);

  // Unknown upload ID.
  const missingUpload = prepareDraftHandoff({
    ...f.input(),
    evidence: { ...f.input().evidence, upload: 'never-uploaded' },
  });
  assert.equal(missingUpload.ok, false);
  assert.equal('handoff' in missingUpload, false);
  assert.ok(!missingUpload.ok && missingUpload.blockers.some(b => b.code === 'missing-evidence'));

  // Wrong manifest digest.
  const wrongManifest = prepareDraftHandoff({
    ...f.input(),
    request: { ...f.request, manifest: '0'.repeat(64) },
  });
  assert.equal(wrongManifest.ok, false);
  assert.ok(!wrongManifest.ok && wrongManifest.blockers.some(b => b.code === 'missing-evidence'));

  // Revoked reader principal.
  f.readers.clear();
  const denied = prepareDraftHandoff(f.input());
  assert.equal(denied.ok, false);
  assert.ok(!denied.ok && denied.blockers.some(b => b.code === 'evidence-read-denied'));
  f.readers.add('parent-t3');

  // Hub lost -> blocked until restored from replica, then produces identical handoff.
  f.reopen(true);
  const lostHub = prepareDraftHandoff(f.input());
  assert.equal(lostHub.ok, false);
  assert.ok(!lostHub.ok && lostHub.blockers.some(b => b.code === 'missing-evidence'));

  f.store.restore('combined-review', f.revision, f.manifest.digest);
  const restored = prepareDraftHandoff(f.input());
  assert.equal(restored.ok, true);
  if (baseline.ok && restored.ok) {
    assert.equal(restored.handoff.handoffDigest, baseline.handoff.handoffDigest);
  }
});

test('blocks on stale or changed head, destination base, branch, diff or tampered evidence', t => {
  const f = setup(t);

  // Pinned head advanced.
  const headMoved = prepareDraftHandoff({ ...f.input(), pinned: { base: BASE, head: OTHER_HEAD } });
  assert.equal(headMoved.ok, false);
  assert.ok(!headMoved.ok && headMoved.blockers.some(b => b.code === 'head-changed'));

  // Pinned destination base advanced.
  const baseMoved = prepareDraftHandoff({ ...f.input(), pinned: { base: OTHER_BASE, head: HEAD } });
  assert.equal(baseMoved.ok, false);
  assert.ok(!baseMoved.ok && baseMoved.blockers.some(b => b.code === 'base-changed'));

  // Request and revision moved to new head without publishing new evidence in EvidenceStore.
  const unverifiedHead = prepareDraftHandoff({
    ...f.input(),
    request: { ...f.request, head: OTHER_HEAD },
    pinned: { base: BASE, head: OTHER_HEAD },
    evidence: { ...f.input().evidence, revision: { ...f.revision, head: OTHER_HEAD } },
    tests: { ...f.tests, head: OTHER_HEAD },
  });
  assert.equal(unverifiedHead.ok, false);
  assert.ok(!unverifiedHead.ok && unverifiedHead.blockers.some(b => b.code === 'stale-evidence'));

  // Evidence revision disagrees with request run/task or base/head.
  const wrongTask = prepareDraftHandoff({
    ...f.input(),
    evidence: { ...f.input().evidence, revision: { ...f.revision, task: 'other-task' } },
  });
  assert.equal(wrongTask.ok, false);
  assert.ok(!wrongTask.ok && wrongTask.blockers.some(b => b.code === 'evidence-mismatch'));

  // Pinned destination, branch or live diff drifted.
  const destMoved = prepareDraftHandoff({ ...f.input(), pinned: { base: BASE, head: HEAD, destination: 'main' } });
  assert.ok(!destMoved.ok && destMoved.blockers.some(b => b.code === 'destination-changed'));

  const branchMoved = prepareDraftHandoff({ ...f.input(), pinned: { base: BASE, head: HEAD, branch: 'ledger/other' } });
  assert.ok(!branchMoved.ok && branchMoved.blockers.some(b => b.code === 'branch-changed'));

  const diffMoved = prepareDraftHandoff({ ...f.input(), pinned: { base: BASE, head: HEAD, diff: '+ drifted\n' } });
  assert.ok(!diffMoved.ok && diffMoved.blockers.some(b => b.code === 'diff-changed'));

  // Unverified stub store returning tampered payload for the same manifest digest.
  const spoofedStore = prepareDraftHandoff({
    ...f.input(),
    evidence: {
      ...f.input().evidence,
      store: { read: () => ({ diff: '+ spoofed\n', tests: TAP_PASS }) },
    },
  });
  assert.ok(!spoofedStore.ok && spoofedStore.blockers.some(b => b.code === 'corrupt-evidence'));

  // Tampered SQLite hub object fails closed.
  const db = new DatabaseSync(f.hub);
  try { db.exec("UPDATE objects SET body = replace(body, 'ready = true', 'ready = false')"); } finally { db.close(); }
  const tampered = prepareDraftHandoff(f.input());
  assert.equal(tampered.ok, false);
  assert.ok(!tampered.ok && tampered.blockers.some(b => b.code === 'stale-evidence' || b.code === 'corrupt-evidence'));
});

test('blocks on failed, vacuous, inconsistent or stale test outcomes', t => {
  const f = setup(t);

  for (const bad of [
    { ...f.tests, status: 'failed' as const, failed: 1, exitCode: 1 },
    { ...f.tests, status: 'passed' as const, failed: 1 },
    { ...f.tests, status: 'passed' as const, passed: 0 },
    { ...f.tests, status: 'passed' as const, exitCode: 1 },
  ]) {
    const res = prepareDraftHandoff({ ...f.input(), tests: bad });
    assert.equal(res.ok, false);
    assert.ok(!res.ok && res.blockers.some(b => b.code === 'tests-failed'));
  }

  for (const stale of [
    { ...f.tests, head: OTHER_HEAD },
    { ...f.tests, base: OTHER_BASE },
    { ...f.tests, outputSha256: 'f'.repeat(64) },
  ]) {
    const res = prepareDraftHandoff({ ...f.input(), tests: stale });
    assert.equal(res.ok, false);
    assert.ok(!res.ok && res.blockers.some(b => b.code === 'stale-test-outcome'));
  }

  // Failing TAP output stored in EvidenceStore cannot pass even with status: 'passed'.
  const failedEvidence = setup(t, { diff: DIFF, tests: TAP_FAIL });
  const inconsistent = prepareDraftHandoff(failedEvidence.input());
  assert.equal(inconsistent.ok, false);
  assert.ok(!inconsistent.ok && inconsistent.blockers.some(b => b.code === 'tests-failed'));
});

test('rejects invalid draft requests and secret-like content', t => {
  const f = setup(t);

  for (const badReq of [
    { ...f.request, action: 'merge' },
    { ...f.request, branch: 'ledger/../main' },
    { ...f.request, head: BASE },
    { ...f.request, extra: 'nope' },
  ]) {
    const res = prepareDraftHandoff({ ...f.input(), request: badReq as unknown as DraftRequest });
    assert.equal(res.ok, false);
    assert.ok(!res.ok && res.blockers.some(b => b.code === 'invalid-request'));
  }

  const secretBody = prepareDraftHandoff({
    ...f.input(),
    request: { ...f.request, body: 'token=supersecretvalue' },
  });
  assert.ok(!secretBody.ok && secretBody.blockers.some(b => b.code === 'unsafe-content'));

  const secretCmd = prepareDraftHandoff({
    ...f.input(),
    tests: { ...f.tests, command: 'Authorization: Bearer secret-value npm test' },
  });
  assert.ok(!secretCmd.ok && secretCmd.blockers.some(b => b.code === 'unsafe-content'));
});

test('omitting current ref names or the tested output digest blocks handoff', t => {
  const input = setup(t).input();
  assert.equal(prepareDraftHandoff({ ...input, pinned: { base: BASE, head: HEAD } }).ok, false);
  assert.equal(prepareDraftHandoff({ ...input, tests: { ...input.tests, outputSha256: undefined } }).ok, false);
});

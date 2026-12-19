import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openContinuation } from '../continuation/service.js';
import { PlanningStore } from '../core/planning.js';
import { EvidenceStore } from '../delivery/evidence.js';
import type { Start } from '../execution/journal.js';
import { extractUsageRecord, HubMeterStore } from '../meter/index.js';
import { prepare, type restore } from './checkpoint.js';
import { RecoveryFence } from './fence.js';
import { assessmentBytes } from './offline.js';

const decision = 'Review the staged output before publishing';
const review = { diff: '+ fixture output', tests: 'fixture passed' };
function evidence(dir: string) {
  return new EvidenceStore(join(dir, 'evidence.sqlite'), join(dir, 'replica.sqlite'),
    (id, action, rev) => action === 'upload' ? id === rev.installation : id === 'reviewer');
}

function populate(dir: string, start: Start) {
  const { task, operation: run, installation } = start;
  const path = join(dir, 'planning.sqlite');
  const plan = PlanningStore.create(path);
  try {
    plan.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Fixture' });
    plan.createAndPlace({ action: 'create', operation: 'create', id: task, kind: 'task', title: 'Checkpoint demo' }, 's', 'place');
  } finally { plan.close(); }
  const invoke = openContinuation(path);
  const token = invoke({ action: 'index', task }).token as string;
  const edited = invoke({ action: 'edit', token, task, input: {
    operation: 'approve', actor: 'operator', mode: 'add', id: 'rule', kind: 'decision',
    provenance: 'operator-decision', text: decision,
  } });
  // Previous attempt on this run. The reserved worker has no new launch permission.
  const revision = { task, run, installation, attempt: 'previous', base: 'a'.repeat(40), head: 'b'.repeat(40) };
  const store = evidence(dir);
  let digest: string;
  try { digest = store.publish(installation, 'upload', revision, review).digest; }
  finally { store.close(); }
  const usage = HubMeterStore.open(join(dir, 'usage.sqlite'));
  const batch = { batchId: 'batch', installation, events: [], usage: [extractUsageRecord({
    provider: 'anthropic', transcriptId: 'trial', messageId: 'm1', model: 'claude-opus-5-5', observedAt: 100,
    attribution: { taskId: task, runId: run, attemptId: revision.attempt, sessionId: 'earlier', workflowVersion: 'v1', installation },
    usage: { input_tokens: 100, output_tokens: 40 },
  })] };
  try { assert.equal(usage.ingest(batch).insertedUsage, 1); } finally { usage.close(); }
  return { revision, digest, batch, token: edited.token as string };
}


export function stageCombined(hub: string, enrollment: string) {
  let expected!: ReturnType<typeof populate>;
  const staged = prepare(hub, enrollment, start => { expected = populate(hub, start); });
  return { staged, expected };
}

type Saved = ReturnType<typeof restore>;
export function freezePrimary(root: string, hub: string, saved: Saved) {
  const db = new DatabaseSync(join(root, 'authority.sqlite'));
  const owner = generateKeyPairSync('ed25519');
  const assessment = { outcome: 'unused', review: 'no-start' } as const;
  const report = { ...assessment, proof: sign(null, assessmentBytes(saved, assessment), owner.privateKey) };
  try {
    const fence = new RecoveryFence(db);
    fence.seal(hub, saved, owner.publicKey);
    assert.throws(() => fence.reconcile(hub, 1, saved, owner.publicKey, report), /Frozen/);
  } finally { db.close(); }
  // Keep a stale image only to simulate the primary coming back later.
  mkdirSync(join(root, 'stale'), { mode: 0o700 });
  for (const file of ['hub.sqlite', 'witness.sqlite'])
    copyFileSync(join(hub, file), join(root, 'stale', file));
  return { owner, report };
}

export function checkReplacement(root: string, hub: string, replacement: string, restored: Saved,
  expected: ReturnType<typeof populate>, { owner, report }: ReturnType<typeof freezePrimary>) {
  assert.equal(expected.revision.run, restored.operation);
  const invoke = openContinuation(join(replacement, 'planning.sqlite'));
  const full = invoke({ action: 'full', task: expected.revision.task, token: expected.token });
  assert.match(String(full.text), /Checkpoint demo/);
  assert.ok(String(full.text).includes(decision));
  const store = evidence(replacement);
  try { assert.deepEqual(store.read('reviewer', 'upload', expected.revision, expected.digest), review); }
  finally { store.close(); }
  const meter = HubMeterStore.open(join(replacement, 'usage.sqlite'));
  try {
    assert.equal(meter.report('task').observed.totalTokens, 140);
  } finally { meter.close(); }
  cpSync(join(root, 'stale'), hub, { recursive: true });
  const reopened = new DatabaseSync(join(root, 'authority.sqlite'));
  try {
    const fence = new RecoveryFence(reopened);
    assert.throws(() => fence.reconcile(replacement, 2, restored, owner.publicKey), /Fenced/);
    assert.throws(() => fence.activate(hub, replacement, { ...restored, receipt: 'wrong' }), /Stale/);
    fence.activate(hub, replacement, restored);
    assert.throws(() => fence.activate(hub, join(root, 'fork'), restored), /Stale/);
    assert.throws(() => fence.reconcile(hub, 1, restored, owner.publicKey, report), /Fenced/);
    assert.throws(() => fence.reconcile(hub, 2, restored, owner.publicKey, report), /Fenced/);
    assert.equal(fence.reconcile(replacement, 2, restored, owner.publicKey).state, 'queued');
    const other = generateKeyPairSync('ed25519');
    assert.throws(() => fence.reconcile(replacement, 2, restored, other.publicKey, report), /Fenced/);
    const activeMeter = HubMeterStore.open(join(replacement, 'usage.sqlite'));
    try {
      assert.equal(activeMeter.ingest(expected.batch).deduplicatedUsage, 1);
      assert.equal(activeMeter.report('task').observed.totalTokens, 140);
    } finally { activeMeter.close(); }
    const settle = () => fence.reconcile(replacement, 2, restored, owner.publicKey, report);
    assert.equal(settle().state, 'unused');
    assert.equal(settle().state, 'unused');
  } finally { reopened.close(); }
}

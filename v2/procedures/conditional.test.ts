import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { npmTick } from '../follow/npm-tick.js';
import { PlanningStore } from '../core/planning.js';
import { validateStep, type StepRule } from '../core/step.js';
import { instantiate, snapshot } from './tree.js';
import { repeat } from './repeat.js';
import type { Blueprint, Run, Preview, StepRequest } from './types.js';
import type { Followed } from '../follow/store.js';

function fixture(t: TestContext, step: StepRule, children?: Blueprint[], file?: string) {
  const store = file ? PlanningStore.create(file) : PlanningStore.memory();
  t.after(() => store.close());
  const spaceId = 'home',
    operator = 'operator';
  store.apply({ action: 'create-space', operation: 'home', spaceId, title: 'Home' });
  const taskId = instantiate(
    store,
    spaceId,
    {
      key: 'plan',
      title: 'Maintenance',
      containerOnly: true,
      children: children ?? [
        { key: 'optional', title: 'Check worktrees', step },
        { key: 'last', title: 'Summarise', dependsOn: ['optional'] },
      ],
    },
    'source',
  );
  const call = (r: unknown, actor: 'agent' | 'operator' = 'agent') =>
    repeat(store, operator, spaceId, r, actor, () => evidence);
  let evidence: Followed[] = [];
  const commit = (r: object, actor: 'agent' | 'operator' = 'agent') => {
    const { digest } = call(r, actor) as Preview;
    return call({ ...r, confirm: digest }, actor);
  };
  const { definition } = commit({ action: 'save', taskId }) as Preview;
  function start() {
    const { run } = commit({ action: 'start', id: definition.id, inputs: {} }) as { run: Run };
    return snapshot(store, spaceId, run.taskId);
  }
  const root = start();
  const [first, last] = root.children!;
  const entry = (id = first.key) =>
    store.planningSnapshot(spaceId, () => evidence)!.entries.find((e) => e.item.id === id)!;
  function verify(itemId: string) {
    return store.report(
      { itemId, spaceId, stage: 'Verified', note: 'Done', agent: 'Test', revision: 0 },
      () => evidence,
    );
  }
  const decide = (
    decision: StepRequest['decision'],
    reason = 'Current evidence',
    id = first.key,
  ): StepRequest => ({
    action: 'decide',
    taskId: id,
    revision: entry(id).stepState!.revision,
    decision,
    reason,
  });
  return {
    store,
    entry,
    call,
    commit,
    start,
    root,
    first,
    last,
    verify,
    decide,
    observe: (r: Followed[]) => {
      evidence = r;
    },
  };
}

test('conditions are data with closed fields and named signals only', () => {
  for (const bad of [
    {},
    { decider: 'operator' },
    { when: 'Test' },
    { when: 'A', decider: 'ledger' },
    { signal: 'pr-merged', decider: 'operator', when: 'true' },
    { approvalRequired: false },
    { approvalRequired: true, approved: true },
    { when: 'x'.repeat(241), decider: 'agent' },
    { decider: 'ledger', signal: 'shell' },
  ])
    assert.throws(() => validateStep(bad));
  assert.deepEqual(validateStep({ decider: 'ledger', signal: 'pr-merged' }), {
    when: 'PR merged',
    decider: 'ledger',
    signal: 'pr-merged',
  });
});
test('agent judgement cannot grant approval, declining waits, an explicit skip releases the join', (t) => {
  const f = fixture(t, { decider: 'agent', when: 'Worktrees exist', approvalRequired: true });
  const { call, entry, commit, verify, first, last, root, decide } = f;
  assert.equal(entry().stepState?.status, 'pending');
  for (const id of [first.key, last.key, root.key])
    assert.throws(() => verify(id), /decision|prerequisites|children/i);
  assert.throws(() => call({ ...decide('apply'), actor: 'operator' }));
  assert.throws(() => call(decide('skip', '  ')));
  const apply = decide('apply');
  const p = call(apply) as Preview;
  const answer = { ...apply, confirm: p.digest };
  assert.equal(entry().stepState!.revision, 0);
  const firstReceipt = call(answer);
  assert.deepEqual(call(answer), firstReceipt);
  assert.equal(entry().stepState?.status, 'waiting');
  assert.throws(() => call(decide('approve')), /Operator/);
  assert.throws(() => call(decide('skip')), /Operator/);
  commit(decide('decline'), 'operator');
  assert.equal(entry().stepState?.approval, 'declined');
  assert.equal(entry().completion?.stage, 'Waiting');
  assert.throws(() => verify(last.key), /prerequisites/);
  commit(decide('skip', 'Keep worktrees this time'), 'operator');
  assert.equal(entry().completion?.stage, 'Skipped');
  assert.equal(entry().stepState?.reason, 'Keep worktrees this time');
  assert.equal(entry().updates?.length ?? 0, 0);
  assert.throws(() => verify(first.key), /skipped/);
  verify(last.key);
  assert.equal(entry(root.key).completion?.stage, 'Verified');
  assert.equal(entry(root.key).childrenProgress?.verified, 1);
  assert.equal(entry(root.key).childrenProgress?.skipped, 1);
  const another = f.start();
  assert.equal(entry(another.children![0].key).stepState?.status, 'pending');
});
test('operator choice and approval require distinct, scoped previews and reject a modified task', (t) => {
  const { store, first, call, decide, commit, entry, verify } = fixture(t, {
    when: 'Candidates exist',
    decider: 'operator',
    approvalRequired: true,
  });
  assert.throws(() => call(decide('apply')), /Operator/);
  assert.throws(() => call(decide('approve'), 'operator'), /unavailable/);
  commit(decide('apply'), 'operator');
  const request = decide('approve');
  const preview = call(request, 'operator') as Preview;
  assert.throws(() => call({ ...request, confirm: preview.digest }), /Operator/);
  assert.throws(() => repeat(store, 'another', 'home', request, 'operator'), /Unknown/);
  store.apply({
    action: 'rename',
    title: 'Changed targets',
    id: first.key,
    operation: 'edit',
    revision: entry().item.revision,
  });
  assert.throws(() => call({ ...request, confirm: preview.digest }, 'operator'));
  assert.equal(entry().stepState?.status, 'pending');
  commit(decide('apply'), 'operator');
  commit(decide('approve'), 'operator');
  assert.equal(entry().stepState?.status, 'ready');
  verify(first.key);
  assert.equal(entry().completion?.stage, 'Verified');
  assert.throws(
    () =>
      store.apply({
        action: 'set-step',
        id: first.key,
        operation: 'remove',
        revision: entry().item.revision,
        step: null,
      }),
    /source/,
  );
});
test('skipping a conditional group closes its branch without bypassing upstream work', (t) => {
  const f = fixture(t, {}, [
    { key: 'start', title: 'Measure' },
    {
      key: 'branch',
      title: 'Optional',
      dependsOn: ['start'],
      step: { when: 'Candidates exist', decider: 'agent' },
      children: [{ key: 'inner', title: 'Optional child', step: { approvalRequired: true } }],
    },
  ]);
  const inner = f.last.children![0].key;
  const skip = f.decide('skip', 'No candidates', f.last.key);
  assert.throws(() => f.call(skip), /prerequisites/);
  assert.throws(() => f.verify(inner), /decision/);
  f.verify(f.first.key);
  f.commit(skip);
  assert.equal(f.entry(inner).completion?.stage, 'Skipped');
  assert.equal(f.entry(f.root.key).completion?.stage, 'Verified');
});
test('PR observations must be current, unambiguous and tied to the reviewed head', (t) => {
  const f = fixture(t, {
    when: 'Approval exists',
    decider: 'ledger',
    signal: 'pr-approved',
    approvalRequired: true,
  });
  const pr = { forge: 'github.com' as const, repo: 'org/project', repoId: '123', number: 42 };
  const link = {
    spaceId: 'home',
    taskId: f.first.key,
    revision: 0,
    kind: 'tracking' as const,
    action: 'link-pr' as const,
  };
  f.store.applyPrRequirement({ ...link, operation: 'pr', pr });
  assert.equal(f.entry().stepState?.status, 'pending');
  const head = 'a'.repeat(40);
  const record: Followed = {
    ...pr,
    active: true,
    standalone: true,
    tasks: [],
    gapAt: null,
    observation: {
      at: Date.now(),
      head,
      state: 'open',
      merged: false,
      draft: false,
      base: 'main',
      reviews: '',
      checks: '',
      comments: '',
      reviewEvidence: { head, base: 'main', decision: 'APPROVED', submittedAt: 1, approvedAt: 1 },
    },
  };
  f.observe([record]);
  assert.equal(f.entry().stepState?.status, 'waiting');
  f.commit(f.decide('approve'), 'operator');
  assert.equal(f.entry().stepState?.status, 'ready');
  record.observation!.head = 'b'.repeat(40);
  assert.equal(f.entry().stepState?.status, 'pending');
  record.observation!.reviewEvidence!.head = record.observation!.head;
  assert.equal(f.entry().stepState?.status, 'waiting');
  assert.equal(f.entry().stepState?.approval, undefined);
  record.observation!.at = 0;
  assert.equal(f.entry().stepState?.status, 'pending');
  record.observation!.at = Date.now();
  f.store.applyPrRequirement({ ...link, operation: 'pr2', pr: { ...pr, number: 43 } });
  assert.equal(f.entry().stepState?.status, 'pending');
});

test('a conclusive close releases downstream work once and survives expiry of the observation', (t) => {
  const f = fixture(t, { decider: 'ledger', signal: 'pr-merged' });
  const pr = { forge: 'github.com' as const, repo: 'org/project', repoId: '123', number: 42 };
  f.store.applyPrRequirement({
    spaceId: 'home',
    taskId: f.first.key,
    revision: 0,
    kind: 'tracking',
    action: 'link-pr',
    operation: 'pr',
    pr,
  });
  const record: Followed = {
    ...pr,
    active: true,
    standalone: true,
    tasks: [],
    gapAt: null,
    observation: {
      at: Date.now(),
      head: 'a'.repeat(40),
      state: 'open',
      merged: false,
      draft: false,
      base: 'main',
      reviews: '',
      checks: '',
      comments: '',
    },
  };
  f.observe([record]);
  assert.equal(f.entry().stepState?.status, 'pending');
  record.observation!.state = 'closed';
  assert.equal(f.entry().stepState?.revision, 0);
  f.store.settleCompletion('home', () => [record]);
  f.store.settleCompletion('home', () => [record]);
  f.observe([]);
  assert.equal(f.entry().stepState?.revision, 1);
  assert.equal(f.entry().completion?.stage, 'Skipped');
  assert.equal(f.store.attention('home').filter((a) => a.task === f.last.key).length, 1);
  f.verify(f.last.key);
});
test('a shared run task cannot lose its approval gate or expose the decision', (t) => {
  const f = fixture(t, { approvalRequired: true });
  f.store.apply({ action: 'create-space', operation: 'other', spaceId: 'other', title: 'Other' });
  f.store.apply({
    action: 'add-placement',
    operation: 'share',
    spaceId: 'other',
    itemId: f.first.key,
    revision: 0,
  });
  f.commit(f.decide('approve', 'Private operator reason'), 'operator');
  const shared = f.store.planningSnapshot('other')!.entries[0];
  assert.equal(shared.stepState?.status, 'waiting');
  assert.doesNotMatch(JSON.stringify(shared), /Private operator/);
});

test('an exact npm publication makes work applicable but never grants operator approval', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'conditional-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'planning.sqlite');
  const f = fixture(t, { decider: 'ledger', signal: 'npm-published', approvalRequired: true }, undefined, file);
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  f.store.applyNpmRequirement({
    taskId: f.first.key,
    spaceId: 'home',
    revision: 0,
    action: 'link-npm',
    name: 'pkg',
    version: '1.0.0',
    operation: 'release',
    kind: 'tracking',
  });
  assert.equal(f.entry().stepState?.status, 'pending');
  await npmTick(db, {
    fetch: async () => Response.json({ name: 'pkg', versions: { '1.0.0': { version: '1.0.0' } } }),
  });
  assert.equal(f.entry().stepState?.status, 'waiting');
  assert.throws(() => f.verify(f.first.key), /approval/);
  f.commit(f.decide('approve'), 'operator');
  assert.equal(f.entry().stepState?.status, 'ready');
  db.exec('UPDATE npm_cache SET checkedAt=0');
  assert.equal(f.entry().stepState?.status, 'pending');
});

test('target review binds the latest list to the original run, with no approval on agent confirmation', t => {
  const f = fixture(t, { decider: 'agent', when: 'Candidates exist', approvalRequired: true });
  const taskId = f.first.key;
  const request = (target: string) => ({
    action: 'request-approval', taskId, revision: f.entry().stepState!.revision,
    summary: 'Prune clean worktree', targets: [target],
  });
  assert.throws(() => f.call(request('A')), /not awaiting/);
  f.commit(f.decide('apply'));
  const a = request('A');
  const { digest } = f.call(a) as Preview;
  assert.equal(f.entry().stepState?.request, undefined);
  assert.throws(() => f.call({ ...a, targets: ['B'], confirm: digest }), /changed/);
  const saved = f.call({ ...a, confirm: digest });
  assert.deepEqual(f.call({ ...a, confirm: digest }), saved);
  const state = () => f.entry().stepState!;
  assert.equal(state().status, 'waiting');
  assert.deepEqual(state().request?.targets, ['A']);
  assert.throws(() => f.verify(taskId), /approval/);
  assert.throws(() => f.verify(f.last.key), /prerequisites/);
  assert.throws(() => f.call(f.decide('approve'), 'operator'), /request changed/);
  const approve = () => ({ ...f.decide('approve'), requestId: state().request!.id });
  assert.throws(() => f.call(approve()), /Operator/);
  const old = approve();
  const preview = f.call(old, 'operator') as Preview;
  f.commit(request('B'));
  assert.throws(() => f.call({ ...old, confirm: preview.digest }, 'operator'), /changed/);
  assert.throws(() => f.call({ ...approve(), requestId: old.requestId }, 'operator'), /request changed/);
  assert.throws(() => f.call({ ...a, confirm: digest }), /request changed/);
  const current = approve();
  const answer = { ...current, confirm: (f.call(current, 'operator') as Preview).digest };
  f.call(answer, 'operator');
  assert.equal(state().status, 'ready');
  assert.equal(state().approval, 'approved');
  assert.deepEqual(state().request?.targets, ['B']);
  assert.throws(() => f.call(request('B')), /already current/);
  f.commit(request('C'));
  assert.equal(state().approval, undefined);
  assert.equal(state().status, 'waiting');
  assert.throws(() => f.call(answer, 'operator'), /request changed/);
  assert.throws(() => f.verify(taskId), /approval/);
  f.commit({ ...f.decide('decline'), requestId: state().request!.id }, 'operator');
  assert.throws(() => f.call(request('D')), /not awaiting/);
  assert.equal(state().approval, 'declined');
  f.commit({ ...f.decide('skip'), requestId: state().request!.id }, 'operator');
  f.verify(f.last.key);
  assert.equal(f.entry(f.start().children![0].key).stepState?.request, undefined);
});

test('the operator inbox lists a decision or approval only while it is really pending', t => {
  const f = fixture(t, { decider: 'operator', when: 'Candidates exist', approvalRequired: true });
  const needs = () => f.store.inbox().steps.map(s => [s.task, s.needs, s.text]);
  assert.deepEqual(needs(), [[f.first.key, 'Decision', 'Candidates exist']]);
  f.commit(f.decide('apply'), 'operator');
  f.commit({ action: 'request-approval', taskId: f.first.key, revision: f.entry().stepState!.revision,
    summary: 'Prune clean worktree', targets: ['A'] });
  assert.deepEqual(needs(), [[f.first.key, 'Approval', 'Prune clean worktree']]);
  assert.ok(f.store.inbox().steps[0].at);
  f.commit({ ...f.decide('approve'), requestId: f.entry().stepState!.request!.id }, 'operator');
  assert.deepEqual(needs(), []);
});

test('an operator step behind unfinished work is not in the inbox yet', t => {
  const f = fixture(t, {}, [
    { key: 'optional', title: 'Check worktrees' },
    { key: 'last', title: 'Summarise', dependsOn: ['optional'], step: { decider: 'operator', when: 'Candidates exist' } },
  ]);
  assert.deepEqual(f.store.inbox().steps, []);
  f.verify(f.first.key);
  assert.deepEqual(f.store.inbox().steps.map(s => s.task), [f.last.key]);
});

test('requests reject forged identity, ambiguous targets, excessive payloads and shared-space disclosure', t => {
  const f = fixture(t, { approvalRequired: true });
  const taskId = f.first.key;
  const ask = { action: 'request-approval', taskId, revision: 0, summary: 'Prune worktrees', targets: ['private-path'] };
  for (const patch of [
    { machine: 'Other' }, { actor: 'operator' }, { decision: 'approve' }, { summary: '' },
    { targets: [] }, { targets: ['a','a'] }, { targets: ['a\nb'] }, { targets: ['a\u202eb'] },
    { targets: [' trailing'] }, { targets: ['x'.repeat(241)] },
    { targets: Array.from({length:51},(_,i) => String(i)) },
    { targets: Array.from({length:50},(_,i) => '界'.repeat(200) + i) },
  ]) assert.throws(() => f.call({ ...ask, ...patch }));
  assert.throws(() => f.call(ask,'operator'));
  f.commit(ask);
  f.store.apply({ action: 'create-space', operation: 'other', spaceId: 'other', title: 'Other' });
  f.store.apply({ action: 'add-placement', operation: 'share', spaceId: 'other', itemId: taskId, revision: 0 });
  assert.doesNotMatch(JSON.stringify(f.store.planningSnapshot('other')), /private-path/);
  assert.throws(() => repeat(f.store,'another','home',ask), /Unknown workflow task/);
  f.commit({ ...f.decide('approve'), requestId: f.entry().stepState!.request!.id }, 'operator');
  f.verify(taskId);
  assert.throws(() => f.call({ ...ask, revision: 2, targets: ['changed'] }), /finished/);
});

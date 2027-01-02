import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { evaluateMerge, mergeFreshnessMs, prSnapshot, resolvePr } from './merge.js';
import { FollowStore, type Observation } from './store.js';

const ref = { repoId: 'R_1', number: 42, repo: 'test/app' };
const expected = { ...ref, base: 'main' };
const observation: Observation = { at: 10, head: 'a'.repeat(40), state: 'open', draft: true,
  title: 'Add support', base: 'main', merged: false, reviews: 'hash', reviewStates: ['APPROVED'],
  checks: 'SUCCESS', comments: 'digest' };

test('a merge wait survives restart, close, duplicate delivery, reopen and reconnect', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-merge-'));
  const file = join(dir, 'follow.sqlite');
  let db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  let store = new FollowStore(db);
  const evaluate = () => evaluateMerge(store.get(ref), expected, 30);
  assert.equal(evaluate().outcome, 'unknown');
  store.follow(ref, 'task');
  store.observe(ref, observation);
  assert.equal(evaluate().state, 'draft');
  assert.equal(evaluate().reviews, '1 review');
  assert.equal(evaluate().outcome, 'waiting');
  assert.deepEqual(resolvePr(store, 'test/app#42', 30), expected);
  const close = { ...observation, at: 11, state: 'closed' as const };
  store.observe(ref, close);
  const cursor = store.changes().cursor;
  db.close();
  db = new DatabaseSync(file);
  store = new FollowStore(db, false);
  store.observe(ref, close);
  assert.equal(store.changes(cursor).events.length, 0);
  assert.equal(evaluate().outcome, 'blocked');
  assert.match(evaluate().reason, /closed without merging/);
  assert.equal(evaluateMerge(store.get(ref), { ...expected, base: 'dev' }, 30).outcome, 'unknown');
  store.observe(ref, { ...observation, at: 12, draft: false });
  assert.equal(evaluate().state, 'open');
  assert.equal(evaluate().outcome, 'waiting');
  store.gap(ref, 13);
  store.observe(ref, close);
  assert.equal(evaluate().outcome, 'unknown');
  assert.throws(() => resolvePr(store, 'test/app#42', 30), /refresh/);
  const merge = { ...observation, at: 14, state: 'merged' as const, merged: true, draft: false };
  store.observe(ref, merge);
  store.observe(ref, merge);
  assert.equal(evaluate().outcome, 'satisfied');
  assert.deepEqual(store.changes(cursor).events.map(e => e.kind), ['observe', 'gap', 'reconnect']);
  for (const patch of [{ repoId: 'R_2' }, { number: 2 }, { base: 'dev' }]) {
    assert.equal(evaluateMerge(store.get(ref), { ...expected, ...patch }, 30).outcome, 'unknown');
  }
  store.gap(ref, 15);
  assert.equal(evaluate().outcome, 'unknown');
});

// GitHub keeps the draft flag when the commits of a draft land through another pull request.
test('a draft that was merged counts as merged, also later on', () => {
  const record = { ...ref, observation: { ...observation, state: 'merged' as const, merged: true }, tasks: [], standalone: true, active: true, gapAt: null };
  for (const now of [30, observation.at + mergeFreshnessMs + 1]) {
    const { state, outcome } = evaluateMerge(record, expected, now);
    assert.deepEqual([state, outcome], ['merged', 'satisfied']);
  }
});

test('a stale, legacy, future, inactive or ambiguous record cannot establish a link', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = new FollowStore(db);
  const url = 'https://github.com/test/app/pull/42';
  store.follow(ref);
  store.observe(ref, { ...observation, base: undefined, merged: undefined });
  assert.throws(() => resolvePr(store, url, 10), /refresh/);
  store.observe(ref, { ...observation, at: 11, draft: false, state: 'merged', merged: true });
  for (const now of [10, 12 + mergeFreshnessMs, NaN]) {
    assert.throws(() => resolvePr(store, url, now), /refresh/);
    assert.equal(evaluateMerge(store.get(ref), expected, now).outcome, now > 11 ? 'satisfied' : 'unknown');
  }
  assert.deepEqual(resolvePr(store, url, 11 + mergeFreshnessMs), expected);
  store.follow({ ...ref, repoId: 'R_2' });
  assert.throws(() => resolvePr(store, url, 11), /Ambiguous/);
  store.unfollow(ref);
  assert.equal(prSnapshot(store.get(ref), 11).fresh, false);
  assert.throws(() => resolvePr(store, url, 11), /refresh/);
});

test('retargeting changes the evidence without changing the original destination', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = new FollowStore(db);
  store.follow(ref);
  store.observe(ref, observation);
  const pin = resolvePr(store, 'test/app#42', 10);
  store.observe(ref, { ...observation, base: 'dev', at: 11 });
  assert.deepEqual(store.changes().events.at(-1)?.record.changes, ['base']);
  assert.throws(() => store.observe(ref, { ...observation, at: 11 }), /Conflicting/);
  store.observe(ref, { ...observation, base: 'dev', state: 'merged', merged: true, draft: false, at: 12 });
  assert.equal(evaluateMerge(store.get(ref), pin, 12).outcome, 'unknown');
});

test('a check returning a renamed repository updates lookup without moving the pin', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = new FollowStore(db);
  store.follow(ref);
  store.observe(ref, observation);
  store.observe({ ...ref, repo: 'test/new' }, { ...observation, at: 12 });
  store.observe(ref, { ...observation, at: 11 });
  assert.throws(() => resolvePr(store, 'test/app#42', 12), /refresh/);
  assert.deepEqual(resolvePr(store, 'test/new#42', 12), { ...expected, repo: 'test/new' });
  assert.equal(evaluateMerge(store.get(ref), expected, 12).outcome, 'waiting');
});

test('the immediate wait follows the current PR revision while the requirement stays merge', () => {
  const open = { ...observation, draft:false };
  const reason = (o: Observation) => {
    const result = evaluateMerge({ ...ref, observation:o, tasks:[], standalone:true, active:true, gapAt:null }, expected, 30);
    assert.equal(result.outcome, 'waiting');
    return result.reason;
  };
  const review = { head:open.head, base:'main', decision:null, submittedAt:7, approvedAt:null };
  assert.equal(reason(observation), 'Waiting to be marked ready for review');
  assert.equal(reason({ ...open, reviewStates:[] }), 'Waiting for review');
  assert.equal(reason({ ...open, reviewEvidence:{ ...review, submittedAt:null } }), 'Waiting for review');
  assert.equal(reason({ ...open, reviewEvidence:{ ...review, decision:'CHANGES_REQUESTED' } }), 'Changes requested by a reviewer');
  assert.equal(reason({ ...open, reviewEvidence:{ ...review, decision:'REVIEW_REQUIRED' } }), 'Waiting for approval');
  const approved = { ...open, reviewEvidence:{ ...review, decision:'APPROVED' as const, approvedAt:7 } };
  assert.equal(reason(approved), 'Waiting for merge into main');
  assert.equal(reason({ ...approved, head:'b'.repeat(40) }), 'Waiting for review');
  assert.equal(reason({ ...approved, draft:true }), 'Waiting to be marked ready for review');
});

test('a stacked PR waits on another branch and finishes only in the final one', () => {
  const at = (o: Partial<Observation>, now = 30, stacked = true) =>
    evaluateMerge({ ...ref, observation: { ...observation, draft: false, ...o }, tasks: [], standalone: true, active: true, gapAt: null },
      { ...expected, ...(stacked && { stacked: true as const }) }, now);
  assert.deepEqual([at({ base: 'parent' }).outcome, at({ base: 'parent' }).reason], ['waiting', 'Targets parent, must reach main']);
  assert.equal(at({ base: 'parent', draft: true }).outcome, 'waiting');
  // GitHub retargets the PR once its parent merges. The same requirement continues.
  assert.equal(at({}).reason, 'Waiting for merge into main');
  const merged = { state: 'merged' as const, merged: true };
  assert.equal(at(merged).outcome, 'satisfied');
  assert.equal(at({ base: 'parent', state: 'closed' }).outcome, 'blocked');
  for (const now of [30, 12 + mergeFreshnessMs]) {
    const elsewhere = at({ ...merged, base: 'parent' }, now);
    assert.equal(elsewhere.outcome, 'blocked');
    assert.match(elsewhere.reason, /^Merged into parent, not main/);
  }
  assert.equal(at({ base: 'parent' }, 12 + mergeFreshnessMs).outcome, 'unknown');
  // Links without the flag keep the exact-base rule.
  for (const o of [{ base: 'parent' }, { ...merged, base: 'parent' }]) assert.equal(at(o, 30, false).outcome, 'unknown');
});

test('a closed PR labelled Merged asks for confirmation and never satisfies', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = new FollowStore(db);
  store.follow(ref);
  store.observe(ref, { ...observation, draft: false, state: 'closed', landed: true });
  const closed = evaluateMerge(store.get(ref), expected, 30);
  assert.equal(closed.outcome, 'blocked');
  assert.match(closed.reason, /labelled Merged. Confirm/);
  store.observe(ref, { ...observation, at: 11, draft: false, landed: true });
  assert.equal(store.get(ref)?.observation?.landed, undefined);
});

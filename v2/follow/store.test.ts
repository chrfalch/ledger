import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { FollowStore, type Observation } from './store.js';

const ref = { repoId: 'R_42', repo: 'Team/Repo', number: 8 };
const snap: Observation = { at: 10, state: 'open', head: 'a', checks: 'ok', reviews: 'r1', comments: 'c1' };

test('standalone and multiple task links survive restart, rename and selective unfollow', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-follow-'));
  const file = join(dir, 'test.sqlite');
  let db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  let s = new FollowStore(db);
  s.follow(ref);
  s.follow(ref, 'a');
  s.follow(ref, 'a');
  s.follow(ref, 'b');
  assert.equal(s.changes().cursor, 3);
  s.observe(ref, snap);
  db.close();
  db = new DatabaseSync(file);
  s = new FollowStore(db);
  const moved = s.follow({ ...ref, repo: 'team/renamed' });
  assert.deepEqual(moved.tasks, ['a', 'b']);
  assert.deepEqual(moved.observation, snap);
  assert.equal(s.list().length, 1);
  s.unfollow(ref, 'a');
  assert.equal(s.unfollow(ref, 'b').active, true);
  s.unfollow(ref);
  assert.equal(s.list().length, 0);
  assert.throws(() => s.observe(ref, snap), /Inactive/);
  assert.throws(() => s.gap(ref, 15), /Inactive/);
  s.follow(ref, 'b');
  assert.equal(s.unfollow(ref, 'b').active, false);
  assert.equal(s.get(ref)?.observation?.head, 'a');
});

test('observations separate close from merge, deduplicate retries and page a global cursor', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const s = new FollowStore(db);
  s.follow(ref);
  s.observe(ref, snap);
  s.observe(ref, { ...snap, at: 11 });
  assert.equal(s.get(ref)?.observation?.at, 11);
  assert.equal(s.changes().cursor, 2);
  s.observe(ref, { ...snap, head: 'b', at: 12 });
  s.observe(ref, { ...snap, head: 'b', state: 'closed', at: 13 });
  assert.equal(s.observe(ref, snap).observation?.state, 'closed');
  s.observe(ref, { ...snap, head: 'b', state: 'merged', at: 14 });
  assert.throws(() => s.observe(ref, { ...snap, at: 15 }), /merged/);
  s.follow({ ...ref, repoId: 'R_43' });
  assert.equal(s.list().length, 2);
  const page = s.changes(2, 2);
  assert.deepEqual(page.events.map(e => e.record.observation?.state), ['open', 'closed']);
  const rest = s.changes(page.cursor);
  assert.deepEqual(rest.events.map(e => e.kind), ['observe', 'follow']);
  assert.deepEqual(s.changes(rest.cursor), { events: [], cursor: rest.cursor });
  assert.deepEqual(s.changes(2, 2), page);
});

test('outage and reconnect remain visible even when nothing changed', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const s = new FollowStore(db);
  s.follow(ref);
  s.observe(ref, snap);
  s.gap(ref, 20);
  s.gap(ref, 30);
  assert.equal(s.observe(ref, { ...snap, at: 25 }).gapAt, 30);
  assert.equal(s.observe(ref, { ...snap, at: 31 }).gapAt, null);
  s.gap(ref, 20);
  s.observe(ref, { ...snap, at: 32, comments: 'c2' });
  s.observe(ref, { ...snap, at: 33, reviews: 'r2', comments: 'c2' });
  s.observe(ref, { ...snap, at: 34, reviews: 'r2', comments: 'c2', checks: 'failed' });
  assert.deepEqual(s.changes(2).events.map(e => e.kind), ['gap', 'reconnect', 'observe', 'observe', 'observe']);
});

test('invalid input and failed event commits leave the projection untouched', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const s = new FollowStore(db);
  assert.throws(() => s.follow({ ...ref, number: 0 }));
  assert.throws(() => s.follow({ ...ref, repo: '../a' }));
  assert.throws(() => s.changes(-1));
  assert.throws(() => s.changes(0, 0));
  s.follow(ref);
  s.observe(ref, snap);
  assert.throws(() => s.observe(ref, { ...snap, comments: 'raw body' }));
  assert.throws(() => s.observe(ref, { ...snap, head: 'different' }), /Conflicting/);
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON github_changes BEGIN SELECT RAISE(ABORT,'disk full'); END;");
  assert.throws(() => s.unfollow(ref), /disk full/);
  assert.deepEqual(s.list()[0].observation, snap);
  assert.equal(s.changes().cursor, 2);
});

test('the last read that showed a pull request open stays when it ends', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const s = new FollowStore(db);
  s.follow(ref);
  for (const at of [10, 20]) s.observe(ref, { ...snap, at });
  for (const at of [30, 40]) s.observe(ref, { ...snap, at, state: 'closed' });
  assert.equal(s.get(ref)!.openAt, 20);
  s.follow({ ...ref, number: 9 });
  s.observe({ ...ref, number: 9 }, { ...snap, state: 'merged' });
  assert.equal(s.get({ ...ref, number: 9 })!.openAt, undefined);
});

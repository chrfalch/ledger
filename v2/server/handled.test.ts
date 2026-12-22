import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { recent } from '../follow/recent.js';
import { FollowStore, type Observation } from '../follow/store.js';
import { stableScope } from '../rounds/journal.js';
import { inventory } from '../rounds/inventory.js';
import { changes, clearChanges } from './changes.js';
import { catchup } from './catchup.js';
import { openFixture } from './fixture.js';

const task = 'shared-layout';
const ref = { repo: 'team/project', repoId: '7', number: 9 };
const A = 'a'.repeat(40), B = 'b'.repeat(40);
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'handled-'));
  const store = openFixture(dir);
  const sources = { store, inboxFile: join(dir, 'pr'), workFile: join(dir, 'work'), handledFile: join(dir, 'handled') };
  const db = new DatabaseSync(sources.inboxFile);
  t.after(() => { db.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const follow = new FollowStore(db);
  let seq = 0;
  const observe = (fields: Partial<Observation> = {}, target = ref) => {
    now += 1000;
    const old = follow.get(target)?.observation;
    follow.observe(target, { head: A, state: 'open', checks: 'SUCCESS', reviews: 'r', comments: 'c',
      ...(old && { head: old.head, state: old.state, comments: old.comments }), at: now, ...fields });
  };
  const report = (stage: 'Verified' | 'Abandoned' | 'Working', hideRevisions?: number[]) => {
    now += 1000;
    const revision = store.view('canvas')!.entries.find(e => e.item.id === task)!.updates?.[0]?.revision ?? 0;
    return store.report({ itemId: task, spaceId: 'canvas', revision, agent: 'Agent', stage, note: 'Done',
      ...(hideRevisions && { hideRevisions }) });
  };
  const decide = (kind: string, head: string, { space = 'canvas', outcome = undefined as string | undefined } = {}) => {
    now += 1000;
    const roundId = 'round-' + ++seq;
    const item = { kind: 'pr' as const, number: ref.number, head };
    store.writeBatch(() => {
      const log = store.roundLog();
      store.roundCheckpoint('sample', '{}');
      log.open(stableScope('operator', space, ref.repoId), { roundId, repoId: ref.repoId, since: 0, until: now,
        plan: { definitionId: null, version: 0 }, queue: [item] }, now);
      log.append(roundId, now, kind, item, outcome);
      log.append(roundId, now, 'finish');
    });
  };
  const unread = (space = 'canvas') => changes(sources, task, space)!.details.map(d => d.changes?.join() ?? 'first');
  return { sources, follow, db, observe, report, decide, unread };
}

test('a terminal report clears earlier observations and leaves later ones unread', t => {
  for (const stage of ['Verified', 'Abandoned'] as const) {
    const f = setup(t);
    f.follow.follow(ref, task);
    f.observe();
    f.observe({ comments: 'c2' });
    f.report('Working');
    assert.deepEqual(f.unread(), ['first', 'comments']);
    f.report(stage);
    assert.deepEqual(f.unread(), []);
    assert.deepEqual(changes(f.sources)!.spaces, []);
    assert.equal(catchup(f.sources, 'canvas', {}, 'secret').items.length, 0);
    assert.deepEqual(inventory(f.sources, 'canvas', ref.repo, ref.repoId).unread, []);
    assert.deepEqual(recent(f.sources, 'canvas', task).map(e => [e.quiet, e.seen]), [[true, false], [true, false]]);
    f.observe({ comments: 'c3' });
    assert.deepEqual(f.unread(), ['comments']);
    f.report('Working');
    assert.deepEqual(f.unread(), ['comments']);
    t.mock.restoreAll();
  }
});

test('a corrected terminal report no longer clears anything', t => {
  const f = setup(t);
  f.follow.follow(ref, task);
  f.observe();
  const revision = f.report('Verified');
  assert.deepEqual(f.unread(), []);
  f.report('Working', [revision]);
  assert.deepEqual(f.unread(), ['first']);
});

test('an observed merge or close clears only earlier events of that PR', t => {
  for (const state of ['merged', 'closed'] as const) {
    const f = setup(t);
    const other = { ...ref, number: 10 };
    f.follow.follow(ref, task);
    f.follow.follow(other, task);
    f.observe();
    f.observe({}, other);
    f.observe({ comments: 'c2' });
    f.observe({ state });
    assert.deepEqual(f.unread(), ['first', 'state']);
    f.observe({ comments: 'c3' });
    assert.deepEqual(f.unread(), ['first', 'state', 'comments']);
    t.mock.restoreAll();
  }
});

test('a round decision clears events up to the decision at that head only', t => {
  for (const kind of ['workflow', 'skip', 'done']) {
    const f = setup(t);
    f.follow.follow(ref, task);
    f.observe();
    f.observe({ comments: 'c2' });
    f.decide(kind, A);
    assert.deepEqual(f.unread(), []);
    f.observe({ comments: 'c3' });
    f.observe({ head: B });
    assert.deepEqual(f.unread(), ['comments', 'head']);
    t.mock.restoreAll();
  }
});

test('a decision never clears a push it did not cover, another space, or an imported disposition', t => {
  const f = setup(t);
  f.follow.follow(ref, task);
  f.observe();
  f.observe({ head: B });
  f.decide('skip', B, { space: 'elsewhere' });
  f.decide('done', B, { outcome: 'legacy' });
  f.decide('offer', B);
  f.decide('skip', 'c'.repeat(40));
  assert.deepEqual(f.unread(), ['first', 'head']);
  f.decide('skip', A);
  assert.deepEqual(f.unread(), ['head']);
});

test('clearing a handled task writes no receipt for its quiet events', t => {
  const f = setup(t);
  f.follow.follow(ref, task);
  f.observe();
  f.decide('skip', A);
  f.observe({ comments: 'c2' });
  clearChanges(f.sources, changes(f.sources, task, 'canvas')!.spaces[0]);
  assert.deepEqual(f.unread(), []);
  assert.equal(f.db.prepare('SELECT count(*) n FROM github_reads').get()!.n, 1);
});

const failed = (...names: string[]) => ({ checks: 'FAILURE', failed: { count: names.length, jobs: names.map(name => ({ name })) } });
const pending = { checks: 'PENDING' };

test('a check rerun is news only when its settled result differs', t => {
  const cases: [string, Partial<Observation>[], string[]][] = [
    ['same failed jobs in any order', [failed('a', 'b'), pending, failed('b', 'a')], ['first']],
    ['same pass', [{}, pending, {}, pending, {}], ['first']],
    ['cancelled again', [{ checks: 'CANCELLED' }, pending, { checks: 'CANCELLED' }], ['first']],
    ['part of the failed jobs running again', [failed('a', 'b'), { ...failed('b'), ...pending }, failed('a', 'b')], ['first']],
    ['first result at a head', [pending, {}], ['first', 'checks']],
    ['pass, then failure', [{}, pending, failed('a')], ['first', 'checks']],
    ['recovery', [failed('a'), pending, {}], ['first', 'checks']],
    ['failure after an older one was fixed', [failed('a'), {}, pending, failed('a')], ['first', 'checks', 'checks']],
    ['another failed job', [failed('a'), pending, failed('b')], ['first', 'checks']],
    ['one more failed job', [failed('a'), pending, failed('a', 'b')], ['first', 'checks']],
    ['fewer failed jobs', [failed('a', 'b'), pending, failed('a')], ['first', 'checks']],
    ['new failure while running', [{}, { ...failed('a'), ...pending }, {}], ['first', 'checks', 'checks']],
    ['missing names', [{ checks: 'FAILURE' }, pending, { checks: 'FAILURE' }], ['first', 'checks']],
    ['names missing before', [{ checks: 'FAILURE' }, pending, failed('a')], ['first', 'checks']],
    ['incomplete names', [{ checks: 'FAILURE', failed: { count: 2, jobs: [{ name: 'a' }] } }, pending,
      { checks: 'FAILURE', failed: { count: 2, jobs: [{ name: 'a' }] } }], ['first', 'checks']],
    ['unnamed job', [failed('Unnamed job'), pending, failed('Unnamed job')], ['first', 'checks']],
    ['unknown between', [{}, { checks: 'unknown' }, {}], ['first', 'checks', 'checks']],
    ['new head', [failed('a'), { head: B, ...pending }, failed('a')], ['first', 'head,checks', 'checks']],
    ['back to an earlier head', [{}, { head: B }, { head: A, ...pending }, {}], ['first', 'head', 'head,checks', 'checks']],
    ['a comment with the rerun', [{}, { ...pending, comments: 'c2' }, { comments: 'c3' }], ['first', 'checks,comments', 'checks,comments']],
  ];
  for (const [name, steps, expected] of cases) {
    const f = setup(t);
    f.follow.follow(ref, task);
    for (const step of steps) f.observe(step);
    assert.deepEqual(f.unread(), expected, name);
    t.mock.restoreAll();
  }
});

test('every reader shares the rerun rule and it leaves no receipt', t => {
  const f = setup(t);
  f.follow.follow(ref, task);
  f.observe(failed('a'));
  const quiet = () => recent(f.sources, 'canvas', task).map(e => !!e.quiet);
  f.observe(pending);
  f.observe(failed('a'));
  assert.deepEqual(quiet(), [true, true, false]);
  assert.equal(catchup(f.sources, 'canvas', {}, 'secret').items[0].updates.length, 1);
  assert.equal(inventory(f.sources, 'canvas', ref.repo, ref.repoId).unread.length, 1);
  clearChanges(f.sources, changes(f.sources, task, 'canvas')!.spaces[0]);
  assert.equal(f.db.prepare('SELECT count(*) n FROM github_reads').get()!.n, 1);
});

test('reruns compare one repository only and never hide an end, a reopening or a gap', t => {
  const f = setup(t);
  const other = { repo: 'other/project', repoId: '8', number: ref.number };
  f.follow.follow(ref, task);
  f.follow.follow(other, task);
  f.observe();
  f.observe(failed('a'), other);
  f.observe(pending);
  f.observe(failed('a'));
  assert.deepEqual(f.unread(), ['first', 'first', 'checks']);
  t.mock.restoreAll();

  const g = setup(t);
  g.follow.follow(ref, task);
  g.observe(failed('a'));
  g.observe({ ...pending, state: 'closed' });
  g.observe({ ...failed('a'), state: 'open' });
  assert.deepEqual(g.unread(), ['state,checks', 'state,checks']);
  g.follow.gap(ref, Date.now() + 1);
  g.observe({ ...pending, at: Date.now() + 2000 });
  assert.equal(g.unread().length, 4, 'the gap and the reconnect stay unread');
});

test('required checks that fail or all pass during a rerun stay unread', t => {
  const f = setup(t);
  const required = (...results: ('passed' | 'pending' | 'failed')[]) => ({
    checksEvidence: { repoId: ref.repoId, number: ref.number, base: 'main', head: A, at: 1, required: results } });
  f.follow.follow(ref, task);
  f.observe(required('passed'));
  f.observe({ ...pending, ...required('pending') });
  f.observe(required('passed'));
  assert.deepEqual(f.unread(), ['first']);
  f.observe({ ...pending, ...required('failed') });
  f.observe(required('passed'));
  assert.deepEqual(f.unread(), ['first', 'checks', 'checks']);
  f.observe({ checks: 'SUCCESS', ...required('failed') });
  assert.deepEqual(f.unread(), ['first', 'checks', 'checks', 'checks']);
});

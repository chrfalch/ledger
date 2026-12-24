import { strict as assert } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pullDetail } from './detail.js';
import { newFeedback, readChecks, readFeedback, type Feedback } from './evidence.js';
import { prSnapshot } from './merge.js';
import { FollowStore, type Observation } from './store.js';

const rollup = (state: string, runs: Record<string, number>, nodes: unknown[] = [], statuses: Record<string, number> = {}) => {
  const list = (counts: Record<string, number>) => Object.entries(counts).map(([state, count]) => ({ state, count }));
  return { state, contexts: { checkRunCountsByState: list(runs), statusContextCountsByState: list(statuses), nodes } };
};

test('a run with only cancelled jobs is cancelled, not failed', () => {
  assert.deepEqual(readChecks(rollup('FAILURE', { CANCELLED: 5, SKIPPED: 8, SUCCESS: 10, FAILURE: 0 })), { checks: 'CANCELLED', passed: 10 });
  assert.deepEqual(readChecks(rollup('FAILURE', { CANCELLED: 1, IN_PROGRESS: 2 })), { checks: 'PENDING', passed: 0 });
  // Without complete, known counts keep what GitHub said.
  assert.deepEqual(readChecks(rollup('FAILURE', { CANCELLED: 1, NEW_STATE: 1 })), { checks: 'FAILURE', passed: 0 });
  assert.deepEqual(readChecks(rollup('FAILURE', { CANCELLED: -1 })), { checks: 'FAILURE' });
  assert.deepEqual(readChecks({ state: 'FAILURE' }), { checks: 'FAILURE' });
  assert.deepEqual(readChecks(rollup('SUCCESS', { SUCCESS: 2 })), { checks: 'SUCCESS', passed: 2 });
});

test('only a complete count says how many checks passed, and one more is not news', () => {
  assert.equal(readChecks(rollup('FAILURE', { SUCCESS: 4, SKIPPED: 3, NEUTRAL: 2, FAILURE: 1 }, [], { SUCCESS: 2 })).passed, 6);
  assert.equal(readChecks({ state: 'SUCCESS', contexts: { checkRunCountsByState: [{ state: 'SUCCESS', count: 4 }] } }).passed, undefined);
  for (const count of [-1, 1.5, '4', null]) assert.equal(readChecks({ state: 'SUCCESS',
    contexts: { checkRunCountsByState: [{ state: 'SUCCESS', count }], statusContextCountsByState: [] } }).passed, undefined);
  const store = new FollowStore(new DatabaseSync(':memory:'));
  const key = { repoId: 'team', number: 2 };
  store.follow({ ...key, repo: 'team/project' });
  const seen: Observation = { at, head: 'a'.repeat(40), state: 'open', checks: 'PENDING', reviews: 'r', comments: 'c', draft: false, merged: false, base: 'main' };
  store.observe(key, seen);
  assert.equal('passed' in prSnapshot(store.get(key), at + 1), false);
  const before = store.cursor();
  store.observe(key, { ...seen, at: at + 1000, passed: 0 });
  store.observe(key, { ...seen, at: at + 2000, passed: 7 });
  assert.equal(store.cursor(), before);
  assert.equal(prSnapshot(store.get(key), at + 3000).passed, 7);
  assert.equal(prSnapshot(store.get(key), at + 3_600_000).passed, undefined);
  for (const passed of [-1, 1.5, '7', null]) assert.throws(() => store.observe(key, { ...seen, at: at + 4000, passed } as Observation), /Invalid PR metadata/);
  // A reader or an older version that does not carry it on just drops it.
  store.observe(key, { ...seen, at: at + 5000 });
  assert.equal(prSnapshot(store.get(key), at + 5001).passed, undefined);
});

test('failing jobs are named with safe links, and one failure outweighs cancelled jobs', () => {
  const run = (name: string, conclusion: string | null, detailsUrl: unknown) => ({ __typename: 'CheckRun', name, conclusion, detailsUrl });
  const { checks, failed } = readChecks(rollup('FAILURE', { FAILURE: 1, TIMED_OUT: 1, CANCELLED: 3 }, [
    run('iOS\n\u202etests', 'FAILURE', 'https://github.com/team/project/actions/runs/1'), run('Lint', 'SUCCESS', 'https://x.test'),
    run('Slow', 'TIMED_OUT', 'javascript:alert(1)'), run('Stopped', 'CANCELLED', 'https://x.test'), run('Running', null, 'https://x.test'),
    { __typename: 'StatusContext', context: 'legacy', state: 'ERROR', targetUrl: 'https://ci.test/1' }], { ERROR: 1 }));
  assert.equal(checks, 'FAILURE');
  assert.deepEqual(failed, { count: 3, jobs: [{ name: 'iOS tests', url: 'https://github.com/team/project/actions/runs/1' },
    { name: 'Slow' }, { name: 'legacy', url: 'https://ci.test/1' }] });
  const many = Array.from({ length: 30 }, (_, i) => run('Job ' + i, 'FAILURE', null));
  const capped = readChecks(rollup('FAILURE', { FAILURE: 30 }, many)).failed!;
  assert.deepEqual([capped.count, capped.jobs.length], [30, 10]);
});

const at = Date.parse('2026-12-22T10:00:00Z');
const url = (n: number) => 'https://github.com/team/project/pull/1#issuecomment-' + n;
const item = (n: number, seconds: number, extra: Partial<Feedback> = {}): Feedback =>
  ({ kind: 'comment', at: at + seconds * 1000, author: 'human', bot: false, url: url(n), ...extra });

test('bots, people and own items are told apart without any text', () => {
  const node = (login: string | null, __typename = 'User', extra = {}) =>
    ({ updatedAt: '2026-12-22T10:00:00Z', url: url(1), body: 'secret', author: login && { login, __typename }, ...extra });
  const read = readFeedback('comment', [node('github-actions', 'Bot'), node('expo-bot'), node('abbot'), node(null), node('me')],
    value => (value as { author?: { login: string } }).author?.login === 'me');
  assert.deepEqual(read.map(f => [f.author, f.bot, !!f.own]),
    [['github-actions', true, false], ['expo-bot', true, false], ['abbot', false, false], [null, false, false], ['me', false, true]]);
  assert.doesNotMatch(JSON.stringify(read), /secret|body/);
  assert.deepEqual(readFeedback('review', [node('human', 'User', { state: 'PENDING' })], () => false), []);
});

test('only new or edited items are new', () => {
  const old = { comments: [item(2, 20), item(3, 30)] };
  assert.deepEqual(newFeedback(old, { comments: [item(3, 30), item(4, 40)] }, 0).map(f => f.url), [url(4)]);
  assert.deepEqual(newFeedback(old, { comments: [item(2, 50), item(3, 30)] }, 0).map(f => f.url), [url(2)]);
  // Deleting the newest comment moves an older one into the window.
  assert.deepEqual(newFeedback(old, { comments: [item(1, 10), item(2, 20)] }, 0), []);
  // Before an upgrade there is no list, so compare with the previous read.
  assert.deepEqual(newFeedback(undefined, { comments: [item(1, -60), item(2, 5)] }, at).map(f => f.url), [url(2)]);
});

test('changes name the author and jobs, evidence is current and an upgrade stays quiet', () => {
  const db = new DatabaseSync(':memory:');
  const store = new FollowStore(db);
  const key = { repoId: 'team', number: 1 };
  store.follow({ ...key, repo: 'team/project' }, 'task');
  const seen: Observation = { at, head: 'a'.repeat(40), state: 'open', checks: 'FAILURE', reviews: 'r', comments: 'c',
    draft: false, merged: false, base: 'main' };
  const last = () => db.prepare('SELECT * FROM github_changes ORDER BY cursor DESC LIMIT 1').get()!;
  store.observe(key, seen);
  const before = store.cursor();
  store.observe(key, { ...seen, at: at + 1000, checks: 'CANCELLED', feedback: { comments: [], reviews: [] }, nextCheckAt: at + 600_000 });
  assert.equal(store.cursor(), before);
  const bot = item(9, 2, { author: 'expo-bot', bot: true });
  const review: Feedback = { ...item(8, 3), kind: 'review', state: 'CHANGES_REQUESTED' };
  store.observe(key, { ...seen, at: at + 5000, comments: 'c2', reviews: 'r2', failed: { count: 1, jobs: [{ name: 'iOS' }] },
    feedback: { comments: [bot], reviews: [review] }, nextCheckAt: at + 605_000 });
  const { detail } = pullDetail(last());
  assert.deepEqual(detail.feedback, [review, bot]);
  assert.deepEqual(detail.failed, { count: 1, jobs: [{ name: 'iOS' }] });
  assert.match(detail.text, /by human, expo-bot \(bot\)/);
  assert.equal(JSON.parse(String(last().body)).observation.feedback, undefined);
  const snapshot = prSnapshot(store.get(key), at + 6000);
  assert.deepEqual([snapshot.feedback, snapshot.nextCheckAt, snapshot.failed?.count], [[review, bot], at + 605_000, 1]);
  assert.equal(snapshot.feedbackIncomplete, undefined);
  // A batch that could not read the discussion must not look like silence.
  for (const partial of [{ feedback: { reviews: [] } }, { feedback: { comments: [], reviews: [] }, commentsDue: true as const }]) {
    const record = store.get(key)!;
    assert.equal(prSnapshot({ ...record, observation: { ...seen, ...partial } }, at + 1).feedbackIncomplete, true);
  }
  const stale = prSnapshot(store.get(key), at + 3_600_000);
  assert.deepEqual([stale.fresh, stale.feedback, stale.failed], [false, undefined, undefined]);
  for (const bad of [{ failed: { count: 0, jobs: [] } }, { feedback: { comments: [{ ...bot, url: 'http://x' }] } }, { nextCheckAt: -1 }])
    assert.throws(() => store.observe(key, { ...seen, at: at + 9000, ...bad } as Observation), /Invalid PR metadata/);
  db.close();
});

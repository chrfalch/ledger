import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { FollowStore } from '../follow/store.js';
import { finishRefresh, pendingRefreshes, queueRefresh } from '../follow/queue.js';
import { openFixture } from './fixture.js';
import { startFixtureServer } from './server.js';

const ref = { repoId: 'team', number: 9 };
const pr = { ...ref, repo: 'team/project' };
const task = 'shared-layout';
const headers = { 'X-Ledger-Fixture': '1', 'Content-Type': 'application/json' };

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'observer-route-'));
  const store = openFixture(dir);
  const inboxFile = join(dir, 'pr-inbox.sqlite');
  const db = new DatabaseSync(inboxFile);
  const follow = new FollowStore(db);
  const { server, url } = await startFixtureServer(store, dir, 0, undefined, undefined, undefined, undefined,
    undefined, undefined, inboxFile);
  t.after(async () => {
    await new Promise(done => server.close(done));
    db.close(); store.close(); rmSync(dir, { recursive: true, force: true });
  });
  const at = Date.now();
  const health = { at, nextAt: at + 60_000, requestsHour: 2, budgetHour: 30, status: 'healthy', mode: 'batch' };
  const write = (value: unknown) => writeFileSync(inboxFile + '.observer.json', JSON.stringify(value));
  const endpoint = (space = 'canvas', id = task) => url + '/api/spaces/' + space + '/items/' + id;
  const post = (base = endpoint(), body: unknown = ref, extra: Record<string,string> = headers) =>
    fetch(base + '/pr-refresh', { method: 'POST', headers: extra, body: JSON.stringify(body) });
  const observe = (at: number) => follow.observe(pr, { at, state: 'open', head: 'a'.repeat(40),
    checks: 'SUCCESS', draft: false, merged: false, base: 'main', reviews: 'private', comments: 'private' });
  follow.follow(pr);
  observe(at - 120_000);
  store.applyPrRequirement({ action: 'link-pr', operation: 'link', taskId: task, revision: 0,
    spaceId: 'canvas', pr: { ...pr, forge: 'github.com' }, kind: 'delivery', base: 'main' });
  return { db, follow, endpoint, url, post, write, health, store, observe };
}

test('one durable request per identity with cooldown and guarded acknowledgement', () => {
  const db = new DatabaseSync(':memory:');
  try {
    assert.deepEqual(pendingRefreshes(db), []);
    assert.equal(queueRefresh(db, ref, 100), true);
    assert.equal(queueRefresh(db, ref, 90_000), false);
    assert.deepEqual(pendingRefreshes(db), [{ ...ref, requestedAt: 100 }]);
    finishRefresh(db, ref, 100);
    assert.equal(queueRefresh(db, ref, 60_099), false);
    assert.equal(queueRefresh(db, ref, 60_100), true);
    finishRefresh(db, ref, 100);
    assert.deepEqual(pendingRefreshes(db), [{ ...ref, requestedAt: 60_100 }]);
  } finally { db.close(); }
});

test('refresh requires an active linked follow, valid task placement and browser guards', async t => {
  const { db, post, write, health, follow, store, endpoint, observe } = await setup(t);
  assert.equal((await post()).status, 503);
  write(health);
  assert.equal((await post(undefined, ref, {})).status, 403);
  assert.equal((await post(undefined, ref, { ...headers, Origin:'https://wrong.invalid' })).status, 403);
  assert.equal((await post(undefined, ref, { ...headers, 'X-Ledger-Signature':'unexpected' })).status, 403);
  assert.equal((await post(undefined, pr)).status, 400);
  assert.equal((await post(undefined, { ...ref, number: 0 })).status, 400);
  assert.equal((await post(endpoint('unknown'))).status, 404);
  assert.equal((await post(endpoint('canvas','keyboard'))).status, 404);
  assert.equal((await post(undefined, { ...ref, number: 10 })).status, 404);
  assert.deepEqual(pendingRefreshes(db), []);
  const cursor = follow.cursor();
  const answers = await Promise.all([post(), post(endpoint('release'))].map(async r => (await r).json()));
  assert.deepEqual(answers.map(a => a.queued).sort(), [false,true]);
  assert.equal(follow.cursor(), cursor);
  assert.equal(pendingRefreshes(db).length, 1);
  finishRefresh(db, ref, pendingRefreshes(db)[0].requestedAt);
  observe(Date.now());
  assert.deepEqual(await (await post()).json(), { queued:false });
  follow.unfollow(pr);
  assert.equal((await post()).status, 409);
  store.applyPrRequirement({ action:'unlink-pr', spaceId:'canvas', taskId:task, operation:'unlink', pr: { ...ref, forge:'github.com' }, revision:1 });
  assert.equal((await post()).status, 404);
});

test('diagnostics exposes only validated host counters and rejects stale refreshes', async t => {
  const { post, write, health, url } = await setup(t);
  const get = (space = 'canvas') => fetch(url + '/api/spaces/' + space + '/diagnostics');
  assert.equal((await get('unknown')).status, 404);
  assert.equal((await (await get()).json()).observer, null);
  write({ ...health, status:'unexpected' });
  assert.equal((await (await get()).json()).observer, null);
  write({ ...health, private:'never return' });
  assert.deepEqual((await (await get()).json()).observer, health);
  write({ ...health, at: Date.now() - 181_000 });
  assert.equal((await (await get()).json()).observer.status, 'stale');
  assert.equal((await post()).status, 503);
});

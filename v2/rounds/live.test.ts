import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openFixture } from '../server/fixture.js';
import { startFixtureServer } from '../server/server.js';
import { FollowStore } from '../follow/store.js';
import { hostDiscovery, previewService } from './live.js';
const { dispatch } = await import(new URL('../everywhere/client.mjs', import.meta.url).href);
const repo = 'example/app';
const cutoff = '2026-01-01T00:00:00Z';
const since = Date.parse(cutoff);
const path = '/api/spaces/canvas/on-call-round?repo=example%2Fapp&since=' + since;
const headers = { 'X-Ledger-Fixture': '1' };
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'round-'));
  const store = openFixture(dir);
  const inboxFile = join(dir, 'pr-inbox.sqlite');
  const db = new DatabaseSync(inboxFile);
  const follow = new FollowStore(db);
  store.apply({
    action: 'rename-space',
    operation: 'register',
    spaceId: 'canvas',
    title: 'Sample',
    revision: 1,
    repositories: [repo],
  });
  t.after(() => {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, db, inboxFile, follow };
}
test('Everywhere preview joins real fixture stores through HTTP, coalesces discovery and rereads the board', async (t) => {
  const { dir, store, inboxFile, db, follow } = setup(t);
  const node = {
    number: 1,
    title: 'Arrival',
    createdAt: cutoff,
    updatedAt: cutoff,
    author: { login: 'other', __typename: 'User' },
    authorAssociation: 'NONE',
    isDraft: false,
    headRefOid: 'a'.repeat(40),
  };
  const pageInfo = { hasNextPage: false };
  let calls = 0;
  const discover = hostDiscovery(inboxFile, async (args) => {
    calls++;
    assert.ok(args.some((x) => x.includes('query LedgerRound')));
    await new Promise((r) => setTimeout(r, 25));
    return (
      'HTTP/2 200 OK\r\n\r\n' +
      JSON.stringify({
        data: {
          ledgerCost: { cost: 1, remaining: 4000, resetAt: new Date().toISOString() },
          repository: {
            databaseId: 123,
            nameWithOwner: repo,
            prs: {
              pageInfo,
              nodes: [
                node,
                { ...node, number: 2, isDraft: true },
                { ...node, number: 3, authorAssociation: 'MEMBER' },
              ],
            },
            issues: { pageInfo, nodes: [{ ...node, number: 4 }] },
          },
        },
      })
    );
  });
  const { server, url } = await startFixtureServer(
    store,
    dir,
    0,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    inboxFile,
    undefined,
    undefined,
    undefined,
    discover,
  );
  try {
    assert.equal((await fetch(url + path)).status, 403);
    assert.equal(
      (await fetch(url + path, { headers: { ...headers, 'X-Ledger-Key': 'caller' } })).status,
      403,
    );
    assert.equal((await fetch(url + path.replace('canvas', 'release'), { headers })).status, 404);
    assert.equal((await fetch(url + path + '&since=1', { headers })).status, 400);
    assert.equal(calls, 0);
    const run = () =>
      dispatch(
        url,
        'release',
        ['--space', 'canvas', 'on-call-round', repo, '--since', cutoff],
        dir,
        'read-only',
        {},
      );
    const before = store.view('canvas');
    const dbChanges = () => db.prepare('PRAGMA data_version').get();
    const original = dbChanges();
    const results = await Promise.all([run(), run()]);
    assert.equal(calls, 1);
    assert.deepEqual(results.map((x) => x.requests).sort(), [0, 1]);
    assert.deepEqual(
      results[0].queue.map((x: any) => x.url),
      ['https://github.com/example/app/pull/1', 'https://github.com/example/app/issues/4'],
    );
    assert.equal(results[0].complete, true);
    assert.deepEqual(results[0].excluded, { draft: 1, internal: 1, unknownAuthor: 0 });
    assert.equal(results[0].queue[0].reconciliation, 'new');
    assert.deepEqual(store.view('canvas'), before);
    assert.deepEqual(follow.list(), []);
    assert.deepEqual(dbChanges(), original);
    follow.follow({ repo, repoId: '123', number: 1 }, 'keyboard');
    store.report({
      spaceId: 'canvas', itemId: 'keyboard', agent: 'Codex', revision: 0,
      stage: 'Blocked', note: 'Waiting for access',
    });
    const again = await run();
    assert.equal(again.changes.length, 1);
    assert.deepEqual(again.changes[0].attention, [store.attention('canvas')[0].id]);
    assert.match(again.changes[0].summaries[0], /^Blocked/);
    assert.equal(again.queue[0].reconciliation, 'existing');
    assert.deepEqual(again.queue[0].linked, ['keyboard']);
    assert.equal(again.cached, true);
    assert.equal(calls, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
test('incomplete discovery never labels a new addition, expired cache rechecks and loss of registration fences reads', async (t) => {
  const sources = setup(t);
  let now = since + 1000,
    calls = 0;
  const preview = previewService(
    sources,
    async () => {
      calls++;
      if (calls === 3)
        sources.store.apply({
          action: 'rename-space',
          operation: 'unregister',
          spaceId: 'canvas',
          revision: 2,
          title: 'Sample',
          repositories: [],
        });
      return {
        requests: 1,
        repoId: '123',
        gaps: ['prs:budget'],
        prs: [],
        issues: [
          {
            kind: 'issue',
            number: 12,
            at: since,
            title: 'A',
            event: 'a',
            author: 'someone',
            external: null,
            open: true,
          },
        ],
      };
    },
    () => now,
  );
  const query = path.split('?')[1];
  const result = await preview('canvas', query);
  assert.equal(result.complete, false);
  assert.equal(result.queue[0].reconciliation, 'unresolved');
  now += 60000;
  assert.equal((await preview('canvas', query)).cached, false);
  now += 60000;
  await assert.rejects(preview('canvas', query), /registration changed/);
  assert.equal(calls, 3);
});

test('a paused observer still reports coverage gaps with no external calls or false empty result', async (t) => {
  const sources = setup(t);
  const { withObserverState } = await import('../follow/observer-state.js');
  await withObserverState(sources.inboxFile, async (state, persist) => {
    state.budget.pause = Date.now() + 60000;
    persist();
  });
  let calls = 0;
  const preview = previewService(
    sources,
    hostDiscovery(sources.inboxFile, async () => {
      calls++;
      throw Error();
    }),
  );
  const result = await preview('canvas', path.split('?')[1]);
  assert.equal(calls, 0);
  assert.equal(result.complete, false);
  assert.ok(result.gaps.includes('prs:rate-limit'));
  assert.ok(result.gaps.includes('repository-identity'));
  assert.equal(result.requests, 0);
});

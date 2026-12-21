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
      spaceId: 'canvas',
      itemId: 'keyboard',
      agent: 'Codex',
      revision: 0,
      stage: 'Blocked',
      note: 'Waiting for access',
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

test('shared discovery freezes cutoff across calls, bypasses preview cache, and refreshes only requested subjects', async (t) => {
  const sources = setup(t);
  let now = since + 1000;
  const row = {
    kind: 'issue' as const,
    number: 10,
    open: true,
    title: 'New issue',
    at: now + 2000,
    event: 'created-' + since,
    arrivalAt: since,
    author: 'helper',
    external: true,
  };
  const calls: number[] = [];
  const preview = previewService(
    sources,
    async (_repo, _since, until, options) => {
      calls.push(until);
      return {
        requests: 1,
        repoId: '123',
        gaps: [],
        prs: [],
        issues: options?.refresh ? [{ ...row, number: 7, open: false }, row] : [row],
      };
    },
    () => now,
  );
  const query = path.split('?')[1];
  await preview('canvas', query);
  now += 2000;
  const snapshot = await preview('canvas', query, true);
  assert.equal(snapshot.cached, false);
  assert.equal(snapshot.queue[0].number, 10);
  const position = { phase: 'overlap' as const, oldest: now, cursors: [], restarted: false };
  const scan = {
    repo,
    repoId: '123',
    since,
    until: now,
    positions: { prs: position, issues: position },
    rows: [],
    gaps: [],
    stopped: false,
  };
  now += 2000;
  const continued = await preview('canvas', query, true, { scan });
  assert.equal(continued.until, snapshot.until);
  const refresh = await preview('canvas', query, true, { refresh: [{ kind: 'issue', number: 7 }] });
  assert.deepEqual(
    refresh.queue.map((i) => [i.number, i.open, i.fetchedAt]),
    [[7, false, now]],
  );
  assert.deepEqual(calls, [since + 1000, since + 3000, since + 3000, now]);
});

test('a shared session persists a capped scan and only an explicit continuation can complete overlap', async (t) => {
  const { session } = await import('./session.js');
  const sources = setup(t);
  let now = since + 2000;
  const calls: string[][] = [];
  const discover = hostDiscovery(sources.inboxFile, async (args) => {
    calls.push(args);
    const n = calls.length;
    const pageInfo = { hasNextPage: n <= 6, endCursor: 'page' + n };
    const row = {
      number: n,
      title: 'Issue ' + n,
      createdAt: cutoff,
      updatedAt: n === 8 ? new Date(since + 3000).toISOString() : cutoff,
    };
    return (
      'HTTP/2 200 OK\r\n\r\n' +
      JSON.stringify({
        data: {
          ledgerCost: { cost: 1, remaining: 4000, resetAt: new Date().toISOString() },
          repository: {
            nameWithOwner: repo,
            databaseId: 123,
            prs: { pageInfo: { hasNextPage: false }, nodes: [] },
            issues: { pageInfo, nodes: [row] },
          },
        },
      })
    );
  });
  const run = async (action: string, token?: string) => {
    const preview = previewService(sources, discover, () => now);
    return JSON.parse(
      JSON.stringify(
        await session(
          sources,
          preview,
          'operator',
          sources.dir,
          'canvas',
          { repo, action, token },
          () => {},
          () => now,
        ),
      ),
    );
  };
  const start = await run('open');
  assert.equal(start.phase, 'incomplete');
  assert.equal(start.requests, 6);
  now += 40 * 60000;
  assert.equal((await run('open')).token, start.token);
  await assert.rejects(run('continue', 'wrong'), /Stale round/);
  assert.equal(calls.length, 6);
  const result = await run('continue', start.token);
  assert.equal(result.until, start.until);
  assert.equal(result.requests, 2);
  assert.equal(result.complete, true);
  assert.equal(result.refreshRemaining, 6);
  assert.deepEqual(
    result.queue.map((item: { number: number }) => item.number),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.ok(calls[6].includes('issues=page6'));
  assert.ok(!calls[7].includes('issues=page6'));
  await assert.rejects(run('continue', start.token), /Stale round/);
  assert.equal(calls.length, 8);
});

test('a failed independent restart requires a fresh scan and preserves the lower bound', async (t) => {
  const { session } = await import('./session.js');
  const sources = setup(t);
  let now = since + 2000,
    calls = 0;
  const discover = hostDiscovery(sources.inboxFile, async () => {
    const page = { pageInfo: { hasNextPage: false }, nodes: [] };
    return (
      'HTTP/2 200 OK\r\n\r\n' +
      JSON.stringify({
        data: {
          ledgerCost: { cost: 1, remaining: 4000, resetAt: new Date().toISOString() },
          repository: { nameWithOwner: repo, databaseId: 123, prs: page, issues: ++calls < 3 ? null : page },
        },
      })
    );
  });
  const preview = previewService(sources, discover, () => now);
  const run = async (action: string, token?: string) =>
    JSON.parse(
      JSON.stringify(
        await session(
          sources,
          preview,
          'operator',
          sources.dir,
          'canvas',
          { repo, action, token },
          () => {},
          () => now,
        ),
      ),
    );
  const start = await run('open');
  assert.equal(start.stopped, false);
  const stopped = await run('continue', start.token);
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.complete, false);
  assert.equal(calls, 2);
  now += 120000;
  const result = await run('continue', stopped.token);
  assert.equal(result.complete, true);
  assert.equal(result.since, start.since);
  assert.equal(result.until, now);
  assert.equal(calls, 3);
});

test('a board identity gap preserves final observations without another forge read', async (t) => {
  const sources = setup(t);
  sources.follow.follow({ repo, repoId: '999', number: 11 }, 'keyboard');
  let calls = 0;
  const preview = previewService(
    sources,
    hostDiscovery(sources.inboxFile, async () => {
      calls++;
      const pageInfo = { hasNextPage: false };
      const issue = { number: 5, title: 'First', createdAt: cutoff, updatedAt: cutoff };
      return (
        'HTTP/2 200 OK\r\n\r\n' +
        JSON.stringify({
          data: {
            ledgerCost: { cost: 1, remaining: 4000, resetAt: new Date().toISOString() },
            repository: {
              nameWithOwner: repo,
              databaseId: 123,
              prs: { pageInfo, nodes: [] },
              issues: { pageInfo, nodes: [issue] },
            },
          },
        })
      );
    }),
  );
  const query = path.split('?')[1];
  const result = await preview('canvas', query, true);
  assert.equal(result.complete, false);
  assert.equal(result.scan?.rows[0].number, 5);
  const again = await preview('canvas', query, true, { scan: result.scan });
  assert.equal(again.queue[0].number, 5);
  assert.equal(again.requests, 0);
  assert.equal(calls, 1);
});

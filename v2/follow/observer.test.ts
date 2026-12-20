import { withObserverState } from './observer-state.js';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openFixture } from '../server/fixture.js';
import { hour, limitedRunner, minute, type Budget } from './budget.js';
import { tick } from './observer.js';
import { FollowStore } from './store.js';

const batch = ['query=query LedgerBatch($n:Int!) { x }'];
const fresh = (): Budget => ({ calls: [], pause: 0, failures: 0 });
function reply(data = {}, remaining = 4000, cost = 1) {
  return (
    'HTTP/2.0 200 OK\r\n\r\n' +
    JSON.stringify({ data: { ...data, ledgerCost: { remaining, cost, resetAt: new Date(Date.now() + hour) } } })
  );
}
test('rolling request, supplemental and point budgets survive repeated runner creation', async () => {
  let now = Date.now(),
    calls = 0;
  let state = fresh();
  const run = (query = batch, cost = 1) =>
    limitedRunner(
      state,
      () => {},
      async () => {
        ++calls;
        return reply({}, 4000, cost);
      },
      () => now,
    ).run(query);
  for (let i = 0; i < 30; i++) await run([]);
  await assert.rejects(run([]));
  state = JSON.parse(JSON.stringify(state));
  for (let i = 0; i < 120; i++) await run();
  await assert.rejects(run());
  assert.equal(calls, 150);
  now += hour;
  for (let i = 0; i < 40; i++) await run(batch, 5);
  await assert.rejects(run());
  assert.equal(calls, 190);
});
test('retry-after, primary reserve and exponential failure pauses suppress further requests', async () => {
  let now = Date.now();
  const state = fresh();
  const runner = limitedRunner(
    state,
    () => {},
    async () => 'HTTP/2.0 429 Too Many Requests\r\nRetry-After: 180\r\n\r\n{}',
    () => now,
  );
  await assert.rejects(runner.run(batch));
  now += 2 * minute;
  await assert.rejects(runner.run(batch));
  assert.equal(state.calls.length, 1);
  now += minute;
  await assert.rejects(runner.run(batch));
  assert.equal(state.failures, 2);
  const reserve = limitedRunner(
    fresh(),
    () => {},
    async () => reply({}, 1000),
  );
  await reserve.run(batch);
  assert.equal(reserve.available(), false);
});
test('500 open PRs, 60 ticks with disk restart, no per-PR requests or duplicate events', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'observer-'));
  openFixture(dir).close();
  const plan = join(dir, 'planning.sqlite'),
    inbox = join(dir, 'pr-inbox.sqlite');
  const db = new DatabaseSync(inbox);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
  const store = new FollowStore(db);
  let now = Date.now(),
    calls = 0,
    burst = false,
    details = 0;
  t.mock.method(Date, 'now', () => now);
  const counts = new Map<number, number>();
  const execute = async (args: string[]) => {
    calls++;
    if (burst && args[5].includes('LedgerFollow')) {
      details++;
      return reply({ repository: null });
    }
    assert.match(args[5], /LedgerBatch.*ledgerCost:/);
    const numbers = args.filter((arg) => /^number\d+=/.test(arg)).map((a) => Number(a.split('=')[1]));
    assert.equal(numbers.length, 25);
    return reply(
      Object.fromEntries(
        numbers.map((number, i) => {
          counts.set(number, (counts.get(number) ?? 0) + 1);
          const oid = 'a'.repeat(40);
          return [
            'r' + i,
            {
              id: 'team',
              nameWithOwner: 'team/project',
              pullRequest: {
                number,
                title: 'title',
                state: 'OPEN',
                merged: false,
                isDraft: true,
                headRefOid: oid,
                baseRefName: 'main',
                updatedAt: '2026-12-01T00:00:00Z',
                reviewDecision: null,
                gateReviews: { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false } },
                comments: { totalCount: 0 },
                reviewThreads: { totalCount: burst ? 1 : 0 },
                commits: {
                  nodes: [
                    { commit: { oid, statusCheckRollup: { state: burst && number % 2 ? 'PENDING' : 'SUCCESS' } } },
                  ],
                },
              },
            },
          ];
        }),
      ),
    );
  };
  const ref = { repo: 'team/project', repoId: 'team', number: 501 };
  store.follow(ref, 'missing-task');
  await tick(plan, inbox, execute);
  assert.equal(calls, 0);
  for (let number = 1; number <= 500; number++) store.follow({ ...ref, number });
  let cursor = 0;
  for (let i = 0; i < 60; i++) {
    const health = await tick(plan, inbox, execute);
    assert.equal(health.status, 'healthy');
    if (i === 9) cursor = store.cursor();
    now += minute;
  }
  assert.equal(calls, 120);
  assert.equal(counts.size, 500);
  assert.deepEqual([...new Set(counts.values())], [6]);
  assert.equal(store.cursor(), cursor);
  burst = true;
  calls = 0;
  counts.clear();
  for (let i = 0; i < 60; i++) {
    await tick(plan, inbox, execute);
    now += minute;
  }
  assert.equal(calls, 150);
  assert.equal(details, 30);
  assert.equal(counts.size, 500);
  assert.ok(Math.min(...counts.values()) >= 4);
  assert.equal(store.get({ ...ref, number: 1 })?.observation?.checks, 'PENDING');
});

test('a concurrent CLI cannot race the observer and a failed tick retains its reservation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'observer-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'inbox.sqlite');
  new DatabaseSync(file).close();
  await assert.rejects(
    withObserverState(file, async (state, persist) => {
      await assert.rejects(
        withObserverState(file, async () => {}),
        /locked/,
      );
      const runner = limitedRunner(state.budget, persist, async () => {
        throw Error('offline');
      });
      await runner.run(batch);
    }),
    /unavailable/,
  );
  await withObserverState(file, async (state, persist) => {
    assert.equal(state.budget.calls.length, 1);
    assert.equal(state.budget.calls[0].points, 5);
    assert.equal(limitedRunner(state.budget, persist).available(), false);
  });
});

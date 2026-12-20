import test from 'node:test';
import assert from 'node:assert/strict';
import type { Budget } from '../follow/budget.js';
import { discoverWithBudget } from './discovery.js';

const iso = (n: number) => new Date(n).toISOString();
const node = (number: number, extra = {}) => ({
  number,
  title: 'Example',
  createdAt: iso(12),
  updatedAt: iso(15),
  author: { login: 'helper', __typename: 'User' },
  authorAssociation: 'CONTRIBUTOR',
  isDraft: false,
  headRefOid: 'a'.repeat(40),
  timelineItems: { nodes: [] },
  ...extra,
});
const page = (nodes: unknown[] = [], endCursor: string | null = null) => ({
  nodes,
  pageInfo: { hasNextPage: endCursor !== null, endCursor },
});
function reply(data: object, remaining = 5000) {
  return (
    'HTTP/2.0 200 OK\r\n\r\n' +
    JSON.stringify({
      data: {
        repository: { nameWithOwner: 'Example/App', databaseId: 12, ...data },
        ledgerCost: { remaining, cost: 2, resetAt: iso(Date.now() + 10000) },
      },
    })
  );
}
function mock(responses: string[], pause = 0) {
  const state: Budget = { calls: [], pause, failures: 0 };
  const calls: string[][] = [];
  const reservations: number[] = [];
  const run = (budget = 3, repo = 'example/app') =>
    discoverWithBudget(
      repo,
      10,
      20,
      budget,
      state,
      () => {
        reservations.push(state.calls.length);
      },
      async (args) => {
        calls.push(args);
        return responses.shift()!;
      },
    );
  return { state, calls, run, reservations };
}

test('one batched query, independent cursors, overlapping cutoff, readiness and author evidence', async () => {
  const ready = node(1, { createdAt: iso(1), timelineItems: { nodes: [{ createdAt: iso(10) }] } });
  const tied = node(4, { createdAt: iso(10), updatedAt: iso(10) });
  const { run, calls, state, reservations } = mock([
    reply({
      prs: page([ready, node(2, { createdAt: iso(2) }), node(3, { isDraft: true }), tied], 'next='),
      issues: page([node(7, { title: 'x'.repeat(230) }), node(8, { createdAt: iso(3) })]),
    }),
    reply({
      prs: page(
        [
          tied,
          ...['MEMBER', 'COLLABORATOR', 'FIRST_TIMER', 'UNRECOGNIZED'].map((authorAssociation, i) =>
            node(10 + i, { ...tied, number: 10 + i, authorAssociation }),
          ),
          { ...tied, number: 14, author: null },
          { ...tied, number: 15, author: { login: 'bot', __typename: 'Bot' } },
          node(5, { createdAt: iso(2), updatedAt: iso(9) }),
        ],
        'older',
      ),
    }),
  ]);
  const result = await run();
  assert.equal(result.repoId, '12');
  assert.deepEqual(result.gaps, []);
  assert.equal(result.requests, 2);
  assert.equal(result.prs[0].event, 'ready-10');
  assert.equal(result.prs[1].draft, true);
  assert.deepEqual(
    result.prs.map((p) => p.number),
    [1, 3, 4, 10, 11, 12, 13, 14, 15],
  );
  assert.deepEqual(
    result.prs.slice(3).map((p) => p.external),
    [false, false, true, null, null, null],
  );
  assert.deepEqual(
    result.issues.map((i) => i.number),
    [7],
  );
  assert.equal(result.issues[0].title.length, 200);
  assert.equal(result.issues[0].head, undefined);
  assert.ok(calls[1].includes('prs=next='));
  assert.match(calls[0].join(' '), /issues: issues/);
  assert.doesNotMatch(calls[1].join(' '), /issues: issues/);
  for (const args of calls) {
    assert.deepEqual(args.slice(0, 4), ['api', 'graphql', '--hostname', 'github.com']);
    assert.match(args.join(' '), /ledgerCost: rateLimit/);
    assert.doesNotMatch(args.join(' '), /mutation|comments|body/);
  }
  assert.deepEqual(reservations, [1, 1, 2, 2]);
  assert.equal(state.calls[1].points, 2);
});

test('shared pause, reserve, explicit budget and failure suppress further calls', async () => {
  const data = { prs: page([node(1)], 'more'), issues: page() };
  const paused = mock([], Date.now() + 10000);
  assert.equal((await paused.run()).requests, 0);
  assert.equal(paused.calls.length, 0);
  const limited = mock([reply(data)]);
  assert.deepEqual((await limited.run(1)).gaps, ['prs:budget']);
  assert.equal(limited.calls.length, 1);
  const low = mock([reply(data, 1000)]);
  assert.deepEqual((await low.run()).gaps, ['prs:rate-limit']);
  assert.equal(low.calls.length, 1);
  const failed = mock(['HTTP/2.0 429\r\nRetry-After: 600\r\n\r\nprivate error']);
  const result = await failed.run();
  assert.equal(result.requests, 1);
  assert.ok(failed.state.pause > Date.now() + 590000);
  assert.equal((await failed.run()).requests, 0);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test('cursor loops, time disorder, partial data and repository drift cannot claim complete discovery', async () => {
  const first = reply({ prs: page([node(1)], 'same'), issues: page() });
  for (const second of [
    reply({ prs: page([node(2)], 'same') }),
    reply({ prs: page([node(2, { updatedAt: iso(17) })]) }),
    reply({ prs: page([null]) }),
    reply({ prs: page(), databaseId: 13 }),
    reply({ prs: page(), nameWithOwner: 'other/app' }),
    reply({ prs: page() }).replace('{"data":', '{"errors":[{"message":"hidden"}],"data":'),
  ]) {
    const result = await mock([first, second]).run();
    assert.equal(result.requests, 2);
    assert.equal(result.gaps.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /hidden/);
  }
  const invalid = mock([]);
  await assert.rejects(invalid.run(1, 'a/../b'));
  await assert.rejects(invalid.run(31));
  assert.equal(invalid.calls.length, 0);
});

test('stop before starting another request after the 25 second window', async () => {
  let elapsed = 0;
  const result = await discoverWithBudget(
    'example/app',
    10,
    20,
    3,
    { calls: [], pause: 0, failures: 0 },
    () => {},
    async () => {
      elapsed = 25_000;
      return reply({ prs: page([node(1)], 'more'), issues: page() });
    },
    () => elapsed,
  );
  assert.equal(result.requests, 1);
  assert.deepEqual(result.gaps, ['prs:timeout']);
});

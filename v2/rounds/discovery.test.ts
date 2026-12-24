import test from 'node:test';
import assert from 'node:assert/strict';
import type { Budget } from '../follow/budget.js';
import { discoverWithBudget, type ReadOptions } from './discovery.js';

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

function resumable(responses: string[]) {
  const state: Budget = { calls: [], pause: 0, failures: 0 };
  const calls: string[][] = [];
  const read = (options: import('./discovery.js').ReadOptions = {}, budget = 1) =>
    discoverWithBudget(
      'example/app',
      1000,
      2999,
      budget,
      state,
      () => {},
      async (args) => {
        calls.push(args);
        return responses.shift()!;
      },
      undefined,
      JSON.parse(JSON.stringify(options)),
      () => 5000 + calls.length * 100,
    );
  return { calls, state, read };
}

test('resumed overlap captures moved PRs and issues through every tie, without inventing an old head', async () => {
  const arrival = (number: number, at: number, extra = {}) =>
    node(number, { createdAt: iso(1000), updatedAt: iso(at), ...extra });
  const initial = arrival(1, 2000);
  const first = page([initial], 'scan');
  const ready = arrival(4, 4000, {
    createdAt: iso(500),
    timelineItems: { nodes: [{ createdAt: iso(1800) }] },
  });
  const later = arrival(5, 4000, { createdAt: iso(3000) });
  const { read, calls } = resumable([
    reply({ prs: first, issues: page([arrival(2, 2000)], 'issues') }),
    reply({ prs: page([arrival(6, 1500)]), issues: page() }),
    reply({
      prs: page([later, ready, arrival(1, 3500, { headRefOid: 'b'.repeat(40) })], 'above'),
      issues: page([arrival(3, 3500), arrival(2, 2000)], 'ties'),
    }),
    reply({ prs: page([arrival(7, 2000)], 'ties'), issues: page([arrival(8, 2000)]) }),
    reply({ prs: page([arrival(9, 2000), arrival(6, 1500)], 'older') }),
  ]);
  const firstRead = await read();
  const main = await read({ scan: firstRead.scan });
  assert.equal(main.scan?.positions.prs.phase, 'overlap');
  const overlap = await read({ scan: main.scan });
  assert.equal(overlap.scan?.positions.prs.after, 'above');
  const ties = await read({ scan: overlap.scan });
  assert.equal(ties.scan?.positions.issues.phase, 'done');
  const result = await read({ scan: ties.scan });
  assert.equal(result.scan, undefined);
  assert.deepEqual(result.gaps, []);
  assert.deepEqual(
    result.prs.map((i) => i.number),
    [1, 6, 4, 7, 9],
  );
  assert.deepEqual(
    result.issues.map((i) => i.number),
    [2, 3, 8],
  );
  assert.equal(result.prs[0].head, 'b'.repeat(40));
  assert.equal(result.prs[0].fetchedAt, 5200);
  assert.equal(result.prs[2].event, 'ready-1800');
  assert.equal(result.prs[2].at, 4000);
  assert.equal(result.prs[2].arrivalAt, 1800);
  assert.ok(calls[1].includes('prs=scan'));
  assert.ok(!calls[2].includes('prs=scan'));
  assert.ok(calls[3].includes('issues=ties'));
  assert.doesNotMatch(calls[4].join(' '), /issues: issues/);
});

test('bounded restart after cursor loop, missing readiness stops that feed until a fresh scan', async () => {
  const pr = node(1, { createdAt: iso(1000), updatedAt: iso(2000) });
  const { read, calls } = resumable([
    reply({ prs: page([pr], 'loop'), issues: page() }),
    reply({ prs: page([pr], 'loop') }),
    reply({ prs: page([{ ...pr, createdAt: iso(5), timelineItems: null }]) }),
  ]);
  const bad = await read({}, 6);
  assert.equal(bad.scan?.stopped, false);
  assert.equal(bad.requests, 2);
  const failed = await read({ scan: bad.scan });
  assert.equal(failed.scan?.stopped, true);
  assert.deepEqual(failed.gaps, ['prs:fresh-scan-required']);
  assert.equal(failed.prs.length, 1);
  assert.ok(!calls[2].includes('prs=loop'));
  await assert.rejects(read({ scan: failed.scan }));
  assert.equal(calls.length, 3);
});

test('six discovery requests per continuation', async () => {
  const responses = Array.from({ length: 7 }, (_, i) =>
    reply({
      prs: page([node(i + 1, { createdAt: iso(1500), updatedAt: iso(2000) })], String(i)),
      issues: page(),
    }),
  );
  const { read, state } = resumable(responses);
  const scan = await read({}, 30);
  assert.equal(scan.requests, 6);
  assert.deepEqual(scan.gaps, ['prs:budget']);
  assert.equal((await read({ scan: scan.scan })).requests, 1);
  assert.equal(state.calls.length, 7);
});

const pull = (number: number, extra = {}) => ({
  ...node(number), state: 'OPEN', baseRefName: 'main', additions: 30, deletions: 4, changedFiles: 3,
  files: { nodes: [{ path: 'src/water/can.ts', changeType: 'MODIFIED', additions: 20, deletions: 4 }, { path: 'src/water/tap/on.ts', changeType: 'MODIFIED', additions: 6, deletions: 0 }, { path: 'README.md', changeType: 'MODIFIED', additions: 4, deletions: 0 }] },
  assignees: { nodes: [] }, reviewRequests: { nodes: [] }, latestReviews: { nodes: [] },
  commits: { nodes: [{ commit: { oid: 'a'.repeat(40), statusCheckRollup: { state: 'SUCCESS' }, checkSuites: { totalCount: 0, nodes: [] } } }] },
  ...extra,
});

test('the facts of named pull requests and the next older ones cost one request', async () => {
  const user = (login: string) => ({ __typename: 'User', login });
  const edges = [pull(30), pull(31, { isDraft: true }), pull(32, { authorAssociation: 'MEMBER' }), pull(33), pull(34)]
    .map((node, i) => ({ cursor: 'c' + i, node }));
  const responses = [
    reply({
      pull0: pull(10, {
        assignees: { nodes: [{ login: 'kim' }] },
        reviewRequests: { nodes: [{ requestedReviewer: user('garden-bot') }, { requestedReviewer: { __typename: 'Team', name: 'Water' } }] },
        asked: { nodes: [{ createdAt: '2026-01-01T00:00:00Z', actor: { login: 'sam' }, requestedReviewer: user('garden-bot') },
          { createdAt: '2026-01-02T00:00:00Z', actor: { login: 'stranger' }, requestedReviewer: user('garden-bot') },
          { createdAt: '2026-01-03T00:00:00Z', actor: { login: 'sam' }, requestedReviewer: user('done-already') }] },
        latestReviews: { nodes: [{ state: 'APPROVED', authorAssociation: 'MEMBER', author: user('sam'), commit: { oid: 'a'.repeat(40) } }, { state: 'COMMENTED', authorAssociation: 'NONE', author: user('stranger') }] },
        commits: { nodes: [{ commit: { oid: 'a'.repeat(40), statusCheckRollup: { state: 'SUCCESS' }, checkSuites: { totalCount: 2, nodes: [{ conclusion: 'ACTION_REQUIRED', workflowRun: { databaseId: 1 } }, { conclusion: 'SUCCESS', workflowRun: { databaseId: 2 } }] } } }] },
      }),
      pull1: pull(11, { state: 'MERGED', commits: { nodes: [{ commit: { oid: 'b'.repeat(40), statusCheckRollup: { state: 'SUCCESS' } } }] } }),
      pull2: null,
      older: { pageInfo: { hasNextPage: true }, edges },
    }),
  ];
  const state: Budget = { calls: [], pause: 0, failures: 0 };
  const read = (options: ReadOptions) =>
    discoverWithBudget('example/app', 0, 5000, 6, state, () => {}, async () => responses.shift()!, undefined, options);
  const data = await read({ pulls: { numbers: [10, 11, 12], older: { count: 2, skip: p => p.number === 30 } } });
  assert.equal(data.requests, 1);
  assert.deepEqual(data.gaps, ['pulls'], 'a pull request that is missing is reported');
  const [ten, eleven] = data.pulls!;
  assert.deepEqual([ten.ci, ten.others, ten.areas], ['CI has not run, 1 CI run waits for approval',
    ['kim is assigned', 'Team Water was asked to review', 'sam approved'], ['src/water', 'README.md']]);
  assert.deepEqual([ten.ciSafety, ten.asked.map(r => [r.who, r.by])], [{ safe: true }, [['garden-bot', 'stranger']]], 'only the newest open request');
  assert.deepEqual(ten.reviewed, ['sam']);
  assert.deepEqual([eleven.state, eleven.ci], ['merged', 'CI has not reported']);
  assert.deepEqual(data.older, { numbers: [33, 34], next: 'c4' });
  const refused = await read({ pulls: { numbers: Array(16).fill(1) } });
  assert.deepEqual([refused.gaps, state.calls.length], [['pulls'], 1]);
});

test('a second ready transition after cutoff cannot hide an earlier ready arrival', async () => {
  const old = (times: number[]) =>
    node(3, {
      createdAt: iso(100),
      updatedAt: iso(8000),
      timelineItems: {
        pageInfo: { hasPreviousPage: true },
        nodes: times.map((t) => ({ createdAt: iso(t) })),
      },
    });
  const result = await resumable([reply({ prs: page([old([1800, 3100])]), issues: page() })]).read();
  assert.equal(result.prs[0].event, 'ready-1800');
  const missing = await resumable([reply({ prs: page([old([3100, 3300])]), issues: page() })]).read();
  assert.deepEqual(missing.gaps, ['prs:incomplete']);
});

test('contradictory creation evidence in overlap cannot replace a known arrival', async () => {
  const first = node(4, { createdAt: iso(1200), updatedAt: iso(2000) });
  const { read } = resumable([
    reply({ prs: page([first], 'more'), issues: page() }),
    reply({ prs: page() }),
    reply({ prs: page([{ ...first, createdAt: iso(1300), updatedAt: iso(3000) }]) }),
  ]);
  const result = await read({}, 6);
  assert.deepEqual(result.gaps, ['prs:incomplete']);
  assert.equal(result.scan?.rows[0].event, 'created-1200');
});

test('301 items per feed with tied seconds survive a checkpoint and complete the overlap pass', async () => {
  const responses = Array.from({ length: 7 }, (_, i) => {
    const rows = (offset: number) =>
      page(
        Array.from({ length: i === 6 ? 1 : 50 }, (_, j) =>
          node(offset + i * 50 + j + 1, { createdAt: iso(1100), updatedAt: iso(1700) }),
        ),
        i === 6 ? null : 'p' + i,
      );
    return reply({ prs: rows(0), issues: rows(400) });
  });
  const { read } = resumable([...responses, responses[0]]);
  const first = await read({}, 6);
  assert.ok(first.scan);
  assert.equal(first.requests, 6);
  const next = await read({ scan: first.scan }, 6);
  assert.deepEqual(next.gaps, []);
  assert.equal(new Set(next.prs.map((i) => i.number)).size, 301);
  assert.equal(new Set(next.issues.map((i) => i.number)).size, 301);
  assert.equal(next.requests, 2);
});

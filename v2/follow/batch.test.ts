import assert from 'node:assert/strict';
import test from 'node:test';
import { readBatch } from './batch.js';

const ref = { repoId: 'R_team', repo: 'team/example', number: 1 };
const head = 'a'.repeat(40);
const updatedAt = '2026-12-10T10:15:00Z';
const node = (number = 1) => ({
  id: 'R_team',
  databaseId: 101,
  nameWithOwner: 'Team/Example',
  pullRequest: {
    number,
    state: 'OPEN',
    isDraft: true,
    merged: false,
    title: 'One',
    author: { login: 'octo' } as { login: string } | null,
    updatedAt,
    headRefOid: head,
    baseRefName: 'main',
    commits: {
      nodes: [{ commit: { oid: head, statusCheckRollup: { state: 'PENDING' } as { state: string } | null } }],
    },
    reviewDecision: 'APPROVED',
    gateReviews: {
      totalCount: 1,
      pageInfo: { hasNextPage: false },
      nodes: [
        { id: 'private-review-id', state: 'APPROVED', updatedAt, submittedAt: updatedAt, commit: { oid: head } },
      ],
    },
    comments: { totalCount: 1 },
    reviewThreads: { totalCount: 0 },
  },
});

test('one call for 25 PRs, bound variables, stable identities, rate metadata and no private review IDs', async () => {
  let calls = 0;
  const refs = Array.from({ length: 25 }, (_, i) => ({
    ...ref,
    number: i + 1,
    repoId: i % 2 ? '101' : ref.repoId,
  }));
  const result = await readBatch(refs, async (args) => {
    calls++;
    assert.deepEqual(args.slice(0, 4), ['api', 'graphql', '--hostname', 'github.com']);
    assert.match(args[5], /r24: repository/);
    // Only the login, account type and link are read.
    assert.doesNotMatch(args[5].replaceAll('author { __typename login } viewerDidAuthor url', '').replaceAll('title author { login }', '').replaceAll('authorAssociation', ''), /team|mutation|author|email|body/i);
    assert.ok(args.includes('number24=25'));
    return JSON.stringify({
      data: {
        rateLimit: { remaining: 0, resetAt: updatedAt },
        ...Object.fromEntries(refs.map((ref, i) => ['r' + i, node(ref.number)])),
      },
    });
  });
  assert.equal(calls, 1);
  assert.equal(result.remaining, 0);
  assert.equal(result.resetAt, Date.parse(updatedAt));
  assert.equal(result.items.length, 25);
  for (const hint of result.items) {
    assert.equal(hint?.checks, 'PENDING');
    assert.equal(hint?.reviewEvidence?.approvedAt, Date.parse(updatedAt));
  }
  assert.doesNotMatch(JSON.stringify(result), /private-review-id/);
  await assert.rejects(readBatch([...refs, ref]), /25/);
});

test('bad inputs do not cause network reads', async () => {
  const run = async () => {
    throw Error('unexpected');
  };
  assert.deepEqual(await readBatch([], run), { items: [] });
  assert.deepEqual(
    await readBatch(
      [
        { ...ref, repo: 'bad/../slug' },
        { ...ref, number: 2147483648 },
      ],
      run,
    ),
    { items: [null, null] },
  );
});

test('preserve positions on missing, mismatched, partial and malformed results even for gh nonzero exit', async () => {
  const wrongHead = node();
  wrongHead.pullRequest.headRefOid = 'b'.repeat(40);
  const data = {
    r0: node(),
    r1: node(),
    r2: node(2),
    r3: wrongHead,
    r4: { ...node(), nameWithOwner: 'other/team' },
    r5: { ...node(), id: 'R_else' },
    r7: node(),
  };
  const stdout = JSON.stringify({ data, errors: [{ path: ['r1', 'pullRequest'] }, { path: ['r1'] }] });
  const result = await readBatch(Array(8).fill(ref), async () => {
    throw Object.assign(Error('private'), { stdout });
  });
  assert.deepEqual(result.items.map(Boolean), [true, false, false, false, false, false, false, true]);
});

test('fingerprint tracks comments, CI and review state independently of read time, incomplete evidence stays unknown', async () => {
  const r0 = node();
  const read = async () => (await readBatch([ref], async () => JSON.stringify({ data: { r0 } }))).items[0]!;
  const first = await read();
  assert.equal((await read()).fingerprint, first.fingerprint);
  r0.pullRequest.comments.totalCount++;
  const comments = await read();
  assert.notEqual(first.fingerprint, comments.fingerprint);
  r0.pullRequest.gateReviews.nodes[0].state = 'DISMISSED';
  const review = await read();
  assert.notEqual(comments.fingerprint, review.fingerprint);
  assert.equal(review.reviewEvidence?.approvedAt, null);
  r0.pullRequest.commits.nodes[0].commit.statusCheckRollup = null;
  const ci = await read();
  assert.equal(ci.checks, 'unknown');
  assert.notEqual(review.fingerprint, ci.fingerprint);
  r0.pullRequest.gateReviews.pageInfo.hasNextPage = true;
  assert.equal((await read()).reviewEvidence, undefined);
});

test('unscoped failures stay opaque', async () => {
  for (const run of [
    async () => {
      throw Error('private');
    },
    async () => 'private',
    async () => JSON.stringify({ data: { r0: node() }, errors: [{ message: 'private' }] }),
  ]) {
    await assert.rejects(readBatch([ref], run), { message: 'GitHub batch read failed' });
  }
});

test('only a closed PR with the Merged label is marked as possibly landed', async () => {
  const read = async (state: string, ...names: string[]) => {
    const value = node();
    Object.assign(value.pullRequest, { state, merged: state === 'MERGED', isDraft: false, labels: { nodes: names.map(name => ({ name })) } });
    return (await readBatch([ref], async () => JSON.stringify({ data: { r0: value } }))).items[0];
  };
  assert.equal((await read('CLOSED', 'CLA Signed', 'Merged'))?.landed, true);
  for (const [state, name] of [['CLOSED', 'CLA Signed'], ['OPEN', 'Merged'], ['MERGED', 'Merged']])
    assert.equal((await read(state, name))?.landed, undefined);
});

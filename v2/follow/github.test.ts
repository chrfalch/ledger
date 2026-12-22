import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { FollowStore } from './store.js';
import { readGitHub } from './github.js';
import { parseReference } from './reference.js';

const ref = parseReference('team/demo#1');
const oid = 'a'.repeat(40);
const updatedAt = '2026-12-10T10:15:00Z';
const comments = () => ({ totalCount: 2, nodes: [{ id: 'c1', updatedAt }, { id: 'c2', updatedAt }] });
const fixture = () => ({
  number: 1, state: 'OPEN', isDraft: false, headRefOid: oid,
  commits: { nodes: [{ commit: { oid, statusCheckRollup: { state: 'SUCCESS' } as {state: string} | null } }] },
  reviews: { totalCount: 1, nodes: [{ id: 'r1', state: 'COMMENTED', updatedAt }] },
  comments: comments(),
  reviewThreads: { totalCount: 1, nodes: [{ id: 't1', isResolved: false, comments: comments() }] },
});
function json(pr: unknown, errors?: unknown) {
  return JSON.stringify({ data: { repository: { id: 'R_123', nameWithOwner: 'Team/Renamed', pullRequest: pr } }, errors });
}

test('one github.com read with bound variables, stable identity and no bodies', async () => {
  let calls = 0;
  const { ref: key, observation } = await readGitHub(ref, async args => {
    calls++;
    assert.deepEqual(args.slice(0, 4), ['api', 'graphql', '--hostname', 'github.com']);
    assert.deepEqual(args.slice(-6), ['-f', 'owner=team', '-f', 'name=demo', '-F', 'number=1']);
    assert.match(args[5], /isDraft/);
    assert.doesNotMatch(args[5].replaceAll('author { __typename login } viewerDidAuthor url', '').replaceAll('authorAssociation', '')
      .replaceAll('title author { login }', ''), /mutation|body|author|email/i);
    return json({ ...fixture(), state: 'CLOSED', body: 'secret' });
  });
  assert.equal(calls, 1);
  assert.deepEqual(key, { repoId: 'R_123', repo: 'team/renamed', number: 1 });
  assert.equal(observation.state, 'closed');
  assert.equal(observation.checks, 'SUCCESS');
  assert.equal(observation.draft, false);
  assert.deepEqual(observation.reviewStates, ['COMMENTED']);
  assert.doesNotMatch(JSON.stringify(observation), /secret|"r1"|"c1"/);
});

test('edits, review changes and resolution alter fingerprints, ordering does not', async () => {
  const pr = fixture();
  const read = async () => (await readGitHub(ref, async () => json(pr))).observation;
  const first = await read();
  pr.comments.nodes.reverse();
  assert.equal((await read()).comments, first.comments);
  pr.reviewThreads.nodes[0].comments.nodes[0].updatedAt = '2026-12-11T10:15:00Z';
  const edited = await read();
  assert.notEqual(edited.comments, first.comments);
  pr.reviewThreads.nodes[0].isResolved = true;
  pr.reviews.nodes[0].state = 'APPROVED';
  pr.commits.nodes[0].commit.statusCheckRollup = null;
  pr.state = 'MERGED';
  const last = await read();
  assert.notEqual(last.comments, edited.comments);
  assert.notEqual(last.reviews, first.reviews);
  assert.equal(last.checks, 'unknown');
  assert.equal(last.state, 'merged');
});

test('rejects partial pages, mismatched head, malformed reads and unsafe input', async () => {
  const pr = fixture();
  pr.reviewThreads.nodes[0].comments.totalCount++;
  for (const response of [json(pr), json(null), json({ ...fixture(), isDraft: 'true' }),
    json({ ...fixture(), reviews: { totalCount: 1, nodes: [{ id: 'r1', updatedAt, state: 'UNKNOWN' }] } }), json(fixture(), [{ message: 'sensitive' }]),
    json({ ...fixture(), number: 2 }), json({ ...fixture(), headRefOid: 'b'.repeat(40) }),
    json({ ...fixture(), reviews: { totalCount: 101, nodes: [] } }), 'sensitive']) {
    await assert.rejects(readGitHub(ref, async () => response), /Incomplete GitHub|GitHub PR read failed/);
  }
  await assert.rejects(readGitHub(ref, async () => { throw Error('sensitive'); }), /^Error: GitHub PR read failed$/);
  let invoked = false;
  await assert.rejects(readGitHub({ ...ref, repo: 'wrong/name' }, async () => { invoked = true; return ''; }));
  assert.equal(invoked, false);
});

test('legacy enrichment is silent, draft transitions and individual review edits survive reopen', async () => {
  const pr = fixture();
  const read = async () => (await readGitHub(ref, async () => json(pr))).observation;
  const db = new DatabaseSync(':memory:');
  const store = new FollowStore(db);
  const key = { repoId: 'R_123', ...ref };
  store.follow(key);
  const { head, checks, state, reviews, comments } = await read();
  store.observe(key, { at: 1, head, checks, state, reviews, comments });
  store.observe(key, { ...await read(), at: 2 });
  assert.equal(store.changes().events.length, 2);
  pr.isDraft = true;
  store.observe(key, { ...await read(), at: 3 });
  assert.deepEqual(store.changes().events.at(-1)?.record.changes, ['state']);
  pr.isDraft = false;
  pr.reviews.nodes.push({ id: 'r2', state: 'CHANGES_REQUESTED', updatedAt });
  pr.reviews.totalCount++;
  store.observe(key, { ...await read(), at: 4 });
  const event = store.changes().events.at(-1)?.record;
  assert.deepEqual(event?.changes, ['state', 'reviews']);
  assert.deepEqual(event?.changedReviews, ['CHANGES_REQUESTED']);
  pr.reviews.nodes.reverse();
  store.observe(key, { ...await read(), at: 5 });
  assert.equal(store.changes().events.length, 4);
  store.gap(key, 6);
  pr.reviews.nodes[0].state = 'DISMISSED';
  store.observe(key, { ...await read(), at: 7 });
  const reopened = new FollowStore(db, false);
  assert.deepEqual(reopened.get(key)?.observation?.reviewStates, ['COMMENTED', 'DISMISSED']);
  assert.deepEqual(reopened.changes().events.at(-1)?.record.changedReviews, ['DISMISSED']);
  pr.reviews.nodes.shift();
  pr.reviews.totalCount--;
  store.observe(key, { ...await read(), at: 8 });
  assert.deepEqual(reopened.changes().events.at(-1)?.record.changedReviews, []);
  db.close();
});

test('read the PR title, destination and explicit merge evidence from the same response', async () => {
  const pr = { ...fixture(), state: 'MERGED', merged: true, title: 'New workflow', baseRefName: 'release/1.0' };
  const { observation } = await readGitHub(ref, async args => {
    assert.match(args[5], /baseRefName/);
    assert.match(args[5], /\bmerged\b/);
    return json(pr);
  });
  assert.equal(observation.base, pr.baseRefName);
  assert.equal(observation.title, pr.title);
  assert.equal(observation.merged, true);
  for (const patch of [{ merged: false }, { state: 'CLOSED' }, { baseRefName: '' }, { title: 1 }]) {
    await assert.rejects(readGitHub(ref, async () => json({ ...pr, ...patch })), /Incomplete/);
  }
});

test('review policy is bound to the observed head and persisted without review IDs', async () => {
  const pr = { ...fixture(), baseRefName: 'main', merged: false, reviewDecision: 'APPROVED',
    gateReviews: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [
      { id: 'private-review', state: 'APPROVED', submittedAt: updatedAt, commit: { oid } },
    ] } };
  const { observation } = await readGitHub(ref, async args => {
    assert.match(args[5], /reviewDecision/);
    return json(pr);
  });
  assert.deepEqual(observation.reviewEvidence, { head: oid, base: 'main', decision: 'APPROVED',
    submittedAt: Date.parse(updatedAt), approvedAt: Date.parse(updatedAt) });
  assert.doesNotMatch(JSON.stringify(observation), /private-review/);
});

test('padded legacy node IDs use the stable numeric repository identity', async () => {
  const read = (databaseId?:number) => readGitHub(ref,async()=>JSON.stringify({
    data:{repository:{id:'UmVwbw==',databaseId,nameWithOwner:'team/demo',pullRequest:fixture()}}
  }));
  assert.equal((await read(123)).ref.repoId,'123');
  await assert.rejects(read());
});

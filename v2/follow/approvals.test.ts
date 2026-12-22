import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { projectPrNodes } from '../core/pr-graph.js';
import { readBatch } from './batch.js';
import { readDecisions } from './evidence.js';
import { delay } from './scope.js';
import { FollowStore, type Observation } from './store.js';

const review = (login: string | null, state: string, day: number, authorAssociation = 'MEMBER', type = 'User') => ({
  id: login + state + day, state, authorAssociation, submittedAt: `2026-12-${day}T10:00:00Z`, updatedAt: `2026-12-${day}T10:00:00Z`,
  author: login && { __typename: type, login }, commit: { oid: 'a'.repeat(40) } });

test('only the latest decision counts, and a bot can ask for changes but not approve', () => {
  assert.deepEqual(readDecisions([
    review('kept', 'APPROVED', 10), review('kept', 'COMMENTED', 12),
    review('withdrawn', 'APPROVED', 10), review('withdrawn', 'CHANGES_REQUESTED', 11),
    review('dismissed', 'DISMISSED', 10),
    review('expo-bot', 'APPROVED', 10), review('check-bot', 'CHANGES_REQUESTED', 12), review('check-bot', 'COMMENTED', 13),
    review('fixed-bot', 'CHANGES_REQUESTED', 10), review('fixed-bot', 'APPROVED', 11), review('app', 'APPROVED', 10, 'NONE', 'Bot'), review(null, 'APPROVED', 10),
    review('visitor', 'APPROVED', 13, 'CONTRIBUTOR'), review('returned', 'APPROVED', 14), review('returned', 'CHANGES_REQUESTED', 11),
  ]), { approvals: [{ login: 'returned', team: true }, { login: 'visitor', team: false }, { login: 'kept', team: true }],
    changesRequested: ['check-bot', 'withdrawn'] });
});

const key = { repoId: 'R_1', number: 1 };
const seen = (more: Partial<Observation> = {}): Observation => ({ at: 10, head: 'a'.repeat(40), state: 'open', base: 'main', draft: false,
  merged: false, checks: 'SUCCESS', reviews: 'none', comments: 'none', ...more });
function follow() {
  const store = new FollowStore(new DatabaseSync(':memory:'));
  store.follow({ ...key, repo: 'team/app' }, 'task');
  return store;
}

test('the author and approvals reach the card, and the space can name a team member', () => {
  const store = follow();
  store.observe(key, seen());
  const cursor = store.cursor();
  store.observe(key, seen({ at: 11, author: 'octo', approvals: [{ login: 'Visitor', team: false }, { login: 'Private', team: false }], changesRequested: ['expo-bot'] }));
  assert.equal(store.cursor(), cursor, 'learning the author is not news');
  const link = { pr: { ...key, repo: 'team/app' }, taskId: 'task', condition: null } as unknown as Parameters<typeof projectPrNodes>[0][number];
  const card = (now: number) => projectPrNodes([link], store.list(), now, login => login === 'Private')[0];
  const approvals = [{ login: 'Private', team: true }, { login: 'Visitor', team: false }];
  assert.equal(card(12).author, 'octo');
  assert.deepEqual(card(12).approvals, approvals);
  const stale = card(10 ** 9);
  assert.equal(stale.approvals, undefined);
  assert.deepEqual(stale.lastKnown?.approvals, approvals);
  assert.deepEqual([card(12).changesRequested, stale.lastKnown?.changesRequested], [['expo-bot'], ['expo-bot']]);
  assert.throws(() => store.observe(key, seen({ at: 13, changesRequested: ['<b>'] })), /metadata/);
  store.observe(key, seen({ at: 13 }));
  assert.equal(card(14).author, 'octo');
  assert.throws(() => store.observe(key, seen({ at: 15, author: '<b>' })), /metadata/);
});

test('a finished PR is read once more when its author was never stored', () => {
  const store = follow();
  const wait = (author?: string | null, linked = true) => delay({ record: store.list()[0], checks: false, live: false, linked },
    seen({ state: 'merged', merged: true, author }));
  assert.ok(Number.isFinite(wait()));
  assert.equal(wait(undefined, false), Infinity);
  assert.equal(wait('octo'), Infinity);
  assert.equal(wait(null), Infinity);
});

test('a batch reads both without treating a rename as a change', async () => {
  const read = async (login: string, authorAssociation: string) => (await readBatch([{ ...key, repo: 'team/app' }], async () => JSON.stringify({ data: { r0: {
    id: 'R_1', nameWithOwner: 'team/app', pullRequest: { number: 1, state: 'OPEN', isDraft: false, merged: false, title: 'One',
      author: { login }, updatedAt: '2026-12-10T10:15:00Z', headRefOid: 'a'.repeat(40), baseRefName: 'main', reviewDecision: null,
      commits: { nodes: [{ commit: { oid: 'a'.repeat(40), statusCheckRollup: null } }] },
      gateReviews: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ ...review('mate', 'APPROVED', 10, authorAssociation), id: 'r' }] },
      comments: { totalCount: 0, nodes: [] }, reviewThreads: { totalCount: 0 } } } } }))).items[0]!;
  const [before, after] = [await read('old', 'NONE'), await read('new', 'MEMBER')];
  assert.deepEqual([before.author, after.author], ['old', 'new']);
  assert.deepEqual([before.approvals, after.approvals], [[{ login: 'mate', team: false }], [{ login: 'mate', team: true }]]);
  assert.equal(before.fingerprint, after.fingerprint);
});

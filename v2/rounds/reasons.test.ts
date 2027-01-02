import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { FollowStore, type Observation } from '../follow/store.js';
import { changeInbox, inbox } from '../server/inbox.js';
import { stableScope } from './journal.js';
import { askAgain, ciState, pullFacts } from './reasons.js';
import type { PartName, PartState, SetUp } from './setup.js';

const head = 'a'.repeat(40), older = 'b'.repeat(40), hour = 3600_000;
const now = Date.UTC(2026, 11, 1, 12);
const before = (minutes: number) => now - minutes * 60_000;
const open = (triage: Observation['triage'], extra: Partial<Observation> = {}): Observation => ({ at: now, head, state: 'open', draft: false,
  checks: 'SUCCESS', reviews: 'r', comments: 'c', headSeen: { at: before(300) }, triage, ...extra });
const agreed = { kind: 'workflow', head, at: before(200) };
const ids = (o: Observation, decision?: typeof agreed) => pullFacts(o, decision, true, now).map(f => f.group + ':' + f.id);

test('ready needs a decision on the current commit that nobody answered', () => {
  const decision = { value: 'comments' as const, at: before(60), head };
  assert.deepEqual(ids(open({ decision })), ['ready:ready']);
  assert.match(pullFacts(open({ decision }, { checks: 'ACTION_REQUIRED', awaiting: 8 }), undefined, true, now)[0].why, /with comments\. CI has not run, 8 CI runs wait for approval/);
  assert.deepEqual(ids(open({ decision, unread: true })), []);
  assert.deepEqual(ids(open({ decision: { ...decision, head: null } })), ['wrong:unproven']);
  assert.deepEqual(ids(open({ decision: { ...decision, head: older } })), ['author:pushed']);
  assert.deepEqual(ids(open({ decision, teamReview: { at: before(10), head }, team: before(10) })), []);
  assert.deepEqual(ids(open({ decision }, { state: 'merged' })), []);
  assert.deepEqual(ids(open({ decision }, { draft: true })), []);
});

test('replies, pushes and everything that went wrong are separate reasons with a start', () => {
  const lost = open({ asked: [{ at: before(121), trusted: false }], pending: true });
  assert.deepEqual(pullFacts(lost, undefined, true, now).map(f => [f.id, f.at]), [['lost', before(1)]]);
  assert.match(pullFacts(lost, undefined, true, now)[0].why, /outside your team/);
  assert.deepEqual(ids(open({ asked: [{ at: before(119), trusted: true }], pending: true })), []);
  assert.deepEqual(ids(open({ team: before(50), author: before(20) })), ['author:reply']);
  assert.deepEqual(ids(open({ team: before(20), author: before(50) })), []);
  assert.deepEqual(ids(open({ author: before(20) })), []);
  assert.deepEqual(ids(open({ decision: { value: 'changes', at: before(60), head } })), ['wrong:changes']);
  assert.deepEqual(ids(open({ decision: { value: 'changes', at: before(60), head }, author: before(5) })), ['author:reply']);
  assert.deepEqual(ids(open({ teamReview: { at: before(400), head: older }, team: before(400) })), ['author:pushed']);
  // Failed checks matter once a review was agreed. A new PR is asked about anyway.
  assert.deepEqual(ids(open({ pending: true, asked: [{ at: before(5), trusted: true }] }, { checks: 'FAILURE' }), agreed), ['wrong:ci']);
  assert.deepEqual(ids(open({}, { checks: 'FAILURE' })), []);
  assert.deepEqual(ids(open({}), agreed), ['wrong:unasked']);
  assert.deepEqual(ids(open({}), { ...agreed, at: before(5) }), []);
  assert.deepEqual(pullFacts(open({}), agreed, false, now), []);
});

test('a skipped PR stays quiet until someone pushes, comments or reviews', () => {
  const skip = { kind: 'skip', head, at: before(100) };
  assert.deepEqual(ids(open({ decision: { value: 'ready', at: before(200), head } }, { checks: 'FAILURE' }), skip), []);
  assert.deepEqual(ids(open({ author: before(50) }), skip), ['author:reply']);
  assert.deepEqual(ids(open({}, { head: older, headSeen: { at: before(50) } }), skip), ['author:pushed']);
  assert.deepEqual(ids(open({ decision: { value: 'ready', at: before(50), head } }), skip), ['ready:ready']);
});

test('CI wording never calls a run that has not started a pass', () => {
  assert.equal(ciState({ checks: 'ACTION_REQUIRED', awaiting: 1 }), 'CI has not run, 1 CI run waits for approval');
  assert.equal(ciState({ checks: 'FAILURE', awaiting: 2, failed: { count: 1, jobs: [{ name: 'lint' }] } }), 'CI failed: lint, 2 CI runs wait for approval');
  assert.equal(ciState({ checks: 'unknown' }), 'CI has not reported');
});

test('reasons join the inbox for rounds only, and Done covers one occurrence', t => {
  const dir = mkdtempSync(join(tmpdir(), 'reasons-'));
  const store = PlanningStore.create(join(dir, 'planning.sqlite'));
  const sources = { store, inboxFile: join(dir, 'pr-inbox.sqlite'), workFile: join(dir, 'work-inbox.sqlite') };
  const db = new DatabaseSync(sources.inboxFile);
  const follow = new FollowStore(db);
  t.after(() => { db.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.apply({ action: 'create-space', spaceId: 's', title: 'Garden', operation: 's', repositories: ['team/garden'],
    logins: { own: ['robin'], internal: ['kim-soil'], reviewBots: ['garden-bot'] } });
  for (const number of [1, 2]) {
    const id = 't' + number;
    store.createAndPlace({ action: 'create', id, title: 'PR ' + number, kind: 'task', operation: id }, 's', 'p' + id);
    const pr = { repoId: 'R', repo: 'team/garden', number };
    follow.follow(pr, id);
    follow.observe(pr, open({ decision: { value: 'ready', at: Date.now() - hour, head } },
      { at: Date.now(), base: 'main', merged: false, author: number === 1 ? 'sprout' : 'kim-soil' }));
    store.applyPrRequirement({ action: 'link-pr', operation: 'l' + id, taskId: id, spaceId: 's', revision: 0, pr: { ...pr, forge: 'github.com' }, kind: 'tracking' });
  }
  assert.deepEqual(inbox(sources).needs, []);
  const scope = stableScope('operator', 's', 'R');
  store.writeBatch(() => {
    store.roundCheckpoint(scope + ':alias', JSON.stringify('team/garden'));
    store.roundLog().open(scope, { roundId: 'one', repoId: 'R', since: 0, until: 1, queue: [] }, 1);
  });
  const [row, ...rest] = inbox(sources).needs;
  assert.deepEqual([row.task, row.observed, row.pull?.label, rest.length], ['t1', true, 'team/garden#1', 0]);
  const { undo } = changeInbox(sources, { action: 'done', space: 's', task: 't1', ...row.done });
  assert.deepEqual(inbox(sources).needs, []);
  changeInbox(sources, undo);
  assert.equal(inbox(sources).needs.length, 1);
  // An agent's request about the same PR goes first, even when it is newer. Done returns the reason.
  store.report({ spaceId: 's', itemId: 't1', stage: 'Waiting', agent: 'Claude', note: 'Asked', needs: 'Pick a label', revision: 0 });
  const [asked, ...others] = inbox(sources).needs;
  assert.deepEqual([asked.why, asked.title, asked.more, asked.also, others.length], ['Pick a label', '#1 PR 1', 1, undefined, 0]);
  changeInbox(sources, { action: 'done', space: 's', task: 't1', ...asked.done });
  assert.deepEqual(inbox(sources).needs, [{ ...row, title: '#1 PR 1' }]);
  changeInbox(sources, { action: 'done', space: 's', task: 't1', ...row.done });
  follow.observe({ repoId: 'R', number: 1 }, open({ decision: { value: 'ready', at: Date.now(), head } }, { at: Date.now() + 1, base: 'main', merged: false }));
  assert.equal(inbox(sources).needs.length, 1, 'a later decision asks again');
});

test('a set-up part that did not happen shows until it is done, GitHub shows it or the commit changes', () => {
  const setUp = (part: PartName, state: PartState, at: number, allowed = true): SetUp =>
    ({ space: 's', repoId: '1', repo: 'a/b', number: 1, head, agreedAt: agreed.at, roundId: 'r', parts: [{ part, state, at, allowed }] });
  const shown = (o: Observation, s: SetUp) => pullFacts(o, agreed, false, now, s).map(f => f.id);
  assert.deepEqual(shown(open({}), setUp('bot', 'not started', before(20))), ['setup']);
  assert.deepEqual(shown(open({}), setUp('bot', 'not started', before(5))), []);
  assert.deepEqual(shown(open({}), setUp('bot', 'failed', before(1))), ['setup']);
  assert.deepEqual(shown(open({}), setUp('bot', 'done', before(20))), []);
  assert.deepEqual(shown(open({ pending: true, asked: [{ at: before(10), trusted: true }] }), setUp('bot', 'not started', before(20))), []);
  assert.deepEqual(shown(open({}), setUp('post', 'not started', before(20))), ['setup']);
  // Only our own review of this commit, written after the answer, shows that it was posted.
  const reviewed = (teamReview: NonNullable<Observation['triage']>['teamReview']) => shown(open({ teamReview }), setUp('post', 'failed', before(20)));
  assert.deepEqual(reviewed({ at: before(1), head, own: true }), []);
  for (const other of [{ at: before(1), head }, { at: before(300), head, own: true as const }, { at: before(1), head: older, own: true as const }]) assert.ok(reviewed(other).includes('setup'));
  assert.deepEqual(shown(open({}), setUp('close', 'not started', before(20))), ['setup']);
  // A draft is no promise any more. The pull request is asked about again.
  assert.deepEqual(shown(open({}), setUp('draft', 'not started', before(130))), []);
  assert.deepEqual(shown(open({}, { awaiting: 2, checks: 'ACTION_REQUIRED' }), setUp('ci', 'not started', before(20), false)), ['setup']);
  assert.deepEqual(shown(open({}, { awaiting: 0 }), setUp('ci', 'not started', before(20), false)), []);
  assert.deepEqual(shown(open({}, { head: older }), setUp('bot', 'failed', before(20))), []);
  // Only a yes to the bot can leave the bot unasked.
  const unasked = (s: SetUp) => pullFacts(open({}), agreed, true, now, s).map(f => f.id);
  assert.deepEqual(unasked(setUp('post', 'done', before(20))), []);
  assert.deepEqual(unasked(setUp('bot', 'done', before(20))), ['unasked']);
});

test('the answer of the bot brings back only what waited for it', () => {
  const o = open({ decision: { value: 'changes', at: before(5), head } });
  const again = (outcome: string | null, kind = 'setup') => askAgain(o, { ...agreed, kind, outcome });
  assert.equal(again('bot'), 'The review bot answered');
  assert.equal(again(null), 'The review bot answered', 'a yes from before drafts came first');
  assert.equal(again('post'), undefined);
  assert.equal(again('close'), undefined);
  assert.equal(again(null, 'skip'), 'The review bot decided after you chose Later');
});

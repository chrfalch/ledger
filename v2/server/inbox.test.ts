import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { Report } from '../core/progress.js';
import { PlanningStore } from '../core/planning.js';
import type { PrLink } from '../core/pr-requirements.js';
import { runLocal } from '../client/workspace.js';
import { FollowStore, type Observation } from '../follow/store.js';
import { postNotice } from '../follow/work.js';
import { catchup } from './catchup.js';
import { changes } from './changes.js';
import { changeInbox, inbox, sentences } from './inbox.js';
import { pullFor } from '../follow/reference.js';

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-'));
  const file = join(dir, 'planning.sqlite');
  const store = PlanningStore.create(file);
  const sources = { store, inboxFile: join(dir, 'pr-inbox.sqlite'), workFile: join(dir, 'work-inbox.sqlite') };
  const db = new DatabaseSync(sources.inboxFile);
  const follow = new FollowStore(db);
  t.after(() => { db.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const spaceId of ['one', 'two']) store.apply({ action: 'create-space', spaceId, title: 'Space ' + spaceId, operation: spaceId });
  for (const [id, space] of [['a', 'one'], ['b', 'one'], ['c', 'one'], ['x', 'two']])
    store.createAndPlace({ action: 'create', id, title: 'Task ' + id, kind: 'task', operation: 'new-' + id }, space, 'place-' + id);
  const revisions = new Map<string, number>();
  function report(itemId: string, stage: Report['stage'], extra: Partial<Report> = {}, spaceId = itemId === 'x' ? 'two' : 'one') {
    const key = spaceId + itemId;
    const revision = store.report({ itemId, spaceId, stage, agent: 'Claude', note: 'Note ' + itemId, revision: revisions.get(key) ?? 0, ...extra });
    revisions.set(key, revision);
    return revision;
  }
  const read = () => inbox(sources);
  const ids = () => { const { needs, ready, stuck } = read(); return [needs, ready, stuck].map(rows => rows.map(r => r.task)); };
  return { dir, file, store, sources, follow, report, read, ids };
}
const review = { reviewer: 'operator' as const, check: 'Try the new build', evidence: 'Tests pass' };
const pr = { repo: 'team/app', repoId: 'team', number: 7 };
const seen: Observation = { at: 1, state: 'open', head: '123456789', checks: 'PENDING', reviews: 'a', comments: 'a',
  reviewStates: [], reviewFingerprints: [] };

test('current requests in every space are listed once, and later reports clear them', t => {
  const f = setup(t);
  assert.deepEqual(f.ids(), [[], [], []]);
  f.report('a', 'Waiting', { needs: 'Pick a reviewer' });
  f.report('b', 'Blocked');
  f.report('c', 'Review', { review: { ...review, reviewer: 'independent' } });
  f.report('x', 'Review', { review });
  assert.deepEqual(f.ids(), [['a', 'x'], [], ['b']]);
  const [first, second] = f.read().needs;
  assert.deepEqual([first.why, first.by, first.space, first.done], ['Pick a reviewer', 'Claude', 'one', { kind: 'report', key: 1 }]);
  assert.equal(second.why, 'Review: Try the new build');
  // Reading or marking the unread updates changes nothing here.
  changeInbox(f.sources, { action: 'seen', spaces: changes(f.sources)!.spaces });
  assert.deepEqual(f.ids(), [['a', 'x'], [], ['b']]);
  // The wait is counted from the first of several reports with the same request.
  f.report('a', 'Working', { needs: 'Pick a reviewer' });
  assert.equal(f.read().needs[0].at, first.at);
  f.report('b', 'Blocked', { needs: 'Start the build' });
  assert.deepEqual(f.ids(), [['a', 'x', 'b'], [], []]);
  f.report('a', 'Working');
  f.report('x', 'Verified');
  assert.deepEqual(f.ids(), [['b'], [], []]);
  f.store.setSpaceRemoved('one', f.store.listSpaces()[0].revision, true);
  assert.deepEqual(f.ids(), [[], [], []]);
});

test('done covers one exact report, is visible to agents and can be undone', t => {
  const f = setup(t);
  const key = f.report('a', 'Blocked', { needs: 'Start the build' });
  const entry = { space: 'one', task: 'a', kind: 'report', key };
  const unread = changes(f.sources, undefined, 'one')!.spaces;
  assert.equal(unread.length, 1);
  const { undo } = changeInbox(f.sources, { action: 'done', ...entry });
  // Neither a need nor stuck, and its own unread mark is gone too.
  assert.deepEqual(f.ids(), [[], [], []]);
  assert.deepEqual(changes(f.sources, undefined, 'one')!.spaces, []);
  assert.ok(f.store.view('one')!.entries.find(e => e.item.id === 'a')!.updates![0].operatorDone);
  assert.ok(f.store.reportHistory('one', 'a')[0].operatorDone);
  const agent = catchup(f.sources, 'one', {}, 'secret');
  assert.deepEqual(agent.operatorDone!.map(({ task, needs, reportRevision }) => [task, needs, reportRevision]), [['a', 'Start the build', 1]]);
  // A repeated click changes nothing, so its undo restores nothing extra.
  assert.deepEqual(changeInbox(f.sources, { action: 'done', ...entry }).undo, { ...undo, attention: [] });
  assert.deepEqual(changeInbox(f.sources, undo), {});
  assert.deepEqual(f.ids(), [['a'], [], []]);
  assert.deepEqual(changes(f.sources, undefined, 'one')!.spaces, unread);
  changeInbox(f.sources, { action: 'done', ...entry });
  // The same request in a new report asks again.
  f.report('a', 'Blocked', { needs: 'Start the build' });
  assert.deepEqual(f.ids(), [['a'], [], []]);
  assert.equal(catchup(f.sources, 'one', {}, 'secret').operatorDone, undefined);
  assert.throws(() => changeInbox(f.sources, { action: 'done', ...entry }), /Inbox entry changed/);
  assert.throws(() => changeInbox(f.sources, { action: 'done', ...entry, space: 'two' }), /Inbox entry changed/);
  assert.throws(() => changeInbox(f.sources, { action: 'done', ...entry, kind: 'other' }), /Invalid receipt/);
});

test('ready lists only planned tasks without newer work, until started or dismissed', t => {
  const f = setup(t);
  f.store.apply({ action: 'add-dependency', taskId: 'b', dependsOn: 'a', revision: 0, operation: 'ab' });
  f.store.apply({ action: 'add-dependency', taskId: 'c', dependsOn: 'a', revision: 0, operation: 'ac' });
  f.report('c', 'Waiting');
  f.report('a', 'Verified');
  assert.deepEqual(f.ids(), [[], ['b'], []]);
  assert.deepEqual(f.read().updates.map(u => [u.task, u.lines[0].text]), [['c', 'All prerequisite tasks verified']]);
  // Seen is not dismissed.
  changeInbox(f.sources, { action: 'seen', spaces: changes(f.sources)!.spaces });
  assert.deepEqual(f.ids(), [[], ['b'], []]);
  const { undo } = changeInbox(f.sources, { action: 'done', space: 'one', task: 'b', ...f.read().ready[0].done });
  assert.deepEqual(f.ids(), [[], [], []]);
  changeInbox(f.sources, undo);
  assert.deepEqual(f.ids(), [[], ['b'], []]);
  f.store.apply({ action: 'create-row', parentId: 'b', rowId: 'row', revision: 0, title: 'Part', operation: 'row' });
  f.store.apply({ action: 'promote-row', parentId: 'b', rowId: 'row', revision: 1, childId: 'part', operation: 'promote' });
  f.store.apply({ action: 'add-placement', spaceId: 'one', itemId: 'part', revision: 0, operation: 'part' });
  f.report('part', 'Working');
  assert.deepEqual(f.ids(), [[], [], []]);
});

test('other updates are counted in plain sentences, and mark seen can be undone exactly', t => {
  const f = setup(t);
  f.follow.follow(pr, 'a');
  f.follow.observe(pr, seen);
  f.follow.observe(pr, { ...seen, at: 2, checks: 'FAILURE' });
  f.follow.observe(pr, { ...seen, at: 3, checks: 'SUCCESS', comments: 'b' });
  postNotice(f.sources.workFile, { id: 'n', space: 'two', task: 'x', kind: 'question', message: 'Which name?' });
  f.report('a', 'Waiting', { needs: 'Pick a reviewer' }, 'one');
  f.report('b', 'Blocked');
  const before = f.read();
  assert.deepEqual(before.updates.map(u => [u.task, u.lines.map(l => l.text)]), [
    ['a', ['New comments on #7', 'Checks passed on #7', 'Now following #7']], ['x', ['Question: Which name?']]]);
  assert.equal(before.count, 4);
  // The blocked signal is the stuck row itself, so it is not counted twice.
  assert.ok(!JSON.stringify(before.receipts).includes('attention'));
  const { undo } = changeInbox(f.sources, { action: 'seen', spaces: before.receipts });
  const after = f.read();
  assert.deepEqual([after.count, after.updates, after.receipts], [0, [], []]);
  assert.deepEqual([after.needs, after.stuck], [before.needs, before.stuck]);
  f.follow.observe(pr, { ...seen, at: 4, state: 'merged', checks: 'SUCCESS', comments: 'b' });
  changeInbox(f.sources, { action: 'seen', spaces: f.read().receipts });
  changeInbox(f.sources, undo);
  // The later merge stays seen. Only the rows of the first click come back.
  assert.ok(!JSON.stringify(f.read().updates).includes('merged'));
  assert.throws(() => changeInbox(f.sources, { action: 'undo-seen', undo: { work: ['1'], pr: [], attention: [] } }), /Invalid receipt/);
});

test('a request points at a PR only when exactly one linked PR can be meant', () => {
  const link = (repo: string, number: number, removed = false) => ({ pr: { repo, number }, removed }) as PrLink;
  const links = [link('team/app', 7), link('team/lib', 8), link('team/lib', 9, true)];
  const label = (text: string, list = links) => pullFor(text, list)?.label;
  assert.equal(label('Mark #7 ready'), 'team/app#7');
  assert.equal(label('Merge https://github.com/team/lib/pull/8'), 'team/lib#8');
  assert.equal(label('Look at team/other#7'), undefined);
  assert.equal(label('Compare #7 and #8'), undefined);
  assert.equal(label('Reopen #9'), undefined);
  assert.equal(label('Mark the PR ready'), undefined);
  assert.equal(label('Mark the PR ready', links.slice(0, 1)), 'team/app#7');
  assert.equal(label('Start a build', links.slice(0, 1)), undefined);
  assert.equal(pullFor('Mark #7 ready', links)!.url, 'https://github.com/team/app/pull/7');
});

test('a draft change is not described as a reopened PR', () => {
  const detail = { label: 'team/app#7', url: 'u', text: 'Changed state', kind: 'observe' as const, state: 'open' as const, changes: ['state'] };
  assert.equal(sentences({ ...detail, draft: false })[0][1], '#7 is ready for review');
  assert.equal(sentences({ ...detail, draft: true })[0][1], '#7 is a draft again');
  assert.equal(sentences({ ...detail, text: 'Reopened · open' })[0][1], '#7 reopened');
});

test('the read-only command lists the same rows for agents', t => {
  const f = setup(t);
  f.report('a', 'Waiting', { needs: 'Pick a reviewer' });
  const { data } = runLocal([f.file, 'inbox']) as { data: { needs: { task: string; why: string; link: string }[] } };
  assert.deepEqual(data.needs.map(({ task, why, link }) => [task, why, link]), [['a', 'Pick a reviewer', '#one?task=a']]);
});

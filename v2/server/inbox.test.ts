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
import { observedPrs } from './pr-inbox.js';
import { changeInbox, inbox, inboxSummary, sentences } from './inbox.js';
import { lead } from '../canvas/leadText.js';
import { stableScope } from '../rounds/journal.js';
import { pullFor } from '../follow/reference.js';
import { repeat, startReviewer } from '../procedures/repeat.js';
import type { Definition, Preview } from '../procedures/types.js';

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

test('dismissing a ready task without a signal covers only that time it is ready', t => {
  const f = setup(t);
  f.report('a', 'Verified');
  f.store.apply({ action: 'add-dependency', taskId: 'b', dependsOn: 'a', revision: 0, operation: 'ab' });
  const dismiss = () => changeInbox(f.sources, { action: 'done', space: 'one', task: 'b', ...f.read().ready[0].done });
  const { undo } = dismiss();
  assert.deepEqual(f.ids()[1], []);
  changeInbox(f.sources, undo);
  assert.deepEqual(f.ids()[1], ['b']);
  dismiss();
  // A new report on the finished work before it changes nothing.
  f.report('a', 'Verified');
  assert.deepEqual(f.ids()[1], []);
  f.store.apply({ action: 'remove-dependency', taskId: 'b', dependsOn: 'a', revision: 1, operation: 'not-ab' });
  f.store.apply({ action: 'add-dependency', taskId: 'b', dependsOn: 'a', revision: 2, operation: 'ab-again' });
  assert.deepEqual(f.ids()[1], ['b']);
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

const head = 'a'.repeat(40);
const open = (extra: Partial<Observation> = {}): Observation => ({ ...seen, at: Date.now() - 9, head, draft: false, base: 'main', merged: false, ...extra });
// A review run of one pull request: its tracking card "a" and three steps in space "one".
function review7(t: TestContext, tracking = true, more: Definition['plan']['children'] = []) {
  const f = setup(t);
  f.store.apply({ action: 'rename-space', spaceId: 'one', title: 'Space one', revision: 1, repositories: [pr.repo], operation: 'repositories' });
  f.store.apply({ action: 'rename', id: 'a', title: 'Keep the rain map sharp', revision: 1, operation: 'name-a' });
  const link = (taskId: string, number = pr.number, spaceId = 'one', kind: 'tracking' | 'delivery' = 'tracking') => f.store.applyPrRequirement({ action: 'link-pr',
    operation: ['link', taskId, number].join('-'), spaceId, taskId, revision: 0, pr: { ...pr, number, forge: 'github.com' }, kind,
    ...(kind === 'delivery' && { condition: 'merge', base: 'main' }) });
  if (tracking) link('a');
  const definition: Definition = { spaceId: 'one', spaceTitle: 'Space one', id: 'd'.repeat(64), version: 1, fields: ['repo', 'pr', 'head'], includes: [],
    reviewer: { repo: pr.repo, role: 'reviewer', context: 'sdk-duty' }, plan: { key: 'root', title: 'Review', containerOnly: true, children: [
      { key: 'check', title: 'Ask for a second look', step: { when: 'A second look is needed', decider: 'operator' } },
      { key: 'merged', title: 'Note the merge', step: { decider: 'ledger', signal: 'pr-merged' } },
      { key: 'draft', title: 'Draft the answer' },
      { key: 'post', title: 'Post the answer', dependsOn: ['draft'] },
      { key: 'notes', title: 'File the notes', dependsOn: ['draft'], step: { when: 'There is something to file', decider: 'operator' } }, ...more!] } };
  const run = f.store.writeBatch(() => {
    f.store.appendWorkflow('operator', 'version', definition.id, '1', definition);
    return startReviewer(f.store, 'operator', 'one', definition.id, 1, { repo: pr.repo, pr: 'https://github.com/team/app/pull/7', head }, 'start',
      { repoId: pr.repoId, number: pr.number, ...(tracking && { trackingTaskId: 'a' }) });
  });
  const step = Object.fromEntries(Object.entries(run.keys).map(([id, key]) => [key, id])) as Record<'root' | 'check' | 'merged' | 'draft' | 'post' | 'notes' | 'undo' | 'send', string>;
  function decide(task: string, decision: 'skip' | 'approve', revision = 0) {
    const request = { action: 'decide', taskId: task, revision, decision, reason: 'Seen' };
    const { digest } = repeat(f.store, 'operator', 'one', request, 'operator') as Preview;
    repeat(f.store, 'operator', 'one', { ...request, confirm: digest }, 'operator');
  }
  const skip = (task: string) => decide(task, 'skip');
  // What the card itself says. Its tone is "needs" when it asks the operator for something.
  const card = (task: string) => {
    const view = f.store.canvasSnapshot('one', links => observedPrs(f.sources.inboxFile, links))!;
    return lead(view, view.entries.find(e => e.item.id === task)!);
  };
  // Pull requests from outside get observed reasons once the repository has rounds.
  function rounds() {
    f.store.writeBatch(() => {
      const scope = stableScope('operator', 'one', pr.repoId);
      f.store.roundCheckpoint(scope + ':alias', JSON.stringify(pr.repo));
      f.store.roundLog().open(scope, { roundId: 'first', repoId: pr.repoId, since: 0, until: 1, plan: { definitionId: null, version: 0 }, queue: [] }, 1);
    });
  }
  function observeReady(number: number, task: string, at = Date.now() - 3_600_000) {
    f.follow.follow({ ...pr, number }, task);
    f.follow.observe({ ...pr, number }, open({ author: 'sprout', headSeen: { at: at - 1000 }, triage: { decision: { value: 'ready', at, head } } }));
  }
  return { ...f, step, skip, decide, link, card, rounds, observeReady };
}

test('a skipped step asks nothing, and neither does its stuck report', t => {
  const f = review7(t);
  f.report(f.step.check, 'Waiting', { needs: 'Skip this step' });
  // The same step also waits for the operator's decision, which is older.
  assert.deepEqual(f.read().needs.map(r => [r.task, r.more]), [[f.step.check, 1]]);
  f.skip(f.step.check);
  assert.deepEqual(f.ids(), [[], [], []]);
  const g = review7(t);
  g.report(g.step.check, 'Blocked');
  g.skip(g.step.check);
  assert.deepEqual(g.read().stuck, []);
});

test('a skipped step that applies again brings its request back', t => {
  const f = review7(t, false);
  f.skip(f.step.check);
  f.link(f.step.merged);
  f.follow.follow(pr, f.step.merged);
  f.follow.observe(pr, open());
  f.report(f.step.merged, 'Waiting', { needs: 'Say who merges this' });
  const asks = () => f.read().needs.map(r => r.why).filter(why => why === 'Say who merges this');
  assert.equal(asks().length, 1);
  f.follow.observe(pr, open({ state: 'closed', at: Date.now() - 8 }));
  assert.equal(asks().length, 0);
  f.follow.observe(pr, open({ at: Date.now() - 7 }));
  assert.equal(asks().length, 1);
});

test('a request ends with automatic completion, before the host writes it down', t => {
  const f = review7(t);
  f.link('b', 8, 'one', 'delivery');
  f.store.applyPrRequirement({ action: 'set-pr-handoff', operation: 'handoff', spaceId: 'one', taskId: 'b', revision: 0, localWorkComplete: true });
  f.follow.follow({ ...pr, number: 8 }, 'b');
  f.follow.observe({ ...pr, number: 8 }, open());
  f.report('b', 'Waiting', { needs: 'Merge #8' });
  assert.deepEqual(f.ids()[0].filter(id => id === 'b'), ['b']);
  f.follow.observe({ ...pr, number: 8 }, open({ state: 'merged', merged: true, at: Date.now() - 8 }));
  assert.deepEqual(f.ids()[0].filter(id => id === 'b'), []);
});

test('steps of a finished or abandoned run ask nothing', t => {
  for (const stage of ['Abandoned', 'Archived'] as const) {
    const f = review7(t);
    f.report(f.step.draft, 'Waiting', { needs: 'Read the draft' });
    f.report(f.step.post, 'Blocked');
    // The open decision of the first step has its own row.
    assert.deepEqual([f.read().needs.length, f.read().stuck.length], [2, 1]);
    const asking = [f.step.check, f.step.draft];
    assert.deepEqual(asking.map(task => f.card(task).tone), ['needs', 'needs']);
    f.report(f.step.root, stage);
    assert.deepEqual(f.ids(), [[], [], []]);
    // The cards say the same.
    assert.deepEqual([...asking, f.step.post].map(task => f.card(task).state), ['run-over', 'run-over', 'run-over']);
  }
});

test('a pull request has one row in a space, which keeps every request within reach', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => ++now);
  const f = review7(t);
  f.skip(f.step.check);
  f.report(f.step.draft, 'Waiting', { needs: 'Read the draft' });
  f.report(f.step.root, 'Waiting', { needs: 'Say if this is still wanted' });
  f.report('a', 'Waiting', { needs: 'Pick a reviewer' });
  // The same pull request in another space, and another one here, are separate.
  f.link('x', 7, 'two');
  f.report('x', 'Waiting', { needs: 'Tell the other team' });
  f.link('c', 9);
  f.report('c', 'Waiting', { needs: 'Pick a date' });
  const rows = f.read().needs;
  assert.deepEqual(rows.map(r => [r.task, r.title, r.step, r.more]), [
    [f.step.draft, '#7 Keep the rain map sharp', 'Draft the answer', 2], ['x', '#7 Task x', undefined, undefined], ['c', '#9 Task c', undefined, undefined]]);
  assert.deepEqual(rows[0].also, [{ task: f.step.root, title: 'Review', why: 'Say if this is still wanted' },
    { task: 'a', title: 'Keep the rain map sharp', why: 'Pick a reviewer' }]);
  // Its unread signals stay with the row.
  assert.ok(!f.read().updates.some(u => u.task === 'a'));
  const { undo } = changeInbox(f.sources, { action: 'done', space: 'one', task: f.step.draft, ...rows[0].done });
  const [next] = f.read().needs;
  assert.deepEqual([next.task, next.title, next.step, next.more, next.also], [f.step.root, '#7 Keep the rain map sharp', undefined, 1, [{ task: 'a', title: 'Keep the rain map sharp', why: 'Pick a reviewer' }]]);
  assert.ok(!f.store.latestReports('one', ['a', f.step.root]).some(r => r.report.operatorDone));
  changeInbox(f.sources, undo);
  assert.deepEqual(f.read().needs, rows);
});

test('a card that already starts with the number does not repeat it, and a run without a card still has one', t => {
  const f = review7(t);
  f.store.apply({ action: 'rename', id: 'a', title: '#7 Keep the rain map sharp', revision: 2, operation: 'again' });
  f.report('a', 'Blocked');
  assert.equal(f.read().stuck[0].title, '#7 Keep the rain map sharp');
  const g = review7(t, false);
  g.skip(g.step.check);
  g.report(g.step.draft, 'Waiting', { needs: 'Read the draft' });
  assert.deepEqual(g.read().needs.map(r => [r.title, r.step]), [['#7 Review', 'Draft the answer']]);
  const { data } = runLocal([g.file, 'inbox']) as { data: { needs: { title: string; step: string }[] } };
  assert.deepEqual(data.needs.map(r => [r.title, r.step]), [['#7 Review', 'Draft the answer']]);
});

test('a skipped step whose earlier work is unfinished asks nothing, in the inbox and on its card', t => {
  const f = review7(t);
  f.skip(f.step.check);
  f.report(f.step.draft, 'Verified');
  f.report(f.step.notes, 'Waiting', { needs: 'Say where to file them' });
  assert.deepEqual([f.ids()[0], f.card(f.step.notes).tone], [[f.step.notes], 'needs']);
  f.skip(f.step.notes);
  f.report(f.step.draft, 'Working');
  assert.deepEqual(f.ids()[0], []);
  // The card still waits for the earlier work, so that the skip cannot jump over it.
  assert.deepEqual([f.card(f.step.notes).state, f.card(f.step.notes).tone], ['task', 'waiting']);
});

test('cards in two spaces never share a row', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => ++now);
  const f = review7(t);
  f.skip(f.step.check);
  f.store.apply({ action: 'add-placement', spaceId: 'two', itemId: 'c', revision: 0, operation: 'c-two' });
  f.link('c', 9, 'two');
  f.link('x', 9, 'two');
  f.report('c', 'Waiting', { needs: 'Pick a date' }, 'one');
  f.report('c', 'Waiting', { needs: 'Pick a place' }, 'two');
  f.report('x', 'Waiting', { needs: 'Tell the other team' });
  assert.deepEqual(f.read().needs.map(r => [r.space, r.task, r.why, r.more, r.also]), [
    ['one', 'c', 'Pick a date', undefined, undefined],
    ['two', 'c', 'Pick a place', 1, [{ task: 'x', title: 'Task x', why: 'Tell the other team' }]]]);
  const { needs } = inboxSummary(f.store, f.sources.inboxFile, r => r.space + '/' + r.task);
  assert.deepEqual(needs.map(r => [r.link, r.also?.map(other => other.link)]), [['one/c', undefined], ['two/c', ['two/x']]]);
  f.report('c', 'Blocked', {}, 'one');
  assert.deepEqual(f.read().stuck.map(r => [r.space, r.task]), [['one', 'c']]);
});

test('every row that a card loses to another card is written out with its own link', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => ++now);
  const f = review7(t, false);
  f.skip(f.step.check);
  f.link('b', 7);
  f.link('c', 7);
  f.rounds();
  f.observeReady(7, 'c');
  const [{ task: watched, why }] = f.read().needs;
  const other = watched === 'b' ? 'c' : 'b';
  f.report(watched, 'Blocked');
  f.report(other, 'Waiting', { needs: 'Pick a date' });
  f.report('a', 'Blocked');
  const { needs, stuck } = f.read();
  assert.deepEqual(needs.map(r => [r.task, r.why, r.more, r.also]), [[other, 'Pick a date', 1, [{ task: watched, title: 'Task ' + watched, why }]]]);
  assert.deepEqual(stuck.map(r => r.task), ['a']);
});

test('a step that waits for an answer in the workflow keeps its own row', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => ++now);
  const f = review7(t);
  f.report('a', 'Waiting', { needs: 'Pick a reviewer' });
  f.report(f.step.draft, 'Waiting', { needs: 'Read the draft' });
  assert.deepEqual(f.read().needs.map(r => [r.task, r.also]), [
    [f.step.check, undefined], ['a', [{ task: f.step.draft, title: 'Draft the answer', why: 'Read the draft' }]]]);
});

test('what someone asked goes first on a card with several pull requests', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => ++now);
  const f = review7(t);
  f.skip(f.step.check);
  f.rounds();
  f.link('c', 8);
  f.link('c', 9);
  f.observeReady(8, 'c');
  assert.equal(f.read().needs[0].observed, true);
  f.report('c', 'Waiting', { needs: 'Say which one goes first' });
  assert.deepEqual(f.read().needs.map(r => [r.task, r.why, r.more]), [['c', 'Say which one goes first', 1]]);
  // That request is not about one pull request, so another card of #8 keeps its own row.
  f.link('b', 8);
  f.report('b', 'Waiting', { needs: 'Pick a date' });
  assert.ok(f.read().needs.every(r => !r.also));
  assert.deepEqual(f.read().needs.map(r => r.why), ['Say which one goes first', 'Pick a date']);
});

test('a row that is ready to start names its pull request too', t => {
  const f = review7(t);
  // Ready steps are listed only for a run that was started without the repository's ID.
  const db = new DatabaseSync(f.file);
  db.exec('UPDATE run_summary SET repoId=NULL');
  db.close();
  f.store.apply({ action: 'add-dependency', taskId: 'b', dependsOn: 'c', revision: 0, operation: 'bc' });
  f.link('b', 9);
  f.report('c', 'Verified');
  f.report(f.step.draft, 'Verified');
  const ready = new Map(f.read().ready.map(r => [r.task, [r.title, r.step, r.name]]));
  assert.deepEqual(ready.get('b'), ['#9 Task b', undefined, 'Task b']);
  assert.deepEqual(ready.get(f.step.post), ['#7 Keep the rain map sharp', 'Post the answer', 'Post the answer']);
});

test('a closed pull request on the tracking card skips the merge step and asks for the next decision', t => {
  const f = review7(t, true, [{ key: 'undo', title: 'Undo the preparation', dependsOn: ['merged'], step: { when: 'Something has to be undone', decider: 'operator' } }]);
  f.skip(f.step.check);
  f.follow.follow(pr, 'a');
  f.follow.observe(pr, open());
  assert.deepEqual(f.ids()[0], []);
  f.follow.observe(pr, open({ state: 'closed', at: Date.now() - 8 }));
  assert.deepEqual([f.card(f.step.merged).state, f.card(f.step.undo).state], ['skipped', 'decision']);
  assert.deepEqual(f.read().needs.map(r => [r.task, r.why]), [[f.step.undo, 'Decide: Something has to be undone']]);
});

test('a merge that is the operator\'s turn is listed once what comes before it is verified, also by Ledger', t => {
  const f = review7(t);
  f.skip(f.step.check);
  for (const [task, number] of [['b', 8], ['c', 9]] as const) {
    f.link(task, number, 'one', 'delivery');
    f.store.applyPrRequirement({ action: 'set-pr-handoff', operation: 'handoff-' + task, spaceId: 'one', taskId: task, revision: 0, localWorkComplete: true });
    f.follow.follow({ ...pr, number }, task);
  }
  f.store.applyDeliveryOrder({ action: 'set-delivery-order', operation: 'order', spaceId: 'one', revision: 0, fulfilment: 'operator',
    source: { type: 'pr', taskId: 'b', repoId: pr.repoId, number: 8 }, prerequisites: [{ type: 'task', taskId: 'c' }] });
  f.follow.observe({ ...pr, number: 8 }, open({ reviewEvidence: { head, base: 'main', decision: 'APPROVED', submittedAt: 5, approvedAt: 5 } }));
  f.follow.observe({ ...pr, number: 9 }, open());
  assert.deepEqual([f.card('b').state, f.ids()[0]], ['order', []]);
  f.follow.observe({ ...pr, number: 9 }, open({ state: 'merged', merged: true, at: Date.now() - 8 }));
  assert.equal(f.card('b').state, 'merge-you');
  assert.deepEqual(f.read().needs.map(r => [r.task, r.why, r.title, r.pull?.label, r.done]), [['b', 'Merge #8', '#8 Task b', 'team/app#8', undefined]]);
});

test('a step that changes after its approval asks again, in the inbox too', t => {
  const f = review7(t, true, [{ key: 'send', title: 'Send the answer', step: { approvalRequired: true } }]);
  f.skip(f.step.check);
  assert.deepEqual(f.ids()[0], [f.step.send]);
  f.decide(f.step.send, 'approve');
  assert.deepEqual(f.ids()[0], []);
  f.store.apply({ action: 'rename', id: f.step.send, title: 'Send the answer twice', revision: f.store.get(f.step.send)!.revision, operation: 'send-twice' });
  assert.deepEqual([f.card(f.step.send).state, f.ids()[0]], ['approval', [f.step.send]]);
});

test('a finished step that is renamed after its approval asks nothing, as no answer is accepted', t => {
  const f = review7(t, true, [{ key: 'send', title: 'Send the answer', step: { approvalRequired: true } }]);
  f.skip(f.step.check);
  f.decide(f.step.send, 'approve');
  f.report(f.step.send, 'Verified');
  f.store.apply({ action: 'rename', id: f.step.send, title: 'Send the answer twice', revision: f.store.get(f.step.send)!.revision, operation: 'send-twice' });
  assert.throws(() => f.decide(f.step.send, 'approve', 1), /Workflow step already finished/);
  assert.notEqual(f.card(f.step.send).tone, 'needs');
  assert.deepEqual(f.ids()[0], []);
});

test('a dismissed step that is approved again is ready to start again', t => {
  for (const dependsOn of [undefined, ['draft']]) {
    const f = review7(t, true, [{ key: 'send', title: 'Send the answer', step: { approvalRequired: true }, ...(dependsOn && { dependsOn }) }]);
    // Ready steps are listed only for a run that was started without the repository's ID.
    const db = new DatabaseSync(f.file);
    db.exec('UPDATE run_summary SET repoId=NULL');
    db.close();
    f.report(f.step.draft, 'Verified');
    const row = () => f.read().ready.find(r => r.task === f.step.send);
    f.decide(f.step.send, 'approve');
    const { undo } = changeInbox(f.sources, { action: 'done', space: 'one', task: f.step.send, ...row()!.done });
    assert.equal(row(), undefined);
    // Its unread signal went with the row, and comes back with it.
    assert.ok(!f.read().updates.some(u => u.task === f.step.send));
    changeInbox(f.sources, undo);
    assert.ok(row());
    changeInbox(f.sources, { action: 'done', space: 'one', task: f.step.send, ...row()!.done });
    f.store.apply({ action: 'rename', id: f.step.send, title: 'Send the answer twice', revision: f.store.get(f.step.send)!.revision, operation: 'send-twice' });
    assert.ok(f.ids()[0].includes(f.step.send));
    f.decide(f.step.send, 'approve', 1);
    assert.ok(row());
  }
});

test('a request that also names another pull request keeps its own row, linked or not', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => ++now);
  const f = review7(t);
  f.skip(f.step.check);
  f.report('a', 'Waiting', { needs: 'Merge #7' });
  f.link('b', 7);
  for (const needs of ['Merge #8 before #7', 'Merge #7 after other/app#7', 'Merge https://github.com/team/app/pull/8 before #7']) {
    f.report('b', 'Waiting', { needs });
    assert.deepEqual(f.read().needs.map(r => [r.why, r.also]), [['Merge #7', undefined], [needs, undefined]]);
  }
  f.report('b', 'Waiting', { needs: 'Merge team/app#7 today' });
  assert.deepEqual(f.read().needs.map(r => r.also?.map(other => other.why)), [['Merge team/app#7 today']]);
});

test('a card with two pull requests is not joined, and its row, text and link name the same one', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => ++now);
  const f = review7(t);
  f.skip(f.step.check);
  f.link('a', 8, 'one', 'delivery');
  f.report(f.step.draft, 'Waiting', { needs: 'Read the draft' });
  f.report('a', 'Waiting', { needs: 'Merge #8' });
  const rows = () => f.read().needs.map(r => [r.task, r.title, r.why, r.pull?.label, r.also]);
  const step = [f.step.draft, '#7 Keep the rain map sharp', 'Read the draft', undefined, undefined];
  assert.deepEqual(rows(), [step, ['a', '#8 Keep the rain map sharp', 'Merge #8', 'team/app#8', undefined]]);
  // Without a number in the text nobody can say which one it is about.
  f.report('a', 'Waiting', { needs: 'Pick a reviewer' });
  assert.deepEqual(rows(), [step, ['a', 'Keep the rain map sharp', 'Pick a reviewer', undefined, undefined]]);
  // The text names another pull request than the card's only one.
  f.link('b', 9);
  f.link('c', 9);
  f.report('b', 'Waiting', { needs: 'Pick a date' });
  f.report('c', 'Waiting', { needs: 'Compare it with #12' });
  assert.deepEqual(rows().slice(2), [['b', '#9 Task b', 'Pick a date', undefined, undefined], ['c', 'Task c', 'Compare it with #12', undefined, undefined]]);
});

test('steps of a run that is over are not ready to start', t => {
  for (const stage of ['Abandoned', 'Archived'] as const) {
    const f = review7(t);
    const db = new DatabaseSync(f.file);
    db.exec('UPDATE run_summary SET repoId=NULL');
    db.close();
    f.report(f.step.draft, 'Verified');
    assert.deepEqual([f.ids()[1], f.card(f.step.post).state], [[f.step.post], 'ready']);
    f.report(f.step.root, stage);
    assert.deepEqual([f.ids()[1], f.card(f.step.post).state], [[], 'run-over']);
  }
});

test('an older database without run summaries keeps no request of an abandoned run', t => {
  const f = review7(t);
  f.report(f.step.draft, 'Waiting', { needs: 'Read the draft' });
  f.report(f.step.root, 'Abandoned');
  const db = new DatabaseSync(f.file);
  db.exec('DROP TABLE run_summary');
  db.close();
  const store = PlanningStore.openReadOnly(f.file);
  t.after(() => store.close());
  const { needs, ready, stuck } = inboxSummary(store, f.sources.inboxFile, r => r.task);
  assert.deepEqual([needs, ready, stuck], [[], [], []]);
});

test('the board is projected once for each space, however many requests it has', t => {
  const f = review7(t);
  let projections = 0;
  const run = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (this: DatabaseSync, sql: string) {
    if (sql.includes('s.title AS spaceTitle')) projections++;
    return run.call(this, sql);
  });
  const cost = () => { projections = 0; f.read(); return projections; };
  assert.equal(cost(), 2);
  for (const task of ['a', 'b', 'c']) f.report(task, 'Waiting', { needs: 'Look at ' + task });
  assert.equal(cost(), 2);
});

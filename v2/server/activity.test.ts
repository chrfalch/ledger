import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import type { Report } from '../core/progress.js';
import type { Detail } from '../follow/detail.js';
import { FollowStore, type Observation } from '../follow/store.js';
import { answerNotice, pending, postNotice } from '../follow/work.js';
import { activityFeed, pullSaid, type FeedEvent } from './activity.js';
import { allDiagnostics, changes } from './changes.js';
import { startFixtureServer } from './server.js';

const pr = { repo: 'team/app', repoId: 'team', number: 7 };
const seen: Observation = { at: 1, state: 'open', head: '123456789', checks: 'PENDING', reviews: 'a', comments: 'a',
  reviewStates: [], reviewFingerprints: [] };
const review = { reviewer: 'operator' as const, check: 'Try the new build', evidence: 'Tests pass' };

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'activity-'));
  const store = PlanningStore.create(join(dir, 'planning.sqlite'));
  const planning = new DatabaseSync(join(dir, 'planning.sqlite'));
  const sources = { store, inboxFile: join(dir, 'pr-inbox.sqlite'), workFile: join(dir, 'work-inbox.sqlite') };
  const prs = new DatabaseSync(sources.inboxFile);
  const follow = new FollowStore(prs);
  t.after(() => { prs.close(); planning.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const spaceId of ['one', 'two']) store.apply({ action: 'create-space', spaceId, title: 'Space ' + spaceId, operation: spaceId });
  for (const [id, space] of [['a', 'one'], ['b', 'one'], ['x', 'two']])
    store.createAndPlace({ action: 'create', id, title: 'Task ' + id, kind: 'task', operation: 'new-' + id }, space, 'place-' + id);
  const revisions = new Map<string, number>();
  /** Reports at a made-up time, so that the order does not depend on the clock. */
  function report(itemId: string, stage: Report['stage'], at: number, extra: Partial<Report> = {}, spaceId = itemId === 'x' ? 'two' : 'one') {
    const key = spaceId + itemId;
    const revision = store.report({ itemId, spaceId, stage, agent: 'Claude', note: 'Note', revision: revisions.get(key) ?? 0, ...extra });
    revisions.set(key, revision);
    planning.prepare('UPDATE progress SET at=? WHERE spaceId=? AND itemId=? AND revision=?').run(at, spaceId, itemId, revision);
  }
  const read = (space?: string, before?: number, limit?: number) => activityFeed(sources, space, before, limit)!;
  const texts = (space?: string) => read(space).events.map(line);
  return { dir, store, planning, sources, prs, follow, report, read, texts };
}
const line = ({ by, text, detail }: FeedEvent) => [[by, text].filter(Boolean).join(' '), detail].filter(Boolean).join(' | ');

test('a store without any report, PR or notice has an empty feed', t => {
  const f = setup(t);
  assert.deepEqual(f.read(), { events: [], unavailable: [] });
  assert.deepEqual(f.read('one').events, []);
  assert.equal(activityFeed(f.sources, 'missing'), undefined);
});

test('reports are sentences, and an older one never reads as the state now', t => {
  const f = setup(t);
  f.report('a', 'Working', 10);
  f.report('a', 'Waiting', 20);
  f.report('a', 'Waiting', 30, { needs: 'Mark #7 ready' });
  assert.deepEqual(f.texts('one'), ['Claude needs you: Mark #7 ready | Note', 'Claude was waiting | Note', 'Claude worked on it | Note']);
  assert.deepEqual(f.read('one').events.map(e => e.mark), ['needs', 'waiting', 'plain']);
  f.report('a', 'Review', 40, { review });
  f.report('b', 'Review', 41, { review: { ...review, reviewer: 'independent' } });
  assert.deepEqual(f.texts('one').slice(0, 3), ['Claude asked another agent to review it | Note', 'Claude asks you to review: Try the new build | Note',
    'Claude asked you: Mark #7 ready | Note']);
  f.report('a', 'Blocked', 50);
  assert.equal(f.texts('one')[0], 'Claude is blocked | Note');
  f.report('a', 'Verified', 60);
  assert.deepEqual(f.texts('one').slice(0, 2), ['Claude finished it | Note', 'Claude was blocked | Note']);
  // Requests, blocks and finished work stay on their own.
  for (const event of f.read('one').events) assert.equal(!!event.fold, /worked on it|waiting/.test(event.text));
});

test('a corrected report is gone, and the one before it is current again only if nothing replaced it', t => {
  const f = setup(t);
  f.report('a', 'Working', 10);
  f.report('a', 'Blocked', 20, { note: 'Wrong task' });
  f.report('a', 'Waiting', 30, { note: 'Right', hideRevisions: [2] } as Partial<Report>);
  assert.deepEqual(f.texts('one'), ['Claude is waiting | Right', 'Claude worked on it | Note']);
});

test('each space shows its own events, and all spaces show them once', t => {
  const f = setup(t);
  f.store.apply({ action: 'add-placement', spaceId: 'two', itemId: 'a', revision: 0, operation: 'share' });
  f.report('a', 'Working', 10);
  f.report('x', 'Verified', 20);
  f.follow.follow(pr, 'a');
  f.follow.observe(pr, { ...seen, at: 30 });
  assert.deepEqual(f.read().events.map(e => [e.space, e.task, e.title]), [['one', 'a', 'Task a'], ['two', 'x', 'Task x'], ['one', 'a', 'Task a']]);
  assert.deepEqual(f.texts('one'), ['Now following #7 | Open · Checks running', 'Claude worked on it | Note']);
  assert.deepEqual(f.read('two').events.map(e => e.task), ['a', 'x']);
  // A folded task keeps its events. A task that left the space takes them along.
  const place = f.store.getPlacement('two', 'x')!;
  assert.ok(!('removed' in place));
  f.store.apply({ ...place, action: 'update-placement', operation: 'fold', folded: true });
  assert.equal(f.read('two').events.length, 2);
  f.store.setSpaceRemoved('two', f.store.listSpaces().find(s => s.id === 'two')!.revision, true);
  assert.deepEqual(f.read().events.map(e => e.task), ['a', 'a']);
});

test('pages neither lose nor repeat an event, also when several have the same time', t => {
  const f = setup(t);
  for (const at of [10, 20, 20, 20, 30, 40, 40, 50]) f.report('a', 'Working', at);
  for (const at of [20, 40, 60]) f.report('x', 'Working', at);
  f.follow.follow(pr, 'b');
  for (const [i, at] of [15, 20, 45].entries()) f.follow.observe(pr, { ...seen, at, comments: 'c' + i });
  const whole = f.read().events.map(e => e.key);
  assert.equal(whole.length, 14);
  for (const limit of [1, 2, 3, 5, 14]) {
    const paged: string[] = [];
    let before: number | undefined;
    for (let page = 0; page < 20; page++) {
      const { events, nextBefore } = f.read(undefined, before, limit);
      paged.push(...events.map(e => e.key));
      before = nextBefore;
      if (before === undefined) break;
    }
    assert.deepEqual([...paged].sort(), [...whole].sort(), 'limit ' + limit);
  }
});

test('checks failed again only when the stored events prove it', t => {
  const f = setup(t);
  f.follow.follow(pr, 'a');
  let at = 0;
  const observe = (change: Partial<Observation>) => f.follow.observe(pr, { ...seen, ...change, at: at += 10 });
  const failed = { count: 1, jobs: [{ name: 'Unit tests', url: 'https://github.com/team/app/actions/runs/1/job/1' }] };
  const latest = () => f.read('one').events.filter(e => e.at === at).map(line);
  observe({});
  observe({ checks: 'FAILURE', failed });
  assert.deepEqual(latest(), ['Checks failed on #7 | Unit tests']);
  observe({ checks: 'FAILURE', failed, comments: 'b' });
  assert.deepEqual(latest(), ['Comments changed on #7'], 'the same result is not news');
  observe({ checks: 'PENDING', head: 'abcdef123' });
  observe({ checks: 'FAILURE', failed, head: 'abcdef123' });
  assert.deepEqual(latest(), ['Checks failed again on #7 | Unit tests']);
  observe({ checks: 'SUCCESS', head: 'abcdef123' });
  assert.deepEqual(latest(), ['Checks passed on #7']);
  observe({ checks: 'FAILURE', failed, head: 'fedcba321' });
  assert.ok(latest().includes('Checks failed on #7 | Unit tests'), 'a pass in between ends the row of failures');
  assert.ok(latest().includes('New commits on #7'));
});

test('a merge, a review and an unknown state say only what was seen', () => {
  const said = (detail: Partial<Detail>) => pullSaid({ label: 'team/app#7', text: '', kind: 'observe', ...detail } as Detail)
    .map(({ text, detail, mark }) => [text, detail, mark].filter(Boolean).join(' | '));
  assert.deepEqual(said({ changes: ['state'], state: 'merged' }), ['#7 was merged | good']);
  assert.deepEqual(said({ changes: ['state'], state: 'closed' }), ['#7 was closed without a merge | bad']);
  assert.deepEqual(said({ changes: ['reviews'], reviewStates: ['CHANGES_REQUESTED'], state: 'open' }), ['Changes requested on #7 | bad']);
  assert.deepEqual(said({ changes: ['reviews'], reviewStates: ['APPROVED'], state: 'open' }), ['#7 was approved | good']);
  assert.deepEqual(said({ kind: 'gap', changes: undefined }), ['#7 could not be checked | plain']);
  assert.deepEqual(said({ issue: true, changes: ['closed'] }), ['Issue #7 was closed | plain']);
});

test('subtasks, requests and notices are told, plan edits are not', t => {
  const f = setup(t);
  f.store.apply({ action: 'create-row', parentId: 'a', rowId: 'row', revision: 0, title: 'Check the icons', operation: 'row' });
  f.store.apply({ action: 'edit-row', parentId: 'a', rowId: 'row', revision: 1, title: 'Check all icons', completed: false, operation: 'edit' });
  assert.deepEqual(f.texts('one'), []);
  f.store.apply({ action: 'edit-row', parentId: 'a', rowId: 'row', revision: 2, title: 'Check all icons', completed: true, operation: 'done' });
  f.store.apply({ action: 'edit-row', parentId: 'a', rowId: 'row', revision: 3, title: 'Check every icon', completed: true, operation: 'later' });
  assert.deepEqual(f.texts('one'), ['Subtask checked off | Check all icons']);
  const question = { id: 'q', space: 'one', task: 'a', kind: 'question', message: 'Ship it?' } as const;
  postNotice(f.sources.workFile, question);
  assert.ok(f.texts('one').includes('Question: Ship it? | Not answered yet'));
  answerNotice(f.sources.workFile, 'q', 'Private answer');
  assert.ok(f.texts('one').includes('Question: Ship it? | Answered'));
  assert.doesNotMatch(JSON.stringify(f.read()), /Private answer/);
});

test('a number links only to a PR of its own task', t => {
  const f = setup(t);
  f.store.applyPrRequirement({ action: 'link-pr', operation: 'link', spaceId: 'one', taskId: 'a', revision: 0, pr: { forge: 'github.com', ...pr }, kind: 'tracking' });
  f.report('a', 'Working', 10, { note: 'Rebased #7 and #8' });
  f.report('b', 'Working', 20, { note: 'Waits for #7' });
  const [other, own] = f.read('one').events;
  assert.equal(other.links, undefined);
  assert.deepEqual(own.links, { '#7': 'https://github.com/team/app/pull/7' });
});

test('reading marks nothing as seen, and a broken source leaves the others', t => {
  const f = setup(t);
  f.report('a', 'Working', 10);
  f.follow.follow(pr, 'a');
  f.follow.observe(pr, seen);
  f.follow.observe(pr, { ...seen, at: 2, comments: 'b' });
  postNotice(f.sources.workFile, { id: 'n', space: 'one', task: 'a', kind: 'ready', message: 'Build ready' });
  const before = JSON.stringify(changes(f.sources));
  f.read();
  f.read('one');
  allDiagnostics(f.sources);
  assert.equal(JSON.stringify(changes(f.sources)), before);
  assert.equal(pending(f.sources.workFile).unread, 1);
  f.prs.exec('DROP TABLE github_changes');
  const { events, unavailable } = f.read();
  assert.deepEqual(unavailable, ['Pull requests']);
  assert.ok(events.some(e => e.text === 'worked on it'));
});

test('the raw log of all spaces has each line once, with its space', t => {
  const f = setup(t);
  f.store.apply({ action: 'add-placement', spaceId: 'two', itemId: 'a', revision: 0, operation: 'share' });
  f.report('a', 'Working', 10, { note: 'In one' });
  f.report('a', 'Working', 20, { note: 'In two' }, 'two');
  f.follow.follow(pr, 'a');
  f.follow.observe(pr, { ...seen, at: 30 });
  const { lines } = allDiagnostics(f.sources);
  assert.equal(new Set(lines.map(l => l.key)).size, lines.length);
  assert.deepEqual(lines.filter(l => l.source === 'Agent').map(l => [l.space, l.text]), [['one', 'Claude · Working · In one'], ['two', 'Claude · Working · In two']]);
  assert.equal(lines.filter(l => l.source === 'PR').length, 1);
});

test('only the operator view reads the feed, and a bad cursor or space is refused', async t => {
  const f = setup(t);
  f.report('a', 'Working', 10);
  f.report('x', 'Working', 20);
  const { server, url } = await startFixtureServer(f.store, f.dir, 0, undefined, undefined, undefined, undefined, undefined, undefined,
    f.sources.inboxFile, f.sources.workFile);
  t.after(() => { server.close(); server.closeAllConnections(); });
  const get = async (path: string, headers = {}) => {
    const response = await fetch(url + '/api/' + path, { headers });
    return [response.status, await response.json()] as const;
  };
  const tasks = async (path: string) => (await get(path))[1].events.map((e: FeedEvent) => e.task);
  assert.deepEqual(await tasks('activity'), ['x', 'a']);
  assert.deepEqual(await tasks('activity/one'), ['a']);
  assert.deepEqual(await tasks('activity?before=20'), ['a']);
  for (const path of ['activity', 'activity/one', 'diagnostics']) assert.equal((await get(path, { 'x-ledger-key': 'agent' }))[0], 403, path);
  assert.equal((await get('activity/missing'))[0], 404);
  assert.equal((await get('activity?before=99999999999999999999'))[0], 400);
  assert.notEqual((await get('activity?before=-1'))[0], 200);
});

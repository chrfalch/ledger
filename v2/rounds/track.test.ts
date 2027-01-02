import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import type { Report } from '../core/progress.js';
import { hasIssues, issueEdit } from '../follow/issues.js';
import { FollowStore, type Observation } from '../follow/store.js';
import { changes } from '../server/changes.js';
import { observedPrs } from '../server/pr-inbox.js';
import { settleRounds } from './session.js';

const space = 'garden', repo = 'team/garden', repoId = '123';

// No round was ever started here. Every card is made by hand.
function setup(t: TestContext, repositories: string[] = [repo]) {
  const dir = mkdtempSync(join(tmpdir(), 'track-'));
  const store = PlanningStore.create(join(dir, 'planning.sqlite')), inboxFile = join(dir, 'pr-inbox.sqlite');
  const db = new DatabaseSync(inboxFile);
  const follow = new FollowStore(db);
  t.after(() => { store.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 1, 9) });
  store.apply({ action: 'create-space', spaceId: space, title: 'Garden', operation: 'space', ...(repositories.length && { repositories }) });
  let n = 0;
  const op = () => 'op-' + ++n;
  const f = {
    store, db,
    // What the host runs, in its order.
    tick() {
      t.mock.timers.tick(60_000);
      store.settleCompletion(space, links => observedPrs(inboxFile, links));
      settleRounds({ store, inboxFile }, space);
    },
    card(id: string, ...numbers: number[]) {
      store.createAndPlace({ action: 'create', operation: op(), id, kind: 'task', title: id }, space, op());
      for (const number of numbers) f.link(id, number);
    },
    child(parentId: string, id: string, revision = 0) {
      store.apply({ action: 'create-row', operation: op(), parentId, rowId: 'row-' + id, revision, title: id });
      store.promoteAndPlace({ action: 'promote-row', operation: op(), parentId, rowId: 'row-' + id, revision: 1, childId: id }, space, op());
    },
    link(taskId: string, number: number, kind: 'tracking' | 'delivery' = 'tracking') {
      store.applyPrRequirement({ spaceId: space, taskId, pr: { repo, repoId, number, forge: 'github.com' }, action: 'link-pr', revision: 0, operation: op(),
        ...(kind === 'tracking' ? { kind } : { kind, condition: 'merge', base: 'main' }) } as Parameters<typeof store.applyPrRequirement>[0]);
      if (!follow.get({ repoId, number })) f.pull(number);
    },
    pull(number: number, state: Observation['state'] = 'open', extra: Partial<Observation> = {}) {
      t.mock.timers.tick(1000);
      const ref = { repo, repoId, number };
      if (!follow.get(ref)) follow.follow(ref);
      follow.observe(ref, { at: Date.now(), state, head: 'a'.repeat(40), checks: 'SUCCESS', reviews: 'r', comments: 'c', draft: false,
        merged: state === 'merged', base: 'main', title: 'Plant ' + number, ...extra });
    },
    issue(taskId: string, number: number, state: 'open' | 'closed') {
      t.mock.timers.tick(1000);
      const link = () => issueEdit(db, { action: 'link-issue', operation: op(), taskId, repo, number, revision: 0 }, false);
      if (!hasIssues(db)) link();
      const old = db.prepare('SELECT snapshot FROM issue_sources WHERE repo=? AND number=?').get(repo, number)?.snapshot;
      const openAt = state === 'open' ? Date.now() : old ? JSON.parse(String(old)).openAt : undefined;
      db.prepare('INSERT OR REPLACE INTO issue_sources(repo,number,repoId,snapshot) VALUES (?,?,?,?)').run(repo, number, repoId,
        JSON.stringify({ at: Date.now(), openAt, title: 'Dry soil', state, labels: [], assignees: [], comments: 'c' }));
      if (!db.prepare('SELECT 1 FROM issue_links WHERE taskId=? AND number=?').get(taskId, number)) link();
    },
    report(itemId: string, stage: Report['stage'], extra: Partial<Report> = {}) {
      t.mock.timers.tick(1000);
      return store.report({ spaceId: space, itemId, revision: f.last(itemId)?.revision ?? 0, agent: 'Agent', stage, note: 'Evidence', ...extra });
    },
    depend: (taskId: string, dependsOn: string) => store.apply({ action: 'add-dependency', taskId, dependsOn, revision: 0, operation: op() }),
    last: (id: string) => store.latestReports(space, [id])[0]?.report,
    stage: (id: string) => f.last(id)?.stage,
    row(parentId: string, completed = true) {
      store.apply({ action: 'create-row', operation: op(), parentId, rowId: 'only-' + parentId, revision: 0, title: 'Only step' });
      if (completed) store.apply({ action: 'edit-row', operation: op(), parentId, rowId: 'only-' + parentId, revision: 1, completed });
    },
    unread: (id: string) => changes({ store, inboxFile }, id, space)!.details.map(d => d.changes?.join() ?? 'first'),
    notices: () => store.attention(space).map(a => a.task + ':' + a.kind),
  };
  return f;
}

test('a card made by hand ends when everything it tracks ended, without a round', t => {
  const f = setup(t);
  f.card('one', 1);
  f.card('two', 1, 2);
  f.report('one', 'Working');
  f.pull(1);
  f.tick();
  assert.deepEqual([f.stage('one'), f.stage('two')], ['Working', undefined]);
  f.pull(1, 'merged');
  f.tick();
  assert.deepEqual([f.stage('one'), f.stage('two')], ['Verified', undefined]);
  assert.equal(f.last('one')!.note, 'The pull request was merged.');
  f.pull(2, 'closed');
  f.tick();
  assert.equal(f.stage('two'), 'Verified', 'one merged pull request is enough');
  const { revision } = f.last('two')!;
  f.tick();
  assert.equal(f.last('two')!.revision, revision);
});

test('a space without a repository is left alone', t => {
  const f = setup(t, []);
  f.card('one', 1);
  f.pull(1, 'merged');
  f.tick();
  assert.equal(f.stage('one'), undefined);
});

test('how the subject ended decides the stage', t => {
  const f = setup(t);
  f.card('closed', 1);
  f.card('landed', 2);
  f.card('issue');
  f.card('unread', 3);
  f.pull(1, 'closed');
  f.pull(2, 'closed', { landed: true });
  f.pull(3, 'merged');
  f.issue('issue', 4, 'open');
  f.issue('issue', 4, 'open');
  f.issue('issue', 4, 'closed');
  f.db.prepare('INSERT INTO issue_links VALUES (?,?,?,?,1,0,0)').run('unread', repo, 5, repoId);
  f.tick();
  assert.deepEqual(['closed', 'landed', 'issue', 'unread'].map(f.stage), ['Abandoned', 'Verified', 'Verified', undefined]);
  assert.equal(f.last('closed')!.note, 'The pull request was closed.');
  assert.equal(f.last('issue')!.note, 'The issue was closed.');
});

test('a card with other work left stays as it is', t => {
  const f = setup(t);
  f.card('row', 1);
  f.store.apply({ action: 'create-row', operation: 'next-step', parentId: 'row', rowId: 'next', revision: 0, title: 'Backport it' });
  f.card('parent', 1);
  f.child('parent', 'part');
  f.card('delivery', 1);
  f.link('delivery', 2, 'delivery');
  f.card('step', 1);
  f.store.apply({ action: 'set-step', operation: 'step-rule', id: 'step', revision: 1, step: { approvalRequired: true } });
  f.card('group', 1);
  f.store.apply({ action: 'set-container', operation: 'container', id: 'group', revision: 1, containerOnly: true });
  f.card('asks', 1);
  f.report('asks', 'Waiting', { needs: 'Choose a colour' });
  f.card('decision', 1);
  f.report('decision', 'Review', { review: { reviewer: 'operator', check: 'Accept?', evidence: 'Passed' } });
  f.card('local', 1);
  const handoff = (localWorkComplete: boolean, revision: number) => f.store.applyPrRequirement({ spaceId: space, taskId: 'local', action: 'set-pr-handoff',
    localWorkComplete, revision, operation: 'handoff-' + revision });
  handoff(false, 0);
  const cards = ['row', 'parent', 'delivery', 'step', 'group', 'local', 'asks', 'decision'];
  f.pull(1);
  f.pull(1, 'merged');
  f.tick();
  assert.deepEqual(cards.map(f.stage), [undefined, undefined, undefined, undefined, undefined, undefined, 'Waiting', 'Review']);
  f.store.apply({ action: 'edit-row', operation: 'row-done', parentId: 'row', rowId: 'next', revision: 1, completed: true });
  f.report('part', 'Abandoned');
  f.store.markInboxDone({ space, task: 'asks', kind: 'report', key: f.last('asks')!.revision });
  handoff(true, 1);
  f.tick();
  assert.deepEqual(['row', 'parent', 'local', 'asks'].map(f.stage), ['Verified', 'Verified', 'Verified', 'Verified']);
});

const unfinished = ['Working', 'Review', 'Blocked', 'Deferred', 'Waiting'] as const;
const reviewed = { review: { reviewer: 'independent', check: 'Correct?', evidence: 'Passed' } } as const;

test('a report that can be newer than the end keeps the card open', t => {
  const f = setup(t);
  const report = (id: string, stage: typeof unfinished[number]) => f.report(id, stage, stage === 'Review' ? reviewed : {});
  for (const stage of unfinished) for (const when of ['before-', 'between-', 'after-']) f.card(when + stage, 1);
  f.card('named', 1);
  for (const stage of unfinished) report('before-' + stage, stage);
  f.pull(1);
  // Merged on GitHub around now. Ledger only reads it some minutes later.
  for (const stage of unfinished) report('between-' + stage, stage);
  t.mock.timers.tick(300_000);
  f.pull(1, 'merged');
  for (const stage of unfinished) report('after-' + stage, stage);
  f.report('named', 'Waiting', { agent: 'Ledger', note: 'Merged. Waiting for the release' });
  f.tick();
  // Ended subjects are read again. That changes nothing.
  f.pull(1, 'merged');
  f.tick();
  assert.deepEqual(unfinished.map(s => f.stage('before-' + s)), unfinished.map(() => 'Verified'));
  for (const when of ['between-', 'after-']) assert.deepEqual(unfinished.map(s => f.stage(when + s)), [...unfinished]);
  assert.equal(f.stage('named'), 'Waiting');
});

test('a card made by hand stays open when its subjects had ended before they were linked', t => {
  const f = setup(t);
  f.card('work', 1);
  f.issue('work', 4, 'open');
  f.pull(1);
  f.pull(1, 'merged');
  f.issue('work', 4, 'closed');
  f.card('backport', 1);
  f.card('follow-up');
  f.issue('follow-up', 4, 'closed');
  f.card('round-arrival', 1);
  f.tick();
  assert.deepEqual(['backport', 'follow-up', 'round-arrival'].map(f.stage), [undefined, undefined, 'Verified']);
  // The pull request with the backport itself ends the card.
  f.link('backport', 2);
  f.tick();
  assert.equal(f.stage('backport'), undefined);
  f.pull(2, 'merged');
  f.tick();
  assert.equal(f.stage('backport'), 'Verified');
});

test('reopening puts back only what Ledger finished', t => {
  const f = setup(t);
  for (const id of ['ledger', 'agent', 'issue']) f.card(id, ...(id === 'issue' ? [] : [1]));
  f.card('named', 1);
  f.report('agent', 'Abandoned');
  f.report('named', 'Abandoned', { agent: 'Ledger', note: 'The pull request was closed.' });
  f.issue('issue', 4, 'open');
  f.issue('issue', 4, 'open');
  f.pull(1);
  f.pull(1, 'closed');
  f.issue('issue', 4, 'closed');
  f.tick();
  assert.deepEqual(['ledger', 'agent', 'issue'].map(f.stage), ['Abandoned', 'Abandoned', 'Verified']);
  assert.equal(f.last('agent')!.agent, 'Agent');
  t.mock.timers.tick(1000);
  f.pull(1, 'open');
  f.issue('issue', 4, 'open');
  f.tick();
  assert.deepEqual(['ledger', 'agent', 'issue', 'named'].map(f.stage), ['Waiting', 'Abandoned', 'Waiting', 'Abandoned']);
  f.pull(1, 'merged');
  f.tick();
  assert.deepEqual(['ledger', 'agent'].map(f.stage), ['Verified', 'Abandoned']);
});

test('a reopened card with a finished checklist stays open until the pull request ends again', t => {
  const f = setup(t);
  f.card('work', 1);
  f.row('work');
  f.report('work', 'Blocked');
  f.pull(1);
  f.pull(1, 'closed');
  f.tick();
  assert.equal(f.stage('work'), 'Abandoned');
  t.mock.timers.tick(1000);
  f.pull(1, 'open');
  for (let i = 0; i < 3; i++) {
    f.tick();
    assert.equal(f.stage('work'), 'Waiting');
  }
  assert.equal(f.store.view(space)!.entries[0].completion!.stage, 'Waiting');
  f.pull(1, 'merged');
  f.tick();
  assert.equal(f.stage('work'), 'Verified');
});

test('finishing a card hides the end and no other news', t => {
  const f = setup(t);
  f.card('quiet', 1);
  f.card('news', 2);
  f.card('round-news', 2);
  for (const number of [1, 2]) f.pull(number);
  f.pull(1, 'merged');
  f.pull(2, 'merged', { comments: 'c2' });
  f.pull(2, 'merged', { comments: 'c3' });
  assert.deepEqual([f.unread('quiet'), f.unread('news')], [['state'], ['state,comments', 'comments']]);
  f.tick();
  assert.deepEqual(['quiet', 'news', 'round-news'].map(f.stage), ['Verified', 'Verified', 'Verified']);
  assert.deepEqual([f.unread('quiet'), f.unread('news'), f.unread('round-news')], [[], ['state,comments', 'comments'], []]);
  f.report('news', 'Verified');
  assert.deepEqual(f.unread('news'), []);
  // An issue closes with a reason. A comment in the same read is news.
  for (const [id, number, changed] of [['issue', 4, ['closed', 'reason']], ['talk', 5, ['closed', 'comments']]] as const) {
    f.card(id);
    f.issue(id, number, 'open');
    f.issue(id, number, 'open');
    f.issue(id, number, 'closed');
    f.db.prepare("INSERT INTO github_changes(kind,body) VALUES ('issue',?)").run(JSON.stringify({ repo, repoId, number, tasks: [id], changes: changed,
      at: Date.now(), title: 'Dry soil', state: 'closed', gapAt: null }));
  }
  f.tick();
  assert.deepEqual(['issue', 'talk'].map(f.stage), ['Verified', 'Verified']);
  assert.deepEqual([f.unread('issue'), f.unread('talk')], [[], ['closed,comments']]);
});

test('a task that Ledger verified from its requirements is not reopened by an open tracking link', t => {
  const f = setup(t);
  f.card('work', 1);
  f.store.apply({ action: 'create-row', operation: 'only', parentId: 'work', rowId: 'only', revision: 0, title: 'Only step' });
  f.store.apply({ action: 'edit-row', operation: 'only-done', parentId: 'work', rowId: 'only', revision: 1, completed: true });
  f.store.settleCompletion(space, () => []);
  assert.equal(f.stage('work'), 'Verified');
  f.pull(1);
  f.tick();
  assert.equal(f.stage('work'), 'Verified');
});

test('a closed pull request leaves a notice on the cards that depend on it', t => {
  const f = setup(t);
  f.card('tracked', 1);
  f.card('later');
  f.depend('later', 'tracked');
  f.pull(1, 'closed');
  f.tick();
  assert.equal(f.stage('tracked'), 'Abandoned');
  assert.deepEqual(f.notices(), ['later:blocked']);
  // The same card merged would have released the next one.
  f.card('merged', 2);
  f.card('release');
  f.depend('release', 'merged');
  f.pull(2, 'merged');
  f.tick();
  assert.deepEqual(f.notices(), ['later:blocked', 'release:ready']);
});

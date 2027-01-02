import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import type { Report } from '../core/progress.js';
import { issueEdit } from '../follow/issues.js';
import { FollowStore, type Observation } from '../follow/store.js';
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
    tick() { t.mock.timers.tick(60_000); settleRounds({ store, inboxFile }, space); },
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
      const snapshot = JSON.stringify({ at: Date.now(), title: 'Dry soil', state, labels: [], assignees: [], comments: 'c' });
      const edit = { action: 'link-issue' as const, operation: op(), taskId, repo, number, revision: 0 };
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='issue_links'").get()) issueEdit(db, edit, false);
      db.prepare('INSERT OR REPLACE INTO issue_sources(repo,number,repoId,snapshot) VALUES (?,?,?,?)').run(repo, number, repoId, snapshot);
      db.prepare('INSERT OR REPLACE INTO issue_links VALUES (?,?,?,?,1,0,0)').run(taskId, repo, number, repoId);
    },
    report(itemId: string, stage: Report['stage'], extra: Partial<Report> = {}) {
      t.mock.timers.tick(1000);
      return store.report({ spaceId: space, itemId, revision: f.last(itemId)?.revision ?? 0, agent: 'Agent', stage, note: 'Evidence', ...extra });
    },
    depend: (taskId: string, dependsOn: string) => store.apply({ action: 'add-dependency', taskId, dependsOn, revision: 0, operation: op() }),
    last: (id: string) => store.latestReports(space, [id])[0]?.report,
    stage: (id: string) => f.last(id)?.stage,
    notices: () => store.attention(space).map(a => a.task + ':' + a.kind),
  };
  return f;
}

test('a card made by hand ends when everything it tracks ended, without a round', t => {
  const f = setup(t);
  f.card('one', 1);
  f.card('two', 1, 2);
  f.report('one', 'Working');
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
  const cards = ['row', 'parent', 'delivery', 'step', 'group', 'asks', 'decision'];
  f.pull(1, 'merged');
  f.tick();
  assert.deepEqual(cards.map(f.stage), [undefined, undefined, undefined, undefined, undefined, 'Waiting', 'Review']);
  f.store.apply({ action: 'edit-row', operation: 'row-done', parentId: 'row', rowId: 'next', revision: 1, completed: true });
  f.report('part', 'Abandoned');
  f.store.markInboxDone({ space, task: 'asks', kind: 'report', key: f.last('asks')!.revision });
  f.tick();
  assert.deepEqual(['row', 'parent', 'asks'].map(f.stage), ['Verified', 'Verified', 'Verified']);
});

test('only a report after the end says that work goes on', t => {
  const f = setup(t);
  const going = ['Working', 'Review', 'Blocked', 'Deferred'] as const;
  const review = { review: { reviewer: 'independent', check: 'Correct?', evidence: 'Passed' } } as const;
  for (const stage of going) {
    f.card('before-' + stage, 1);
    f.report('before-' + stage, stage, stage === 'Review' ? review : {});
    f.card('after-' + stage, 1);
  }
  f.card('waits', 1);
  f.pull(1, 'merged');
  for (const stage of going) f.report('after-' + stage, stage, stage === 'Review' ? review : {});
  f.report('waits', 'Waiting');
  // A later read of the same merged pull request does not move its end.
  f.pull(1, 'merged');
  // Ended before Ledger ever read it, so the work is about something later.
  f.pull(2, 'merged');
  f.card('backport', 2);
  f.report('backport', 'Working');
  f.pull(2, 'merged');
  f.tick();
  assert.deepEqual(going.map(s => f.stage('before-' + s)), going.map(() => 'Verified'));
  assert.deepEqual(going.map(s => f.stage('after-' + s)), [...going]);
  assert.deepEqual([f.stage('waits'), f.stage('backport')], ['Verified', 'Working']);
});

test('reopening puts back only what Ledger finished', t => {
  const f = setup(t);
  for (const id of ['ledger', 'agent', 'issue']) f.card(id, ...(id === 'issue' ? [] : [1]));
  f.report('agent', 'Abandoned');
  f.pull(1, 'closed');
  f.issue('issue', 4, 'closed');
  f.tick();
  assert.deepEqual(['ledger', 'agent', 'issue'].map(f.stage), ['Abandoned', 'Abandoned', 'Verified']);
  assert.equal(f.last('agent')!.agent, 'Agent');
  t.mock.timers.tick(1000);
  f.pull(1, 'open');
  f.issue('issue', 4, 'open');
  f.tick();
  assert.deepEqual(['ledger', 'agent', 'issue'].map(f.stage), ['Waiting', 'Abandoned', 'Waiting']);
  f.pull(1, 'merged');
  f.tick();
  assert.deepEqual(['ledger', 'agent'].map(f.stage), ['Verified', 'Abandoned']);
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

test('a closed pull request leaves no blocked notice on the cards that depend on it', t => {
  const f = setup(t);
  f.card('tracked', 1);
  f.card('later');
  f.depend('later', 'tracked');
  f.pull(1, 'closed');
  f.tick();
  assert.equal(f.stage('tracked'), 'Abandoned');
  assert.deepEqual(f.notices(), []);
  // The same card merged would have released the next one.
  f.card('merged', 2);
  f.card('release');
  f.depend('release', 'merged');
  f.pull(2, 'merged');
  f.tick();
  assert.deepEqual(f.notices(), ['release:ready']);
});

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { PlanningStore } from './planning.js';
import { automaticReports } from './settlement.js';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'settlement-'));
  const file = join(dir, 'planning.sqlite');
  let store = PlanningStore.create(file);
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); store.close(); rmSync(dir, { recursive: true }); });
  const spaceId = 's';
  store.apply({ action: 'create-space', spaceId, title: 'Test', operation: 'space' });
  for (const id of ['root', 'next']) {
    store.createAndPlace({ action: 'create', id, title: id, kind: 'task', operation: id }, spaceId, 'place-' + id);
  }
  store.apply({ action: 'add-dependency', taskId: 'next', dependsOn: 'root', revision: 0, operation: 'dep' });
  store.apply({ action: 'create-row', parentId: 'root', rowId: 'child', title: 'Child', revision: 0, operation: 'add' });
  store.promoteAndPlace({ action: 'promote-row', parentId: 'root', rowId: 'child', childId: 'child', revision: 1,
    operation: 'promote' }, spaceId, 'place-child');
  store.apply({ action: 'create-row', parentId: 'child', rowId: 'work', title: 'Work', revision: 0, operation: 'work' });
  const check = (revision: number, completed: boolean) => store.apply({ action: 'edit-row', parentId: 'child',
    rowId: 'work', completed, revision, operation: 'edit-' + revision });
  return { db, check, get store() { return store; }, restart() { store.close(); store = PlanningStore.open(file); },
    settle: () => store.settleCompletion(spaceId, () => []) };
}

test('settlement journals folded work bottom-up, reopens on regression and survives restart', t => {
  const f = fixture(t);
  f.store.apply({ action: 'update-placement', itemId: 'root', spaceId: 's', revision: 1,
    operation: 'fold', folded: true, position: null, bookmarked: false });
  assert.equal(f.settle(), 0);
  f.check(1, true);
  f.store.canvasSnapshot('s', () => []);
  assert.equal(automaticReports(f.db, 's').size, 0);
  assert.equal(f.settle(), 2);
  assert.deepEqual(f.db.prepare('SELECT itemId FROM progress ORDER BY rowid').all().map(row => row.itemId), ['child', 'root']);
  const alerts = f.store.attention();
  assert.deepEqual(alerts.map(a => a.task), ['next']);
  f.restart();
  assert.equal(f.settle(), 0);
  assert.deepEqual(f.store.attention(), alerts);
  f.check(2, false);
  assert.equal(f.settle(), 2);
  assert.equal(f.settle(), 0);
  assert.equal(automaticReports(f.db, 's').get('root')?.stage, 'Waiting');
  f.check(3, true);
  assert.equal(f.settle(), 2);
  assert.equal(f.store.reportHistory('s', 'root')[0].revision, 3);
});

test('a manual decision by an agent named Ledger supersedes automatic provenance', t => {
  const f = fixture(t);
  f.check(1, true);
  assert.equal(f.settle(), 2);
  f.store.report({ itemId: 'child', spaceId: 's', stage: 'Verified', agent: 'Ledger', note: 'All requirements met', revision: 1 });
  f.check(2, false);
  assert.equal(f.settle(), 0);
  assert.equal(automaticReports(f.db, 's').get('child')?.revision, 1);
  assert.equal(f.store.reportHistory('s', 'child')[0].revision, 2);
});

test('a failed batch rolls back reports, provenance and alerts together', t => {
  const f = fixture(t);
  f.check(1, true);
  f.store.report({ itemId: 'next', spaceId: 's', stage: 'Waiting', agent: 'Test', note: 'Waiting', revision: 0 });
  f.db.exec(`CREATE TRIGGER fail_parent BEFORE INSERT ON progress WHEN NEW.itemId='root'
    BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`);
  assert.throws(f.settle, /fixture failure/);
  assert.equal(automaticReports(f.db, 's').size, 0);
  assert.equal(f.store.reportHistory('s', 'child').length, 0);
  assert.deepEqual(f.store.attention(), []);
  f.db.exec('DROP TRIGGER fail_parent');
  assert.equal(f.settle(), 2);
});

test('stale publication alone does not reverse verification, withdrawal and recovery do', async t => {
  const f = fixture(t);
  const { npmTick } = await import('../follow/npm-tick.js');
  const task = { taskId: 'next', spaceId: 's', revision: 0 };
  f.store.applyNpmRequirement({ ...task, action: 'link-npm', name: 'pkg', version: '1.0.0',
    operation: 'release', kind: 'delivery' });
  f.store.applyPrRequirement({ ...task, action: 'set-pr-handoff', localWorkComplete: true, operation: 'finish' });
  f.check(1, true);
  await npmTick(f.db, { fetch: async () => Response.json({ name: 'pkg', versions: { '1.0.0': { version: '1.0.0' } } }) });
  assert.equal(f.settle(), 3);
  const proof = automaticReports(f.db, 's').get('next')?.proof;
  f.store.applyNpmRequirement({ ...task, action: 'link-npm', name: 'pkg', version: '1.0.0',
    operation: 'relink', kind: 'delivery', revision: 1 });
  assert.equal(f.settle(), 0);
  assert.notEqual(automaticReports(f.db, 's').get('next')?.proof, proof);
  f.db.exec('UPDATE npm_cache SET checkedAt=0');
  assert.equal(f.settle(), 0);
  f.db.prepare('UPDATE npm_cache SET checkedAt=?').run(Date.now());
  for (const [present, expected] of [[0, 'Blocked'], [1, 'Verified']] as const) {
    f.db.prepare('UPDATE npm_versions SET present=?').run(present);
    await npmTick(f.db, { fetch: async () => { throw Error('Unexpected request'); } });
    assert.equal(f.settle(), 1);
    assert.equal(f.settle(), 0);
    assert.equal(f.store.reportHistory('s', 'next')[0].stage, expected);
    assert.equal(f.store.attention().length, present ? 0 : 1);
  }
});

for (const gate of ['checklist', 'prerequisite']) {
  test('manual child verification cannot release a consumer before the parent ' + gate, t => {
    const f = fixture(t);
    const store = f.store;
    const spaceId = 's';
    const report = { spaceId, revision: 0, agent: 'Test', note: 'Checked', stage: 'Verified' } as const;
    if (gate === 'checklist') {
      store.apply({ action: 'set-container', id: 'root', containerOnly: true, revision: 1, operation: 'container' });
      store.apply({ action: 'create-row', parentId: 'root', rowId: 'final', title: 'Final', revision: 0, operation: 'final' });
    } else {
      store.createAndPlace({ action: 'create', id: 'before', kind: 'task', title: 'Before', operation: 'before' }, spaceId, 'place-before');
      store.apply({ action: 'add-dependency', taskId: 'root', dependsOn: 'before', revision: 0, operation: 'wait' });
    }
    store.report({ ...report, itemId: 'child' });
    assert.equal(f.settle(), 0);
    assert.deepEqual(store.attention(), []);
    if (gate === 'checklist') {
      store.apply({ action: 'edit-row', parentId: 'root', rowId: 'final', completed: true, revision: 1, operation: 'check' });
    } else {
      store.report({ ...report, itemId: 'before' });
    }
    assert.equal(f.settle(), 1);
    assert.deepEqual(store.attention().map(a => a.task), ['next']);
    assert.equal(f.settle(), 0);
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM graph_attention WHERE task='next'").get()!.n, 1);
  });
}

test('a coordinator binding protects the entire tree, even with all checks complete', t => {
  const f = fixture(t);
  f.check(1, true);
  f.db.exec(`CREATE TABLE report_owners(root TEXT PRIMARY KEY REFERENCES items(id), binding TEXT NOT NULL) STRICT;
    INSERT INTO report_owners VALUES('root','{}')`);
  assert.equal(f.settle(), 0);
  assert.equal(automaticReports(f.db, 's').size, 0);
  assert.deepEqual(f.store.attention(), []);
});

test('PR merge verifies handed-off work and its parent, leaving the downstream task ready only', t => {
  const f = fixture(t);
  const spaceId = 's';
  const pr = { repoId: 'example', number: 123, repo: 'owner/repo', forge: 'github.com' } as const;
  const scope = { spaceId, taskId: 'child', revision: 0 };
  f.store.applyPrRequirement({ ...scope, operation: 'link', action: 'link-pr', kind: 'delivery', pr, base: 'main' });
  f.check(1, true);
  const observe = (state: 'open' | 'merged', at = Date.now()) => () => [{
    ...pr, standalone: true, active: true, tasks: [], gapAt: null,
    observation: { at, state, merged: state === 'merged', draft: false, base: 'main', title: 'Release',
      checks: 'SUCCESS', comments: 'none', reviews: 'none', head: 'a'.repeat(40) },
  }];
  assert.equal(f.store.settleCompletion(spaceId, observe('merged')), 0);
  assert.ok(f.store.handoffSnapshot(spaceId, 'child', observe('merged')).completion?.needsLocalWork);
  f.store.applyPrRequirement({ ...scope, operation: 'done', action: 'set-pr-handoff', localWorkComplete: true });
  assert.equal(f.store.settleCompletion(spaceId, observe('open', 0)), 0);
  assert.equal(f.store.settleCompletion(spaceId, observe('open')), 0);
  assert.equal(f.store.settleCompletion(spaceId, observe('merged', 0)), 2);
  assert.equal(f.store.settleCompletion(spaceId, observe('merged')), 0);
  assert.equal(f.store.handoffSnapshot(spaceId, 'next').completion?.stage, 'Planned');
  assert.deepEqual(f.store.attention().map(a => a.task), ['next']);
  f.restart();
  assert.equal(f.store.settleCompletion(spaceId, observe('merged', 0)), 0);
  assert.equal(f.store.settleCompletion(spaceId, observe('open')), 2);
  assert.equal(f.store.handoffSnapshot(spaceId, 'child', observe('open')).parent?.stage, 'Waiting');
  assert.deepEqual(f.store.attention().map(a => a.kind), ['blocked']);
  assert.equal(f.store.settleCompletion(spaceId, observe('open')), 0);
});

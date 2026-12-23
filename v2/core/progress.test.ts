import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PlanningStore } from './planning.js';
import { audit } from './progress.js';

test('corrections preserve audit rows, refill recent history and apply once within the placement', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-progress-'));
  const file = join(dir, 'db');
  const store = PlanningStore.create(file);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = { itemId: 'task', spaceId: 'first', agent: 'Test', stage: 'Working' as const, note: 'Update' };
  for (const spaceId of ['first', 'second'])
    store.apply({ action: 'create-space', spaceId, title: spaceId, operation: spaceId });
  store.createAndPlace({ action: 'create', id: 'task', title: 'Task', kind: 'task', operation: 'new' }, 'first', 'place');
  store.apply({ action: 'add-placement', itemId: 'task', spaceId: 'second', revision: 0, operation: 'other' });
  const history = () => PlanningStore.withSnapshot(file, false, db => audit(db, 'first', 'task'));
  const visible = (space = 'first') => store.view(space)!.entries[0].updates!.map(row => row.revision);
  assert.deepEqual(history(), []);
  for (const spaceId of ['first', 'second'])
    for (let revision = 0; revision < 6; revision++) store.report({ ...base, spaceId, revision });
  const review = { reviewer: 'operator' as const, check: 'Inspect', evidence: 'Original evidence' };
  store.report({ ...base, stage: 'Review', revision: 6, review });
  const correction = { ...base, revision: 7, stage: 'Waiting' as const, note: 'External PR', hideRevisions: [7, 6, 5] };
  assert.equal(store.report(correction), 8);
  assert.equal(store.report({ ...correction, hideRevisions: [5, 6, 7] }), 8);
  assert.throws(() => store.report({ ...correction, hideRevisions: [] }), /Stale/);
  assert.throws(() => store.report({ ...correction, revision: 8, hideRevisions: [4, 5] }), /already hidden/);
  assert.deepEqual(visible(), [8, 4, 3, 2, 1]);
  assert.deepEqual(visible('second'), [6, 5, 4, 3, 2]);
  assert.ok(!JSON.stringify(store.view('first')).includes(review.evidence));
  const records = history();
  assert.equal(records.length, 8);
  assert.deepEqual(records[0].hideRevisions, [5, 6, 7]);
  assert.equal(records[1].review?.evidence, review.evidence);
  store.report({ ...base, revision: 8, hideRevisions: [8] });
  assert.deepEqual(visible(), [9, 4, 3, 2, 1]);
});

test('report validation identifies the field and accepted values', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  const base = { itemId: 'task', spaceId: 'first', agent: 'Test', revision: 1, stage: 'Waiting' as const, note: 'Update' };
  for (const hideRevisions of [[0], [1, 1], [2], [0.5], null, '1'])
    assert.throws(() => store.report({ ...base, hideRevisions: hideRevisions as number[] }), /hideRevisions/);
  assert.throws(() => store.report({ ...base, agent: 'a'.repeat(25) }), /agent.*24/);
  assert.throws(() => store.report({ ...base, note: 'bad\nnote' }), /note.*240/);
  assert.throws(() => store.report({ ...base, stage: 'unknown' as 'Waiting' }), /stage.*Waiting/);
  assert.throws(() => store.report({ ...base, revision: -1 }), /revision.*integer/);
  const review = { reviewer: 'operator' as const, check: ' ', evidence: 'Link' };
  assert.throws(() => store.report({ ...base, review }), /Omit review/);
  assert.throws(() => store.report({ ...base, stage: 'Review', review }), /review.check.*240/);
});

test('the report note limit counts 240 UTF-16 units, including surrogate pairs', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  store.apply({ action: 'create-space', spaceId: 's', title: 'Space', operation: 's' });
  store.createAndPlace({ action: 'create', id: 't', title: 'Task', kind: 'task', operation: 'new' }, 's', 'place');
  const base = { spaceId: 's', itemId: 't', agent: 'Test', stage: 'Waiting' as const, revision: 0 };
  for (const note of ['a'.repeat(240), '🔔'.repeat(120)]) {
    assert.equal(store.preview(() => store.report({ ...base, note })).result, 1);
    assert.throws(() => store.report({ ...base, note: note + 'a' }), /note.*240/);
  }
  assert.deepEqual(store.reportHistory('s', 't'), []);
});

test('a request is validated, repeated safely and only allowed while work is open', () => {
  const store = PlanningStore.memory();
  store.apply({ action: 'create-space', spaceId: 's', title: 'S', operation: 's' });
  store.createAndPlace({ action: 'create', id: 't', title: 'T', kind: 'task', operation: 't' }, 's', 'p');
  const base = { itemId: 't', spaceId: 's', agent: 'Test', stage: 'Waiting' as const, note: 'Update', revision: 0 };
  const latest = () => store.view('s')!.entries[0].updates![0];
  for (const needs of ['', ' ', 'two\nlines', 'x'.repeat(241)])
    assert.throws(() => store.report({ ...base, needs }), /^Error: needs must be one nonblank line/);
  assert.throws(() => store.report({ ...base, stage: 'Verified', needs: 'Merge it' }), /^Error: needs must be omitted for Verified/);
  assert.equal(store.report({ ...base, needs: 'Merge it' }), 1);
  assert.equal(store.report({ ...base, needs: 'Merge it' }), 1);
  assert.throws(() => store.report(base), /Stale/);
  assert.equal(latest().needs, 'Merge it');
  store.report({ ...base, revision: 1 });
  assert.equal(latest().needs, undefined);
  store.close();
});

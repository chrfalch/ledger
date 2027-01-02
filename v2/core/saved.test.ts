import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { PlanningStore } from './planning.js';

const head = 'a'.repeat(40);

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-saved-'));
  const file = join(dir, 'planning.sqlite');
  const store = PlanningStore.create(file);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const spaceId of ['a', 'b']) store.apply({ action: 'create-space', operation: spaceId, spaceId, title: spaceId });
  for (const [id, kind] of [['t', 'task'], ['other', 'task'], ['i', 'idea']] as const)
    store.createAndPlace({ action: 'create', operation: id, id, kind, title: id }, 'a', 'place-' + id);
  const scope = { spaceId: 'a', taskId: 't', agent: 'Claude' };
  const shown = (space = 'a', id = 't') => store.view(space)?.entries.find(e => e.item.id === id)?.saved;
  return { file, store, scope, shown };
}

test('a draft holds a long comment, replaces the last one and keeps it in history', t => {
  const { store, scope } = fixture(t);
  const long = '## Findings\n\n' + '- The "seed" list\tis søt 🌱\n'.repeat(600);
  assert.ok(long.length > 8000 && long.length <= 20_000);
  const first = store.saveText({ ...scope, operation: 'one', kind: 'draft', text: long.replaceAll('\n', '\r\n'), head });
  assert.deepEqual([first.taskId, first.operation, first.kind, first.head], ['t', 'one', 'draft', head]);
  const { draft } = store.readSaved('a', 't');
  assert.equal(draft?.text, long.trimEnd());
  assert.deepEqual([draft?.head, draft?.agent, draft?.state], [head, 'Claude', 'waiting']);
  store.saveText({ ...scope, operation: 'two', kind: 'draft', text: 'Shorter' });
  const now = store.readSaved('a', 't', true);
  assert.deepEqual([now.draft?.text, now.draft?.head], ['Shorter', null]);
  assert.deepEqual(now.history?.map(row => row.operation), ['two', 'one']);
  assert.equal(now.history?.[1].text, long.trimEnd());
  assert.equal(store.readSaved('a', 't').history, undefined);
});

test('a posted or dropped draft no longer waits, and a new one does', t => {
  const { store, scope, shown } = fixture(t);
  assert.throws(() => store.saveText({ ...scope, operation: 'early', kind: 'posted', id: 'one' }), /No draft is waiting/);
  store.saveText({ ...scope, operation: 'one', kind: 'draft', text: 'Looks good' });
  assert.match(shown()!.draft!, /^\d{4}-\d\d-\d\dT.*Z$/);
  store.saveText({ ...scope, operation: 'posted', kind: 'posted', id: 'one' });
  assert.equal(shown(), undefined);
  assert.deepEqual([store.readSaved('a', 't').draft?.text, store.readSaved('a', 't').draft?.state], ['Looks good', 'posted']);
  assert.throws(() => store.saveText({ ...scope, operation: 'again', kind: 'dropped', id: 'one' }), /No draft is waiting/);
  store.saveText({ ...scope, operation: 'two', kind: 'draft', text: 'One more thing' });
  assert.equal(store.readSaved('a', 't').draft?.state, 'waiting');
  store.saveText({ ...scope, operation: 'dropped', kind: 'dropped', id: 'two' });
  assert.equal(store.readSaved('a', 't').draft?.state, 'dropped');
});

test('marking names the exact draft and never closes a newer one', t => {
  const { store, scope } = fixture(t);
  store.saveText({ ...scope, operation: 'one', kind: 'draft', text: 'First' });
  const { id } = store.readSaved('a', 't').draft!;
  assert.equal(id, 'one');
  store.saveText({ ...scope, agent: 'Codex', operation: 'two', kind: 'draft', text: 'Newer' });
  for (const kind of ['posted', 'dropped'] as const)
    assert.throws(() => store.saveText({ ...scope, operation: 'late-' + kind, kind, id }), /not the draft that waits.*Nothing was marked.*read-saved/);
  assert.deepEqual([store.readSaved('a', 't').draft?.id, store.readSaved('a', 't').draft?.state], ['two', 'waiting']);
  store.saveText({ ...scope, operation: 'done', kind: 'posted', id: 'two' });
  assert.throws(() => store.saveText({ ...scope, operation: 'done', kind: 'posted', id: 'one' }), /Operation reused/);
  const { draft } = store.readSaved('a', 't');
  assert.deepEqual([draft?.id, draft?.text, draft?.state], ['two', 'Newer', 'posted']);
});

test('marking without a valid ID is refused and closes nothing', t => {
  const { store, scope } = fixture(t);
  store.saveText({ ...scope, operation: 'one', kind: 'draft', text: 'First' });
  const mark = (patch: object) => () => store.saveText({ ...scope, operation: 'mark', ...patch } as Parameters<typeof store.saveText>[0]);
  for (const kind of ['posted', 'dropped']) {
    assert.throws(mark({ kind }), /Invalid ID: id/);
    for (const id of [null, undefined, '', ' ', 0, false, true, ['one'], { id: 'one' }, 'one\n'])
      assert.throws(mark({ kind, id }), /Invalid ID: id/, JSON.stringify(id));
  }
  assert.equal(store.readSaved('a', 't', true).history?.length, 1);
  assert.equal(store.readSaved('a', 't').draft?.state, 'waiting');
});

test('history gives the newest ten saves and counts the rest', t => {
  const { store, scope } = fixture(t);
  for (let n = 1; n <= 13; n++) store.saveText({ ...scope, operation: 'n' + n, kind: 'draft', text: 'Draft ' + n });
  const short = store.readSaved('a', 't', true);
  assert.deepEqual(short.history?.map(row => row.operation), Array.from({ length: 10 }, (_, n) => 'n' + (13 - n)));
  assert.equal(short.older, 3);
  const all = store.readSaved('a', 't', 50);
  assert.deepEqual([all.history?.length, all.older], [13, 0]);
  assert.equal('older' in store.readSaved('a', 't'), false);
});

test('a summary of many drafts is read without their rows', t => {
  const { file, store, scope } = fixture(t);
  store.saveText({ ...scope, operation: 'one', kind: 'draft', text: 'x' });
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT sequence, kind, at FROM saved_texts WHERE itemId='t'").all();
    assert.match(String(plan[0].detail), /USING COVERING INDEX/);
    // The latest row is read itself, so its date must come before the text.
    assert.equal(db.prepare("SELECT name FROM pragma_table_info('saved_texts')").all().at(-1)?.name, 'text');
  } finally { db.close(); }
});

test('the view tells two drafts of the same moment apart', t => {
  const { store, scope, shown } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 1) });
  store.saveText({ ...scope, operation: 'one', kind: 'draft', text: 'x' });
  const first = shown()!;
  store.saveText({ ...scope, operation: 'two', kind: 'draft', text: 'y' });
  assert.deepEqual([first.draft === shown()!.draft, first.draftId, shown()!.draftId], [true, 'one', 'two']);
});

test('decisions are a list, newest first, and the view carries only dates', t => {
  const { store, scope, shown } = fixture(t);
  assert.equal(shown(), undefined);
  store.saveText({ ...scope, operation: 'd1', kind: 'decision', text: 'Use one list' });
  store.saveText({ ...scope, agent: 'Codex', operation: 'd2', kind: 'decision', text: 'Ship it in spring' });
  const { decisions, draft } = store.readSaved('a', 't');
  assert.equal(draft, null);
  assert.deepEqual(decisions.map(d => [d.text, d.agent]), [['Ship it in spring', 'Codex'], ['Use one list', 'Claude']]);
  assert.deepEqual(shown(), { decisions: 2, decidedAt: new Date(decisions[0].at).toISOString() });
  assert.equal(shown('a', 'other'), undefined);
});

test('a repeated operation returns the first result and never saves twice', t => {
  const { store, scope } = fixture(t);
  const input = { ...scope, operation: 'same', kind: 'decision', text: 'Keep it small' } as const;
  const first = store.saveText(input);
  assert.deepEqual(store.saveText(input), first);
  assert.equal(store.readSaved('a', 't').decisions.length, 1);
  assert.throws(() => store.saveText({ ...input, text: 'Other' }), /Operation reused with different inputs/);
  assert.throws(() => store.saveText({ ...input, taskId: 'other' }), /Operation reused with different inputs/);
  store.saveText({ ...scope, operation: 'draft', kind: 'draft', text: 'One' });
  store.saveText({ ...scope, operation: 'close', kind: 'posted', id: 'draft' });
  store.saveText({ ...scope, operation: 'next', kind: 'draft', text: 'Two' });
  // A late retry must not close the newer draft.
  store.saveText({ ...scope, operation: 'close', kind: 'posted', id: 'draft' });
  assert.equal(store.readSaved('a', 't').draft?.state, 'waiting');
});

test('bad input and tasks outside the space are refused', t => {
  const { store, scope } = fixture(t);
  const save = (patch: object) => () => store.saveText({ ...scope, operation: 'x', kind: 'draft', text: 'ok', ...patch } as Parameters<typeof store.saveText>[0]);
  assert.throws(save({ text: ' \n' }), /Invalid text/);
  assert.throws(save({ text: 'a\u0000b' }), /Invalid text/);
  assert.throws(save({ text: 'x'.repeat(20_001) }), /Draft exceeds 20000 characters/);
  assert.throws(save({ kind: 'decision', text: 'x'.repeat(1001) }), /Decision exceeds 1000 characters/);
  store.saveText({ ...scope, operation: 'edge', kind: 'decision', text: 'x'.repeat(1000) });
  assert.throws(save({ head: 'abc1234' }), /Invalid head/);
  assert.throws(save({ kind: 'decision', head }), /Unexpected field/);
  assert.throws(save({ kind: 'posted', id: 'x' }), /Unexpected field/);
  assert.throws(save({ kind: 'posted', text: undefined }), /Invalid ID: id/);
  assert.throws(save({ id: 'x' }), /Unexpected field/);
  assert.throws(save({ kind: 'note' }), /Invalid kind/);
  assert.throws(save({ agent: 'a\nb' }), /Invalid agent/);
  assert.throws(save({ operation: '../x' }), /Invalid ID: operation/);
  for (const patch of [{ spaceId: 'b' }, { taskId: 'i' }, { taskId: 'missing' }]) assert.throws(save(patch), /Expected a placed task/);
  assert.throws(() => store.readSaved('b', 't'), /Expected a placed task/);
});

test('an existing database gains the table on the first save, and a preview leaves nothing', t => {
  const { file, store, scope } = fixture(t);
  const tables = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return db.prepare("SELECT name FROM sqlite_schema WHERE name='saved_texts'").all().length; } finally { db.close(); }
  };
  assert.deepEqual(store.readSaved('a', 't'), { taskId: 't', draft: null, decisions: [] });
  store.preview(() => store.saveText({ ...scope, operation: 'x', kind: 'draft', text: 'Try' }));
  assert.equal(tables(), 0);
  store.saveText({ ...scope, operation: 'x', kind: 'draft', text: 'Real' });
  assert.equal(tables(), 1);
  const reader = PlanningStore.openReadOnly(file);
  try { assert.equal(reader.readSaved('a', 't').draft?.text, 'Real'); } finally { reader.close(); }
});

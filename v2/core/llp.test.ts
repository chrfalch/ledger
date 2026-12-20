import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { llpResolver, missingLlps, parseLlp } from './llp.js';
import { PlanningStore, type Item } from './planning.js';

const base = 'https://github.com/chrfalch/ledger/blob/main/llp/';
const plan = base + '0011-ledger-v2-implementation.plan.md';
const decision = base + '0012-agent-owned-execution.decision.md';
const description = (...links: string[]) => ({ context: '', acceptanceCriteria: '', goal: '', links });

test('recognise only canonical LLP links and keep catalogue aligned with checked-in headings', () => {
  const folder = new URL('../../llp/', import.meta.url);
  for (const file of readdirSync(folder).filter(name => /^\d{4}-.*\.md$/.test(name))) {
    const parsed = parseLlp(base + file, 'task')!;
    assert.equal('# LLP ' + parsed.number + ': ' + parsed.title,
      readFileSync(new URL(file, folder), 'utf8').split('\n')[0]);
  }
  for (const bad of [plan + '?query', plan + '#', plan + '#a#b', plan + '#%0a', plan + '#bad/link',
    plan.replace('github.com', 'github.com@evil.test'), plan.replace('ledger/blob', 'another/blob'),
    base + '../' + plan, base + 'constructor', base + '9999-made-up.md']) assert.equal(parseLlp(bad, 'a'), undefined);
});

test('identify missing citations from explicit prose only, tolerating lists and matching inherited sections', () => {
  const item: Item = { id: 'a', kind: 'task', title: 'LLP 0011 and 0012', revision: 1,
    description: { ...description(), goal: 'LLPs 0012, 0013, and 0014. PR 9999. LLP 12345' } };
  assert.deepEqual(missingLlps(item, [parseLlp(plan + '#a', 'parent')!]), ['0012', '0013', '0014']);
  const parent = { ...item, id: 'parent', parentId: 'a', description: description(plan) };
  assert.equal(llpResolver(() => parent)({ ...item, parentId: 'parent' }).llps, undefined);
});

test('folding, sharing, parent edits and reparenting preserve the nearest placed source and distinct sections', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  for (const spaceId of ['s', 'other']) store.apply({ action: 'create-space', spaceId, operation: spaceId, title: spaceId });
  for (const id of ['root', 'replacement'])
    store.createAndPlace({ action: 'create', id, kind: 'task', title: id, operation: id }, 's', 'place-' + id);
  for (const [parentId, childId] of [['root', 'middle'], ['middle', 'leaf']]) {
    store.apply({ action: 'create-row', parentId, rowId: childId, title: childId, revision: 0, operation: 'row-' + childId });
    store.promoteAndPlace({ action: 'promote-row', parentId, rowId: childId, childId, revision: 1,
      operation: childId }, 's', 'place-' + childId);
  }
  const edit = (id: string, ...urls: string[]) => {
    const revision = store.get(id)!.revision;
    store.apply({ action: 'set-description', id, revision, description: description(...urls), operation: id + revision });
  };
  edit('root', plan, decision);
  edit('middle', plan + '#a', plan + '#b', plan + '#a');
  store.apply({ action: 'add-placement', itemId: 'leaf', spaceId: 'other', revision: 0, operation: 'share' });
  store.apply({ action: 'update-placement', itemId: 'root', spaceId: 's', revision: 1, operation: 'fold',
    folded: true, position: null, bookmarked: false });
  const leaf = (space = 's') => store.view(space)!.entries.find(e => e.item.id === 'leaf')!;
  const snapshot = () => store.handoffSnapshot('s', 'leaf');
  assert.deepEqual(leaf().llps, snapshot().llps);
  assert.deepEqual(leaf().llps?.map(r => [r.sourceId, r.section]), [['middle', 'a'], ['middle', 'b'], ['root', undefined]]);
  assert.equal(leaf('other').llps, undefined);
  assert.equal(store.handoffSnapshot('other', 'leaf').llps, undefined);
  edit('middle', decision + '#test');
  assert.deepEqual(snapshot().llps?.map(r => r.url), [decision + '#test', plan]);
  edit('replacement', plan + '#next');
  store.apply({ action: 'reparent', id: 'leaf', parentId: 'replacement', revision: store.get('leaf')!.revision,
    rowId: 'replacement-row', operation: 'move' });
  assert.deepEqual(snapshot().llps?.map(r => r.url), [plan + '#next']);
  assert.deepEqual(leaf().llps, snapshot().llps);
  store.apply({ action: 'remove-placement', itemId: 'replacement', spaceId: 's', revision: 1, operation: 'remove' });
  assert.equal(leaf().llps, undefined);
  assert.equal(snapshot().llps, undefined);
});

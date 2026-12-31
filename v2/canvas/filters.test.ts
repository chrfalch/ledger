import test from 'node:test';
import assert from 'node:assert/strict';
import type { SpaceView } from '../core/planning.js';
import { cardStates, defaultStates } from '../core/preferences.js';
import { carriers, isDefault, quickFilter, quickFilters, standsFor } from './filters.js';
import { runRows } from './runRows.js';

const states = (name: string) => quickFilters.find(filter => filter.name === name)!.states;

test('defines each quick filter with the existing states', () => {
  assert.deepEqual(states('Active'), ['idea', 'template', 'planned', 'working', 'review', 'waiting', 'blocked', 'deferred']);
  assert.deepEqual(states('Done'), ['verified', 'skipped']);
  assert.deepEqual(states('Everything'), [...cardStates]);
  // Together they leave out only what ended without a result.
  assert.deepEqual([...states('Active'), ...states('Done')], cardStates.filter(state => state !== 'archived' && state !== 'abandoned'));
});

test('names a stored choice only when it is exactly a quick filter', () => {
  assert.equal(quickFilter([...states('Active')].reverse()), 'Active');
  assert.equal(quickFilter(defaultStates), undefined);
  assert.ok(isDefault(defaultStates));
  assert.equal(quickFilter([]), undefined);
  assert.equal(quickFilter(['verified']), undefined);
  assert.equal(quickFilter(states('Active').slice(1)), undefined);
});

type Entry = SpaceView['entries'][number];
const entry = (id: string, rest: { parentId?: string; run?: Entry['run'] } = {}) => ({
  item: { id, kind: 'task', title: id, revision: 1, ...(rest.parentId && { parentId: rest.parentId }) },
  placement: { itemId: id, spaceId: 's', position: null, folded: false, bookmarked: false, revision: 1 },
  rows: [], dependencyIds: [], updates: [], ...(rest.run && { run: rest.run }),
}) as unknown as Entry;

test('shows what needs the operator on its own card, on the owner of its run, or on the folded parent', () => {
  const entries = [entry('garden'), entry('beds', { parentId: 'garden' }), entry('roses', { parentId: 'beds' }), entry('fence'),
    entry('round', { run: { startedAt: '2026-12-01T09:00:00.000Z', owner: 'fence' } }), entry('approve', { parentId: 'round' })];
  const { places } = runRows(entries);
  const carried = carriers(['roses', 'approve', 'elsewhere'], entries);
  assert.deepEqual([...carried.keys()].sort(), ['approve', 'beds', 'fence', 'garden', 'round', 'roses'].sort());
  const cards = (folded: string[]) => ['garden', 'beds', 'roses', 'fence'].filter(id => standsFor(id, carried.get(id), places, folded.includes(id)));
  assert.deepEqual(cards([]), ['roses', 'fence']);
  assert.deepEqual(cards(['garden']), ['garden', 'roses', 'fence']);
  assert.equal(standsFor('garden', undefined, places, true), false);
});

test('stops at a task it already passed when a parent and a run owner form a circle', () => {
  // 'now' is a run of 'track', and 'track' is a child of 'now'.
  const entries = [entry('now', { run: { startedAt: '2026-12-01T09:00:00.000Z', owner: 'track' } }), entry('track', { parentId: 'now' })];
  // Without a stop the walk would go round for ever; fail instead of hanging.
  let steps = 0;
  for (const e of entries) {
    const parentId = e.item.parentId;
    Object.defineProperty(e.item, 'parentId', { get: () => { if (++steps > 100) throw Error('carriers went round the circle'); return parentId; } });
  }
  assert.deepEqual([...carriers(['now'], entries)], [['now', ['now']], ['track', ['now']]]);
  assert.deepEqual([...carriers(['track'], entries)], [['track', ['track']], ['now', ['track']]]);
});

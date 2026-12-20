import assert from 'node:assert/strict';
import test from 'node:test';
import type { SpaceView } from '../core/planning.js';
import { rolledUp } from './rollup.js';

type Entry = SpaceView['entries'][number];

function entry(id: string, opts: { parentId?: string; stage?: string; children?: string[]; inherited?: string }): Entry {
  return {
    item: { id, title: id, kind: 'task', parentId: opts.parentId },
    updates: opts.stage ? [{ stage: opts.stage, agent: 'Codex', note: opts.stage }] : [],
    rows: opts.children?.map(childId => ({ rowId: 'r-' + childId, childId, promoted: true })),
    childrenProgress: opts.children && { verified: 0, total: opts.children.length, inherited: opts.inherited },
  } as unknown as Entry;
}

function space(...entries: Entry[]) {
  return new Map(entries.map(e => [e.item.id, e]));
}

test('an inherited state hands its badge to a visible child', () => {
  const byId = space(
    entry('c', { children: ['c8', 'c9'], inherited: 'Blocked' }),
    entry('c8', { parentId: 'c', stage: 'Blocked' }),
    entry('c9', { parentId: 'c', stage: 'Verified' }),
  );
  assert.equal(rolledUp(byId.get('c')!, byId, new Set(['c', 'c8'])), '1 blocked');
});

test('counts every carrier, including filtered ones, once one is visible', () => {
  const byId = space(
    entry('b', { children: ['b1', 'b2'], inherited: 'Deferred' }),
    entry('b1', { parentId: 'b', stage: 'Deferred' }),
    entry('b2', { parentId: 'b', stage: 'Deferred' }),
  );
  assert.equal(rolledUp(byId.get('b')!, byId, new Set(['b', 'b1'])), '2 deferred');
});

test('keeps the badge when no carrier is visible', () => {
  const byId = space(
    entry('c', { children: ['c8'], inherited: 'Blocked' }),
    entry('c8', { parentId: 'c', stage: 'Blocked' }),
  );
  assert.equal(rolledUp(byId.get('c')!, byId, new Set(['c'])), undefined);
});

test('keeps a state set on the parent itself', () => {
  const byId = space(
    entry('c', { stage: 'Deferred', children: ['c8'], inherited: 'Deferred' }),
    entry('c8', { parentId: 'c', stage: 'Deferred' }),
  );
  assert.equal(rolledUp(byId.get('c')!, byId, new Set(['c', 'c8'])), undefined);
});

test('verified and planned parents never roll up', () => {
  const byId = space(
    entry('v', { children: ['v1'], inherited: 'Verified' }),
    entry('v1', { parentId: 'v', stage: 'Verified' }),
    entry('p', { children: ['p1'] }),
    entry('p1', { parentId: 'p' }),
  );
  assert.equal(rolledUp(byId.get('v')!, byId, new Set(['v', 'v1'])), undefined);
  assert.equal(rolledUp(byId.get('p')!, byId, new Set(['p', 'p1'])), undefined);
});

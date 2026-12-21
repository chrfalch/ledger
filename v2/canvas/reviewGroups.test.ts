import test from 'node:test';
import assert from 'node:assert/strict';
import type { SpaceView } from '../core/planning.js';
import type { PrNode } from '../core/pr-graph.js';
import { groupReviews } from './reviewGroups.js';
import { flowLayout } from './flow.js';
import { layout } from './layout.js';

type Entry = SpaceView['entries'][number];
function task(id: string, stage?: string, options: { parent?: string; needs?: string[] } = {}): Entry {
  return { item: { id, kind: 'task', title: id, revision: 1, ...(options.parent && { parentId: options.parent }) },
    placement: { itemId: id, spaceId: 's', position: null, folded: false, bookmarked: false, revision: 1 },
    rows: [], dependencyIds: options.needs ?? [],
    updates: stage ? [{ agent: 'A', at: 1, revision: 1, stage, note: id }] : [] } as Entry;
}
function review(id: string, stage: string | undefined, terminal: boolean, trackingTaskId = 'track'): Entry {
  return { ...task(id, stage), reviewSubject: { trackingTaskId, runId: 'run-' + id, head: id.padEnd(40, '0'), terminal, superseded: false } };
}
const ids = (entries: Entry[]) => entries.map(e => e.item.id);
const pr = (taskId: string, state: PrNode['state'], number = 2): PrNode =>
  ({ repo: 'a/b', repoId: '1', number, state, fresh: true, links: [{ taskId, condition: null }] });

test('groups the active review and folds finished attempts without changing saved entries', () => {
  const entries = [task('track'), review('now', 'Working', false), task('step', undefined, { parent: 'now' }),
    review('old', 'Verified', true), task('old-step', 'Verified', { parent: 'old' })];
  const before = structuredClone(entries);
  const shown = groupReviews(entries);
  assert.deepEqual(ids(shown), ['track', 'now', 'step']);
  assert.equal(shown[1].item.parentId, 'track');
  assert.deepEqual(shown[0].reviewHistory!.reviews.map(r => [r.id, r.stage]), [['old', 'Verified']]);
  assert.equal(shown[0].childrenProgress, undefined);
  assert.deepEqual(shown[0].rows, []);
  assert.deepEqual(entries, before);
  const { graph, geometry, owner } = flowLayout(layout(shown), [], 1200, shown);
  assert.deepEqual(graph.edges, []);
  assert.equal(owner.get('now'), 'track');
  const opened = groupReviews(entries, [], { open: new Set(['track']) });
  const taller = flowLayout(layout(opened), [], 1200, opened).geometry;
  assert.equal(taller.get('track')!.height - geometry.get('track')!.height, 32);
});

test('keeps unresolved work, dependents and backports of finished reviews visible', () => {
  const old = review('old', 'Verified', true);
  const shows = (entries: Entry[], prs: PrNode[] = [], keep?: string) =>
    ids(groupReviews([task('track'), old, ...entries], prs, { keep })).includes('old');
  assert.equal(shows([]), false);
  assert.equal(shows([task('backport', 'Waiting', { parent: 'old' })]), true);
  assert.equal(shows([task('next', undefined, { needs: ['old'] })]), true);
  assert.equal(shows([], [pr('old', 'open')]), true);
  assert.equal(shows([], [pr('old', 'merged')]), false);
  const both = pr('old', 'open');
  both.links.push({ taskId: 'track', condition: null });
  assert.equal(shows([], [both]), false);
  assert.equal(shows([], [], 'old'), true);
});

test('leaves missing trackers, filed roots and cycles alone', () => {
  const alone = [review('a', 'Verified', true, 'gone')];
  assert.deepEqual(groupReviews(alone), alone);
  const filed = review('b', 'Working', false);
  filed.item.parentId = 'folder';
  assert.equal(groupReviews([task('track'), task('folder'), filed])[2].item.parentId, 'folder');
  const cycle = [review('c', 'Working', false), task('track', undefined, { parent: 'c' })];
  assert.equal(groupReviews(cycle)[0].item.parentId, undefined);
  const plain = [task('track')];
  assert.equal(groupReviews(plain), plain);
});

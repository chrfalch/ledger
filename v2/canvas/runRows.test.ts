import test from 'node:test';
import assert from 'node:assert/strict';
import type { SpaceView } from '../core/planning.js';
import type { PrNode } from '../core/pr-graph.js';
import { asks } from '../core/asks.js';
import { boardResources, runPlace, runRows, type DisplayEntry } from './runRows.js';
import { flowLayout } from './flow.js';
import { layout } from './layout.js';

type Entry = SpaceView['entries'][number];
function task(id: string, stage?: string, options: { parent?: string; needs?: string[] } = {}): Entry {
  return { item: { id, kind: 'task', title: id, revision: 1, ...(options.parent && { parentId: options.parent }) },
    placement: { itemId: id, spaceId: 's', position: null, folded: false, bookmarked: false, revision: 1 },
    rows: [], dependencyIds: options.needs ?? [], ...(stage === 'Verified' && { completion: { stage, reasons: [] } }),
    updates: stage ? [{ agent: 'A', at: 1, revision: 1, stage, note: id }] : [] } as Entry;
}
function review(id: string, stage: string | undefined, day: number, superseded = false): Entry {
  return { ...task(id, stage), run: { startedAt: new Date(Date.UTC(2026, 11, day, 9)).toISOString(), owner: 'track' },
    reviewSubject: { trackingTaskId: 'track', runId: 'run-' + id, head: id.padEnd(40, '0'),
      terminal: stage === 'Verified' || stage === 'Archived', superseded } };
}
function approval(id: string, parent: string, needs: string[] = []): Entry {
  const entry = task(id, undefined, { parent, needs });
  entry.item.step = { approvalRequired: true };
  entry.stepState = { status: 'waiting', reason: 'Awaiting operator approval', revision: 0, available: ['approve', 'decline', 'skip'] };
  return entry;
}
const ids = (entries: Entry[]) => entries.map(e => e.item.id);
const owner = (entries: DisplayEntry[], id = 'track') => entries.find(e => e.item.id === id)!.runs!;
const pr = (taskId: string, state: PrNode['state'], number = 2): PrNode =>
  ({ repo: 'a/b', repoId: '1', number, state, fresh: true, links: [{ taskId, condition: null }] });

test('lists runs on their owner, newest first, without changing saved entries', () => {
  const entries = [task('track'), review('old', 'Verified', 1), task('old-step', 'Verified', { parent: 'old' }),
    review('stuck', 'Waiting', 2, true), review('now', 'Working', 3), task('step', undefined, { parent: 'now' })];
  const before = structuredClone(entries);
  const shown = runRows(entries);
  assert.deepEqual(ids(shown.entries), ['track']);
  const runs = owner(shown.entries);
  assert.deepEqual(runs.current.map(r => r.id), ['now', 'stuck']);
  assert.equal(runs.current[1].superseded, true);
  assert.deepEqual(runs.older.map(r => r.id), ['old']);
  assert.deepEqual(runs.current[0].tasks, ['now', 'step']);
  assert.deepEqual(shown.places.get('step'), { owner: 'track', root: 'now' });
  assert.deepEqual(entries, before);
  const height = (list: DisplayEntry[]) => flowLayout(layout(list), [], 1200, list).geometry.get('track')!.height;
  const opened = runRows(entries, { open: new Set(['track']) });
  assert.equal(height(opened.entries) - height(shown.entries), 50);
  assert.equal(height(shown.entries) - height([task('track')]), 22 + 8 + 50 + 66 + 32);
  // A folded owner keeps its rows.
  const folded = structuredClone(entries);
  folded[0].placement.folded = true;
  assert.equal(height(runRows(folded).entries), 76 + 22 + 8 + 50 + 66 + 32);
});

test('keeps the latest result per machine and any unfinished run out of the older list', () => {
  const run = (id: string, machine: string, day: number, stage?: string) => {
    const { reviewSubject, ...entry } = review(id, stage, day);
    return { ...entry, item: { ...entry.item, title: 'track' }, run: { ...entry.run!, machine } };
  };
  const { current, older } = owner(runRows([task('track'), run('a', 'one', 1, 'Verified'), run('b', 'two', 2, 'Verified'),
    run('c', 'one', 3, 'Verified'), run('d', 'one', 0, 'Abandoned'), task('d-step', undefined, { parent: 'd' }),
    run('e', 'one', 1, 'Verified'), task('backport', 'Waiting', { parent: 'e' })]).entries);
  assert.deepEqual(current.map(r => r.id), ['c', 'b', 'e']);
  assert.deepEqual(older.map(r => r.id), ['a', 'd']);
  assert.equal(current[0].name, 'one');
});

test('asks for the operator only when an answer is possible now', () => {
  const first = task('first', 'Working', { parent: 'now' });
  const step = approval('step', 'now', ['first']);
  step.unmetPrerequisites = 1;
  const check = (...entries: Entry[]) => owner(runRows([task('track'), review('now', 'Waiting', 3), ...entries]).entries).current[0].needs;
  assert.equal(check(first, step), undefined);
  step.unmetPrerequisites = 0;
  assert.equal(check(task('first', 'Verified', { parent: 'now' }), step), 'Approval');
  const agent = task('triage', undefined, { parent: 'now' });
  agent.item.step = { decider: 'agent', when: 'x' };
  agent.stepState = { status: 'pending', reason: '', revision: 0, available: ['skip'] };
  assert.equal(check(agent), undefined);
  agent.item.step = { decider: 'operator', when: 'x' };
  assert.equal(check(agent), 'Decision');
  step.stepState!.approval = 'declined';
  assert.deepEqual(asks(step, new Map()), []);
});

test('arrows and open links of a run attach to its owner', () => {
  const entries = [task('track'), review('now', 'Working', 3), task('step', undefined, { parent: 'now', needs: ['before'] }),
    task('before'), task('after', undefined, { needs: ['step'] })];
  const { entries: shown, all, places } = runRows(entries);
  const listed = all.filter(e => places.has(e.item.id));
  const both = pr('step', 'open');
  both.links.push({ taskId: 'after', condition: null }, { taskId: 'track', condition: null }, { taskId: 'now', condition: null });
  const { graph } = flowLayout(layout(shown), [both], 1200, [...shown, ...listed], places);
  assert.deepEqual(graph.edges.filter(e => e.kind === 'dependency').map(e => [e.source, e.target]).sort(),
    [['before', 'track'], ['track', 'after']]);
  assert.deepEqual(graph.edges.filter(e => e.kind === 'tracking').map(e => e.target).sort(), ['after', 'track']);
  assert.deepEqual(boardResources([pr('step', 'open'), pr('step', 'merged', 3), pr('track', 'merged', 4)], places)
    .map(n => 'number' in n && n.number), [2, 4]);
});

test('a focused run shows as cards inside its owner', () => {
  const entries = [task('track'), review('now', 'Working', 3), task('step', undefined, { parent: 'now' }), review('old', 'Verified', 1)];
  const { entries: shown, places } = runRows(entries, { keep: 'step' });
  assert.deepEqual(ids(shown), ['track', 'now', 'step']);
  assert.equal(shown[1].item.parentId, 'track');
  assert.deepEqual([...places.keys()], ['old']);
});

test('leaves runs without a visible owner alone', () => {
  const plain = [task('track'), { ...review('now', 'Working', 3), run: { startedAt: '2026-12-01T00:00:00Z' } }];
  assert.equal(runRows(plain).entries, plain);
  assert.deepEqual(ids(runRows([review('gone', 'Working', 3)]).entries), ['gone']);
  const inside = [review('now', 'Working', 3), task('track', undefined, { parent: 'now' })];
  assert.deepEqual(ids(runRows(inside).entries), ['now', 'track']);
  assert.equal(runPlace('missing', new Map()), undefined);
});

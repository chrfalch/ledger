import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlanningStore } from '../core/planning.js';
import { createTree } from '../client/tree.js';
import { cli } from './cli.js';
import { additions } from './preview.js';
import { recipe, intent } from './recipe.js';
import type { RoundView } from './engine.js';

function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'on-call-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (cmd: string, data: object = {}) =>
    JSON.parse(JSON.stringify(cli(['--fixture', dir, cmd], () => JSON.stringify(data))));
  const def = recipe({
    operator: 'demo',
    repo: 'example/app',
    repoId: '123',
    space: 'trial',
    parentId: 'week',
    role: 'reviewer',
    context: 'sdk-duty',
    version: 1,
    workflowVersion: 1,
    priority: 'first',
    since: 1,
    policy: 'confirmed-external',
    enabled: true,
  });
  return { run, def, dir };
}

test('round definitions need a specific scope and exact approval, separate from starting', (t) => {
  const { run, def } = fixture(t);
  assert.equal(intent('review a PR'), 'unmatched');
  assert.throws(() => run('on-call round'), /No definition/);
  for (const invalid of [
    { since: null },
    { operator: '' },
    { parentId: '' },
    { ci: true },
    { policy: 'any' },
  ])
    assert.throws(() => run('preview', { ...def, ...invalid }));
  const offer = run('preview', def);
  assert.equal(run('history').length, 0);
  assert.throws(() => run('save', { next: { ...def, priority: 'changed' }, confirm: offer.digest }));
  run('save', { next: def, confirm: offer.digest });
  assert.throws(() => run('save', { next: def, confirm: offer.digest }), /Stale/);
  assert.throws(() => run('preview', { ...def, version: 2, repoId: 'different' }), /Different scope/);
  assert.throws(() => run('on-call round', { owner: 'one', budget: 0, until: 99 }));
  assert.throws(() => run('offer', { owner: 'one', generation: 1 }));
  for (const version of [2, 3]) {
    const next = { ...def, version, enabled: version === 3 };
    run('save', { next, confirm: run('preview', next).digest });
    if (version === 2) assert.throws(() => run('on-call round'), /Disabled/);
  }
  run('on-call round', { owner: 'one', until: 100, budget: 4 });
  const next = { ...def, version: 4 };
  assert.throws(() => run('save', { next, confirm: run('preview', next).digest }), /Finish/);
});

test('paged SDK trial, cross-session resume and retry-safe board preview on disposable planning data', (t) => {
  const { run, def, dir } = fixture(t);
  run('save', { next: def, confirm: run('preview', def).digest });
  const writer = { owner: 'one', generation: 1 };
  run('on-call round', { owner: 'one', until: 100, budget: 5 });
  const items = Array.from({ length: 100 }, (_, i) => ({
    kind: 'pr',
    number: i + 1,
    head: 'a'.repeat(40),
    event: 'e' + i,
    at: 10,
    author: i === 42 ? 'first' : 'other',
    external: true,
    open: true,
    draft: false,
  }));
  run('page', { ...writer, source: 'board', cursor: null, next: '2', items: items.slice(0, 21) });
  assert.throws(() => run('additions', { parentRevision: 1, known: [] }), /discovery/);
  run('page', {
    ...writer,
    source: 'board',
    cursor: '2',
    next: null,
    items: [
      { ...items[0], taskId: 'exists' },
      { ...items[1], passive: true },
    ],
  });
  run('page', { ...writer, source: 'pr', cursor: null, next: null, items });
  run('page', { ...writer, source: 'issue', cursor: null, next: null, items: [items[0]] });
  assert.equal(run('offer', writer).prompt.number, 43);
  run('transfer', { ...writer, to: 'two', confirmed: true });
  const view: RoundView = run('what changed?');
  assert.equal(view.queue.length, 100);
  assert.equal(view.prompt, undefined);
  assert.throws(() => run('offer', writer), /Stale/);
  assert.throws(() => additions(def, view, 1, new Map(), 40), /Single task/);
  const plan = additions(def, view, 1, new Map());
  assert.equal(plan.holds.length, 1);
  assert.equal(plan.links.length, 98);
  assert.ok(plan.chunks.length > 1);
  assert.ok(plan.chunks.every((c) => c.bytes <= 16384));
  const store = PlanningStore.create(join(dir, 'board.sqlite'));
  try {
    store.apply({ action: 'create-space', spaceId: def.space, title: 'Trial', operation: 'space' });
    createTree(store, def.space, {
      operation: 'root',
      root: { id: 'week', title: 'SDK duty', kind: 'task' },
    });
    for (const chunk of plan.chunks) createTree(store, def.space, chunk.command);
    const readback = new Map(plan.links.map((l) => [l.id, store.get(l.id)!.link!]));
    const retry = additions(def, view, 1, readback);
    assert.equal(retry.chunks.length, 0);
    assert.deepEqual(retry.links, plan.links);
    assert.deepEqual(additions(def, view, 1, new Map()), plan);
  } finally {
    store.close();
  }
});

test('a new definition cannot race checkpoint creation', (t) => {
  const { dir, run, def } = fixture(t);
  run('save', { next: def, confirm: run('preview', def).digest });
  const next = { ...def, version: 2 };
  const confirm = run('preview', next).digest;
  cli(['--fixture', dir, 'on-call round'], () => {
    assert.throws(() => run('save', { next, confirm }), /EEXIST/);
    return JSON.stringify({ owner: 'one', until: 100, budget: 4 });
  });
  assert.equal(run('history').length, 1);
  assert.throws(() => run('save', { next, confirm }), /Finish/);
});

// @ref LLP 0009#build-and-decide-in-stages
// Synthetic stores only. There is deliberately no configurable source or destination.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { folderOf } from '../../tools/ledger/file-store.js';
import { parseRecord, recordJson } from '../../tools/ledger/record.js';
import { PlanningStore } from '../core/planning.js';
import { inventoryV1Fixture, type MigrationInventory } from './inventory.js';

const spaceId = 'migration';
const repo = 'github.com/example/app';
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const key = (id: string) => 'm-' + hash(id).slice(0, 32);
const record = (slug: string, location = '', notes = '') =>
  recordJson(parseRecord(['# Task ledger — ' + slug, '', '## Location', location, '', '## Notes', notes].join('\n')));

function write(path: string, data: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data, { flag: 'wx', mode: 0o600 });
}

function bytes(dir: string): [string, string][] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile()).map((e): [string, string] => {
      const path = join(e.parentPath, e.name);
      return [path.slice(dir.length + 1), readFileSync(path, 'base64')];
    }).sort(([a], [b]) => a.localeCompare(b));
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ledger-roundtrip-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'v1');
  const archive = join(source, 'archive', folderOf(repo));
  write(join(archive, '2026-12-01-library.json'), record('library', '- status: done 2026-12-01'));
  write(join(archive, '2026-12-02-cancelled.json'), record('cancelled', '', '2026-12-02 abandoned: obsolete'));
  write(join(archive, '2026-12-03-legacy.json'), record('legacy'));
  write(join(source, 'aliases.json'), JSON.stringify({ 'github.com/example/old': repo }));
  write(join(source, 'evidence', 'library', 'tests.txt'), 'Passed\n');
  write(join(source, 'backlog', 'client', 'publish.json'),
    record('publish', '- depends on: library@github.com/example/old', 'Retain this note'));
  const scan = (storeRoot: string) => inventoryV1Fixture({ fixtureRoot: root, storeRoot, replicas: [] });
  return { root, source, scan, active: join(root, 'planning.sqlite') };
}

function project(inv: MigrationInventory) {
  return inv.tasks.map(task => ({
    id: key(task.id), title: task.slug,
    dependencies: inv.dependencies.filter(e => e.consumerId === task.id).map(e => key(e.targetId!)).sort(),
  })).sort((a, b) => a.id.localeCompare(b.id));
}

function view(store: PlanningStore) {
  const result = store.view(spaceId);
  assert.ok(result, 'Missing imported space');
  return result;
}

function inspect(store: PlanningStore) {
  return view(store).entries.map(({ item, dependencyIds }) => ({
    id: item.id, title: item.title, dependencies: [...(dependencyIds ?? [])].sort(),
  })).sort((a, b) => a.id.localeCompare(b.id));
}

function stage(f: ReturnType<typeof fixture>, interrupt = false) {
  const inv = f.scan(f.source);
  if (inv.activationBlocked || inv.tasks.some(task => task.claimed || task.place === 'active')) {
    throw Error('Quarantined source');
  }
  const pending = f.active + '.pending';
  const db = PlanningStore.create(pending);
  try {
    db.apply({ action: 'create-space', spaceId, operation: 'space', title: 'Imported' });
    const tasks = project(inv);
    for (const { id, title } of tasks) {
      db.createAndPlace({ action: 'create', kind: 'task', id, title, operation: 'create-' + id }, spaceId, 'place-' + id);
      if (interrupt) throw Error('Interrupted import');
    }
    for (const { id, dependencies } of tasks) for (const dependsOn of dependencies) {
      db.apply({ action: 'add-dependency', taskId: id, dependsOn, revision: 0, operation: key(id + dependsOn) });
    }
    assert.deepEqual(inspect(db), tasks);
  } finally {
    db.close();
  }
  renameSync(pending, f.active);
}

test('interrupted staging stays invisible and a blocked prerequisite quarantines the import', t => {
  const f = fixture(t);
  const original = bytes(f.source);
  assert.throws(() => stage(f, true), /Interrupted import/);
  assert.throws(() => PlanningStore.open(f.active));
  assert.deepEqual(bytes(f.source), original);
  rmSync(f.active + '.pending');
  write(join(f.source, 'backlog', 'client', 'blocked.json'), record('blocked', '- depends on: cancelled@github.com/example/app'));
  assert.throws(() => stage(f), /Quarantined source/);
  assert.throws(() => PlanningStore.open(f.active));
});

test('recover an older SQLite snapshot and reverse the current view including the accepted task', t => {
  const f = fixture(t);
  const original = bytes(f.source);
  const inv = f.scan(f.source);
  assert.deepEqual(inv.tasks.map(t => t.outcome).filter(Boolean).sort(), ['abandoned', 'completed', 'unknown']);
  assert.equal(inv.dependencies[0]?.satisfied, true);
  stage(f);

  // Capture opaque v1 data for fields the planning projection cannot express.
  const backup = join(f.root, 'backup');
  mkdirSync(backup);
  const snapshot = join(backup, 'snapshot');
  copyFileSync(f.active, snapshot);
  const archive = join(backup, 'records');
  write(archive, JSON.stringify(original));
  const snapshotDigest = hash(readFileSync(snapshot));
  const archiveDigest = hash(readFileSync(archive));
  const journal = join(backup, 'journal');
  const id = key('backlog:client:follow-up');
  const command = { action: 'create', kind: 'task', operation: 'new-task', id, title: 'follow-up' } as const;
  write(journal, JSON.stringify(command));
  const watermark = hash(readFileSync(journal));
  const live = PlanningStore.open(f.active);
  const expected = (() => {
    try {
      live.createAndPlace(command, spaceId, 'new-placement');
      return view(live);
    } finally { live.close(); }
  })();
  rmSync(f.active);
  assert.equal(hash(readFileSync(snapshot)), snapshotDigest);
  copyFileSync(snapshot, f.active);
  const restored = PlanningStore.open(f.active);
  const exportRoot = join(f.root, 'reverse');
  function reverse(outstanding: number) {
    if (outstanding || JSON.stringify(view(restored)) !== JSON.stringify(expected)) {
      throw Error('Keep frozen');
    }
    // This adapter can represent new bare client tasks only.
    const known = new Set(inv.tasks.map(t => key(t.id)));
    const additions = view(restored).entries.filter(e => !known.has(e.item.id));
    for (const { item, dependencyIds, rows, updates } of additions) {
      if (item.kind !== 'task' || item.revision !== 1 || item.parentId || item.requirements ||
          dependencyIds?.length || rows?.length || updates?.length || !/^[a-z0-9-]+$/.test(item.title) ||
          item.id !== key('backlog:client:' + item.title)) throw Error('Keep frozen');
    }
    const payload = readFileSync(archive);
    assert.equal(hash(payload), archiveDigest);
    for (const [path, encoded] of JSON.parse(payload.toString())) {
      write(join(exportRoot, path), Buffer.from(encoded, 'base64'));
    }
    for (const { item } of additions) {
      write(join(exportRoot, 'backlog', 'client', item.title + '.json'), record(item.title));
    }
  }
  try {
    assert.throws(() => reverse(0), /Keep frozen/);
    const entry = readFileSync(journal);
    assert.equal(hash(entry), watermark);
    for (let i = 0; i < 2; i++) restored.createAndPlace(JSON.parse(entry.toString()), spaceId, 'new-placement');
    assert.deepEqual(view(restored), expected);
    assert.throws(() => reverse(1), /Keep frozen/);
    reverse(0);
    const result = f.scan(exportRoot);
    assert.deepEqual(project(result), inspect(restored));
    assert.deepEqual(result.dependencies, inv.dependencies);
    assert.deepEqual(result.evidenceDigests, inv.evidenceDigests);
    assert.deepEqual(result.aliases, inv.aliases);
    assert.deepEqual(bytes(exportRoot).filter(([path]) => !path.endsWith('/follow-up.json')), original);
    assert.deepEqual(bytes(f.source), original);
    restored.apply({ action: 'rename', id, title: 'changed', operation: 'late-write', revision: 1 });
    assert.throws(() => reverse(0), /Keep frozen/);
  } finally { restored.close(); }
});

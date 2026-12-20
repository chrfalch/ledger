import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openFixture } from '../server/fixture.js';
import { npmTick } from './npm-tick.js';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'npm-tick-'));
  const store = openFixture(dir);
  const db = new DatabaseSync(join(dir, 'planning.sqlite'));
  t.after(() => { db.close(); store.close(); rmSync(dir, { recursive: true }); });
  let seq = 0;
  function link(name: string, taskId = 'keyboard', version = '1.0.0', spaceId = 'canvas') {
    const base = { name, version, taskId, spaceId };
    store.applyNpmRequirement({ ...base, operation: 'link-' + ++seq, action: 'link-npm', revision: 0, kind: 'delivery' });
    return (revision: number) => store.applyNpmRequirement({
      ...base, operation: 'refresh-' + ++seq, revision, action: 'refresh-npm',
    });
  }
  return { db, store, link };
}

test('host ignores inactive links and observes multiple tasks, versions and spaces once', async t => {
  const { db, store, link } = fixture(t);
  const seen: string[] = [];
  const options = { fetch: async (url: unknown) => {
    seen.push(String(url));
    return Response.json({ name: 'shared', versions: { '1.0.0': { version: '1.0.0' } } });
  } };
  await npmTick(db, options);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='npm_cache'").get(), undefined);
  link('shared', 'shared-layout');
  link('shared', 'shared-layout', '2.0.0', 'release');
  link('shared', 'baseline', '1.0.0', 'release');
  link('only-removed-space');
  store.apply({ action: 'create', operation: 'gone-task', id: 'gone', kind: 'task', title: 'Removed' });
  store.apply({ action: 'add-placement', operation: 'gone-place', spaceId: 'release', itemId: 'gone', revision: 0 });
  link('removed-placement', 'gone', '1.0.0', 'release');
  link('unlinked', 'shared-layout');
  db.exec(`CREATE TABLE IF NOT EXISTS removed_spaces(id TEXT PRIMARY KEY);
    INSERT INTO removed_spaces VALUES('canvas');
    UPDATE placements SET removed=1,x=NULL,y=NULL WHERE itemId='gone';
    UPDATE npm_links SET removed=1 WHERE name='unlinked';`);
  await npmTick(db, options);
  assert.deepEqual(seen, ['https://registry.npmjs.org/shared']);
  const evidence = store.readNpmRequirements('release', 'shared-layout').filter(r => !r.removed);
  assert.deepEqual(evidence.map(e => e.status), ['published', 'missing']);
  assert.equal(store.readNpmRequirements('release', 'baseline')[0].status, 'published');
});

test('manual intent survives cooldown, registry pause and revision changes during fetch', async t => {
  const { db, link } = fixture(t);
  const refresh = link('manual');
  const requested = () => db.prepare('SELECT refresh FROM npm_links').get()!.refresh;
  let time = 100_000;
  let calls = 0;
  const options = { now: () => time, fetch: async () => {
    calls++;
    if (calls === 2) {
      refresh(2);
      return new Response(null, { status: 429, headers: { 'retry-after': '300' } });
    }
    return new Response(null, { status: 404 });
  } };
  await npmTick(db, options);
  refresh(1);
  await npmTick(db, options);
  assert.equal(requested(), 1);
  time += 60_000;
  await npmTick(db, options);
  assert.equal(calls, 2);
  assert.equal(requested(), 1);
  time += 120_000;
  await npmTick(db, options);
  assert.equal(requested(), 1);
  time += 180_000;
  await npmTick(db, options);
  assert.equal(requested(), 0);
  assert.equal(calls, 3);
});

test('bounded ticks rotate across packages even when older work is due again', async t => {
  const { db, link } = fixture(t);
  for (const pkg of ['a', 'b', 'c', 'd', 'e']) link(pkg);
  let time = 100_000;
  const names: string[] = [];
  const options = { now: () => time, fetch: async (url: unknown) => {
    names.push(String(url).split('/').at(-1)!);
    return new Response(null, { status: 404 });
  } };
  await npmTick(db, options);
  assert.deepEqual(names, ['a', 'b', 'c']);
  time += 60 * 60_000;
  await npmTick(db, options);
  assert.deepEqual(names, ['a', 'b', 'c', 'd', 'e', 'a']);
});

test('required release incidents survive verification, preserve other receipts and respect acknowledgements', async t => {
  const { db, store, link } = fixture(t);
  const taskId = 'shared-layout';
  const report = { spaceId: 'canvas', itemId: taskId, note: 'Local evidence', agent: 'Test' };
  store.report({ ...report, stage: 'Verified', revision: 0 });
  store.report({ ...report, spaceId: 'release', stage: 'Blocked', revision: 0 });
  const [other] = store.attention('release');
  link('shared', taskId);
  link('shared', taskId, '2.0.0');
  store.applyNpmRequirement({ action: 'link-npm', spaceId: 'canvas', taskId: 'keyboard',
    operation: 'passive', name: 'shared', version: '1.0.0', kind: 'tracking', revision: 0 });
  let time = Date.now();
  const tick = async (first: string | null, second: string | null, offline = false) => {
    time += 16 * 60_000;
    const versions = Object.fromEntries([first, second].flatMap((integrity, i) => {
      const version = (i + 1) + '.0.0';
      return integrity ? [[version, { version, dist: { integrity } }]] : [];
    }));
    await npmTick(db, { now: () => time, fetch: async () => offline ?
      new Response(null, { status: 503 }) : Response.json({ name: 'shared', versions }) });
  };
  await tick('a', 'b');
  assert.deepEqual(store.attention(), [other]);
  await tick(null, 'bad');
  const [withdrawn, changed] = store.attention('canvas').sort((a,b) => a.text.localeCompare(b.text));
  assert.equal(store.attention().length, 5);
  assert.match(withdrawn.text, /shared@1.0.0 withdrawn/);
  assert.match(changed.text, /shared@2.0.0 integrity changed/);
  assert.equal(store.view('canvas')!.entries.find(e => e.item.id === taskId)!.updates![0].stage, 'Verified');
  store.acknowledgeAttention(taskId, [changed.id], 'canvas');
  await tick(null, 'bad');
  await tick(null, null, true);
  assert.deepEqual(store.attention('canvas'), [withdrawn]);
  assert.equal(store.attention('release').length, 3);
  assert.deepEqual(store.attention('release')[0], other);
  store.report({ ...report, spaceId: 'release', stage: 'Working', revision: 1 });
  assert.equal(store.attention('release').length, 2);
  await tick('a', 'b');
  assert.deepEqual(store.attention(), []);
  await tick(null, 'bad');
  assert.equal(store.attention().length, 4);
  assert.ok(store.attention('canvas').every(a => a.id > changed.id));
  store.applyNpmRequirement({ action: 'unlink-npm', spaceId: 'canvas', taskId,
    operation: 'remove', name: 'shared', version: '1.0.0', revision: 1 });
  assert.equal(store.attention().length, 2);
  store.applyNpmRequirement({ action: 'link-npm', spaceId: 'canvas', taskId,
    operation: 'track', name: 'shared', version: '2.0.0', revision: 1, kind: 'tracking' });
  assert.deepEqual(store.attention(), []);
});

test('configured host settles all spaces even without registry links and stops between spaces', { timeout: 5000 }, async t => {
  const { startNpmObserver } = await import('./npm-tick.js');
  const { db } = fixture(t);
  const seen: string[] = [];
  const path = String(db.prepare('PRAGMA database_list').get()!.file);
  await new Promise<void>(resolve => {
    const stop = startNpmObserver(path, () => ['one', 'two', 'three'], space => {
      seen.push(space);
      if (space === 'two') { stop(); resolve(); }
    });
    t.after(stop);
  });
  assert.deepEqual(seen, ['one', 'two']);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='npm_cache'").get(), undefined);
});

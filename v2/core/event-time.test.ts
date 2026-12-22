import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { hasEventTimes } from './event-time.js';
import { PlanningStore } from './planning.js';

const space = { action: 'create-space', operation: 'space', spaceId: 's', title: 'Space' } as const;
const create = { action: 'create', operation: 'create', id: 't', kind: 'task', title: 'Task' } as const;
const link = { action: 'link-pr', operation: 'link', spaceId: 's', taskId: 't', revision: 0, kind: 'tracking',
  pr: { forge: 'github.com', repoId: 'R_1', number: 7, repo: 'team/project' } } as const;

test('a store without event times opens, replays and dates only new events', t => {
  const dir = mkdtempSync(join(tmpdir(), 'event-time-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'planning.sqlite');
  const seeded = PlanningStore.create(file);
  seeded.apply(space);
  const item = seeded.createAndPlace(create, 's', 'place');
  const linked = seeded.applyPrRequirement(link);
  seeded.close();
  // Recreate the journals exactly as earlier releases wrote them.
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec('ALTER TABLE events DROP COLUMN at; ALTER TABLE pr_events DROP COLUMN at');
  const times = (table: string) => db.prepare('SELECT at FROM ' + table + ' ORDER BY sequence').all().map(row => row.at);

  const reader = PlanningStore.openReadOnly(file);
  const before = reader.activity('s');
  assert.deepEqual([...reader.activitySnapshot('s')!.times.values()], [null]);
  assert.deepEqual(reader.activitySnapshot('s')!.prEvents, []);
  reader.close();

  const store = PlanningStore.open(file);
  t.after(() => store.close());
  assert.equal(hasEventTimes(db, 'events'), false, 'opening leaves the schema alone');
  assert.deepEqual(store.createAndPlace(create, 's', 'place'), item);
  assert.deepEqual(store.applyPrRequirement(link), linked);
  assert.deepEqual(store.activity('s'), before);
  assert.equal(hasEventTimes(db, 'events'), false, 'a replay writes nothing');
  assert.throws(() => store.preview(() => {
    store.apply({ action: 'rename', operation: 'draft', id: 't', title: 'Draft', revision: 1 });
    throw Error('stop');
  }), /stop/);
  assert.equal(hasEventTimes(db, 'events'), false, 'a rolled back write leaves no column');

  const start = Date.now();
  const rename = { action: 'rename', operation: 'rename', id: 't', title: 'Renamed', revision: 1 } as const;
  const renamed = store.apply(rename);
  const unlink = { action: 'unlink-pr', operation: 'unlink', spaceId: 's', taskId: 't', revision: 1,
    pr: { forge: 'github.com', repoId: 'R_1', number: 7 } } as const;
  const unlinked = store.applyPrRequirement(unlink);
  const end = Date.now();
  const recent = (at: unknown) => typeof at === 'number' && at >= start && at <= end;
  const recorded = times('events');
  assert.deepEqual(recorded.slice(0, 3), [null, null, null]);
  assert.ok(recorded.length === 4 && recent(recorded[3]));
  assert.equal(times('pr_events')[0], null);
  assert.ok(recent(times('pr_events')[1]));

  // Times are neither part of a receipt nor of the public activity entry.
  assert.deepEqual(store.apply(rename), renamed);
  assert.deepEqual(store.applyPrRequirement(unlink), unlinked);
  assert.deepEqual(times('events'), recorded);
  assert.ok(store.activity('s')!.entries.every(entry => !('at' in entry)));
  assert.deepEqual(store.activitySnapshot('s')!.prEvents.map(e => [e.action, e.number]), [['unlink-pr', 7]]);
  // An earlier installation can still append to the migrated journal.
  db.exec(`INSERT INTO events(operation,item,revision,request,result)
    SELECT 'old',item,revision+1,request,result FROM events WHERE operation='rename'`);
  assert.equal(times('events').at(-1), null);
  assert.equal(store.activity('s')!.entries.length, 3);
});

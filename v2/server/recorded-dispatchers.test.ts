import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { offersFrom, recordedDispatchers } from './dispatch.js';

// The Start sheet and Machines list what dispatchers reported in their polls.
// @ref LLP 0026#machines-and-run--details
test('a polled offer shows as a dispatcher on the canvas', t => {
  const dir = mkdtempSync(join(tmpdir(), 'recorded-dispatchers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = PlanningStore.create(join(dir, 'planning.sqlite'));
  assert.deepEqual(recordedDispatchers(store)(), []);
  const allows = 'Edits inside the worktree only.';
  const offer = { inFlight: false, repositories: [
    { repository: 'owner/a', adapters: [{ adapter: 'record', providers: [{ provider: 'p', models: ['m1'], modes: [{ mode: 'narrow', allows }] }] }] },
    { repository: 'owner/b', adapters: [{ adapter: 'record', providers: [{ provider: 'p', models: ['m2'], modes: [{ mode: 'narrow', allows }] }] }] },
  ] };
  const now = Date.now();
  store.pollStarts('key-1', now, 'mac-000000000001', { offer }, undefined, now);
  const [d] = recordedDispatchers(store)();
  assert.equal(d.installation, 'mac-000000000001');
  assert.equal(d.name, 'mac-000000000001');
  assert.equal(d.reachedAt, now);
  assert.deepEqual(d.repositories, [{ repository: 'owner/a' }, { repository: 'owner/b' }]);
  assert.deepEqual(d.adapters, [{ adapter: 'record', qualified: true, providers: [{ provider: 'p', models: ['m1', 'm2'] }], modes: [{ mode: 'narrow', allows }] }]);
  const choice = { installation: 'mac-000000000001', repository: 'owner/a', base: 'main', adapter: 'record', provider: 'p', model: 'm1', mode: 'narrow' };
  assert.equal(offersFrom(recordedDispatchers(store))(choice), true);
});

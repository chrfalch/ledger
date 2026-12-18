import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openFixture } from '../server/fixture.js';
import { FollowStore } from './store.js';
import { pending, postNotice } from './work.js';

test('CLI clears exactly the requested snapshot and keeps later arrivals and answers independent', t => {
  const dir = mkdtempSync(join(tmpdir(), 'changed-tasks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('./changes-cli.ts', import.meta.url));
  function call(args: string, input?: unknown, fail = false) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', cli, dir, ...args.split(' ')], {
      encoding: 'utf8', input: JSON.stringify(input) ?? '',
    });
    assert.equal(result.status, fail ? 1 : 0, result.stderr);
    return fail ? null : JSON.parse(result.stdout);
  }
  call('list', undefined, true);
  assert.deepEqual(readdirSync(dir), []);
  openFixture(dir).close();
  const planning = join(dir, 'planning.sqlite');
  const before = readFileSync(planning);
  assert.deepEqual(call('list'), []);
  assert.equal(readdirSync(dir).some(f => f.includes('inbox')), false);
  const work = join(dir, 'work-inbox.sqlite');
  const question = { id: 'q1', space: 'canvas', task: 'shared-layout', kind: 'question', message: 'Ready?' } as const;
  postNotice(work, question);
  const db = new DatabaseSync(join(dir, 'pr-inbox.sqlite'));
  t.after(() => db.close());
  const follow = new FollowStore(db);
  const ref = { repoId: 'team', repo: 'team/repo', number: 23 };
  for (const task of ['shared-layout', 'keyboard']) follow.follow(ref, task);
  const observation = { at: 1, head: 'abc', state: 'open', checks: 'ok', reviews: 'r1', comments: 'c1' } as const;
  follow.observe(ref, observation);
  const counts = [{ space: 'canvas', count: 2 }, { space: 'release', count: 1 }];
  assert.deepEqual(call('list'), counts);
  const first = call('show canvas shared-layout');
  assert.equal(first.details.length, 2);
  assert.deepEqual(call('list'), counts);
  call('seen canvas', undefined, true);
  call('seen canvas', first.receipt, true);
  call('seen release shared-layout', first.receipt, true);
  call('seen canvas keyboard', first.receipt, true);
  call('show release keyboard', undefined, true);
  call('seen canvas shared-layout', first.receipt);
  assert.deepEqual(call('list'), [{ space: 'canvas', count: 1 }]);
  assert.equal(pending(work).questions, 1);
  const batch = call('list canvas');
  assert.equal(batch.tasks[0].id, 'keyboard');
  follow.observe(ref, { ...observation, head: 'def', at: 2 });
  postNotice(work, { ...question, id: 'q2' });
  call('seen canvas', batch.receipt);
  call('seen canvas shared-layout', first.receipt);
  assert.deepEqual(call('list'), counts);
  assert.equal(call('show canvas keyboard').details.length, 1);
  assert.equal(call('show release shared-layout').details.length, 2);
  call('seen canvas', call('list canvas').receipt);
  assert.deepEqual(call('list'), []);
  assert.equal(pending(work).questions, 2);
  assert.deepEqual(readFileSync(planning), before);
});

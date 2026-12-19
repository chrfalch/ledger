import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ownership } from './tree.js';

function trial(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ownership-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'tree.sqlite');
  const run = (...args: string[]) => ownership(file, 'feature', ...args);
  const init = () => run('init', 'parent', 'expo/expo', 'facebook/react-native');
  return { run, init, file };
}

test('handover keeps questions and outcomes distinct and fences the former owner', t => {
  const { run, init } = trial(t);
  init();
  run('helper', '1', '1', 'relay', '*', 'Coordinate both releases');
  assert.throws(() => run('helper', '2', '1', 'ack', '2'), /fenced/);
  run('parent', '2', '1', 'ack', '2');
  run('parent', '3', '1', 'ask', '2', 'Which release?');
  assert.throws(() => run('helper', '4', '1', 'succeed', 'helper'), /Operator/);
  assert.throws(() => run('operator', '4', '1', 'succeed', 'helper'), /fenced/);
  const lost = run('operator', '4', '1', 'lost', 'parent');
  assert.throws(() => run('parent', '5', '1', 'outcome', '2', 'done'), /fenced/);
  assert.deepEqual(run('show'), lost);
  run('helper', '5', '1', 'relay', 'expo/expo', 'Recheck SDK defaults');
  const next = run('operator', '6', '1', 'succeed', 'helper');
  assert.equal(next.owner, 'helper');
  assert.deepEqual(next.pending, [{ instruction: 2, needsAck: true }, { instruction: 6, needsAck: true }]);
  assert.deepEqual(next.unanswered, [4]);
  assert.throws(() => run('parent', '7', '1', 'ack', '2'), /generation/);
  assert.throws(() => run('parent', '7', '2', 'ack', '2'), /fenced/);
  run('helper', '7', '2', 'ack', '2');
  assert.throws(() => run('helper', '8', '2', 'outcome', '2', 'done'), /Review pending/);
  run('helper', '8', '2', 'ack', '6');
  assert.throws(() => run('helper', '9', '2', 'outcome', '2', 'done'), /Unanswered/);
  assert.throws(() => run('helper', '9', '2', 'decision', '4', 'SDK55'), /Operator/);
  run('operator', '9', '2', 'decision', '4', 'SDK55');
  assert.throws(() => run('operator', '10', '2', 'decision', '4', 'SDK56'), /pending/);
  const done = run('helper', '10', '2', 'outcome', '2', 'Recorded both targets');
  assert.equal(done.instructions[0].acknowledgements.length, 2);
  assert.equal(done.instructions[0].outcome?.actor, 'helper');
  assert.deepEqual(done.pending, [{ instruction: 6, needsAck: false }]);
  assert.deepEqual(done.unanswered, []);
});

test('CLI check-in is read-only and stale snapshots cannot overwrite an instruction', t => {
  const { file, init, run } = trial(t);
  assert.throws(() => run('show'));
  assert.equal(existsSync(file), false);
  init();
  assert.throws(init, /EEXIST/);
  assert.throws(() => ownership(file, 'other', 'show'), /Wrong tree/);
  const relay = () => run('helper', '1', '1', 'relay', 'facebook/react-native', 'Update dependency');
  const first = relay();
  assert.deepEqual(relay(), first);
  assert.throws(() => run('helper', '1', '1', 'relay', '*', 'Conflict'), /Stale/);
  assert.throws(() => run('helper', '2', '1', 'relay', 'other/project', 'Outside'), /scope/);
  const read = execFileSync(process.execPath, ['--import', 'tsx', 'v2/ownership/cli.ts', file, 'feature', 'show']);
  assert.deepEqual(JSON.parse(read.toString()), first);
  assert.deepEqual(run('show'), first);
});

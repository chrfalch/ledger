import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { placementAdvice } from './advice-cli.js';

const now = 100_000;
const required = ['tool.xcode', 'repo.org.app', 'runtime.node26'];
function machine(id: string, runningTasks: number | null, subscriptionRemaining: number | null) {
  return { id, runningTasks, subscriptionRemaining, capabilities: ['codex.quota', ...required],
    lastSeen: now, privateField: 'PRIVATE' };
}
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'placement-advice-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fleet.json');
  const write = (machines: unknown[]) => writeFileSync(file, JSON.stringify({ machines,
    events: [{ id: 'PRIVATE', at: now, from: 'a', to: 'b', state: 'attempting' }] }));
  return { file, write };
}

test('report ranks only fresh matches, preserves ties and excludes event details', async t => {
  const { file, write } = fixture(t);
  write([machine('busy', 3, 99), machine('b', 1, 40), machine('low', 1, 7), machine('a', 1, 40),
    machine('missing-load', null, 90), machine('missing-quota', 0, null),
    { ...machine('stale', 0, 95), lastSeen: now - 60_001 },
    { ...machine('future', 0, 95), lastSeen: now + 1001 },
    { ...machine('missing-tool', 0, 95), capabilities: ['codex.quota'] }]);
  const before = readFileSync(file);
  const report = await placementAdvice([file, ...required], () => now);
  assert.deepEqual(report.picks, ['a', 'b']);
  assert.deepEqual(report.ranked.map(row => row.id), ['a', 'b', 'low', 'busy']);
  assert.deepEqual(report.excluded.map(row => row.id), ['missing-load', 'missing-quota', 'stale', 'future', 'missing-tool']);
  assert.ok(report.excluded.every(row => !!row.reason));
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE/);
  assert.deepEqual(readFileSync(file), before);
});

test('reject ambiguous machine IDs, invalid requirements, absent files and links', async t => {
  const { file, write } = fixture(t);
  await assert.rejects(placementAdvice([]), /Usage/);
  await assert.rejects(placementAdvice([file]), /ENOENT/);
  write([machine('a', 0, 20), machine('a', 1, 30)]);
  await assert.rejects(placementAdvice([file]), /Duplicate fleet/);
  await assert.rejects(placementAdvice([file, 'tool.invalid']), /Invalid task/);
  await assert.rejects(placementAdvice([file, 'repo.a.b', 'repo.c.d']), /Duplicate task/);
  symlinkSync(file, file + '.link');
  await assert.rejects(placementAdvice([file + '.link']), /regular/);
});

test('CLI distinguishes advice, no match and malformed data without exposing raw input', t => {
  const { file, write } = fixture(t);
  const run = () => spawnSync(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'advice-cli.ts'), file],
    { encoding: 'utf8' });
  write([{ ...machine('a', 0, 20), lastSeen: Date.now() }]);
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).advisoryOnly, true);
  write([machine('old', 0, 90)]);
  const stale = run();
  assert.equal(stale.status, 2);
  assert.deepEqual(JSON.parse(stale.stdout).picks, []);
  writeFileSync(file, 'PRIVATE');
  const broken = run();
  assert.equal(broken.status, 1);
  assert.doesNotMatch(broken.stdout + broken.stderr, /PRIVATE/);
});

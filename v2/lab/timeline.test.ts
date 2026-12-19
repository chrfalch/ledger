import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { project, publish, readRunTimeline } from './timeline.js';
import type { Result } from './types.js';

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-timeline-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const target = [directory, 'demo', 'card'] as const;
  const latest = join(directory, 'demo', 'card.json');
  return {
    target, latest,
    current: () => JSON.parse(readFileSync(latest, 'utf8')),
    read: (run: string) => readRunTimeline(...target, run),
    save: (run: string, ...times: number[]) => publish(...target, history(run, times)),
    archive: (run: string) => join(directory, 'demo', 'card.runs', run + '.json'),
  };
}

function history(run: string, times: number[]): Result {
  return {
    plan: { run, operation: randomUUID(), revision: 1, task: 'private task', parent: 'one', worker: 'two',
      base: '', branch: '', root: '', paths: [], test: '', provider: '', model: '', account: 'private account',
      mode: '', deadline: 0, budgetMs: 0 },
    version: times.length, state: 'claimed', next: 'private next',
    events: times.map((at, i) => ({ sequence: i + 1, at, source: 'worker', action: 'progress',
      state: 'claimed', reason: 'private reason', next: 'private next', publicNote: 'Checking' })),
  };
}

test('late updates extend only their run and replays cannot truncate either snapshot', t => {
  const f = fixture(t);
  const a = randomUUID(), b = randomUUID();
  f.save(a);
  assert.equal(f.current().run, a);
  f.save(a, 10);
  f.save(b);
  assert.equal(f.current().run, a);
  f.save(b, 20, 21);
  f.save(a, 10, 30);
  f.save(a, 10);
  f.save(b, 20);
  f.save(randomUUID(), 5, 40);
  f.save(randomUUID(), 20);
  assert.equal(f.current().run, b);
  assert.equal(f.current().events.length, 2);
  assert.deepEqual(f.read(a)?.events.map(e => e.at), [10, 30]);
  assert.equal(f.read(b)?.events.length, 2);
  assert.equal(f.read(randomUUID()), undefined);
  for (const file of [f.latest, f.archive(a), f.archive(b)]) {
    const raw = readFileSync(file, 'utf8');
    assert.doesNotMatch(raw, /private/);
    assert.match(raw, /Checking/);
  }
});

test('legacy latest is readable before upgrade and archived through the public projection', t => {
  const f = fixture(t);
  const a = randomUUID(), b = randomUUID();
  mkdirSync(join(f.target[0], 'demo'));
  const legacy = { run: a, events: history(a, [10, 11]).events, token: 'private token' };
  writeFileSync(f.latest, JSON.stringify(legacy));
  assert.doesNotMatch(JSON.stringify(f.read(a)), /private/);
  f.save(b, 20);
  assert.equal(f.current().run, b);
  assert.equal(f.read(a)?.events.length, 2);
  assert.doesNotMatch(readFileSync(f.archive(a), 'utf8'), /private/);
  writeFileSync(f.archive(a), JSON.stringify({ ...legacy, run: b }));
  assert.throws(() => f.read(a), /Mismatched/);
  assert.throws(() => f.read('../card'), /Invalid run/);
  assert.throws(() => readRunTimeline(f.target[0], '..', 'card', a), /Invalid canvas/);
});

test('a crashed publisher releases the item lock for the next update', async t => {
  const { spawnSync } = await import('node:child_process');
  const f = fixture(t);
  const run = randomUUID();
  f.save(run, 1);
  const lock = join(f.target[0], 'demo', 'card.runs', 'publisher.sqlite');
  const child = spawnSync(process.execPath, ['--eval', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    process.exit(17);
  `, lock]);
  assert.equal(child.status, 17, child.stderr.toString());
  f.save(run, 1, 2);
  assert.equal(f.current().events.length, 2);
});

test('only a matching parent decision can expose a bounded public receipt', () => {
  const head = 'c'.repeat(40);
  const reviewed = { base: 'b'.repeat(40), head, digest: 'a'.repeat(64), files: 1, bytes: 123,
    tests: 'failed', openIssues: 2 };
  const deliver = { sequence: 1, at: 10, source: 'worker', action: 'deliver', state: 'review', commit: head, reviewed };
  const decide = { sequence: 2, at: 20, source: 'parent', action: 'decide', state: 'escalated' };
  const read = (data: unknown, source = 'parent') => project({ run: randomUUID(),
    events: [deliver, { ...decide, source, reviewed: data }] });
  const output = read({ ...reviewed, patch: 'private', test: 'private', paths: ['private'] });
  assert.equal(output.events[0]?.reviewed, undefined);
  assert.deepEqual(output.events[1]?.reviewed, reviewed);
  assert.doesNotMatch(JSON.stringify(output), /private/);
  assert.deepEqual(project(output), output);
  assert.equal(read(reviewed, 'worker').events[1]?.reviewed, undefined);
  assert.equal(read(undefined).events[1]?.reviewed, undefined);
  for (const invalid of [{ head: 'a'.repeat(40) }, { files: 0 }, { digest: 'private' },
    { tests: 'private' }, { bytes: 999999 }, { openIssues: -1 }])
    assert.equal(read({ ...reviewed, ...invalid }).events[1]?.reviewed, undefined);
});

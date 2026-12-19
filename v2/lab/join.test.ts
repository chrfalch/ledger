import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Plan, Result, Role } from './types.js';
import { buildDelivery, checkCheckout } from './worker.js';

test('lab CLI and disposable Git worker deliver to a restarted parent and reader', { timeout: 30000 }, async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lab-join-')));
  const root = join(dir, 'repo');
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null',
    ...args], { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'local-feature');
  git('commit', '--allow-empty', '-qm', 'Base');
  const plan: Plan = {
    run: randomUUID(), operation: randomUUID(), revision: 1, task: 'Exercise task label',
    parent: 'one', worker: 'two', base: git('rev-parse', 'HEAD'), branch: 'local-feature',
    root, paths: ['label.test.mjs'], test: 'node --test --test-reporter=tap', provider: 'fixture', model: 'fixture',
    account: 'fixture', mode: 'fixture', deadline: Date.now() + 120000, budgetMs: 60000,
  };
  const file = join(dir, 'plan.json');
  writeFileSync(file, JSON.stringify(plan));
  const db = join(dir, 'authority');
  const serve = (...args: string[]) => spawn(process.execPath, ['--import', 'tsx', 'v2/lab/main.ts', ...args],
    { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env,
      LEDGER_LAB_TIMELINE: JSON.stringify({ directory: dir, space: 'demo', item: 'card' }) } });
  let host = serve('init', db, file);
  t.after(() => { host.kill(); rmSync(dir, { recursive: true, force: true }); });
  const session = async () => JSON.parse(String((await once(host.stdout, 'data'))[0])).session as string;
  let configs = await session();
  let expected = 0;
  function send(role: Role, action: string, data?: object): Result {
    const args = ['--import', 'tsx', 'v2/lab/cli.ts', join(configs, role + '.json'), action];
    if (data) {
      const path = join(dir, randomUUID());
      writeFileSync(path, JSON.stringify({ data, expected, request: randomUUID() }));
      args.push(path);
    }
    const result = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' }));
    expected = result.version;
    return result;
  }
  checkCheckout(plan, { cwd: root });
  send('operator', 'preflight', { plan, at: Date.now() });
  send('parent', 'admit', {});
  assert.ok(send('parent', 'consume', {}).permit);
  const thread = randomUUID();
  send('parent', 'record-dispatch', { thread });
  send('worker', 'claim', { thread });
  send('worker', 'progress', { thread, reason: 'Testing', publicNote: 'Checking the label' });
  writeFileSync(join(root, plan.paths[0]), "import assert from 'node:assert/strict';\nassert.equal(' Ready '.trim(), 'Ready');\n");
  const output = execFileSync(process.execPath, ['--test', '--test-reporter=tap'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
  assert.match(output, /# pass 1/);
  git('add', plan.paths[0]);
  git('commit', '-qm', 'Exercise task label');
  const evidence = buildDelivery(plan, { cwd: root, thread, test: plan.test, summary: 'Passed', usage: 'Unknown' });
  send('worker', 'deliver', evidence.data);
  host.kill();
  await once(host, 'exit');
  host = serve('resume', db);
  configs = await session();
  assert.ok(send('parent', 'pending').pending);
  assert.equal(send('parent', 'review').review?.digest, evidence.digest);
  send('parent', 'decide', { choice: 'accept', digest: evidence.digest, reason: 'Fixture reviewed', tests: 'passed', openIssues: 0 });
  const view = send('reader', 'history');
  const raw = readFileSync(join(dir, 'demo/card.json'), 'utf8');
  const timeline = JSON.parse(raw);
  assert.equal(timeline.run, plan.run);
  assert.equal(timeline.events.length, 8);
  assert.equal(timeline.events.at(-1).state, 'accepted');
  assert.equal(timeline.events.at(-2).commit, git('rev-parse', 'HEAD'));
  assert.deepEqual(timeline.events.at(-1).reviewed, { base: plan.base, head: git('rev-parse', 'HEAD'),
    digest: evidence.digest, files: 1, bytes: evidence.bytes, tests: 'passed', openIssues: 0 });
  assert.ok(!raw.includes(plan.test));
  assert.ok(!raw.includes(plan.paths[0]));
  assert.equal(timeline.events[5].publicNote, 'Checking the label');
  assert.equal(timeline.context, undefined);
  assert.ok(!raw.includes(thread));
  assert.doesNotMatch(raw, /Testing|Fixture reviewed|Passed|account|reason|diff --git/);
  assert.equal(view.state, 'accepted');
  assert.equal(view.events?.length, 8);
  assert.ok(!JSON.stringify(view).includes('diff --git'));
});

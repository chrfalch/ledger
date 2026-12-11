import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, copyFileSync, existsSync, renameSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { activityLogFile, type ActivityEntry } from '../tools/ledger/activity-log.js';
import { cliRunner } from '../tools/ledger/serve.js';
import { commandEnv, git, home, LEDGER_BIN, ledger, ok, repository } from './ledger-core-fixtures.js';
import { REPO } from './helpers.js';
import { backgroundPids, ledgerOk, machine, machineEnv, remote, remoteHead, setUp } from './ledger-git-fixtures.js';

type Serving = { child: ChildProcess; url: string; stderr: () => string };

/** Starts bin/ledger serve on a free port under the HOME `h`, and gives it once it says where it listens. */
async function serve(t: TestContext, h: string): Promise<Serving> {
  const child = spawn(LEDGER_BIN, ['serve', '--port', '0'], { cwd: h, env: commandEnv(h), stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  let stdout = '';
  let stderr = '';
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  const url = await new Promise<string>((resolve, reject) => {
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      const found = /http:\/\/127\.0\.0\.1:\d+/.exec(stdout);
      if (found) resolve(found[0]);
    });
    child.on('exit', (code) => reject(new Error(`ledger serve exited ${code}: ${stderr}`)));
  });
  return { child, url, stderr: () => stderr };
}

test('bin/ledger serve reads tasks through bin/ledger, refuses a second server, and removes its lock on SIGTERM', { timeout: 60_000 }, async (t) => {
  const h = home(t);
  const lock = path.join(h, '.claude', 'ledger-server.lock');
  const first = await serve(t, h);
  assert.ok(existsSync(lock));

  const health = (await (await fetch(`${first.url}/health`)).json()) as { pid: unknown };
  assert.equal(health.pid, first.child.pid);
  const tasks = await fetch(`${first.url}/tasks`);
  assert.equal(tasks.status, 200, await tasks.clone().text());
  assert.deepEqual(((await tasks.json()) as { tasks: unknown }).tasks, []);

  const second = spawn(LEDGER_BIN, ['serve', '--port', '0'], { cwd: h, env: commandEnv(h), stdio: ['ignore', 'pipe', 'pipe'] });
  let refusal = '';
  second.stderr.setEncoding('utf8').on('data', (chunk: string) => (refusal += chunk));
  const [code] = (await once(second, 'exit')) as [number | null];
  assert.equal(code, 1);
  assert.match(refusal, new RegExp(`already running as process ${first.child.pid}`));

  first.child.kill('SIGTERM');
  const [exitCode] = (await once(first.child, 'exit')) as [number | null];
  assert.equal(exitCode, 0, first.stderr());
  assert.equal(existsSync(lock), false);
});

/** The data of each whole event named `name` that the /events stream at `url` sent so far, as it grows. */
async function eventsOf(t: TestContext, url: string, name: string): Promise<() => unknown[]> {
  let text = '';
  await new Promise<void>((resolve, reject) => {
    const request = get(`${url}/events`, (response) => {
      response.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
      response.on('error', () => {});
      resolve();
    });
    request.on('error', reject);
    t.after(() => request.destroy());
  });
  return () =>
    text
      .split('\n\n')
      .slice(0, -1)
      .filter((block) => block.startsWith(`event: ${name}\n`))
      .map((block) => JSON.parse(block.slice(block.indexOf('data: ') + 'data: '.length)) as unknown);
}

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('bin/ledger serve sends what is added to the activity log, a log made after it started and one after a rotation included', { timeout: 60_000 }, async (t) => {
  const h = home(t);
  const { url } = await serve(t, h);
  const hello = await eventsOf(t, url, 'hello');
  const activity = await eventsOf(t, url, 'activity');
  await until(() => hello().length === 1, 'hello');
  // On macOS a watch starts on another thread after watch() returns, and a change before then is not reported.
  await new Promise((resolve) => setTimeout(resolve, 200));

  const file = activityLogFile(h);
  const entry = (slug: string): ActivityEntry => ({ v: 1, at: '2026-12-01T10:00:00.000Z', repo: 'github.com/me/app', slug, source: 'command', command: 'notes note', exit: 0, result: 'ok' });
  const line = (slug: string): string => `${JSON.stringify(entry(slug))}\n`;
  writeFileSync(file, line('one'));
  await until(() => activity().length === 1, 'the entry of the new log');
  appendFileSync(file, line('two'));
  await until(() => activity().length === 2, 'the appended entry');
  renameSync(file, `${file}.1`);
  writeFileSync(file, line('three'));
  await until(() => activity().length === 3, 'the entry of the log after a rotation');
  assert.deepEqual(activity(), ['one', 'two', 'three'].map(entry));
});

test('a command cliRunner runs gets SIGTERM when its signal aborts', { timeout: 60_000 }, async (t) => {
  const h = home(t);
  const lock = path.join(h, '.claude', 'ledger-server.lock');
  const stopping = new AbortController();
  const running = cliRunner({ cwd: h, env: commandEnv(h) })(['serve', '--port', '0'], stopping.signal, 'write');
  running.catch(() => {});
  const deadline = Date.now() + 30_000;
  while (!existsSync(lock)) {
    assert.ok(Date.now() < deadline, 'the served lock');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  stopping.abort();
  await assert.rejects(running, { name: 'AbortError' });
  while (existsSync(lock)) {
    assert.ok(Date.now() < deadline, 'ledger serve gave its lock back, as it does on SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
});

test('cliRunner gives a command its stdin, and runs it in the folder it is given', { timeout: 60_000 }, async (t) => {
  const h = home(t);
  const app = repository(h, path.join(h, 'app'));
  copyFileSync(path.join(REPO, 'ledger.template.md'), path.join(h, '.claude', 'ledger.template.md'));
  for (const slug of ['fix-login', 'spare']) ok(ledger(h, app, 'task', 'new', slug, '--goal', 'Users cannot log in.'));
  const run = cliRunner({ cwd: h, env: commandEnv(h) });
  const { signal } = new AbortController();

  // The items of the notes route's test in ledger-serve-writes.test.ts, which runs them on a stub.
  const items = [
    ['decide', 'Keep files', '--because', 'they are simple', '--tag', 'observed'],
    ['constraint', 'The port is fixed', '--source', 'the operator', '--tag', 'confirmed'],
    ['question', 'Which port?'],
    ['note', 'Seen on the task page.'],
    ['remove', 'note', '1'],
    ['next', 'Review it'],
  ];
  const noted = await run(['notes', 'batch', `--task=fix-login@${app}`, '--json'], signal, 'write', { stdin: JSON.stringify(items) });
  assert.equal(noted.code, 0, noted.stdout + noted.stderr);
  const shown = ok(ledger(h, app, 'show', 'fix-login'));
  for (const text of ['Keep files', 'The port is fixed', 'Which port?', 'Review it']) assert.ok(shown.includes(text), text);

  const outside = await run(['task', 'discard', '--json', '--', 'spare'], signal, 'write');
  assert.notEqual(outside.code, 0, 'discard takes its repo from the folder it runs in');
  const discarded = await run(['task', 'discard', '--json', '--', 'spare'], signal, 'write', { cwd: app });
  assert.equal(discarded.code, 0, discarded.stdout + discarded.stderr);
  assert.equal(ledger(h, app, 'show', 'spare').status, 1);
});

test('a read cliRunner runs starts no background sync, even while the clone has commits its remote lacks; the same command run as a write does', { timeout: 60_000 }, async (t) => {
  const a = machine(t, remote(t));
  setUp(a);
  ledgerOk(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  assert.notEqual(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(a.bare), 'the new task is not pushed');

  const ledger = cliRunner({ cwd: a.app, env: machineEnv(a) });
  const { signal } = new AbortController();
  const list = ['list', '--archived', '--json', '--no-pr-check'];
  const read = await ledger(list, signal, 'read');
  assert.equal(read.code, 0, read.stderr);
  assert.equal(existsSync(backgroundPids(a.h)), false, 'the read started a background sync');

  const written = await ledger(list, signal, 'write');
  assert.equal(written.code, 0, written.stderr);
  assert.equal(existsSync(backgroundPids(a.h)), true, 'run as a write, it starts the sync that pushes the new task');
});

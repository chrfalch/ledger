import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { get, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Failure } from '../tools/ledger/failure.js';
import { reclaimGuard } from '../tools/ledger/lock.js';
import { ghRunner, startServer, type CliRun, type CliRunner, type LedgerServer } from '../tools/ledger/serve.js';
import { home, runInProcess } from './ledger-core-fixtures.js';

const LIST_ARGS = ['list', '--archived', '--json', '--no-pr-check'];

/** A runner that records each command line and answers it with `answer`. */
function stubRunner(answer: (args: string[]) => CliRun | Promise<CliRun> = () => ({ code: 0, stdout: '{"ok":true}', stderr: '' })): CliRunner & { calls: string[][] } {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<CliRun> => {
    calls.push(args);
    return answer(args);
  };
  return Object.assign(run, { calls });
}

const lockIn = (t: TestContext): string => path.join(home(t), '.claude', 'ledger-server.lock');

async function serving(t: TestContext, run: CliRunner = stubRunner(), options: { lockPath?: string; keepAliveMs?: number } = {}): Promise<LedgerServer> {
  const server = await startServer({ port: 0, lockPath: options.lockPath ?? lockIn(t), run, keepAliveMs: options.keepAliveMs });
  t.after(() => server.close());
  return server;
}

async function request(server: LedgerServer, route: string, method = 'GET'): Promise<{ status: number; type: string | null; body: Record<string, unknown>; allow: string | null }> {
  const response = await fetch(`${server.url}${route}`, { method });
  return { status: response.status, type: response.headers.get('content-type'), body: (await response.json()) as Record<string, unknown>, allow: response.headers.get('allow') };
}

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A pid no process has: that of a process that has ended. */
function deadPid(): number {
  const ended = spawnSync(process.execPath, ['-e', '']);
  assert.ok(ended.pid !== undefined);
  return ended.pid;
}

/** An open /events stream and everything it has received so far. */
type EventStream = { response: IncomingMessage; received: () => string; close: () => void };

function openEvents(server: LedgerServer): Promise<EventStream> {
  return new Promise((resolve, reject) => {
    const request = get(`${server.url}/events`, (response) => {
      let text = '';
      response.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
      response.on('error', () => {});
      resolve({ response, received: () => text, close: () => request.destroy() });
    });
    request.on('error', reject);
  });
}

/** A GET sent with exactly the Host header given, or none when `host` is undefined. */
function getWithHost(server: LedgerServer, route: string, host: string | undefined): Promise<{ status: number | undefined; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const headers = host === undefined ? {} : { Host: host };
    get({ host: '127.0.0.1', port: server.address.port, path: route, headers, setHost: false }, (response) => {
      let text = '';
      response.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text) as Record<string, unknown> }));
    }).on('error', reject);
  });
}

const clients = async (server: LedgerServer): Promise<unknown> => (await request(server, '/health')).body.clients;

test('/health says the server is up, with its process and start time, on 127.0.0.1 only', async (t) => {
  const server = await serving(t);
  assert.equal(server.address.address, '127.0.0.1');
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const { status, type, body } = await request(server, '/health');
  assert.equal(status, 200);
  assert.match(type ?? '', /^application\/json/);
  assert.equal(body.ok, true);
  assert.equal(body.pid, process.pid);
  assert.ok(Number.isFinite(Date.parse(String(body.startedAt))), `startedAt is a time: ${String(body.startedAt)}`);
  assert.equal(body.clients, 0);
});

test('/tasks gives what ledger list --archived --json --no-pr-check prints', async (t) => {
  const listed = { ok: true, tasks: [{ slug: 'fix-login', kind: 'code', stage: 'build', children: [] }], labelColours: {} };
  const run = stubRunner(() => ({ code: 0, stdout: JSON.stringify(listed), stderr: '' }));
  const server = await serving(t, run);
  const { status, type, body } = await request(server, '/tasks');
  assert.equal(status, 200);
  assert.match(type ?? '', /^application\/json/);
  assert.deepEqual(body, listed);
  assert.deepEqual(run.calls, [LIST_ARGS]);
});

test('/tasks/<repo>/<slug> gives ledger show --json of that task in that repo, without the PR check', async (t) => {
  const shown = { ok: true, repo: 'github.com/me/app', name: 'fix-login', location: 'backlog', text: '# fix-login\n' };
  const run = stubRunner(() => ({ code: 0, stdout: JSON.stringify(shown), stderr: '' }));
  const server = await serving(t, run);
  const { status, body } = await request(server, `/tasks/${encodeURIComponent('github.com/me/app')}/fix-login`);
  assert.equal(status, 200);
  assert.deepEqual(body, shown);
  assert.deepEqual(run.calls, [['show', '--repo=github.com/me/app', '--no-pr-check', '--json', '--', 'fix-login']]);
});

test('/tasks/<repo>/<slug> passes through the editable record from ledger show', async (t) => {
  const record = {
    goal: 'Fix login.',
    kind: 'code',
    status: 'backlog',
    labels: ['web'],
    requires: [],
    next: null,
    decisions: [],
    constraints: [],
    questions: [],
    notes: [{ text: 'Check the callback.', number: 1 }],
    parkedReason: null,
    blockedOn: null,
  };
  const shown = { ok: true, repo: 'github.com/me/app', name: 'fix-login', location: 'backlog', text: '# fix-login\n', record };
  const server = await serving(t, stubRunner(() => ({ code: 0, stdout: JSON.stringify(shown), stderr: '' })));
  const { status, body } = await request(server, `/tasks/${encodeURIComponent(shown.repo)}/${shown.name}`);
  assert.equal(status, 200);
  assert.deepEqual(body.record, record);
});

test('/trees/<slug> gives ledger tree show --json of that parent task', async (t) => {
  const tree = { ok: true, slug: 'epic', main: '/repos/app', goal: 'Ship it.', children: [] };
  const run = stubRunner(() => ({ code: 0, stdout: JSON.stringify(tree), stderr: '' }));
  const server = await serving(t, run);
  const { status, body } = await request(server, '/trees/epic');
  assert.equal(status, 200);
  assert.deepEqual(body, tree);
  assert.deepEqual(run.calls, [['tree', 'show', '--json', '--', 'epic']]);
});

test('a command that fails gives 502 with the end of what it printed to stderr', async (t) => {
  const stderr = `${Array.from({ length: 100 }, (_, n) => `line ${n}`).join('\n')}\nNo task fix-login in the repo me/app.\n`;
  const server = await serving(t, stubRunner(() => ({ code: 1, stdout: '', stderr })));
  const { status, type, body } = await request(server, '/tasks/app/fix-login');
  assert.equal(status, 502);
  assert.match(type ?? '', /^application\/json/);
  assert.equal(body.ok, false);
  assert.match(String(body.error), /ledger show/);
  assert.match(String(body.stderr), /No task fix-login in the repo me\/app\.$/);
  assert.doesNotMatch(String(body.stderr), /line 0\n/, 'only the end of stderr');
});

test('a command that fails with --json gives 502 with the error it printed as JSON', async (t) => {
  const error = 'The folder is not inside a git repository. Name the repo of the task: epic@<path>';
  const server = await serving(t, stubRunner(() => ({ code: 1, stdout: JSON.stringify({ ok: false, error }), stderr: '' })));
  const { status, body } = await request(server, '/trees/epic');
  assert.equal(status, 502);
  assert.equal(body.error, `ledger tree show exited 1: ${error}`);
});

test('a command that prints no JSON, or cannot be started, gives 502', async (t) => {
  const garbled = await serving(t, stubRunner(() => ({ code: 0, stdout: 'not json', stderr: '' })));
  const notJson = await request(garbled, '/tasks');
  assert.equal(notJson.status, 502);
  assert.equal(notJson.body.ok, false);

  const missing = await serving(t, stubRunner(() => Promise.reject(new Error('spawn ENOENT'))));
  const unstarted = await request(missing, '/trees/epic');
  assert.equal(unstarted.status, 502);
  assert.match(String(unstarted.body.error), /ENOENT/);
});

test('an unknown route gives 404 and another method 405, both as JSON, and neither runs a command', async (t) => {
  const run = stubRunner();
  const server = await serving(t, run);
  for (const route of ['/', '/nope', '/tasks/app/fix-login/more', '/trees', '/tasks/', '/trees/a%E0']) {
    const { status, type, body } = await request(server, route);
    assert.equal(status, 404, route);
    assert.match(type ?? '', /^application\/json/, route);
    assert.equal(body.ok, false, route);
  }
  for (const [method, route, allowed] of [['POST', '/tasks', 'GET'], ['GET', '/tasks/app', 'POST'], ['DELETE', '/tasks/app/fix-login', 'GET'], ['PUT', '/health', 'GET']] as const) {
    const { status, type, body, allow } = await request(server, route, method);
    assert.equal(status, 405, `${method} ${route}`);
    assert.match(type ?? '', /^application\/json/);
    assert.equal(body.ok, false);
    assert.equal(allow, allowed);
  }
  assert.deepEqual(run.calls, []);
});

test('a request for localhost or 127.0.0.1 on the bound port is served, in any case', async (t) => {
  const server = await serving(t);
  const { port } = server.address;
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`]) {
    const { status, body } = await getWithHost(server, '/health', host);
    assert.equal(status, 200, host);
    assert.equal(body.ok, true, host);
  }
});

test('a request with any other Host gives 403 on every route, opens no stream and runs no command', async (t) => {
  const run = stubRunner();
  const server = await serving(t, run);
  const { port } = server.address;
  for (const route of ['/tasks', '/health', '/events']) {
    const { status, body } = await getWithHost(server, route, `evil.example:${port}`);
    assert.equal(status, 403, route);
    assert.equal(body.ok, false, route);
    assert.match(String(body.error), new RegExp(`evil\\.example:${port}.*127\\.0\\.0\\.1:${port}.*localhost:${port}`), route);
  }
  for (const host of [`127.0.0.1:${port + 1}`, '127.0.0.1', `[::1]:${port}`, undefined]) {
    const { status, body } = await getWithHost(server, '/tasks', host);
    assert.equal(status, 403, String(host));
    assert.equal(body.ok, false, String(host));
  }
  assert.equal(await clients(server), 0);
  assert.deepEqual(run.calls, []);
});

test('a second server refuses to start while a live one holds the lock, and the lock goes when the first stops', async (t) => {
  const lockPath = lockIn(t);
  const first = await startServer({ port: 0, lockPath, run: stubRunner() });
  t.after(() => first.close());
  assert.equal((JSON.parse(readFileSync(lockPath, 'utf8')) as { pid: unknown }).pid, process.pid);

  await assert.rejects(startServer({ port: 0, lockPath, run: stubRunner() }), (error: unknown) => {
    assert.ok(error instanceof Failure);
    assert.match(error.message, new RegExp(`already running as process ${process.pid}`));
    return true;
  });
  assert.equal((await request(first, '/health')).status, 200, 'the first server still serves');

  await first.close();
  assert.equal(existsSync(lockPath), false);
  const second = await startServer({ port: 0, lockPath, run: stubRunner() });
  await second.close();
});

test('a lock left by a process that has ended is taken over', async (t) => {
  const lockPath = lockIn(t);
  writeFileSync(lockPath, JSON.stringify({ pid: deadPid(), since: new Date().toISOString() }));
  const server = await serving(t, stubRunner(), { lockPath });
  assert.equal((JSON.parse(readFileSync(lockPath, 'utf8')) as { pid: unknown }).pid, process.pid);
  await server.close();
  assert.equal(existsSync(lockPath), false);
});

test('a lock and its reclaim guard, both left by processes that have ended, are taken over at the first start', async (t) => {
  const lockPath = lockIn(t);
  const holder = (): string => JSON.stringify({ pid: deadPid(), since: new Date().toISOString() });
  writeFileSync(lockPath, holder());
  writeFileSync(reclaimGuard(lockPath), holder());
  const server = await serving(t, stubRunner(), { lockPath });
  assert.equal((JSON.parse(readFileSync(lockPath, 'utf8')) as { pid: unknown }).pid, process.pid);
  assert.equal(existsSync(reclaimGuard(lockPath)), false);
});

test('a lock a live process holds is given up on after a short wait', async (t) => {
  const lockPath = lockIn(t);
  const first = await serving(t, stubRunner(), { lockPath });
  const started = Date.now();
  await assert.rejects(startServer({ port: 0, lockPath, run: stubRunner() }), /already running/);
  assert.ok(Date.now() - started < 4_000, `the second start waited ${Date.now() - started} ms`);
  assert.equal((await request(first, '/health')).status, 200);
});

test('the read routes run their command as a read, which starts no background sync, and a label edit runs its write as a write', async (t) => {
  const answer = labelRunner();
  const kinds: string[] = [];
  const run: CliRunner = (args, signal, kind) => {
    kinds.push(`${kind} ${args.slice(0, 2).join(' ')}`);
    return answer(args, signal, kind);
  };
  const server = await serving(t, run);
  for (const route of ['/tasks', `/tasks/${encodeURIComponent(REPO_KEY)}/fix-login`, '/trees/epic']) assert.equal((await request(server, route)).status, 200, route);
  assert.equal((await post(server, { add: ['ios'] })).status, 200);
  assert.deepEqual(kinds, ['read list --archived', 'read show --repo=github.com/me/app', 'read tree show', 'read show --repo=me/app', 'read list --archived', 'write notes label']);
});

test('a server that cannot listen gives the lock back', async (t) => {
  const first = await serving(t);
  const lockPath = lockIn(t);
  await assert.rejects(startServer({ port: first.address.port, lockPath, run: stubRunner() }), /127\.0\.0\.1/);
  assert.equal(existsSync(lockPath), false);
});

test('/events sends hello at once, every broadcast to every open stream, keep-alives, and drops a stream that closed', async (t) => {
  const server = await serving(t, stubRunner(), { keepAliveMs: 20 });
  const one = await openEvents(server);
  const two = await openEvents(server);
  t.after(() => [one, two].forEach((stream) => stream.close()));
  assert.equal(one.response.statusCode, 200);
  assert.match(String(one.response.headers['content-type']), /^text\/event-stream/);
  for (const stream of [one, two]) await until(() => stream.received().includes('event: hello\n'), 'hello');
  assert.match(one.received(), new RegExp(`^event: hello\\ndata: \\{[^\\n]*"pid":${process.pid}[^\\n]*\\}\\n\\n`));
  assert.equal(await clients(server), 2);

  server.broadcast('tasks', { changed: ['fix-login'] });
  for (const stream of [one, two]) await until(() => stream.received().includes('event: tasks\ndata: {"changed":["fix-login"]}\n\n'), 'the broadcast');
  await until(() => one.received().includes(': keep-alive\n\n'), 'a keep-alive');

  two.close();
  await until(async () => (await clients(server)) === 1, 'the closed stream to be dropped');
  server.broadcast('tasks', { changed: ['epic'] });
  await until(() => one.received().includes('data: {"changed":["epic"]}'), 'the second broadcast');
});

test('close ends the open event streams and stops the server', async (t) => {
  const server = await serving(t);
  const stream = await openEvents(server);
  const ended = new Promise((resolve) => stream.response.on('close', resolve));
  await server.close();
  await ended;
  await assert.rejects(fetch(`${server.url}/health`));
  await server.close();
});

test('ledger serve is in the help, with its port', async (t) => {
  const h = home(t);
  const top = await runInProcess(h, h, '--help');
  assert.match(top.stdout, /^\s+serve\b/m);
  const own = await runInProcess(h, h, 'serve', '--help');
  assert.equal(own.status, 0, own.stderr);
  assert.match(own.stdout, /--port <n>/);
  assert.match(own.stdout, /7420/);
  assert.match(own.stdout, /127\.0\.0\.1/);
  assert.match(own.stdout, /reviewState/);
});

test("the server's gh asks GitHub's GraphQL API for the PR's state, draft flag and review threads, and fails when gh does", async (t) => {
  const h = home(t);
  const stubs = path.join(h, 'stub-bin');
  const answer = JSON.stringify({ data: { repository: { pullRequest: { state: 'OPEN', mergedAt: null, isDraft: false, reviewThreads: { totalCount: 2, nodes: [{ isResolved: true }, { isResolved: false }] } } } } });
  const script = [
    '#!/bin/sh',
    'case "$*" in',
    `  'api graphql -f query='*' -f owner=me -f name=app -F number=7') printf '%s\\n' '${answer}' ;;`,
    `  'api graphql -f query='*' -F owner={owner} -F name={repo} -F number=9') [ "$(pwd -P)" = '${h}' ] && printf '%s\\n' '${answer}' ;;`,
    '  *) echo "gh: not logged in" >&2; exit 4 ;;',
    'esac',
    '',
  ];
  writeFileSync(path.join(stubs, 'gh'), script.join('\n'));
  const gh = ghRunner({ ...process.env, PATH: `${stubs}${path.delimiter}${process.env.PATH ?? ''}` });
  const { signal } = new AbortController();
  assert.deepEqual(await gh({ pr: 'https://github.com/me/app/pull/7', main: h }, signal), { state: 'OPEN', mergedAt: null, isDraft: false, unresolvedThreads: 1 });
  await assert.rejects(gh({ pr: 'https://github.com/me/app/pull/8', main: h }, signal), /not logged in/);
  assert.equal((await gh({ pr: '9', main: h }, signal)).unresolvedThreads, 1, 'a number is asked in the checkout, whose repo gh fills in');
  await assert.rejects(gh({ pr: '9' }, signal), /9 names a PR only in the task's own checkout, and the task has none/);
  await assert.rejects(gh({ pr: 'PR seven', main: h }, signal), /PR seven/);
});

test("the server's gh reads a PR address in a browser's form, and asks gh pr view for the state alone of a PR its query cannot name: an address anywhere, anything else in the checkout", async (t) => {
  const h = home(t);
  const stubs = path.join(h, 'stub-bin');
  const facts = JSON.stringify({ data: { repository: { pullRequest: { state: 'OPEN', mergedAt: null, isDraft: false, reviewThreads: { totalCount: 0, nodes: [] } } } } });
  const merged = JSON.stringify({ state: 'MERGED', mergedAt: '2026-12-02T10:00:00Z' });
  const script = [
    '#!/bin/sh',
    'case "$*" in',
    `  'api graphql -f query='*' -f owner=me -f name=app -F number=7') printf '%s\\n' '${facts}' ;;`,
    `  'pr view https://github.example.com/me/app/pull/8 --json state,mergedAt') [ "$(pwd -P)" != '${h}' ] && printf '%s\\n' '${merged}' ;;`,
    `  'pr view me/fix --json state,mergedAt') [ "$(pwd -P)" = '${h}' ] && printf '%s\\n' '${merged}' ;;`,
    '  *) echo "gh: not logged in" >&2; exit 4 ;;',
    'esac',
    '',
  ];
  writeFileSync(path.join(stubs, 'gh'), script.join('\n'));
  const gh = ghRunner({ ...process.env, PATH: `${stubs}${path.delimiter}${process.env.PATH ?? ''}` });
  const { signal } = new AbortController();
  assert.deepEqual(await gh({ pr: 'https://github.com/me/app/pull/7/files', main: h }, signal), { state: 'OPEN', mergedAt: null, isDraft: false, unresolvedThreads: 0 });
  const state = { state: 'MERGED', mergedAt: '2026-12-02T10:00:00Z' };
  assert.deepEqual(await gh({ pr: 'https://github.example.com/me/app/pull/8', main: h, stateOnly: true }, signal), state, 'an address, outside the checkout');
  assert.deepEqual(await gh({ pr: 'me/fix', main: h, stateOnly: true }, signal), state, 'a branch, in the checkout');
  await assert.rejects(gh({ pr: 'me/fix', stateOnly: true }, signal), /me\/fix names a PR only in the task's own checkout, and the task has none/);
});

test("the server's gh asks github.com about a PR address in any case, whatever host GH_HOST names, and outside any checkout", async (t) => {
  const h = home(t);
  const stubs = path.join(h, 'stub-bin');
  const log = path.join(h, 'gh-calls');
  const facts = JSON.stringify({ data: { repository: { pullRequest: { state: 'OPEN', mergedAt: null, isDraft: false, reviewThreads: { totalCount: 0, nodes: [] } } } } });
  writeFileSync(path.join(stubs, 'gh'), `#!/bin/sh\nprintf '%s' "$*" | tr '\\n' ' ' >> '${log}'\necho >> '${log}'\nprintf '%s\\n' '${facts}'\n`);
  const gh = ghRunner({ ...process.env, GH_HOST: 'github.example.com', PATH: `${stubs}${path.delimiter}${process.env.PATH ?? ''}` });
  const { signal } = new AbortController();
  for (const pr of ['https://github.com/me/app/pull/7', 'HTTP://WWW.GITHUB.COM/me/app/pull/7']) {
    assert.deepEqual(await gh({ pr }, signal), { state: 'OPEN', mergedAt: null, isDraft: false, unresolvedThreads: 0 }, pr);
  }
  const calls = readFileSync(log, 'utf8').trimEnd().split('\n');
  assert.equal(calls.length, 2);
  for (const call of calls) assert.match(call, /^api graphql .* --hostname github\.com .*-f owner=me -f name=app -F number=7$/);
});

test('ledger serve refuses a port that is not one', async (t) => {
  const h = home(t);
  for (const port of ['abc', '-1', '65536', '1.5']) {
    const ran = await runInProcess(h, h, 'serve', `--port=${port}`);
    assert.equal(ran.status, 2, port);
    assert.match(ran.stderr, /--port/, port);
  }
});

test('ledger serve takes ~/.claude/ledger-server.lock, refuses a second run, and gives the lock back on SIGINT', { timeout: 20_000 }, async (t) => {
  const h = home(t);
  const lockPath = path.join(h, '.claude', 'ledger-server.lock');
  const signalHandlers = (): number => process.listenerCount('SIGINT') + process.listenerCount('SIGTERM');
  const before = signalHandlers();
  const first = runInProcess(h, h, 'serve', '--port', '0');
  await until(() => existsSync(lockPath), 'the lock');

  const second = await runInProcess(h, h, 'serve', '--port', '0');
  assert.equal(second.status, 1);
  assert.match(second.stderr, /already running as process/);

  process.emit('SIGINT');
  const ran = await first;
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /http:\/\/127\.0\.0\.1:\d+/);
  assert.equal(existsSync(lockPath), false);
  assert.equal(signalHandlers(), before, 'no signal handler left behind');
});

const REPO_KEY = 'github.com/me/app';
const LABELS_ROUTE = `/tasks/${encodeURIComponent('me/app')}/fix-login/labels`;
const SHOWN = { ok: true, repo: REPO_KEY, name: 'fix-login', location: '/store/fix-login.md', text: '# fix-login\n' };
const liveRow = (more: Record<string, unknown> = {}) => ({ slug: 'fix-login', repo: REPO_KEY, main: '/repos/app', status: 'active', place: 'active', ...more });
const WRITE_HEADERS = { 'X-Ledger-Request': '1', 'Content-Type': 'application/json' };

/** A runner that answers show and list for the task fix-login, and each label write with what the CLI prints for it. */
function labelRunner({ rows = [liveRow()], answer }: { rows?: unknown[]; answer?: (args: string[]) => CliRun | undefined } = {}) {
  return stubRunner((args) => {
    const given = answer?.(args);
    if (given !== undefined) return given;
    if (args[0] === 'show') return { code: 0, stdout: JSON.stringify(SHOWN), stderr: '' };
    if (args[0] === 'list') return { code: 0, stdout: JSON.stringify({ ok: true, tasks: rows, labelColours: {} }), stderr: '' };
    const labels = args.slice(args.indexOf('--') + 1);
    const written = args[2] === 'add' ? { labels: ['old', ...labels], added: labels } : { labels: ['old'], removed: labels };
    return { code: 0, stdout: JSON.stringify({ ok: true, ...written, slug: 'fix-login', warnings: [] }), stderr: '' };
  });
}

const labelWrite = (verb: 'add' | 'remove', ...labels: string[]): string[] => ['notes', 'label', verb, '--task=fix-login@/repos/app', '--json', '--', ...labels];
const RESOLVE_CALLS = [['show', '--repo=me/app', '--no-pr-check', '--json', '--', 'fix-login'], LIST_ARGS];

type Sent = { status: number | undefined; headers: IncomingHttpHeaders; body: Record<string, unknown> };

const CHUNK_BYTES = 4 * 1024;

/**
 * A request sent with exactly the headers given, besides Host: `body` with its Content-Length, or when `chunked`, in
 * pieces of 4 KiB with Transfer-Encoding: chunked and no length, so that only the bytes received tell its size.
 */
function send(
  server: LedgerServer,
  { route = LABELS_ROUTE, method = 'POST', headers = WRITE_HEADERS, body, chunked = false }: { route?: string; method?: string; headers?: Record<string, string>; body?: string; chunked?: boolean },
): Promise<Sent> {
  return new Promise((resolve, reject) => {
    const framing = body === undefined ? {} : chunked ? { 'Transfer-Encoding': 'chunked' } : { 'Content-Length': String(Buffer.byteLength(body)) };
    const sending = httpRequest({ host: '127.0.0.1', port: server.address.port, path: route, method, headers: { ...headers, ...framing } }, (response) => {
      let text = '';
      response.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: JSON.parse(text) as Record<string, unknown> }));
    });
    sending.on('error', reject);
    if (body === undefined || !chunked) return void sending.end(body);
    for (let at = 0; at < body.length; at += CHUNK_BYTES) sending.write(body.slice(at, at + CHUNK_BYTES));
    sending.end();
  });
}

const post = (server: LedgerServer, body: unknown, headers: Record<string, string> = WRITE_HEADERS): Promise<Sent> => send(server, { headers, body: JSON.stringify(body) });

function assertRefused({ status, body, headers }: Sent, expected: number, what: string): void {
  assert.equal(status, expected, what);
  assert.equal(body.ok, false, what);
  assert.equal(typeof body.error, 'string', what);
  assert.match(String(headers['content-type']), /^application\/json/, what);
}

test('POST /tasks/<repo>/<slug>/labels adds the labels, lowered and after --, to the task named by its main checkout', async (t) => {
  const run = labelRunner();
  const server = await serving(t, run);
  const sent = await post(server, { add: ['SDK-59', 'ios'] }, { ...WRITE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
  assert.equal(sent.status, 200);
  assert.deepEqual(sent.body, { ok: true, added: ['sdk-59', 'ios'], removed: [], labels: ['old', 'sdk-59', 'ios'] });
  assert.deepEqual(run.calls, [...RESOLVE_CALLS, labelWrite('add', 'sdk-59', 'ios')]);
});

test('a labels POST runs the add before the remove', async (t) => {
  const run = labelRunner();
  const server = await serving(t, run);
  const sent = await post(server, { remove: ['stale'], add: ['fresh'] });
  assert.equal(sent.status, 200);
  assert.deepEqual(sent.body, { ok: true, added: ['fresh'], removed: ['stale'], labels: ['old'] });
  assert.deepEqual(run.calls, [...RESOLVE_CALLS, labelWrite('add', 'fresh'), labelWrite('remove', 'stale')]);
});

test('a labels POST from either own origin is served', async (t) => {
  const server = await serving(t, labelRunner());
  const { port } = server.address;
  for (const origin of [`http://127.0.0.1:${port}`, `http://localhost:${port}`]) {
    assert.equal((await post(server, { add: ['ios'] }, { ...WRITE_HEADERS, Origin: origin })).status, 200, origin);
  }
});

test('a labels POST without X-Ledger-Request, or from another origin, gives 403 and runs no command', async (t) => {
  const run = labelRunner();
  const server = await serving(t, run);
  const { port } = server.address;
  assertRefused(await post(server, { add: ['ios'] }, { 'Content-Type': 'application/json' }), 403, 'no X-Ledger-Request');
  assertRefused(await post(server, { add: ['ios'] }, { ...WRITE_HEADERS, 'X-Ledger-Request': '' }), 403, 'an empty X-Ledger-Request');
  for (const origin of ['https://evil.example', `http://127.0.0.1:${port + 1}`, `https://localhost:${port}`, 'null']) {
    assertRefused(await post(server, { add: ['ios'] }, { ...WRITE_HEADERS, Origin: origin }), 403, origin);
  }
  assert.deepEqual(run.calls, []);
});

test('a labels POST that is not application/json gives 415 and runs no command', async (t) => {
  const run = labelRunner();
  const server = await serving(t, run);
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'application/jsonp']) {
    assertRefused(await post(server, { add: ['ios'] }, { ...WRITE_HEADERS, 'Content-Type': type }), 415, type);
  }
  assertRefused(await post(server, { add: ['ios'] }, { 'X-Ledger-Request': '1' }), 415, 'no Content-Type');
  assert.deepEqual(run.calls, []);
});

test('a labels POST body over 16 KiB gives 413 and runs no command; one of exactly 16 KiB is read', async (t) => {
  const run = labelRunner();
  const server = await serving(t, run);
  const padded = (size: number): string => JSON.stringify({ add: ['ios'] }).padEnd(size, ' ');
  assertRefused(await send(server, { body: padded(16 * 1024 + 1) }), 413, 'with Content-Length');
  assertRefused(await send(server, { body: padded(64 * 1024), chunked: true }), 413, 'chunked');
  assert.deepEqual(run.calls, []);
  assert.equal((await send(server, { body: padded(16 * 1024) })).status, 200);
});

test('a labels POST whose body asks for no valid label edit gives 400 and runs no command', async (t) => {
  const run = labelRunner();
  const server = await serving(t, run);
  const bodies: [string, string][] = [
    ['malformed JSON', '{"add":['],
    ['not an object', '["ios"]'],
    ['null', 'null'],
    ['an extra key', JSON.stringify({ add: ['ios'], task: 'other' })],
    ['no lists', '{}'],
    ['empty lists', JSON.stringify({ add: [], remove: [] })],
    ['a label in both lists', JSON.stringify({ add: ['IOS'], remove: ['ios'] })],
    ['an option as a label', JSON.stringify({ add: ['--task=x'] })],
    ['a label with a leading hyphen', JSON.stringify({ add: ['-x'] })],
    ['a label of 41 characters', JSON.stringify({ add: ['a'.repeat(41)] })],
    ['an empty label', JSON.stringify({ add: [''] })],
    ['a label that is no string', JSON.stringify({ add: [59] })],
    ['a list that is no list', JSON.stringify({ add: 'ios' })],
  ];
  for (const [what, body] of bodies) assertRefused(await send(server, { body }), 400, what);
  assert.deepEqual(run.calls, []);
  assert.equal((await post(server, { add: ['a'.repeat(40)] })).status, 200, 'a label of 40 characters');
});

test('OPTIONS gives 405 on every route, and no response carries a CORS header', async (t) => {
  const run = labelRunner();
  const server = await serving(t, run);
  const responses: Sent[] = [];
  for (const [route, allow] of [[LABELS_ROUTE, 'POST'], ['/tasks', 'GET'], ['/tasks/app/fix-login', 'GET'], ['/health', 'GET'], ['/events', 'GET']] as const) {
    const sent = await send(server, { route, method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-ledger-request' } });
    assertRefused(sent, 405, route);
    assert.equal(sent.headers.allow, allow, route);
    responses.push(sent);
  }
  responses.push(await post(server, { add: ['ios'] }));
  for (const { headers } of responses) assert.deepEqual(Object.keys(headers).filter((name) => name.startsWith('access-control-')), []);
  assert.deepEqual(run.calls, [...RESOLVE_CALLS, labelWrite('add', 'ios')]);
});

test('the labels route takes POST only', async (t) => {
  const run = labelRunner();
  const server = await serving(t, run);
  for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
    const sent = await send(server, { method, headers: {} });
    assertRefused(sent, 405, method);
    assert.equal(sent.headers.allow, 'POST', method);
  }
  assert.deepEqual(run.calls, []);
});

test('a labels POST whose ledger show fails gives 502 with what show printed, and writes nothing', async (t) => {
  // ledger show exits 1 for a missing task and for every other failure alike, so the server cannot tell them apart.
  for (const stderr of ['No ledger named fix-login is in the active tasks, the backlog or the archive of the repo me/app.', 'The store is locked by process 4242.']) {
    const run = labelRunner({ answer: (args) => (args[0] === 'show' ? { code: 1, stdout: '', stderr: `${stderr}\n` } : undefined) });
    const server = await serving(t, run);
    const sent = await post(server, { add: ['ios'] });
    assertRefused(sent, 502, stderr);
    assert.equal(sent.body.error, `ledger show exited 1: ${stderr}`);
    assert.deepEqual(run.calls, [RESOLVE_CALLS[0]]);
    await server.close();
  }
});

test('a labels POST names the task by the main of its live row, past a live row that has none', async (t) => {
  const run = labelRunner({ rows: [liveRow({ place: 'backlog', status: 'backlog', main: undefined }), liveRow({ place: 'archive', main: '/repos/old' }), liveRow()] });
  const server = await serving(t, run);
  assert.equal((await post(server, { add: ['ios'] })).status, 200);
  assert.deepEqual(run.calls, [...RESOLVE_CALLS, labelWrite('add', 'ios')]);
});

test('a labels POST for a task whose live rows name two checkouts gives 409 naming both, and writes nothing', async (t) => {
  const run = labelRunner({ rows: [liveRow({ place: 'backlog', status: 'backlog', main: '/repos/app-two' }), liveRow()] });
  const server = await serving(t, run);
  const sent = await post(server, { add: ['ios'] });
  assertRefused(sent, 409, 'two checkouts');
  assert.match(String(sent.body.error), /\/repos\/app-two/);
  assert.match(String(sent.body.error), /\/repos\/app(?!-)/);
  assert.deepEqual(run.calls, RESOLVE_CALLS);
});

test('an add that exits 0 without printing {"ok":true} fails with 422, is sent as failed, and the remove is not run', async (t) => {
  for (const stdout of ['', 'Added fresh to fix-login.', '{"ok":false}', '[]']) {
    const run = labelRunner({ answer: (args) => (args[2] === 'add' ? { code: 0, stdout, stderr: '' } : undefined) });
    const server = await serving(t, run);
    const stream = await openEvents(server);
    await until(() => stream.received().includes('event: hello\n'), 'hello');
    const sent = await post(server, { add: ['fresh'], remove: ['stale'] });
    assertRefused(sent, 422, JSON.stringify(stdout));
    assert.match(String(sent.body.error), /^ledger notes label add printed no result/, JSON.stringify(stdout));
    assert.deepEqual(run.calls, [...RESOLVE_CALLS, labelWrite('add', 'fresh')], JSON.stringify(stdout));
    await until(() => stream.received().includes('event: write\n'), 'the write event');
    assert.match(stream.received(), /event: write\ndata: \{[^\n]*"ok":false,"error":"ledger notes label add printed no result/);
    stream.close();
    await server.close();
  }
});

test('a labels POST for a task that is only retired gives 404 and writes nothing', async (t) => {
  const run = labelRunner({ rows: [liveRow({ place: 'archive', status: 'done' }), liveRow({ repo: 'github.com/me/other' })] });
  const server = await serving(t, run);
  assertRefused(await post(server, { add: ['ios'] }), 404, 'retired task');
  assert.deepEqual(run.calls, RESOLVE_CALLS);
});

test('a labels POST for a task with no main checkout on this machine gives 409 and writes nothing', async (t) => {
  const run = labelRunner({ rows: [liveRow({ main: undefined })] });
  const server = await serving(t, run);
  const sent = await post(server, { add: ['ios'] });
  assertRefused(sent, 409, 'no main');
  assert.match(String(sent.body.error), /no checkout/);
  assert.deepEqual(run.calls, RESOLVE_CALLS);
});

test('a labels POST for a task whose worktree is not on this machine gives 409 and writes nothing', async (t) => {
  const run = labelRunner({ rows: [liveRow({ status: 'waiting', elsewhere: true })] });
  const server = await serving(t, run);
  const sent = await post(server, { add: ['ios'] });
  assertRefused(sent, 409, 'elsewhere');
  assert.match(String(sent.body.error), /not on this machine/);
  assert.deepEqual(run.calls, RESOLVE_CALLS);
});

test('a failed add gives 422 with the error the CLI printed, and the remove is not run', async (t) => {
  const error = 'The store is locked.';
  const run = labelRunner({ answer: (args) => (args[2] === 'add' ? { code: 1, stdout: JSON.stringify({ ok: false, error }), stderr: '' } : undefined) });
  const server = await serving(t, run);
  const sent = await post(server, { add: ['fresh'], remove: ['stale'] });
  assertRefused(sent, 422, 'failed add');
  assert.equal(sent.body.error, `ledger notes label add exited 1: ${error}`);
  assert.equal(sent.body.added, undefined);
  assert.deepEqual(run.calls, [...RESOLVE_CALLS, labelWrite('add', 'fresh')]);
});

test('a failed remove after an add gives 422 that says the add went through', async (t) => {
  const error = 'fix-login has no label stale, so no label was removed. Its labels: old, fresh.';
  const run = labelRunner({ answer: (args) => (args[2] === 'remove' ? { code: 1, stdout: JSON.stringify({ ok: false, error }), stderr: '' } : undefined) });
  const server = await serving(t, run);
  const sent = await post(server, { add: ['fresh'], remove: ['stale'] });
  assertRefused(sent, 422, 'failed remove');
  assert.match(String(sent.body.error), new RegExp(`^ledger notes label remove exited 1: ${error.replace(/\./g, '\\.')}`));
  assert.deepEqual(sent.body.added, ['fresh']);
  assert.deepEqual(run.calls, [...RESOLVE_CALLS, labelWrite('add', 'fresh'), labelWrite('remove', 'stale')]);
});

test('each label write is sent to /events as write, the failed one too', async (t) => {
  const error = 'fix-login has no label stale, so no label was removed.';
  const server = await serving(t, labelRunner({ answer: (args) => (args[2] === 'remove' ? { code: 1, stdout: JSON.stringify({ ok: false, error }), stderr: '' } : undefined) }));
  const stream = await openEvents(server);
  t.after(() => stream.close());
  await until(() => stream.received().includes('event: hello\n'), 'hello');
  await post(server, { add: ['fresh'], remove: ['stale'] });
  const writes = (): unknown[] =>
    [...stream.received().matchAll(/^event: write\ndata: (.*)$/gm)].map(([, data]) => JSON.parse(data ?? 'null') as unknown);
  await until(() => writes().length === 2, 'two write events');
  assert.deepEqual(writes(), [
    { repo: REPO_KEY, slug: 'fix-login', command: labelWrite('add', 'fresh'), ok: true },
    { repo: REPO_KEY, slug: 'fix-login', command: labelWrite('remove', 'stale'), ok: false, error: `ledger notes label remove exited 1: ${error}` },
  ]);
});

test('a labels POST with any other Host gives 403 and runs no command', async (t) => {
  const run = labelRunner();
  const server = await serving(t, run);
  const sent = await send(server, { headers: { ...WRITE_HEADERS, Host: `evil.example:${server.address.port}` }, body: JSON.stringify({ add: ['ios'] }) });
  assertRefused(sent, 403, 'foreign Host');
  assert.match(String(sent.body.error), /evil\.example/);
  assert.deepEqual(run.calls, []);
});

const PAGE = '<!doctype html>\n<html lang="en">\n  <body>\n    <div id="root"></div>\n  </body>\n</html>\n';

/** A server whose `webDist` holds a built page, as vite build leaves it, without running Vite. */
async function servingPage(t: TestContext, run: CliRunner = stubRunner()): Promise<LedgerServer> {
  const webDist = path.join(home(t), 'web-dist');
  mkdirSync(webDist);
  writeFileSync(path.join(webDist, 'index.html'), PAGE);
  const server = await startServer({ port: 0, lockPath: lockIn(t), run, webDist });
  t.after(() => server.close());
  return server;
}

/** GET / with exactly the Host header given, and the body as text. */
function pageWithHost(server: LedgerServer, host: string): Promise<{ status: number | undefined; type: string | undefined; text: string }> {
  return new Promise((resolve, reject) => {
    get({ host: '127.0.0.1', port: server.address.port, path: '/', headers: { Host: host }, setHost: false }, (response) => {
      let text = '';
      response.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
      response.on('end', () => resolve({ status: response.statusCode, type: response.headers['content-type'], text }));
    }).on('error', reject);
  });
}

test('GET / gives the built page as HTML, and runs no command', async (t) => {
  const run = stubRunner();
  const server = await servingPage(t, run);
  const response = await fetch(`${server.url}/`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
  assert.equal(await response.text(), PAGE);
  assert.deepEqual(run.calls, []);
});

test('the page is served to localhost and 127.0.0.1 on the bound port only; any other Host gives 403', async (t) => {
  const server = await servingPage(t);
  const { port } = server.address;
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
    const { status, type, text } = await pageWithHost(server, host);
    assert.equal(status, 200, host);
    assert.match(type ?? '', /^text\/html/, host);
    assert.equal(text, PAGE, host);
  }
  for (const host of [`evil.example:${port}`, `127.0.0.1:${port + 1}`]) {
    const { status, type, text } = await pageWithHost(server, host);
    assert.equal(status, 403, host);
    assert.match(type ?? '', /^application\/json/, host);
    assert.equal((JSON.parse(text) as { ok: unknown }).ok, false, host);
  }
});

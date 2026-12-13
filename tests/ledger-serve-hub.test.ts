import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, get, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { fail, Failure } from '../tools/ledger/failure.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { hostRecordJson, parseHostRecord, type HostRecord } from '../tools/ledger/hosts.js';
import { limitLockWaitForTests, LockWait } from '../tools/ledger/lock.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { inRun } from '../tools/ledger/run-io.js';
import { hubListener, hubPortHolder, serverLockPath, startServer, type CliRun, type CliRunner, type LedgerServer, type PortHolder, type PortListeners } from '../tools/ledger/serve.js';
import { readServeHub, settingsFile, type ServeHub } from '../tools/ledger/settings.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { markdownTaskLink, taskLink } from '../tools/ledger/task-link.js';
import { addRepoToThisHost, checkThisHostServeHub, noteThisHost, setThisHostMailbox, setThisHostServeHub } from '../tools/ledger/this-host.js';
import { commandEnv, fakeClock, home, ok, repoFixtures, repoKeyOf, runInProcess, runInProcessWith } from './ledger-core-fixtures.js';
import { REPO } from './helpers.js';

const NAME = 'mini.tail1234.ts.net';
const HUB_URL = `https://${NAME}`;
const LOGIN = 'me@example.com';
const HUB: ServeHub = { name: NAME, logins: [LOGIN] };

const settings = (h: string, value: object): void => writeFileSync(settingsFile(h), JSON.stringify(value));

// --- The serve.hub setting ---

test('readServeHub gives undefined without the setting, and the hub as written with it', (t) => {
  const h = home(t);
  assert.equal(readServeHub(h), undefined);
  settings(h, { storage: 'file' });
  assert.equal(readServeHub(h), undefined);
  settings(h, { serve: {} });
  assert.equal(readServeHub(h), undefined);
  settings(h, { serve: { hub: { name: NAME, logins: [LOGIN, 'friend@example.com'] } } });
  assert.deepEqual(readServeHub(h), { name: NAME, logins: [LOGIN, 'friend@example.com'] });
});

test('readServeHub fails on a name that is no lowercase DNS name, and on logins that are no nonempty list of logins, naming the key and the settings file', (t) => {
  const h = home(t);
  const bad: [string, unknown][] = [
    ['serve', 'yes'],
    ['serve.hub', { serve: { hub: 'mini' } }],
    ['serve.hub.name', { serve: { hub: { name: `https://${NAME}`, logins: [LOGIN] } } }],
    ['serve.hub.name', { serve: { hub: { name: `${NAME}:443`, logins: [LOGIN] } } }],
    ['serve.hub.name', { serve: { hub: { name: `${NAME}/ledger`, logins: [LOGIN] } } }],
    ['serve.hub.name', { serve: { hub: { name: 'Mini.tail1234.ts.net', logins: [LOGIN] } } }],
    ['serve.hub.name', { serve: { hub: { name: '', logins: [LOGIN] } } }],
    ['serve.hub.name', { serve: { hub: { logins: [LOGIN] } } }],
    ['serve.hub.logins', { serve: { hub: { name: NAME, logins: [] } } }],
    ['serve.hub.logins', { serve: { hub: { name: NAME, logins: [''] } } }],
    ['serve.hub.logins', { serve: { hub: { name: NAME, logins: LOGIN } } }],
    ['serve.hub.logins', { serve: { hub: { name: NAME, logins: [7] } } }],
    ['serve.hub.logins', { serve: { hub: { name: NAME } } }],
    ['serve.hub.logins', { serve: { hub: { name: NAME, logins: [LOGIN, 'tagged-devices'] } } }],
  ];
  for (const [key, value] of bad) {
    settings(h, key === 'serve' ? { serve: value } : (value as object));
    assert.throws(
      () => readServeHub(h),
      (error: unknown) => error instanceof Failure && error.message.includes(`"${key}"`) && error.message.includes('~/.claude/ledger-settings.json'),
      JSON.stringify(value),
    );
  }
});

test('readServeHub gives the https port only where serve.hub stores one other than 443, and fails on one that is no port', (t) => {
  const h = home(t);
  settings(h, { serve: { hub: { name: NAME, logins: [LOGIN], httpsPort: 8443 } } });
  assert.deepEqual(readServeHub(h), { name: NAME, logins: [LOGIN], httpsPort: 8443 });
  settings(h, { serve: { hub: { name: NAME, logins: [LOGIN], httpsPort: 443 } } });
  assert.deepEqual(readServeHub(h), { name: NAME, logins: [LOGIN] });
  for (const httpsPort of [0, 65_536, 8443.5, '8443', null]) {
    settings(h, { serve: { hub: { name: NAME, logins: [LOGIN], httpsPort } } });
    assert.throws(
      () => readServeHub(h),
      (error: unknown) => error instanceof Failure && error.message.includes('"serve.hub.httpsPort"') && error.message.includes('~/.claude/ledger-settings.json'),
      JSON.stringify(httpsPort),
    );
  }
});

// --- The server behind Tailscale Serve ---

function stubRunner(answer: (args: string[]) => CliRun = () => ({ code: 0, stdout: '{"ok":true,"tasks":[]}', stderr: '' })): CliRunner & { calls: string[][] } {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<CliRun> => {
    calls.push(args);
    return answer(args);
  };
  return Object.assign(run, { calls });
}

/** A server on a free port of 127.0.0.1; with `hub`, also on a free hub port, where each request is checked against what `hub` gives. */
async function serving(t: TestContext, hub?: () => ServeHub | undefined, run: CliRunner = stubRunner()): Promise<LedgerServer> {
  const server = await startServer({ port: 0, lockPath: path.join(home(t), '.claude', 'ledger-server.lock'), run, ...(hub === undefined ? {} : { hub: { port: 0, read: hub } }) });
  t.after(() => server.close());
  return server;
}

const hubPortOf = (server: LedgerServer): number => server.hubAddress?.port ?? assert.fail('The server listens on no hub port.');

type Answer = { status: number | undefined; body: Record<string, unknown> };
type Sending = { method?: string; body?: string };

/** A request to `port` of 127.0.0.1 with exactly the headers given, Host too. */
function sendTo(port: number, route: string, headers: Record<string, string>, { method = 'GET', body }: Sending = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const framing = body === undefined ? {} : { 'Content-Length': String(Buffer.byteLength(body)) };
    const sending = httpRequest({ host: '127.0.0.1', port, path: route, method, headers: { ...headers, ...framing }, setHost: false }, (response) => {
      let text = '';
      response.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text) as Record<string, unknown> }));
    });
    sending.on('error', reject);
    sending.end(body);
  });
}

/** A request to the local port of `server`. */
const send = (server: LedgerServer, route: string, headers: Record<string, string>, sending?: Sending): Promise<Answer> => sendTo(server.address.port, route, headers, sending);

const viaHub = (login?: string, host = NAME): Record<string, string> => ({ Host: host, ...(login === undefined ? {} : { 'Tailscale-User-Login': login }) });

const LABELS_ROUTE = `/tasks/${encodeURIComponent('me/app')}/fix-login/labels`;
const WRITE = { 'X-Ledger-Request': '1', 'Content-Type': 'application/json' };

function labelRunner(): CliRunner & { calls: string[][] } {
  return stubRunner((args) => {
    if (args[0] === 'show') return { code: 0, stdout: JSON.stringify({ ok: true, repo: 'github.com/me/app' }), stderr: '' };
    if (args[0] === 'list') return { code: 0, stdout: JSON.stringify({ ok: true, tasks: [{ slug: 'fix-login', repo: 'github.com/me/app', main: '/repos/app', place: 'active' }] }), stderr: '' };
    return { code: 0, stdout: JSON.stringify({ ok: true, labels: ['ios'], added: ['ios'] }), stderr: '' };
  });
}

const addIosTo = (port: number, headers: Record<string, string>): Promise<Answer> => sendTo(port, LABELS_ROUTE, headers, { method: 'POST', body: JSON.stringify({ add: ['ios'] }) });
const addIos = (server: LedgerServer, headers: Record<string, string>): Promise<Answer> => addIosTo(server.address.port, headers);

test('on the hub port, a request for the hub name from a login serve.hub names is served, with or without :443 and in any case', async (t) => {
  const server = await serving(t, () => HUB);
  for (const host of [NAME, `${NAME}:443`, NAME.toUpperCase()]) {
    const { status, body } = await sendTo(hubPortOf(server), '/health', viaHub(LOGIN, host));
    assert.equal(status, 200, host);
    assert.equal(body.ok, true, host);
  }
});

const HUB_8443: ServeHub = { ...HUB, httpsPort: 8443 };

test('on the hub port of a hub on https 8443, only a request for <name>:8443 is served, and one for the bare name or :443 gives 403 naming <name>:8443', async (t) => {
  const run = stubRunner();
  const server = await serving(t, () => HUB_8443, run);
  for (const host of [`${NAME}:8443`, `${NAME.toUpperCase()}:8443`]) assert.equal((await sendTo(hubPortOf(server), '/health', viaHub(LOGIN, host))).status, 200, host);
  for (const host of [NAME, `${NAME}:443`]) {
    const refused = await sendTo(hubPortOf(server), '/tasks', viaHub(LOGIN, host));
    assert.equal(refused.status, 403, host);
    assert.match(String(refused.body.error), new RegExp(`only ${NAME}:8443 is`), host);
  }
  assert.deepEqual(run.calls, []);
});

test('on the hub port of a hub on https 8443, a labels POST is served only from the page of https://<name>:8443', async (t) => {
  const run = labelRunner();
  const server = await serving(t, () => HUB_8443, run);
  const hub = hubPortOf(server);
  const host = viaHub(LOGIN, `${NAME}:8443`);
  assert.equal((await addIosTo(hub, { ...host, ...WRITE, Origin: `${HUB_URL}:8443` })).status, 200);
  const calls = run.calls.length;
  const bare = await addIosTo(hub, { ...host, ...WRITE, Origin: HUB_URL });
  assert.equal(bare.status, 403, 'the origin of https 443');
  assert.ok(String(bare.body.error).includes(`${HUB_URL}:8443`), String(bare.body.error));
  assert.equal(run.calls.length, calls);
});

test('on the hub port, a request for the hub name without a login, or from another login, gives 403 on every route and runs no command', async (t) => {
  const run = stubRunner();
  const server = await serving(t, () => HUB, run);
  for (const route of ['/', '/health', '/tasks', '/events']) {
    const missing = await sendTo(hubPortOf(server), route, viaHub());
    assert.equal(missing.status, 403, route);
    assert.match(String(missing.body.error), /Tailscale-User-Login/, route);
    const other = await sendTo(hubPortOf(server), route, viaHub('stranger@example.com'));
    assert.equal(other.status, 403, route);
    assert.match(String(other.body.error), /stranger@example\.com/, route);
    assert.doesNotMatch(String(other.body.error), new RegExp(LOGIN), route);
  }
  assert.deepEqual(run.calls, []);
});

test('on the hub port, a request for localhost, 127.0.0.1 or any Host but the hub name gives 403, from a login serve.hub names too, and runs no command', async (t) => {
  const run = labelRunner();
  const server = await serving(t, () => HUB, run);
  const hub = hubPortOf(server);
  const { port } = server.address;
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `localhost:${hub}`, `127.0.0.1:${hub}`, 'localhost', `${NAME}:${hub}`, `${NAME}.evil.example`]) {
    for (const route of ['/', '/health', '/tasks', '/events']) assert.equal((await sendTo(hub, route, viaHub(LOGIN, host))).status, 403, `${host} ${route}`);
    assert.equal((await addIosTo(hub, { ...viaHub(LOGIN, host), ...WRITE, Origin: `http://localhost:${port}` })).status, 403, `${host} POST`);
  }
  assert.deepEqual(run.calls, []);
});

test('the local port refuses a request with any Tailscale-User-* or X-Forwarded-* header, a login serve.hub names too, and runs no command', async (t) => {
  const proxied: Record<string, string>[] = [
    { 'Tailscale-User-Login': LOGIN },
    { 'Tailscale-User-Name': 'Me' },
    { 'Tailscale-User-Profile-Pic': 'https://example.com/me.png' },
    { 'X-Forwarded-For': '100.64.0.7' },
    { 'X-Forwarded-Host': NAME },
    { 'X-Forwarded-Proto': 'https' },
  ];
  for (const hub of [() => HUB, undefined]) {
    const run = labelRunner();
    const server = await serving(t, hub, run);
    const { port } = server.address;
    for (const header of proxied) {
      const [name] = Object.keys(header);
      for (const host of [`localhost:${port}`, `127.0.0.1:${port}`]) {
        const { status, body } = await send(server, '/tasks', { Host: host, ...header });
        assert.equal(status, 403, `${host} ${name}`);
        assert.match(String(body.error), new RegExp(name, 'i'), `${host} ${name}`);
      }
      assert.equal((await addIos(server, { Host: `localhost:${port}`, ...header, ...WRITE, Origin: `http://localhost:${port}` })).status, 403, `POST ${name}`);
    }
    assert.deepEqual(run.calls, []);
    assert.equal((await send(server, '/health', { Host: `localhost:${port}` })).status, 200);
  }
});

test('with serve.hub, localhost and 127.0.0.1 are served with no login, and any other Host still gives 403', async (t) => {
  const server = await serving(t, () => HUB);
  const { port } = server.address;
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) assert.equal((await send(server, '/health', { Host: host })).status, 200, host);
  for (const host of ['evil.example', `${NAME}:8443`, `other.${NAME}`, `127.0.0.1:${port + 1}`]) {
    assert.equal((await send(server, '/health', { Host: host, 'Tailscale-User-Login': LOGIN })).status, 403, host);
  }
});

test('without serve.hub, a request for the hub name gives 403 even with a login', async (t) => {
  const server = await serving(t, () => undefined);
  assert.equal((await send(server, '/health', viaHub(LOGIN))).status, 403);
});

test('a broken serve.hub refuses the hub name and still serves localhost', async (t) => {
  const server = await serving(t, () => fail('"serve.hub.name" in ~/.claude/ledger-settings.json must be a lowercase DNS name.'));
  const { port } = server.address;
  assert.equal((await send(server, '/health', viaHub(LOGIN))).status, 403);
  assert.equal((await send(server, '/health', { Host: `localhost:${port}` })).status, 200);
});

test('the hub port refuses every request while serve.hub is gone or broken, and follows a change of its logins with no restart', async (t) => {
  let read: () => ServeHub | undefined = () => HUB;
  const server = await serving(t, () => read());
  const hub = hubPortOf(server);
  assert.equal((await sendTo(hub, '/health', viaHub(LOGIN))).status, 200);
  read = () => undefined;
  assert.equal((await sendTo(hub, '/health', viaHub(LOGIN))).status, 403, 'gone');
  read = () => fail('"serve.hub.name" in ~/.claude/ledger-settings.json must be a lowercase DNS name.');
  assert.equal((await sendTo(hub, '/health', viaHub(LOGIN))).status, 403, 'broken');
  read = () => ({ name: NAME, logins: ['friend@example.com'] });
  assert.equal((await sendTo(hub, '/health', viaHub(LOGIN))).status, 403, 'a login no longer named');
  assert.equal((await sendTo(hub, '/health', viaHub('friend@example.com'))).status, 200, 'a login named since the start');
});

test('ledger serve listens on a hub port only while serve.hub is set: the port after its own, or "serve.hubPort"', async (t) => {
  const h = home(t);
  assert.equal(hubListener(h, 7420), undefined, 'no serve.hub');
  settings(h, { serve: { hub: { name: NAME, logins: [] } } });
  assert.equal(hubListener(h, 7420), undefined, 'a broken serve.hub');
  settings(h, { serve: { hub: HUB } });
  assert.equal(hubListener(h, 7420)?.port, 7421);
  assert.deepEqual(hubListener(h, 7420)?.read(), HUB);
  settings(h, { serve: { hub: HUB, hubPort: 9000 } });
  assert.equal(hubListener(h, 7420)?.port, 9000);

  assert.equal((await serving(t)).hubAddress, undefined);
  const server = await serving(t, () => HUB);
  assert.notEqual(hubPortOf(server), server.address.port);
});

test('"serve.hubPort" must be a whole number from 1 to 65535 other than the port of the server', (t) => {
  const h = home(t);
  const names = (error: unknown): boolean => error instanceof Failure && error.message.includes('"serve.hubPort"') && error.message.includes('~/.claude/ledger-settings.json');
  for (const bad of [0, 7420, 65_536, 1.5, '9000', null]) {
    settings(h, { serve: { hub: HUB, hubPort: bad } });
    assert.throws(() => hubListener(h, 7420), names, JSON.stringify(bad));
  }
  settings(h, { serve: { hub: HUB } });
  assert.throws(() => hubListener(h, 65_535), names, 'no port after 65535');
});

test('ledger serve does not start, and gives its lock back, when its hub port is taken', async (t) => {
  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => blocker.close());
  const taken = (blocker.address() as AddressInfo).port;
  const lockPath = path.join(home(t), '.claude', 'ledger-server.lock');
  await assert.rejects(
    startServer({ port: 0, lockPath, run: stubRunner(), hub: { port: taken, read: () => HUB } }),
    (error: unknown) => error instanceof Failure && error.message.includes(`127.0.0.1:${taken}`) && /hub/i.test(error.message),
  );
  const server = await startServer({ port: 0, lockPath, run: stubRunner() });
  await server.close();
});

const HUB_PORT_7421 = { port: 7420, hubPort: 7421 };

/** A server lock of `h` that names `pid`, as the server that ran as that process left it, on the ports of `about`. */
function serverLockNaming(h: string, pid: number, about: object | undefined): void {
  mkdirSync(path.dirname(serverLockPath(h)), { recursive: true });
  writeFileSync(serverLockPath(h), JSON.stringify({ pid, since: new Date().toISOString(), about }));
}

test('hubPortHolder names ledger serve only while the one process on the port is the running process the server lock of the home names', (t) => {
  const h = home(t);
  serverLockNaming(h, process.pid, HUB_PORT_7421);
  const asked: number[] = [];
  const listeners =
    (pids: number[]): PortListeners =>
    (port) => {
      asked.push(port);
      return { pids };
    };

  assert.deepEqual(hubPortHolder(h, 7421, listeners([process.pid])), { kind: 'ledger serve' });
  assert.deepEqual(asked, [7421]);
  assert.deepEqual(hubPortHolder(h, 7421, listeners([])), { kind: 'nobody' });
  assert.deepEqual(hubPortHolder(h, 7421, listeners([4343])), { kind: 'another program', pids: [4343] });
  assert.deepEqual(hubPortHolder(h, 7421, listeners([process.pid, 4343])), { kind: 'another program', pids: [process.pid, 4343] }, 'the server and another process');
  assert.deepEqual(hubPortHolder(home(t), 7421, listeners([process.pid])), { kind: 'another program', pids: [process.pid] }, 'a home with no server lock');

  const gone = home(t);
  const { pid } = spawnSync(process.execPath, ['-e', '']);
  serverLockNaming(gone, pid, HUB_PORT_7421);
  assert.deepEqual(hubPortHolder(gone, 7421, listeners([pid])), { kind: 'another program', pids: [pid] }, 'a server lock whose process is gone');

  const lsofFailed = { error: 'lsof failed with exit 1: lsof: unknown service' };
  assert.deepEqual(hubPortHolder(h, 7421, () => lsofFailed), { kind: 'unknown', ...lsofFailed });
});

test('hubPortHolder names ledger serve only on the hub port its server lock names, not on the port the server serves on itself', (t) => {
  const only = (pid: number): PortListeners => () => ({ pids: [pid] });
  const cases: [string, object | undefined][] = [
    ['a server whose own port is the one asked about', { port: 7421, hubPort: 7422 }],
    ['a server with no hub port', { port: 7421 }],
    ['a server lock that names no ports, as one from before', undefined],
    ['a server lock that names the hub port but no port of its own', { hubPort: 7421 }],
    ['a server lock whose own port is a string', { port: '7420', hubPort: 7421 }],
    ['a server lock whose own port is the hub port too', { port: 7421, hubPort: 7421 }],
    ['a server lock whose own port is out of range', { port: 70000, hubPort: 7421 }],
    ['a server lock whose own port is not a whole number', { port: 7420.5, hubPort: 7421 }],
  ];
  for (const [what, about] of cases) {
    const h = home(t);
    serverLockNaming(h, process.pid, about);
    assert.deepEqual(hubPortHolder(h, 7421, only(process.pid)), { kind: 'another program', pids: [process.pid] }, what);
  }
});

/** Runs `ask` with an lsof first on the PATH that runs `script`, a shell script. */
function withLsof<T>(t: TestContext, script: string, ask: () => T): T {
  const bin = path.join(home(t), 'lsof-bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'lsof'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try {
    return ask();
  } finally {
    process.env.PATH = saved;
  }
}

const lsofPrinting = (stdout: string, exit = 0, stderr = ''): string => `printf '${stdout}'\nprintf '${stderr}' >&2\nexit ${exit}`;

test('hubPortHolder reads what lsof prints: one process id a line, blank lines aside, and calls any other line unknown', (t) => {
  const h = home(t);
  serverLockNaming(h, process.pid, HUB_PORT_7421);
  const pid = process.pid;
  const cases: [string, string, PortHolder][] = [
    ['the server, printed once for IPv4 and IPv6', lsofPrinting(`${pid}\\n`), { kind: 'ledger serve' }],
    ['the server, printed once a socket', lsofPrinting(`${pid}\\n${pid}\\n`), { kind: 'ledger serve' }],
    ['blank lines', lsofPrinting(`\\n${pid}\\n\\n`), { kind: 'ledger serve' }],
    ['two processes', lsofPrinting(`${pid}\\n4343\\n`), { kind: 'another program', pids: [pid, 4343] }],
    ['nobody', lsofPrinting('', 1), { kind: 'nobody' }],
  ];
  for (const [what, script, holder] of cases) assert.deepEqual(withLsof(t, script, () => hubPortHolder(h, 7421)), holder, what);

  for (const line of ['123.0', '12a', '-5', '0', '1e3', '0x1f']) {
    assert.equal(withLsof(t, lsofPrinting(`${pid}\\n${line}\\n`), () => hubPortHolder(h, 7421)).kind, 'unknown', line);
  }
  assert.equal(withLsof(t, lsofPrinting('', 1, 'lsof: unknown service'), () => hubPortHolder(h, 7421)).kind, 'unknown', 'exit 1 with an error');
});

test('hubPortHolder ends an lsof that hangs, even one that ignores SIGTERM, and calls the holder unknown', (t) => {
  const h = home(t);
  serverLockNaming(h, process.pid, HUB_PORT_7421);
  const started = Date.now();
  const holder = withLsof(t, `trap '' TERM\nexec sleep 30`, () => hubPortHolder(h, 7421));
  assert.equal(holder.kind, 'unknown');
  assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
});

/**
 * Runs `script`, an ES module that may import the TypeScript of this repo, in a Node process of its own, and gives the
 * JSON of the first line it prints.
 */
async function listening(t: TestContext, script: string): Promise<Record<string, number>> {
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: REPO, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const [line] = (await once(createInterface({ input: child.stdout }), 'line')) as [string];
  return JSON.parse(line) as Record<string, number>;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

const noLsof = spawnSync('lsof', ['-v']).error !== undefined;

test('hubPortHolder asks lsof: the server of the home on its hub port is ledger serve, a program in another process is not, and a free port has nobody', { skip: noLsof && 'no lsof on the PATH' }, async (t) => {
  const h = home(t);
  settings(h, { serve: { hub: HUB } });
  const [port, hubPort] = [await freePort(), await freePort()];
  const server = await startServer({ port, lockPath: serverLockPath(h), run: stubRunner(), hub: { port: hubPort, read: () => readServeHub(h) } });
  t.after(() => server.close());
  assert.deepEqual(JSON.parse(readFileSync(serverLockPath(h), 'utf8')).about, { port, hubPort }, 'the server lock names its ports');
  assert.deepEqual(hubPortHolder(h, port), { kind: 'another program', pids: [process.pid] }, 'the port the server serves on itself');
  const other = await listening(
    t,
    `import { createServer } from 'node:http';
    const server = createServer((request, response) => response.end(JSON.stringify({ ok: true, pid: process.pid })));
    server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port, pid: process.pid })));`,
  );

  assert.deepEqual(hubPortHolder(h, hubPortOf(server)), { kind: 'ledger serve' });
  assert.deepEqual(hubPortHolder(h, other.port), { kind: 'another program', pids: [other.pid] }, 'one that answers /health with a process id as ledger serve does');
  assert.deepEqual(hubPortHolder(home(t), hubPortOf(server)), { kind: 'another program', pids: [process.pid] }, 'the server of another home');
  assert.deepEqual(hubPortHolder(h, await freePort()), { kind: 'nobody' });
});

test('on the hub port, a labels POST is served only from the page of https://<hub>, for a login serve.hub names, with X-Ledger-Request', async (t) => {
  const run = labelRunner();
  const server = await serving(t, () => HUB, run);
  const hub = hubPortOf(server);
  assert.equal((await addIosTo(hub, { ...viaHub(LOGIN), ...WRITE, Origin: HUB_URL })).status, 200);
  const calls = run.calls.length;
  assert.equal((await addIosTo(hub, { ...viaHub(LOGIN), 'Content-Type': 'application/json', Origin: HUB_URL })).status, 403, 'no X-Ledger-Request');
  assert.equal((await addIosTo(hub, { ...viaHub(LOGIN), ...WRITE })).status, 403, 'no Origin');
  assert.equal((await addIosTo(hub, { ...viaHub(), ...WRITE, Origin: HUB_URL })).status, 403, 'no login');
  assert.equal((await addIosTo(hub, { ...viaHub('stranger@example.com'), ...WRITE, Origin: HUB_URL })).status, 403, 'another login');
  assert.equal((await addIosTo(hub, { ...viaHub(LOGIN), ...WRITE, Origin: `http://${NAME}` })).status, 403, 'http origin');
  assert.equal((await addIosTo(hub, { ...viaHub(LOGIN), ...WRITE, Origin: 'https://evil.example' })).status, 403, 'other origin');
  const { port } = server.address;
  assert.equal((await addIosTo(hub, { ...viaHub(LOGIN), ...WRITE, Origin: `http://localhost:${port}` })).status, 403, 'the origin of the local port');
  assert.equal((await addIos(server, { Host: `localhost:${port}`, ...WRITE, Origin: HUB_URL })).status, 403, 'hub origin to the local port');
  assert.equal(run.calls.length, calls);
});

test('on the hub port, a park POST is served only from the page of https://<hub>, for a login serve.hub names, with X-Ledger-Request', async (t) => {
  const run = labelRunner();
  const server = await serving(t, () => HUB, run);
  const hub = hubPortOf(server);
  const park = (headers: Record<string, string>): Promise<Answer> => sendTo(hub, `/tasks/${encodeURIComponent('me/app')}/fix-login/park`, headers, { method: 'POST', body: JSON.stringify({ reason: 'later' }) });
  assert.equal((await park({ ...viaHub(LOGIN), ...WRITE, Origin: HUB_URL })).status, 200);
  assert.deepEqual(run.calls.at(-1), ['task', 'park', '--reason=later', '--json', '--', 'fix-login@/repos/app']);
  const calls = run.calls.length;
  assert.equal((await park({ ...viaHub(), ...WRITE, Origin: HUB_URL })).status, 403, 'no login');
  assert.equal((await park({ ...viaHub('stranger@example.com'), ...WRITE, Origin: HUB_URL })).status, 403, 'another login');
  assert.equal((await park({ ...viaHub(LOGIN), 'Content-Type': 'application/json', Origin: HUB_URL })).status, 403, 'no X-Ledger-Request');
  assert.equal((await park({ ...viaHub(LOGIN), ...WRITE })).status, 403, 'no Origin');
  assert.equal((await park({ ...viaHub(LOGIN), ...WRITE, Origin: 'https://evil.example' })).status, 403, 'other origin');
  assert.equal(run.calls.length, calls);
});

test('on the hub port, a new task POST is served only from the page of https://<hub>, for a login serve.hub names', async (t) => {
  const run = labelRunner();
  const server = await serving(t, () => HUB, run);
  const hub = hubPortOf(server);
  const create = (headers: Record<string, string>): Promise<Answer> => sendTo(hub, `/tasks/${encodeURIComponent('github.com/me/app')}`, headers, { method: 'POST', body: JSON.stringify({ slug: 'fix-logout', goal: 'g' }) });
  assert.equal((await create({ ...viaHub(LOGIN), ...WRITE, Origin: HUB_URL })).status, 200);
  assert.deepEqual(run.calls.at(-1), ['task', 'new', '--repo=/repos/app', '--goal=g', '--json', '--', 'fix-logout']);
  const calls = run.calls.length;
  assert.equal((await create({ ...viaHub(), ...WRITE, Origin: HUB_URL })).status, 403, 'no login');
  assert.equal((await create({ ...viaHub(LOGIN), ...WRITE })).status, 403, 'no Origin');
  assert.equal((await create({ ...viaHub(LOGIN), 'Content-Type': 'application/json', Origin: HUB_URL })).status, 403, 'no X-Ledger-Request');
  assert.equal(run.calls.length, calls);
});

test('on the hub port, GET .../dispatch is served to a login serve.hub names with no write headers, and to no one else', async (t) => {
  const run = labelRunner();
  const server = await serving(t, () => HUB, run);
  const hub = hubPortOf(server);
  const route = `/tasks/${encodeURIComponent('me/app')}/fix-login/dispatch`;
  assert.equal((await sendTo(hub, route, viaHub(LOGIN))).status, 200);
  assert.deepEqual(run.calls.at(-1), ['dispatch', 'pick', '--json', '--repo=/repos/app', '--', 'fix-login']);
  const calls = run.calls.length;
  assert.equal((await sendTo(hub, route, viaHub())).status, 403, 'no login');
  assert.equal((await sendTo(hub, route, viaHub('stranger@example.com'))).status, 403, 'another login');
  assert.equal(run.calls.length, calls);
});

test('without serve.hub, a labels POST from https://<hub> gives 403', async (t) => {
  const run = labelRunner();
  const server = await serving(t, () => undefined, run);
  const { port } = server.address;
  assert.equal((await addIos(server, { Host: `localhost:${port}`, 'Tailscale-User-Login': LOGIN, ...WRITE, Origin: HUB_URL })).status, 403);
  assert.deepEqual(run.calls, []);
});

test('on the hub port, the event stream opens for a login serve.hub names', async (t) => {
  const server = await serving(t, () => HUB);
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const request = get({ host: '127.0.0.1', port: hubPortOf(server), path: '/events', headers: viaHub(LOGIN), setHost: false }, (response) => {
      resolve(response.statusCode);
      request.destroy();
    });
    request.on('error', reject);
  });
  assert.equal(status, 200);
});

// --- The hub address on a host record ---

const T0 = '2026-12-03T10:00:00.000Z';
const record = (host: string, fields: Partial<HostRecord> = {}): HostRecord => ({ host, claims: [], repos: {}, writtenAt: T0, ...fields });

test('a host record keeps its hub address, last before the time it was written, and ignores one that is no https address', () => {
  const read = parseHostRecord(hostRecordJson(record('mini-m4', { serveHub: HUB_URL, freeGb: 3 })));
  assert.deepEqual(read, record('mini-m4', { serveHub: HUB_URL, freeGb: 3 }));
  assert.deepEqual(Object.keys(read ?? {}), ['host', 'freeGb', 'claims', 'repos', 'serveHub', 'writtenAt']);
  for (const bad of ['http://mini', 'mini.ts.net', 7, '']) {
    assert.deepEqual(parseHostRecord(JSON.stringify({ ...record('mini-m4'), serveHub: bad })), record('mini-m4'), JSON.stringify(bad));
  }
});

test('a host record keeps a hub address with an https port, and ignores one whose port is no port, or is 443, which the address without a port means', () => {
  const read = parseHostRecord(hostRecordJson(record('mini-m4', { serveHub: `${HUB_URL}:8443` })));
  assert.deepEqual(read, record('mini-m4', { serveHub: `${HUB_URL}:8443` }));
  for (const bad of [`${HUB_URL}:443`, `${HUB_URL}:`, `${HUB_URL}:0`, `${HUB_URL}:65536`, `${HUB_URL}:84a3`, `${HUB_URL}:8443/`]) {
    assert.deepEqual(parseHostRecord(JSON.stringify({ ...record('mini-m4'), serveHub: bad })), record('mini-m4'), bad);
  }
});

test('setThisHostServeHub sets and removes the hub address on the record of this machine, and keeps the rest', (t) => {
  const h = home(t);
  settings(h, { host: 'mini-m4' });
  const store = fileStore(ledgerPaths(h));
  store.hosts.write(record('mini-m4', { freeGb: 12, repos: { 'github.com/me/app': '/repos/app' } }));

  assert.equal(setThisHostServeHub(store, h, HUB_URL), true);
  assert.equal(store.hosts.read('mini-m4')?.serveHub, HUB_URL);
  assert.equal(store.hosts.read('mini-m4')?.freeGb, 12);
  assert.equal(setThisHostServeHub(store, h, HUB_URL), false);
  assert.equal(setThisHostServeHub(store, h, undefined), true);
  assert.equal(store.hosts.read('mini-m4')?.serveHub, undefined);
  assert.deepEqual(store.hosts.read('mini-m4')?.repos, { 'github.com/me/app': '/repos/app' });
  assert.equal(setThisHostServeHub(store, h, undefined), false);
});

test('setThisHostServeHub writes a record for this machine when it has none yet', (t) => {
  const h = home(t);
  settings(h, { host: 'mini-m4' });
  const store = fileStore(ledgerPaths(h));
  assert.equal(setThisHostServeHub(store, h, HUB_URL), true);
  assert.equal(store.hosts.read('mini-m4')?.serveHub, HUB_URL);
});

test('setThisHostServeHub names the repos folder of this machine in its record, also in one written before records named it, and none for an invalid setting', (t) => {
  const h = home(t);
  settings(h, { host: 'mini-m4' });
  const store = fileStore(ledgerPaths(h));
  store.hosts.write(record('mini-m4', { freeGb: 12 }));
  assert.equal(setThisHostServeHub(store, h, HUB_URL), true);
  assert.equal(store.hosts.read('mini-m4')?.reposFolder, path.join(h, 'repos'));

  const fresh = home(t);
  settings(fresh, { host: 'mini-m4', reposFolder: '~/src' });
  const freshStore = fileStore(ledgerPaths(fresh));
  assert.equal(setThisHostServeHub(freshStore, fresh, HUB_URL), true);
  assert.equal(freshStore.hosts.read('mini-m4')?.reposFolder, path.join(fresh, 'src'));

  const invalid = home(t);
  settings(invalid, { host: 'mini-m4', reposFolder: 'src' });
  const invalidStore = fileStore(ledgerPaths(invalid));
  assert.equal(setThisHostServeHub(invalidStore, invalid, HUB_URL), true);
  assert.deepEqual(invalidStore.hosts.read('mini-m4'), { host: 'mini-m4', claims: [], repos: {}, serveHub: HUB_URL, writtenAt: invalidStore.hosts.read('mini-m4')?.writtenAt });

  const turned = home(t);
  settings(turned, { host: 'mini-m4', reposFolder: '~/src' });
  const turnedStore = fileStore(ledgerPaths(turned));
  assert.equal(setThisHostServeHub(turnedStore, turned, HUB_URL), true);
  settings(turned, { host: 'mini-m4', reposFolder: 'src' });
  assert.equal(setThisHostServeHub(turnedStore, turned, undefined), true);
  assert.equal(turnedStore.hosts.read('mini-m4')?.reposFolder, undefined, 'a setting that turned invalid drops the folder the record named');
});

test('checkThisHostServeHub fails as setThisHostServeHub would on a machine with no host label, and writes nothing either way', (t) => {
  const h = home(t);
  settings(h, { host: 'Not A Label' });
  const unlabelled = fileStore(ledgerPaths(h));
  const namesTheSetting = (error: unknown): boolean => error instanceof Failure && /host label/.test(error.message) && error.message.includes('"host"');
  assert.throws(() => checkThisHostServeHub(unlabelled, HUB_URL), namesTheSetting);
  assert.throws(() => setThisHostServeHub(unlabelled, h, HUB_URL), namesTheSetting);

  settings(h, { host: 'mini-m4' });
  const labelled = fileStore(ledgerPaths(h));
  checkThisHostServeHub(labelled, HUB_URL);
  assert.deepEqual(labelled.hosts.list(), []);
});

/**
 * `store`, with a first read of a host record that runs `write` right after it, as another process may at that moment.
 * A `write` that meets the lock of the host record waits, as that process would, until `finish`.
 */
function racing(store: LedgerStore, write: () => void): { store: LedgerStore; finish: () => void } {
  let raced = false;
  let waiting: (() => void) | undefined;
  const read = (host: string): HostRecord | undefined => {
    const stored = store.hosts.read(host);
    if (!raced) {
      raced = true;
      try {
        write();
      } catch (error) {
        if (!(error instanceof LockWait)) throw error;
        waiting = write;
      }
    }
    return stored;
  };
  return { store: { ...store, hosts: { ...store.hosts, read } }, finish: () => waiting?.() };
}

/** The run of a session start on the machine of `h`, with 412 GB free and the time T0. */
const sessionRun = <T>(h: string, work: () => T): T => inRun({ env: { ...commandEnv(h), LEDGER_TEST_FREE_BYTES: '412000000000' }, console, clock: fakeClock(T0) }, work);

test('a hub address set while the session start writes the record of this machine again is kept, and so is what the session start wrote', (t) => {
  const lockWaitMs = limitLockWaitForTests(50);
  t.after(() => limitLockWaitForTests(lockWaitMs));
  const writers: [string, (store: LedgerStore, h: string) => boolean][] = [
    ['noteThisHost', (store, h) => noteThisHost(store, h, [])],
    ['addRepoToThisHost', (store, h) => addRepoToThisHost(store, h, [], ['github.com/me/app', '/repos/app'])],
  ];
  for (const [what, writeAgain] of writers) {
    const h = home(t);
    settings(h, { host: 'mini-m4' });
    const store = fileStore(ledgerPaths(h));
    store.hosts.write(record('mini-m4', { writtenAt: '2026-11-01T10:00:00.000Z' }));
    const install = racing(store, () => setThisHostServeHub(fileStore(ledgerPaths(h)), h, HUB_URL));
    assert.equal(sessionRun(h, () => writeAgain(install.store, h)), true, what);
    install.finish();
    const stored = store.hosts.read('mini-m4');
    assert.equal(stored?.serveHub, HUB_URL, what);
    assert.equal(stored?.freeGb, 412, what);
  }
});

test('repos the session start adds while ledger serve install sets the hub address are kept, and so is the hub address', (t) => {
  const lockWaitMs = limitLockWaitForTests(50);
  t.after(() => limitLockWaitForTests(lockWaitMs));
  const h = home(t);
  settings(h, { host: 'mini-m4' });
  const store = fileStore(ledgerPaths(h));
  store.hosts.write(record('mini-m4'));
  const sessionStart = racing(store, () => sessionRun(h, () => addRepoToThisHost(fileStore(ledgerPaths(h)), h, [], ['github.com/me/app', '/repos/app'])));
  assert.equal(setThisHostServeHub(sessionStart.store, h, HUB_URL), true);
  sessionStart.finish();
  const stored = store.hosts.read('mini-m4');
  assert.equal(stored?.serveHub, HUB_URL);
  assert.deepEqual(stored?.repos, { 'github.com/me/app': '/repos/app' });
});

test('the session start keeps the hub address on the record of this machine when it writes the record again', async (t) => {
  const h = home(t);
  settings(h, { host: 'mini-m4' });
  fileStore(ledgerPaths(h)).hosts.write(record('mini-m4', { serveHub: HUB_URL, writtenAt: '2026-11-01T10:00:00.000Z' }));
  const input = JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd: h, session_id: 'this-session' });
  ok(await runInProcessWith(h, h, { clock: fakeClock(T0), input }, 'hook', 'session-start'));
  const stored = fileStore(ledgerPaths(h)).hosts.read('mini-m4');
  assert.equal(stored?.writtenAt, T0, 'the record was not written again');
  assert.equal(stored?.serveHub, HUB_URL);
});

// --- The mailbox field (LLP 0004 "No mailbox") ---

const MAILBOX = { commit: 'a1b2c3d', since: '2026-11-01T09:00:00.000Z' };

test('setThisHostMailbox sets and removes the mailbox field on the record of this machine, and keeps the rest', (t) => {
  const h = home(t);
  settings(h, { host: 'mini-m4' });
  const store = fileStore(ledgerPaths(h));
  store.hosts.write(record('mini-m4', { freeGb: 12, serveHub: HUB_URL, repos: { 'github.com/me/app': '/repos/app' } }));

  assert.equal(setThisHostMailbox(store, h, MAILBOX), true);
  assert.deepEqual(store.hosts.read('mini-m4')?.mailbox, MAILBOX);
  assert.equal(store.hosts.read('mini-m4')?.serveHub, HUB_URL);
  assert.equal(setThisHostMailbox(store, h, MAILBOX), false);
  assert.equal(setThisHostMailbox(store, h, undefined), true);
  assert.equal(store.hosts.read('mini-m4')?.mailbox, undefined);
  assert.deepEqual(store.hosts.read('mini-m4')?.repos, { 'github.com/me/app': '/repos/app' });
  assert.equal(store.hosts.read('mini-m4')?.freeGb, 12);
  assert.equal(setThisHostMailbox(store, h, undefined), false);
});

test('a session\'s write of the record of this machine keeps the mailbox field of ledger serve', async (t) => {
  for (const [what, writeAgain] of [
    ['noteThisHost', (store: LedgerStore, h: string) => noteThisHost(store, h, [])],
    ['addRepoToThisHost', (store: LedgerStore, h: string) => addRepoToThisHost(store, h, [], ['github.com/me/app', '/repos/app'])],
  ] as const) {
    const h = home(t);
    settings(h, { host: 'mini-m4' });
    const store = fileStore(ledgerPaths(h));
    store.hosts.write(record('mini-m4', { mailbox: MAILBOX, writtenAt: '2026-11-01T10:00:00.000Z' }));
    assert.equal(sessionRun(h, () => writeAgain(store, h)), true, what);
    assert.deepEqual(store.hosts.read('mini-m4')?.mailbox, MAILBOX, what);
  }
  const h = home(t);
  settings(h, { host: 'mini-m4' });
  fileStore(ledgerPaths(h)).hosts.write(record('mini-m4', { mailbox: MAILBOX, writtenAt: '2026-11-01T10:00:00.000Z' }));
  const input = JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd: h, session_id: 'this-session' });
  ok(await runInProcessWith(h, h, { clock: fakeClock(T0), env: { LEDGER_TEST_COMMIT: 'e4f5a6b' }, input }, 'hook', 'session-start'));
  const stored = fileStore(ledgerPaths(h)).hosts.read('mini-m4');
  assert.equal(stored?.ledgerCommit, 'e4f5a6b', 'the session start wrote the record again');
  assert.deepEqual(stored?.mailbox, MAILBOX);
});

// --- Links to the hub ---

/** The repo app with the active task solo on this machine, mini-m4, with file storage. */
function linkWorld(t: TestContext) {
  const h = home(t);
  settings(h, { host: 'mini-m4' });
  const { addRepo, addTask } = repoFixtures(t, h);
  const app = addRepo(path.join(h, 'repos/app'));
  addTask(app, { slug: 'solo' });
  const hosts = fileStore(ledgerPaths(h)).hosts;
  return { h, app, hosts };
}

test('ledger link without linkBase links to the hub address of the one host record that has one', async (t) => {
  const { h, app, hosts } = linkWorld(t);
  hosts.write(record('studio', { serveHub: HUB_URL }));
  hosts.write(record('laptop'));
  assert.equal(ok(await runInProcess(h, app, 'link', 'solo')), `${markdownTaskLink(HUB_URL, repoKeyOf(app), 'solo')}\n`);
});

test('ledger link prefers the linkBase of this machine to a hub address', async (t) => {
  const { h, app, hosts } = linkWorld(t);
  hosts.write(record('studio', { serveHub: HUB_URL }));
  settings(h, { host: 'mini-m4', linkBase: 'http://localhost:7420' });
  assert.equal(ok(await runInProcess(h, app, 'link', 'solo')), `${markdownTaskLink('http://localhost:7420', repoKeyOf(app), 'solo')}\n`);
});

test('ledger link without linkBase or a hub address exits 3 and names both ways to get one', async (t) => {
  const { h, app, hosts } = linkWorld(t);
  hosts.write(record('studio'));
  const ran = await runInProcess(h, app, 'link', 'solo');
  assert.equal(ran.status, 3, ran.stderr);
  for (const named of ['"linkBase"', 'ledger serve install', '--tailscale']) assert.ok(ran.stderr.includes(named), `${named} in ${ran.stderr}`);
});

test('ledger link fails, naming both hosts, when two host records have a hub address', async (t) => {
  const { h, app, hosts } = linkWorld(t);
  hosts.write(record('studio', { serveHub: HUB_URL }));
  hosts.write(record('office', { serveHub: 'https://office.tail1234.ts.net' }));
  const ran = await runInProcess(h, app, 'link', 'solo');
  assert.equal(ran.status, 1, ran.stderr);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /office.*studio|studio.*office/);
});

test('ledger list and show link to the hub address without linkBase, and write plain names with two', async (t) => {
  const { h, app, hosts } = linkWorld(t);
  hosts.write(record('studio', { serveHub: HUB_URL }));
  type Row = { slug: string; link?: string };
  const rows = async (): Promise<Row[]> => (JSON.parse(ok(await runInProcess(h, app, 'list', '--json', '--no-pr-check'))) as { tasks: Row[] }).tasks;
  const shown = async (): Promise<{ link?: string }> => JSON.parse(ok(await runInProcess(h, app, 'show', 'solo', '--json', '--no-pr-check'))) as { link?: string };
  assert.deepEqual((await rows()).map(({ link }) => link), [taskLink(HUB_URL, repoKeyOf(app), 'solo')]);
  assert.equal((await shown()).link, taskLink(HUB_URL, repoKeyOf(app), 'solo'));

  hosts.write(record('office', { serveHub: 'https://office.tail1234.ts.net' }));
  assert.deepEqual((await rows()).map((row) => 'link' in row), [false]);
  assert.equal('link' in (await shown()), false);
});

test('the session start links to the hub address without linkBase, and with two writes plain names and logs why', async (t) => {
  const { h, app, hosts } = linkWorld(t);
  const report = async (): Promise<string> => {
    const input = JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd: app, session_id: 'this-session' });
    const ran = await runInProcessWith(h, h, { clock: fakeClock(T0), input }, 'hook', 'session-start');
    assert.equal(ran.status, 0, ran.stderr);
    return (JSON.parse(ran.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
  };
  const plain = await report();
  hosts.write(record('studio', { serveHub: HUB_URL }));
  assert.ok((await report()).includes(markdownTaskLink(HUB_URL, repoKeyOf(app), 'solo')));

  hosts.write(record('office', { serveHub: 'https://office.tail1234.ts.net' }));
  assert.equal(await report(), plain);
  assert.match(readFileSync(path.join(h, '.claude/ledger-hook-failures.log'), 'utf8'), /office.*studio|studio.*office/);
});

test('ledger link --help names the hub address of ledger serve install --tailscale', async (t) => {
  const h = home(t);
  assert.match(ok(await runInProcess(h, h, 'link', '--help')), /--tailscale/);
});

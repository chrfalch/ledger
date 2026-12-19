import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { openFixture } from '../server/fixture.js';
import { startFixtureServer } from '../server/server.js';
import { run } from './cli.js';
import { UnknownOutcome } from './fixture.js';

const parentId = 'shared-layout';
const rowId = 'ci';
const childId = 'ci-task';
const target = ['canvas', parentId, '--row', rowId];
const add = ['add-row', ...target, '--operation', 'add-ci', '--title', 'Run CI'];
const verify = ['verify', ...target, '--child', childId];
const promote = ['promote', ...verify.slice(1), '--operation', 'promote-ci', '--placement-operation', 'place-ci',
  '--revision', '1'];

function change(args: string[], from: string, to: string) {
  assert.ok(args.includes(from));
  return args.map(value => value === from ? to : value);
}

function close(server: Server) {
  return new Promise<void>(resolve => server.close(() => resolve()));
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'planning-client-'));
  const store = openFixture(directory);
  const { server, url } = await startFixtureServer(store, directory);
  t.after(async () => {
    await close(server);
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { server, store, url, cli: (...args: string[]) => run(['--url', url, ...args]) };
}

test('read placed task and row revisions, promote once and verify through paged activity', async t => {
  const { cli, store, url } = await fixture(t);
  assert.deepEqual(await cli('spaces'), store.listSpaces());
  const before = await cli('show', 'canvas');
  assert.ok('viewTag' in before);
  assert.deepEqual(before.entries, store.view('canvas')!.entries);
  const added = await cli(...add);
  assert.ok('receipt' in added && 'rowId' in added.receipt);
  assert.equal(added.receipt.revision, 1);
  const after = await cli('show', 'canvas');
  assert.ok('viewTag' in after);
  assert.deepEqual(after.entries.find(e => e.item.id === parentId)?.rows, [added.receipt]);
  await assert.rejects(cli(...verify), /Cannot verify/);
  await cli(...promote);
  assert.equal(store.getPlacement('release', childId), undefined);
  await assert.rejects(cli(...change(verify, 'canvas', 'release')), /Cannot verify/);
  for (let revision = 1; revision <= 51; revision++) {
    store.apply({ action: 'rename', id: childId, operation: 'rename-' + revision, revision, title: 'CI ' + revision });
  }
  const { stdout } = await promisify(execFile)(process.execPath,
    ['--import', 'tsx', 'v2/client/main.ts', '--url', url, ...verify]);
  const result = JSON.parse(stdout);
  assert.equal(result.child.item.title, 'CI 51');
  assert.equal(result.child.placement.spaceId, 'canvas');
  assert.equal(result.row.revision, 2);
  assert.equal(result.activity.action, 'promote-row');
  assert.equal(result.activity.childId, childId);
});

test('lose both replies after commit, replay exact inputs and preserve intervening edits', async t => {
  const { cli, server, store } = await fixture(t);
  let drop = true;
  let writes = 0;
  server.prependListener('request', (request, response) => {
    if (request.method !== 'POST') return;
    writes++;
    if (drop) {
      drop = false;
      response.end = () => response.destroy();
    }
  });
  await assert.rejects(cli(...add), UnknownOutcome);
  assert.equal(writes, 1);
  store.apply({ action: 'edit-row', operation: 'edit', parentId, rowId, revision: 1, title: 'Run CI again' });
  const replay = await cli(...add);
  assert.ok('receipt' in replay && 'rowId' in replay.receipt);
  assert.equal(replay.receipt.title, 'Run CI');
  await assert.rejects(cli(...change(add, 'Run CI', 'Different')), { status: 409, message: /Operation reused/ });
  await assert.rejects(cli(...promote), { status: 409, message: 'Stale revision' });
  assert.equal(store.get(childId), undefined);
  const approved = change(promote, '1', '2');
  const count = writes;
  drop = true;
  await assert.rejects(cli(...approved), (error: UnknownOutcome) =>
    error instanceof UnknownOutcome && error.command.action === 'promote-and-place' &&
    error.command.placementOperation === 'place-ci' && error.command.revision === 2);
  assert.equal(writes, count + 1);
  assert.equal(store.get(childId)?.title, 'Run CI again');
  store.apply({ action: 'update-placement', spaceId: 'canvas', itemId: childId, operation: 'move', revision: 1,
    position: { x: 123, y: 45 }, folded: false, bookmarked: true });
  await cli(...approved);
  const current = await cli(...verify);
  assert.ok('child' in current);
  assert.deepEqual(current.child.placement.position, { x: 123, y: 45 });
  await assert.rejects(cli(...change(approved, 'canvas', 'release')), { status: 409, message: /Operation reused/ });
  assert.deepEqual(store.activity('canvas')!.entries.filter(e => 'rowId' in e).map(e => e.action),
    ['promote-row', 'edit-row', 'create-row']);
  store.apply({ action: 'remove-placement', spaceId: 'canvas', itemId: childId, operation: 'remove', revision: 2 });
  await cli(...approved);
  await assert.rejects(cli(...verify), /Cannot verify/);
});

test('a placement operation conflict rolls back promotion and a changing view fails verification', async t => {
  const { cli, store, server } = await fixture(t);
  await cli(...add);
  await assert.rejects(cli(...change(promote, 'place-ci', 'add-ci')), { status: 409 });
  assert.equal(store.get(childId), undefined);
  await cli(...promote);
  server.prependListener('request', request => {
    if (request.url?.endsWith('/activity')) {
      store.apply({ action: 'rename', id: childId, revision: 1, operation: 'race', title: 'Changed' });
    }
  });
  await assert.rejects(cli(...verify), { status: 409, message: 'Space view changed' });
});

test('reject ambiguous destinations, invalid arguments and unplaced or non-task parents before POST', async t => {
  const { cli, url, server } = await fixture(t);
  const requests: string[] = [];
  server.on('request', req => requests.push(req.method!));
  await assert.rejects(run(add), /--url/);
  for (const invalid of [url + '/api', url + '?x', url + '#x', url.replace('127.0.0.1', 'localhost'),
    url.replace('127.0.0.1', '127.1'), url.replace('http:', 'https:'), url.replace('127.', 'user@127.'),
    'http://127.0.0.1:0', 'http://127.0.0.1:65536', 'http://127.0.0.1']) {
    await assert.rejects(run(['--url', invalid, ...add]), /--url/);
  }
  await assert.rejects(cli(...add, '--url', url), /Duplicate/);
  await assert.rejects(cli(...change(add, 'canvas', '../api')), /space ID/);
  await assert.rejects(cli(...change(promote, '1', '1e0')), /revision/);
  await assert.rejects(cli(...promote.slice(0, -2)), /Usage/);
  assert.deepEqual(requests, []);
  for (const id of ['inbox', 'baseline']) await assert.rejects(cli(...change(add, parentId, id)), /parent task/);
  await assert.rejects(cli(...promote), /source row/);
  assert.deepEqual(requests, ['GET', 'GET', 'GET']);
});

test('wrong service, forged view tag and redirect never receive or forward a write', async t => {
  const { url, server } = await fixture(t);
  let hits = 0;
  server.on('request', () => hits++);
  const requests: string[] = [];
  const other = createServer((req, res) => {
    requests.push(req.method!);
    if (requests.length === 1) return res.writeHead(307, { Location: url + req.url }).end();
    if (requests.length === 2) res.setHeader('X-Ledger-View', '0'.repeat(64));
    res.setHeader('Content-Type', 'application/json');
    res.end('{}');
  });
  await new Promise<void>(resolve => other.listen(0, '127.0.0.1', resolve));
  t.after(() => close(other));
  const address = other.address();
  assert.ok(address && typeof address !== 'string');
  const args = ['--url', 'http://127.0.0.1:' + address.port, ...add];
  await assert.rejects(run(args), /redirect/);
  await assert.rejects(run(args), /digest/);
  await assert.rejects(run(args), /X-Ledger-View/);
  assert.deepEqual(requests, ['GET', 'GET', 'GET']);
  assert.equal(hits, 0);
});

test('a redirect after commit reports the exact uncertain command and never resends it', async t => {
  const { url, server, store } = await fixture(t);
  const requests: string[] = [];
  server.prependListener('request', (req, res) => {
    requests.push(req.url!);
    if (req.url === '/api/commands') {
      const writeHead = res.writeHead.bind(res);
      res.writeHead = () => writeHead(307, { Location: url + '/redirected' });
    }
  });
  await assert.rejects(promisify(execFile)(process.execPath,
    ['--import', 'tsx', 'v2/client/main.ts', '--url', url, ...add]), error => {
    assert.ok(error instanceof Error && 'stderr' in error && 'code' in error);
    assert.equal(error.code, 1);
    const report = JSON.parse(String(error.stderr));
    assert.match(report.error, /outcome unknown/);
    assert.match(report.cause, /redirect/);
    assert.deepEqual(report.command, { action: 'create-row', operation: 'add-ci', parentId, rowId,
      revision: 0, title: 'Run CI' });
    return true;
  });
  assert.deepEqual(requests, ['/api/spaces/canvas', '/api/commands']);
  assert.equal(store.activity('canvas')!.entries[0].action, 'create-row');
});

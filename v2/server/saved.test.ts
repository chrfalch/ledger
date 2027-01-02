import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import fs, { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runLocal } from '../client/workspace.js';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from './server.js';

const { dispatch, savedArgs, schema } = await import(new URL('../everywhere/client.mjs', import.meta.url).href);
const head = 'b'.repeat(40);

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'saved-route-'));
  const database = join(dir, 'planning.sqlite');
  const store = PlanningStore.create(database);
  store.apply({ action: 'create-space', operation: 's', spaceId: 's', title: 's' });
  store.createAndPlace({ action: 'create', operation: 'task', id: 't', kind: 'task', title: 'Task' }, 's', 'place');
  const grants = join(dir, 'grants.json');
  const { server, url } = await startFixtureServer(store, dir, 0, undefined, undefined, undefined, undefined, undefined, undefined,
    join(dir, 'pr-inbox.sqlite'), undefined, undefined, grants);
  t.after(() => { server.closeAllConnections(); server.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const key = createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  const allow = (patch = {}) => writeFileSync(grants, JSON.stringify({ [key]: { access: 'all-spaces',
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }), expiresAt: Date.now() + 60_000, ...patch } }));
  allow();
  writeFileSync(join(dir, 'planning-key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const as = (profile: string, ...args: string[]) => dispatch(url, 's', args, dir, profile, {});
  const remote = (...args: string[]) => as('all-spaces-planning', ...args);
  const local = (...args: string[]) => (runLocal([database, 's', ...args], {}, () => 'From stdin\n') as { data: any }).data;
  return { dir, store, url, allow, as, remote, local };
}

test('the installed client saves, reads and closes a draft and saves decisions', async t => {
  const { remote, store } = await fixture(t);
  // The widest text that the limit allows must fit in one signed request.
  const long = '"漢字\\\n'.repeat(3333);
  const preview = await remote('save-draft', 't', '--head', head, long, '--dry-run');
  assert.equal(preview.dryRun, true);
  assert.equal(store.readSaved('s', 't').draft, null);
  const receipt = await remote('save-draft', 't', '--head', head, '--agent', 'Claude', long);
  assert.equal(receipt.kind, 'draft');
  assert.equal(receipt.text, undefined);
  const read = await remote('read-saved', 't');
  assert.deepEqual([read.draft.text, read.draft.head, read.draft.agent], [long.trimEnd(), head, 'Claude']);
  await remote('save-decision', 't', 'Ask for a test first', '--operation', 'op-1');
  await remote('save-decision', 't', 'Ask for a test first', '--operation', 'op-1');
  await assert.rejects(remote('save-decision', 't', 'Something else', '--operation', 'op-1'), /save-decision.*Operation reused/);

  const shown = await remote('show', 't');
  assert.deepEqual(Object.keys(shown.saved).sort(), ['decidedAt', 'decisions', 'draft', 'draftId']);
  assert.ok(JSON.stringify(shown).length < 2000);
  store.report({ itemId: 't', spaceId: 's', revision: 0, agent: 'Claude', stage: 'Working', note: 'Started' });
  const recap = await remote('recap');
  assert.deepEqual(recap.recent[0].saved, shown.saved);
  assert.doesNotMatch(JSON.stringify(recap), /漢字|Ask for a test/);

  const { id } = read.draft;
  assert.equal(id, receipt.operation);
  await remote('save-draft', 't', 'A newer draft', '--operation', 'newer');
  await assert.rejects(remote('save-draft', 't', '--posted', id), /save-draft.*not the draft that waits.*read-saved/);
  assert.equal((await remote('read-saved', 't')).draft.state, 'waiting');
  await remote('save-draft', 't', '--posted', 'newer');
  assert.equal((await remote('read-saved', 't')).draft.state, 'posted');
  assert.equal((await remote('show', 't')).saved.draft, undefined);
  await assert.rejects(remote('save-draft', 't', '--dropped', 'newer'), /No draft is waiting/);
  const past = await remote('read-saved', 't', '--history');
  assert.deepEqual([past.history.length, past.older], [4, 0]);
  const latest = await remote('read-saved', 't', '--history', '1');
  assert.deepEqual([latest.history.length, latest.older], [1, 3]);
  await assert.rejects(remote('save-draft', 'missing', 'x'), /Expected a placed task/);
});

test('saving and reading need planning access', async t => {
  const { as, remote, allow, store } = await fixture(t);
  for (const args of [['save-draft', 't', 'x'], ['save-decision', 't', 'x'], ['read-saved', 't']])
    await assert.rejects(as('read-only', ...args), /Requires all-spaces planning/);
  allow({ expiresAt: 1 });
  // A refused key is not an old host.
  await assert.rejects(remote('save-draft', 't', 'x'), /HTTP 403.*login/);
  assert.equal(store.readSaved('s', 't').draft, null);
});

test('the local wrapper has the same commands', async t => {
  const { local, store } = await fixture(t);
  assert.equal(local('save-draft', 't', '-', '--dry-run').dryRun, true);
  assert.equal(store.readSaved('s', 't').draft, null);
  local('save-draft', 't', '-');
  local('save-decision', 't', '- keep this line as it is');
  const saved = local('read-saved', 't');
  assert.deepEqual([saved.draft.text, saved.decisions[0].text], ['From stdin', '- keep this line as it is']);
  assert.ok(local('show', 't').saved.draft);
  local('save-draft', 't', '--dropped', saved.draft.id);
  assert.equal(local('read-saved', 't').draft.state, 'dropped');
});

test('the canvas reads saved texts of a visible task', async t => {
  const { url, store } = await fixture(t);
  store.saveText({ spaceId: 's', taskId: 't', agent: 'Claude', operation: 'd', kind: 'draft', text: '<b>Hi</b>' });
  const response = await fetch(url + '/api/spaces/s/items/t/saved');
  assert.equal(response.headers.get('content-type')?.split(';')[0], 'application/json');
  assert.equal((await response.json()).draft.text, '<b>Hi</b>');
  assert.equal((await fetch(url + '/api/spaces/s/items/missing/saved')).status, 404);
  assert.equal((await fetch(url + '/api/spaces/s/items/t/saved', { method: 'POST', headers: { origin: url, 'x-ledger-fixture': '1' } })).status, 404);
});

test('other signed commands keep the small request limit', async t => {
  const { url } = await fixture(t);
  const post = (verb: string) => fetch(url + '/api/spaces/s/proposals', { method: 'POST',
    headers: { origin: url, 'content-type': 'application/json', 'x-ledger-fixture': '1' },
    body: JSON.stringify({ command: { action: 'workspace', verb, argument: 'x'.repeat(20_000) } }) });
  assert.equal((await post('report')).status, 413);
  assert.equal((await post('saved')).status, 403);
});

test('an old host and a lost answer get a clear message', async t => {
  const { dir } = await fixture(t);
  let old = true;
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { verb } = JSON.parse(body).command;
    if (!old) return request.socket.destroy();
    response.writeHead(verb === 'check' ? 200 : body.length > 16384 ? 413 : 403, { 'content-type': 'application/json' })
      .end(verb === 'check' ? '{"access":"all-spaces"}' : '{"error":"Invalid planning grant or signature"}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const run = (...args: string[]) => dispatch(url, 's', args, dir, 'all-spaces-planning', {});
  for (const args of [['save-draft', 't', 'x'], ['save-draft', 't', 'x'.repeat(18_000)], ['read-saved', 't']])
    await assert.rejects(run(...args), /host is older than this client.*Update the host/);
  old = false;
  await assert.rejects(run('save-decision', 't', 'x', '--operation', 'op-9'), /may be saved.*--operation op-9/);
});

test('without a key the client says that nothing was sent', async t => {
  const { dir, remote, store } = await fixture(t);
  rmSync(join(dir, 'planning-key.pem'));
  for (const args of [['save-draft', 't', 'x'], ['save-decision', 't', 'x'], ['read-saved', 't']])
    await assert.rejects(remote(...args), (error: Error) => /planning key.*Nothing was sent/.test(error.message) && !/may be saved/.test(error.message));
  assert.equal(store.readSaved('s', 't').draft, null);
});

test('a key that disappears after the first read never gives an unclear answer', async t => {
  const { remote, store } = await fixture(t);
  const read = fs.readFileSync;
  let left = 0;
  const mock = t.mock.method(fs, 'readFileSync', ((file: string, ...rest: []) => {
    if (String(file).endsWith('planning-key.pem') && left-- <= 0) throw Error('EACCES');
    return read(file, ...rest);
  }) as typeof fs.readFileSync);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(remote('save-draft', 't', 'x'), /planning key.*Nothing was sent/);
  assert.equal(store.readSaved('s', 't').draft, null);
  // One read is enough, so nothing can fail between it and the request.
  left = 1;
  await remote('save-draft', 't', 'x');
  assert.equal(store.readSaved('s', 't').draft?.text, 'x');
});

test('arguments are checked before any request', () => {
  const parse = (...args: string[]) => savedArgs(args, () => '');
  assert.equal(savedArgs(['show', 't']), undefined);
  assert.deepEqual(parse('read-saved', 't'), { taskId: 't' });
  assert.deepEqual(parse('read-saved', 't', '--history', '25'), { taskId: 't', history: 25 });
  const { kind, id } = parse('save-draft', 't', '--posted', 'op-1');
  assert.deepEqual([kind, id], ['posted', 'op-1']);
  for (const args of [['save-draft'], ['save-draft', 't'], ['save-draft', 't', 'x', 'y'], ['save-draft', 't', 'x', '--posted'],
    ['save-draft', 't', '--posted'], ['save-draft', 't', '--dropped'], ['save-draft', 't', '--posted', '../x'],
    ['save-draft', 't', '--posted', 'a', '--dropped', 'a'], ['read-saved', 't', '--history', '0'],
    ['save-draft', 't', '--posted', '--dropped'], ['save-draft', 't', 'x', '--head', 'abc'], ['save-decision', 't', 'x', '--head', head],
    ['save-draft', 't', '--unknown'], ['read-saved', 't', 'x'], ['save-draft', '../t', 'x']])
    assert.throws(() => parse(...args), /Expected \[--space SPACE\]/, args.join(' '));
  assert.throws(() => parse('save-draft', 't', '-'), /empty/i);
  assert.throws(() => parse('save-draft', 't', 'x'.repeat(20_001)), /20000/);
  assert.throws(() => parse('save-decision', 't', 'x'.repeat(1001)), /1000/);
  for (const command of ['save-draft', 'save-decision', 'read-saved']) assert.match(schema([command]).usage, new RegExp(command));
  assert.match(schema(['save-draft']).rules, /never permission to post/);
});

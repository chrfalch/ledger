import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from './server.js';

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'signed-planning-'));
  const file = join(directory, 'grants.json');
  const store = PlanningStore.memory();
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Space' });
  store.createAndPlace({ action: 'create', operation: 'task', id: 't', kind: 'task', title: 'Initial' }, 's', 'place');
  const canvas = store.canvases.sync('a'.repeat(32), 's');
  store.canvases.sync('a'.repeat(32), 's', { revision: 0, itemIds: ['t'] });
  const { server, url } = await startFixtureServer(store, directory, 0, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, file);
  t.after(() => { server.close(); });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const id = createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  const grant = { spaceId: 's', publicKey: publicKey.export({ type: 'spki', format: 'pem' }), expiresAt: Date.now() + 60000 };
  const allow = (patch = {}) => writeFileSync(file, JSON.stringify({ [id]: { ...grant, ...patch } }));
  const command = { action: 'apply-proposal', kind: 'child', operation: randomUUID(), taskId: 't',
    canvasNumber: canvas.number, canvasIdentity: canvas.identity,
    spaceId: 's', selectionRevision: 1, placementRevision: 1, itemRevision: 1, spaceRevision: 1,
    title: 'Child', expiresAt: Date.now() + 900000 };
  const signature = (value: unknown = command, origin = url) =>
    sign(null, Buffer.from(JSON.stringify(['ledger-planning-v1', origin, value])), privateKey).toString('base64');
  async function post(body: unknown = { command }, headers = {}, route = '/api/spaces/s/proposals') {
    const response = await fetch(url + route, { method: 'POST', headers: {
      'content-type': 'application/json', 'x-ledger-fixture': '1', origin: url, 'x-ledger-key': id,
      'x-ledger-signature': signature(), ...headers,
    }, body: JSON.stringify(body) });
    await response.text();
    return response.status;
  }
  return { command, file, allow, post, store, signature };
}

test('grant activation and revocation apply immediately even to retries', async t => {
  const { file, allow, post, store } = await fixture(t);
  assert.equal(await post(), 403);
  writeFileSync(file, '{');
  assert.equal(await post(), 403);
  allow({ expiresAt: Date.now() - 1 });
  assert.equal(await post(), 403);
  allow({ spaceId: 'other' });
  assert.equal(await post(), 403);
  allow({ publicKey: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }) });
  assert.equal(await post(), 403);
  assert.equal(store.view('s')?.entries.length, 1);
  allow();
  assert.equal(await post(), 200);
  assert.equal(await post(), 200);
  assert.equal(store.view('s')?.entries.length, 2);
  writeFileSync(file, '{}');
  assert.equal(await post(), 403);
});

test('signature binds exact edit, origin and space and permits only selected-task proposals', async t => {
  const { command, allow, post, store, signature } = await fixture(t);
  allow();
  const before = store.view('s');
  assert.equal(await post({ command: { ...command, title: 'Changed' } }), 403);
  assert.equal(await post({ command, extra: true }), 403);
  assert.equal(await post(undefined, { 'x-ledger-signature': signature(command, 'https://elsewhere') }), 403);
  assert.equal(await post(undefined, { 'x-ledger-key': '' }), 403);
  assert.equal(await post(undefined, { 'x-ledger-fixture': '0' }), 403);
  assert.equal(await post(undefined, { origin: 'https://elsewhere' }), 403);
  assert.equal(await post(undefined, {}, '/api/spaces/x/proposals'), 403);
  assert.equal(await post(command, {}, '/api/commands'), 403);
  const other = { ...command, action: 'launch' };
  assert.equal(await post({ command: other }, { 'x-ledger-signature': signature(other) }), 403);
  store.canvases.sync('a'.repeat(32), 's', { revision: 1, itemIds: [] });
  assert.equal(await post(), 409);
  assert.deepEqual(store.view('s'), before);
});

test('tree grants bind nested creation, descendant changes and exact retries to a selected task', async t => {
  const { command, allow, post, store, signature } = await fixture(t);
  const { kind, title, ...scope } = command;
  const submit = (value: unknown) => post({ command: value }, { 'x-ledger-signature': signature(value) });
  const create = { ...scope, action: 'create-tree', input: { children: [
    { id: 'a', title: 'First', ref: 'first', children: [{ id: 'sub', title: 'Nested' }] },
    { id: 'b', title: 'Second', dependsOn: ['first'] },
  ] } };
  allow();
  assert.equal(await submit(create), 403);
  allow({ tree: true });
  assert.equal(await submit(create), 200);
  assert.equal(await submit(create), 200);
  assert.equal(store.get('sub')?.parentId, 'a');
  assert.deepEqual(store.view('s')?.entries.find(e => e.item.id === 'b')?.dependencyIds, ['a']);
  assert.equal(await submit({ ...create, input: { rows: [{title: 'Different'}] } }), 409);
  assert.equal(await submit(command), 409);
  const change = { ...scope, action: 'update-tree', operation: randomUUID(), input: { operations: [
    { action: 'rename', id: 't', revision: 1, title: 'Renamed' },
    { action: 'set-description', id: 'sub', revision: 1,
      description: { context: '', goal: 'Check', acceptanceCriteria: '', links: [] } },
    { action: 'create-row', parentId: 'b', title: 'Check later' },
  ] } };
  assert.equal(await submit(change), 200);
  assert.equal(await submit(change), 200);
  assert.equal(store.get('t')?.title, 'Renamed');
  assert.equal(store.get('sub')?.description?.goal, 'Check');
  assert.equal(store.view('s')?.entries.find(e => e.item.id === 'b')?.rows?.length, 1);
  assert.equal(await submit({ ...change, operation: randomUUID() }), 409);
  allow({ tree: false });
  assert.equal(await submit(change), 403);
  allow({ tree: true });
  store.canvases.sync('a'.repeat(32), 's', { revision: 1, itemIds: [] });
  assert.equal(await submit(change), 409);
});

test('signed trees roll back when a later step escapes the subtree or cannot run', async t => {
  const { command, allow, post, store, signature } = await fixture(t);
  const { kind, title, ...scope } = command;
  const submit = (value: unknown) => post({ command: value }, { 'x-ledger-signature': signature(value) });
  store.createAndPlace({ action: 'create', operation: 'other', id: 'o', kind: 'task', title: 'Outside' }, 's', 'place-o');
  const before = store.view('s');
  allow({ tree: true });
  for (const step of [
    { action: 'rename', id: 'o', revision: 1, title: 'Bad' },
    { action: 'add-child', parentId: 'o', title: 'Bad' },
    { action: 'add-child', parentId: 't', title: 'Bad', children: [{ title: 'Bad', dependsOn: ['o'] }] },
    { action: 'reparent', id: 'o', revision: 1, parentId: 't' },
    { action: 'add-dependency', taskId: 't', dependsOn: 'o', revision: 0 },
    { action: 'remove-placement', itemId: 't', revision: 1 },
    { action: 'create-and-place', title: 'Root' },
    { action: 'create-row', parentId: 't', title: 'Bad', operation: 'unsafe' },
    { action: 'launch' },
  ]) {
    const input = { operations: [{ action: 'create-row', parentId: 't', title: 'Partial' }, step] };
    assert.equal(await submit({ ...scope, action: 'update-tree', input }), 400, step.action);
    assert.deepEqual(store.view('s'), before);
  }
  assert.equal(await submit({ ...scope, action: 'create-tree', input: { parentId: 'o', rows: [{ title: 'x' }] } }), 400);
  assert.equal(await submit({ ...scope, action: 'create-tree', input: { rows: [{ title: 'x' }] } }), 200);
});

test('direct planning requires an unambiguous full grant and fresh signed planning verbs', async t => {
  const { allow, post, signature, store } = await fixture(t);
  const check = { action: 'workspace', spaceId: 's', verb: 'check', expiresAt: Date.now() + 60000 };
  const send = (command: object) => post({ command }, { 'x-ledger-signature': signature(command) });
  allow({ tree: true });
  assert.equal(await send(check), 403);
  allow({ access: 'all-spaces' });
  assert.equal(await send(check), 403);
  allow({ access: 'all-spaces', spaceId: undefined });
  assert.equal(await send(check), 200);
  for (const patch of [{ verb: 'launch' }, { verb: 'select' }, { spaceId: 'other' }, { extra: true },
    { expiresAt: Date.now() - 1 }, { expiresAt: Date.now() + 180000 }])
    assert.equal(await send({ ...check, ...patch }), 403);
  const before = store.view('s');
  assert.equal(await send({ ...check, verb: 'apply', argument: '{"action":"launch"}' }), 400);
  assert.deepEqual(store.view('s'), before);
  allow({ access: 'all-spaces', spaceId: undefined, expiresAt: Date.now() - 1 });
  assert.equal(await send(check), 403);
});

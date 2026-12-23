import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runLocal } from '../client/workspace.js';
import { heif, png } from '../core/image-fixtures.js';
import type { ImageReceipt } from '../core/images.js';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from './server.js';

const { dispatch, imageArgs, schema } = await import(new URL('../everywhere/client.mjs', import.meta.url).href);
const path = '/api/spaces/s/items/t/images';

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'image-route-'));
  const database = join(dir, 'planning.sqlite');
  const store = PlanningStore.create(database);
  for (const spaceId of ['s', 'z']) store.apply({ action: 'create-space', operation: spaceId, spaceId, title: spaceId });
  store.createAndPlace({ action: 'create', operation: 'task', id: 't', kind: 'task', title: 'Task' }, 's', 'place');
  const grants = join(dir, 'grants.json');
  const { server, url } = await startFixtureServer(store, dir, 0, undefined, undefined, undefined, undefined, undefined, undefined,
    join(dir, 'pr-inbox.sqlite'), undefined, undefined, grants);
  t.after(() => { server.closeAllConnections(); server.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const key = createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  const allow = (patch = {}) => writeFileSync(grants, JSON.stringify({ [key]: { access: 'all-spaces',
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }), expiresAt: Date.now() + 60_000, ...patch } }));
  writeFileSync(join(dir, 'planning-key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const files = () => { try { return readdirSync(join(dir, 'images')); } catch { return []; } };
  async function send(body: Buffer, details: object = { operation: randomUUID() }, headers = {}, route = path) {
    const response = await fetch(url + route, { method: 'POST', body: new Uint8Array(body), headers: { origin: url, 'content-type': 'application/octet-stream',
      'x-ledger-fixture': '1', 'x-ledger-image': Buffer.from(JSON.stringify(details)).toString('base64url'), ...headers } });
    return { status: response.status, body: await response.json() as ImageReceipt & { error?: string } };
  }
  const remote = (...args: string[]) => dispatch(url, 's', args, dir, 'all-spaces-planning', {});
  const local = (...args: string[]) => (runLocal([database, 's', ...args], {}) as { data: any }).data;
  return { dir, store, url, key, privateKey, allow, files, send, remote, local };
}

test('uploads need the same origin and headers as other edits and are served locked down', async t => {
  const { url, send, files, store } = await fixture(t);
  const image = png(12, 6);
  assert.equal((await send(image, undefined, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await send(image, undefined, { 'x-ledger-fixture': '0' })).status, 403);
  assert.equal((await send(image, undefined, { 'content-type': 'image/png' })).status, 415);
  assert.equal((await send(image, undefined, { 'x-ledger-image': 'e' })).status, 400);
  assert.equal((await send(image, { operation: 'x', sha256: 'x' })).status, 400);
  assert.equal((await send(image, undefined, {}, '/api/spaces/z/items/t/images')).status, 404);
  assert.equal((await send(image, undefined, {}, '/api/spaces/s/items/../images')).status, 404);
  assert.match((await send(Buffer.from('<html>'))).body.error!, /Unsupported image/);
  assert.equal((await send(Buffer.alloc(0))).status, 400);
  assert.deepEqual(files(), []);

  const operation = randomUUID();
  const first = await send(image, { operation, caption: 'Größe ✓' });
  assert.equal(first.status, 200);
  assert.equal(first.body.caption, 'Größe ✓');
  assert.deepEqual((await send(image, { operation, caption: 'Größe ✓' })).body, first.body);
  assert.equal((await send(png(1, 1), { operation, caption: 'Größe ✓' })).status, 409);
  const read = (id: string, headers = {}, space = 's') => fetch(url + `/api/spaces/${space}/items/t/images/${id}`, { headers });
  const got = await read(first.body.id);
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), image);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(got.headers.get('cache-control'), 'private, no-cache');
  assert.equal(got.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.match(got.headers.get('content-security-policy')!, /default-src 'none'.*sandbox/);
  const etag = got.headers.get('etag')!;
  assert.equal((await read(first.body.id, { 'if-none-match': etag })).status, 304);
  assert.equal((await read(first.body.id, {}, 'z')).status, 404);
  assert.equal((await read('missing')).status, 404);

  // A name and a declared type change nothing. Script cannot run from an SVG.
  const svg = await send(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><script>alert(1)</script></svg>'));
  const picture = await read(svg.body.id);
  assert.equal(picture.headers.get('content-type'), 'image/svg+xml');
  assert.match(picture.headers.get('content-disposition')!, /^attachment/);
  assert.equal((await send(heif('heic'))).body.type, 'image/heic');

  const edit = (command: object) => fetch(url + path + '/' + first.body.id, { method: 'POST', body: JSON.stringify(command),
    headers: { origin: url, 'content-type': 'application/json', 'x-ledger-fixture': '1' } });
  assert.equal((await edit({ action: 'remove-image', operation: 'rm', revision: 9 })).status, 409);
  assert.equal((await edit({ action: 'remove-image', operation: 'rm', revision: 1 })).status, 200);
  // A cached copy is revalidated, so removal takes effect at once.
  assert.equal((await read(first.body.id, { 'if-none-match': etag })).status, 404);
  assert.equal((await edit({ action: 'restore-image', operation: 'undo', revision: 2 })).status, 200);
  const placement = store.getPlacement('s', 't')!;
  store.apply({ action: 'remove-placement', operation: 'gone', spaceId: 's', itemId: 't', revision: placement.revision });
  assert.equal((await read(first.body.id, { 'if-none-match': etag })).status, 404);
});

test('a large image streams and a broken upload leaves nothing', async t => {
  const { url, send, files } = await fixture(t);
  const large = Buffer.concat([png(4, 4), randomBytes(40 * 1024 * 1024)]);
  assert.equal((await send(large)).body.size, large.length);
  const before = files();
  await new Promise<void>(resolve => {
    const upload = request(url + path, { method: 'POST', headers: { origin: url, 'content-type': 'application/octet-stream', 'content-length': 5_000_000,
      'x-ledger-fixture': '1', 'x-ledger-image': Buffer.from('{"operation":"cut"}').toString('base64url') } });
    upload.on('error', () => resolve());
    upload.write(png(4, 4), () => setTimeout(() => upload.destroy(), 100));
    upload.on('close', () => resolve());
  });
  for (let i = 0; i < 50 && files().length !== before.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(files(), before);
});

test('an agent signature binds the method, path, task, bytes, size and time', async t => {
  const { url, key, privateKey, allow, send, files, store } = await fixture(t);
  const image = png(10, 10);
  const other = png(11, 10);
  const command = { action: 'add-image', spaceId: 's', taskId: 't', operation: randomUUID(),
    sha256: createHash('sha256').update(image).digest('hex'), size: image.length, expiresAt: Date.now() + 60_000 };
  const signed = (value: unknown, envelope: unknown[] = ['ledger-image-v1', url, 'POST', path, value]) => ({ 'x-ledger-key': key,
    'x-ledger-signature': sign(null, Buffer.from(JSON.stringify(envelope)), privateKey).toString('base64') });
  assert.equal((await send(image, command, signed(command))).status, 403);
  for (const grant of [{ access: 'machine-report' }, { access: undefined, spaceId: 's', tree: true }, { expiresAt: Date.now() - 1 }]) {
    allow(grant);
    assert.equal((await send(image, command, signed(command))).status, 403);
  }
  allow();
  for (const patch of [{ expiresAt: Date.now() - 1 }, { expiresAt: Date.now() + 600_000 }, { taskId: 'u' }, { spaceId: 'z' }, { extra: 1 }, { size: 0 }]) {
    const changed = { ...command, ...patch };
    assert.equal((await send(image, changed, signed(changed))).status, 403);
  }
  assert.equal((await send(image, { ...command, caption: 'Added' }, signed(command))).status, 403);
  for (const envelope of [['ledger-planning-v1', url, command], ['ledger-image-v1', 'https://other', 'POST', path, command],
    ['ledger-image-v1', url, 'PUT', path, command], ['ledger-image-v1', url, 'POST', path + 'x', command]])
    assert.equal((await send(image, command, signed(command, envelope))).status, 403);
  // An incomplete signature never falls back to the canvas login.
  assert.equal((await send(image, { operation: 'x' }, { 'x-ledger-key': key })).status, 403);
  assert.equal((await send(other, command, signed(command))).status, 400);
  assert.equal((await send(Buffer.concat([image, image]), command, signed(command))).status, 400);
  assert.deepEqual(files(), []);
  assert.equal((await send(image, command, signed(command))).status, 200);
  assert.equal((await send(image, command, signed(command))).status, 200);
  assert.equal(store.readImages('s', 't').images.length, 1);
  allow({ expiresAt: Date.now() - 1 });
  assert.equal((await send(image, command, signed(command))).status, 403);
});

test('both agent clients add, read, caption, remove and restore images', async t => {
  const { dir, allow, remote, local, url } = await fixture(t);
  const one = join(dir, 'one.png');
  const two = join(dir, 'two.txt');
  writeFileSync(one, png(20, 10));
  writeFileSync(two, png(10, 20));
  await assert.rejects(remote('add-image', 't', one), /no planning grant/);
  allow();
  for (const [name, run] of [['remote', remote], ['local', async (...args: string[]) => local(...args)]] as const) {
    const { added } = await run('add-image', 't', one, two, '--caption', 'From ' + name);
    assert.deepEqual(added.map((i: ImageReceipt) => [i.width, i.height, i.caption]), [[20, 10, 'From ' + name], [10, 20, 'From ' + name]]);
    const out = join(dir, name + '-out.png');
    const id = added[1].id;
    assert.equal((await run('get-image', 't', id, '--out', out)).image.id, id);
    assert.deepEqual(readFileSync(out), png(10, 20));
    assert.equal(statSync(out).mode & 0o077, 0);
    await assert.rejects(run('get-image', 't', id, '--out', out), /File exists/);
    assert.deepEqual(readFileSync(out), png(10, 20));
    assert.equal((await run('caption-image', 't', id, 'Changed')).caption, 'Changed');
    assert.equal((await run('caption-image', 't', id, '')).caption, null);
    assert.equal((await run('remove-image', 't', id)).removed, true);
    await assert.rejects(run('get-image', 't', id, '--out', out + '2'), /restore-image/);
    assert.deepEqual((await run('images', 't')).removed.map((i: ImageReceipt) => i.id), [id]);
    assert.equal((await run('restore-image', 't', id)).removed, false);
    await assert.rejects(run('add-image', 't', one, join(dir, 'grants.json')), /grants\.json: .*Unsupported image.* Added 1 of 2/);
    await assert.rejects(run('images', 'missing'), /Unknown task/);
  }
  const shown = (await remote('show', 't')).images;
  assert.deepEqual([shown[0].caption, shown[0].type, shown[0].width], ['From remote', 'image/png', 20]);
  assert.equal(shown.length, 6);
  assert.equal(local('tree', 't').root.images.length, 6);
  assert.equal((await remote('plan-tree', 't')).root.images.length, 6);
  assert.equal(local('reconcile', 't').images.length, 6);
  // Reading needs no planning grant. Editing does.
  assert.equal((await dispatch(url, 's', ['images', 't'], dir, 'read-only', {})).images.length, 6);
  await assert.rejects(dispatch(url, 's', ['add-image', 't', one], dir, 'read-only', {}), /all-spaces planning/);
  assert.throws(() => imageArgs(['get-image', 't', 'i']), /--out FILE/);
  assert.throws(() => imageArgs(['add-image', 't']), /FILE/);
  assert.deepEqual(imageArgs(['add-image', 't', '--caption', '--odd', 'f']), { action: 'add-image', taskId: 't', files: ['f'], caption: '--odd' });
  assert.match(schema(['add-image']).types, /HEIC/);
});

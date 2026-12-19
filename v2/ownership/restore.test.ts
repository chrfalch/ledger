import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { apply, initialise, inspect, publicKey, request, type Policy } from './signed.js';
import { captureOwnership, restoreOwnership } from './restore.js';

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'd6-owner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'source.db');
  const key = () => generateKeyPairSync('ed25519').privateKey;
  const hub = key();
  const keys = { operator: key(), parent: key(), next: key(), worker: key() };
  const members = Object.fromEntries(Object.entries(keys).map(([actor, k]) => [actor, publicKey(k)]));
  const repo = 'org/release';
  const address = initialise(file, { root: 'release', repositories: [repo], owner: 'parent', members }, hub);
  const policy: Policy = { active: () => true, reserved: () => true,
    conversationalSuccessor: () => true, confirm: () => true };
  const submit = (db: string, packet: ReturnType<typeof request>) =>
    inspect(packet, apply(db, hub, packet, policy), address);
  const edit = (actor: keyof typeof keys, revision: number, generation: number, action: string, ...args: string[]) =>
    request(address, actor, keys[actor], { revision, generation, action, args });
  submit(file, edit('operator', 1, 1, 'mandate', '1', 'a', repo, 'b', repo));
  return { dir, file, address, repo, submit, edit };
}

test('restored signed tree fences former owner and retains uncertain work, quota and replay receipts', async t => {
  const { dir, file, address, repo, submit, edit } = setup(t);
  submit(file, edit('parent', 2, 1, 'intent', 'a', repo, 'worker', 'a'.repeat(64)));
  const stale = await captureOwnership(file, address);
  const transfer = edit('next', 3, 1, 'transfer', 'parent', 'next', 'confirmed-in-conversation');
  const before = submit(file, transfer).view;
  const { image, head } = await captureOwnership(file, address);
  const pin = structuredClone(head);
  rmSync(file);
  assert.throws(() => restoreOwnership(dir, stale.image, pin), /divergent/);
  const recovered = restoreOwnership(dir, image, pin);
  assert.deepEqual(recovered.view, before);
  assert.deepEqual(recovered.view.mandate?.used, ['a']);
  assert.equal(recovered.view.handoffs[0].resolution, undefined);
  assert.equal(submit(recovered.file, transfer).replay, true);
  assert.throws(() => submit(recovered.file, edit('parent', 4, 2, 'checkpoint', 'old')), /Fenced/);
  assert.throws(() => submit(recovered.file, edit('next', 4, 2, 'intent', 'a', repo, 'worker', 'b'.repeat(64))), /held/);
  assert.throws(() => submit(recovered.file, edit('next', 4, 2, 'intent', 'b', repo, 'worker', 'c'.repeat(64))), /limit/);
  assert.equal(submit(recovered.file, edit('next', 4, 2, 'checkpoint', 'verified')).view.generation, 3);
});

test('equal revision forks and mismatched independent pins fail without leaving a candidate', async t => {
  const { dir, file, address, submit, edit } = setup(t);
  const base = await captureOwnership(file, address);
  const fork = restoreOwnership(dir, base.image, base.head);
  submit(file, edit('parent', 2, 1, 'checkpoint', 'current'));
  submit(fork.file, edit('parent', 2, 1, 'checkpoint', 'alternate'));
  const { image, head } = await captureOwnership(file, address);
  const other = await captureOwnership(fork.file, address);
  assert.deepEqual({ ...other.head, digest: head.digest }, head);
  const files = readdirSync(dir);
  assert.throws(() => restoreOwnership(dir, other.image, head), /divergent/);
  for (const change of [{ incarnation: 'other' }, { hub: 'other' }, { root: 'other' },
    { revision: 4 }, { generation: 3 }, { owner: 'other' }]) {
    assert.throws(() => restoreOwnership(dir, image, { ...head, ...change }), /Wrong ownership/);
  }
  assert.deepEqual(readdirSync(dir), files);
});

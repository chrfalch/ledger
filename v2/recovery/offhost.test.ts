import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildSync } from 'esbuild';
import { assessmentBytes, reconcileOffline } from './offline.js';
import { confirm, prepare, restore } from './checkpoint.js';

const remote = process.env.LEDGER_D6_M5_2 === '1';
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');

test(`D.6 encrypted checkpoint on ${remote ? 'M5-2' : 'local worker'} survives lost receipt and hub loss`, t => {
  const root = mkdtempSync(join(tmpdir(), 'ledger-d6-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hub = join(root, 'hub');
  const bundle = join(root, 'recovery.mjs');
  buildSync({ entryPoints: [join(import.meta.dirname, 'main.ts')], outfile: bundle,
    platform: 'node', format: 'esm', bundle: true });
  function ssh(command: string, input?: Buffer) {
    return execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ConnectTimeout=5', 'mini2', command], { input, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
  }
  // Commands use fixed filenames, a validated scratch path and a local SHA-256 only.
  let dir = root;
  if (remote) {
    assert.equal(ssh('hostname').toString().trim(), 'mac-mini-m5-pro-2');
    dir = ssh('umask 077; mktemp -d /tmp/ledger-d6.XXXXXXXX').toString().trim();
    assert.match(dir, /^\/tmp\/ledger-d6\.[a-zA-Z0-9]{8}$/);
    t.after(() => { ssh(`rm -rf ${dir} && test ! -e ${dir}`); });
    for (const [name, file] of [['node', process.execPath], ['recovery.mjs', bundle]]) {
      const data = readFileSync(file);
      const checksum = ssh(`umask 077; cd ${dir} && cat > ${name} && shasum -a 256 ${name}`, data);
      assert.equal(checksum.toString().split(' ')[0], digest(data));
    }
    ssh(`chmod 700 ${dir}/node`);
  }
  const run = (...args: string[]) => remote
    ? ssh(`umask 077; cd ${dir} && /usr/bin/env -i ./node recovery.mjs ${args.join(' ')}`)
    : execFileSync(process.execPath, [bundle, ...args], { cwd: root, env: {}, timeout: 15000 });
  const retrieve = (name: 'enrollment' | 'checkpoint') => remote
    ? ssh(`cat ${dir}/worker/${name}`) : readFileSync(join(dir, 'worker', name));
  run('worker', 'worker');
  const enrollment = join(root, 'enrollment');
  writeFileSync(enrollment, retrieve('enrollment'), { mode: 0o600 });
  const staged = prepare(hub, enrollment);
  assert.equal(staged.status, 'unconfirmed');
  const packet = readFileSync(join(hub, 'packet'));
  assert.equal(digest(packet), staged.digest);
  if (remote) ssh(`umask 077; cd ${dir} && cat > incoming`, packet);
  else writeFileSync(join(root, 'incoming'), packet, { mode: 0o600 });
  const store = () => run('store', 'worker', 'incoming', staged.digest).toString().trim();
  store(); // Discard the first response and exit the worker process.
  assert.throws(() => confirm(hub, ''), /Invalid proof/);
  assert.equal(existsSync(join(hub, 'recorded')), false);
  const proof = store();
  assert.equal(store(), proof);
  const expected = confirm(hub, proof);
  assert.deepEqual(confirm(hub, proof), expected);
  const escrow = join(root, 'escrow');
  renameSync(join(hub, 'escrow'), escrow);
  rmSync(hub, { recursive: true });
  const checkpoint = join(root, 'retrieved');
  writeFileSync(checkpoint, retrieve('checkpoint'), { mode: 0o600 });
  assert.equal(digest(readFileSync(checkpoint)), staged.digest);
  const replacement = join(root, 'replacement');
  assert.throws(() => restore(replacement, escrow, checkpoint, ''), /Invalid proof/);
  assert.equal(existsSync(replacement), false);
  const saved = restore(replacement, escrow, checkpoint, proof);
  assert.deepEqual(saved, expected);
  // The vault's receipt cannot authorize a launch or free the reservation.
  const owner = generateKeyPairSync('ed25519');
  assert.equal(reconcileOffline(replacement, saved, owner.publicKey).state, 'queued');
  const assessment = { outcome: 'unused', review: 'fixture-no-dispatch' } as const;
  const report = { ...assessment, proof: sign(null, assessmentBytes(saved, assessment), owner.privateKey) };
  const released = reconcileOffline(replacement, saved, owner.publicKey, report);
  assert.equal(released.state, 'unused');
  assert.deepEqual(reconcileOffline(replacement, saved, owner.publicKey, report), released);
});

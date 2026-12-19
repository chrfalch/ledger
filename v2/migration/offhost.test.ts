// Opt-in SSH transport for a synthetic planning hub. No live store paths.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PlanningStore } from '../core/planning.js';

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
type Vault = { save(name: string, data: Buffer): string; fetch(name: string): Buffer };

function rehearse(vault: Vault) {
  const root = mkdtempSync(join(tmpdir(), 'planning-hub-'));
  const key = randomBytes(32);
  const run = randomUUID();
  function save(name: string, data: Buffer) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from(run + '/' + name));
    const packet = Buffer.concat([nonce, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
    const expected = digest(packet);
    assert.equal(vault.save(name, packet), expected, 'Missing remote checksum');
    return expected;
  }
  function fetch(name: string, expected: string) {
    const packet = vault.fetch(name);
    assert.equal(digest(packet), expected, 'Unexpected packet');
    const decipher = createDecipheriv('aes-256-gcm', key, packet.subarray(0, 12));
    decipher.setAAD(Buffer.from(run + '/' + name));
    decipher.setAuthTag(packet.subarray(-16));
    return Buffer.concat([decipher.update(packet.subarray(12, -16)), decipher.final()]);
  }
  try {
    const file = join(root, 'original');
    const first = PlanningStore.create(file);
    const spaceId = 'trial';
    try {
      first.apply({ action: 'create-space', operation: 'init', spaceId, title: 'Trial' });
      first.createAndPlace({ action: 'create', kind: 'task', operation: 'one', id: 'first', title: 'Plan' }, spaceId, 'pin-one');
    } finally { first.close(); }
    const snapshot = save('snapshot', readFileSync(file));
    const command = { action: 'create', kind: 'task', operation: 'two', id: 'second', title: 'Implement' } as const;
    const live = PlanningStore.open(file);
    let expected, journal;
    try {
      live.createAndPlace(command, spaceId, 'pin-two');
      journal = save('journal', Buffer.from(JSON.stringify({ snapshot, command })));
      expected = live.view(spaceId);
    } finally { live.close(); }
    rmSync(file);
    const replacement = join(root, 'replacement');
    const entry = JSON.parse(fetch('journal', journal).toString());
    assert.equal(entry.snapshot, snapshot);
    writeFileSync(replacement, fetch('snapshot', snapshot), { mode: 0o600, flag: 'wx' });
    const restored = PlanningStore.open(replacement);
    try {
      assert.equal(restored.view(spaceId)?.entries.length, 1);
      for (let i = 0; i < 2; i++) restored.createAndPlace(entry.command, spaceId, 'pin-two');
      assert.equal(restored.view(spaceId)?.entries.length, 2);
      assert.deepEqual(restored.view(spaceId), expected);
    } finally { restored.close(); }
  } finally {
    key.fill(0);
    rmSync(root, { recursive: true, force: true });
  }
}

test('restore encrypted planning snapshot and replay one acknowledged change', () => {
  const packets = new Map<string, Buffer>();
  const vault: Vault = {
    save(name, data) { packets.set(name, data); return digest(data); },
    fetch(name) { return packets.get(name)!; },
  };
  rehearse(vault);
  assert.throws(() => rehearse({ ...vault, save: () => '' }), /Missing remote checksum/);
  assert.throws(() => rehearse({ ...vault, fetch: () => packets.get('snapshot')! }), /Unexpected packet/);
});

test('recover a lost disposable hub from M5-2', { skip: process.env.LEDGER_TRIAL_MINI2 !== '1' }, () => {
  const ssh = (command: string, input?: Buffer) => execFileSync('ssh', [
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', 'mini2', command,
  ], { input, timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  const dir = ssh('mktemp -d /tmp/ledger-recovery.XXXXXXXX').toString().trim();
  assert.match(dir, /^\/tmp\/ledger-recovery\.[a-zA-Z0-9]{8}$/);
  try {
    rehearse({
      save(name, data) {
        return ssh(`umask 077; cd ${dir} && cat >${name} && shasum -a 256 ${name}`, data).toString().split(' ')[0];
      },
      fetch: name => ssh(`cat ${dir}/${name}`),
    });
  } finally {
    ssh(`rm -f ${dir}/snapshot ${dir}/journal && rmdir ${dir}`);
  }
});

import assert from 'node:assert/strict';
import { execFileSync, execFile } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { buildSync } from 'esbuild';
import { apply, initialise, inspect, publicKey, request, type Policy } from './signed.js';
import { expected, provesStop, sha, type Assignment, type Proof } from './probe.js';

const remote = process.env.LEDGER_D3_M5_2 === '1';
const ssh = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5', 'mini2'];
function shell(cmd: string, input?: Buffer) {
  return execFileSync('ssh', [...ssh, cmd], { input, timeout: 60000, encoding: 'utf8' }).trim();
}

test('D.3 fixed worker: lose first reply, reopen, reject duplicate and recover independently', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'd3-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'authority.sqlite');
  const bundle = join(root, 'observer.mjs');
  buildSync({ entryPoints: [join(import.meta.dirname, 'probe-host.ts')], outfile: bundle,
    bundle: true, platform: 'node', format: 'esm' });
  let cwd = root;
  if (remote) {
    assert.equal(shell('hostname'), 'mac-mini-m5-pro-2');
    cwd = shell('umask 077; cd "$(mktemp -d /tmp/d3.XXXXXXXX)" && pwd -P');
    assert.match(cwd, /^\/private\/tmp\/d3\.[A-Za-z0-9]{8}$/);
    const scratch = cwd;
    t.after(() => { shell('rm -rf ' + scratch + ' && test ! -e ' + scratch); });
    for (const [name, path] of [['node', process.execPath], ['observer.mjs', bundle]]) {
      const data = readFileSync(path);
      const hash = shell(`umask 077; cd ${cwd} && cat > ${name} && shasum -a 256 ${name}`, data);
      assert.equal(hash.split(' ')[0], sha(data));
    }
    shell('chmod 700 ' + cwd + '/node');
  }
  const command = (verb: string): [string, string[]] => remote ?
    ['ssh', [...ssh, `cd ${cwd} && /usr/bin/env -i ./node observer.mjs ${verb}`]] :
    [process.execPath, [bundle, verb]];
  function run(verb: string, a?: Assignment) {
    return JSON.parse(execFileSync(...command(verb), { cwd: root, input: JSON.stringify(a), encoding: 'utf8', timeout: 15000 }));
  }
  const target = run('init');
  assert.equal(target.host, remote ? 'mac-mini-m5-pro-2' : hostname());
  assert.equal(target.cwd, cwd);
  assert.equal(target.node, remote ? cwd + '/node' : process.execPath);
  assert.equal(target.version, process.version);
  const observer = createPublicKey({ key: Buffer.from(target.observer, 'base64'), format: 'der', type: 'spki' });
  const key = () => generateKeyPairSync('ed25519').privateKey;
  const keys = { parent: key(), helper: key(), alternate: key(), worker: key(), operator: key() };
  const hub = key();
  const members = Object.fromEntries(Object.entries(keys).map(([id, k]) => [id, publicKey(k)]));
  const address = initialise(file, { root: 'mobile', owner: 'parent', members, repositories: ['expo/expo'] }, hub);
  const a: Assignment = { ...target, incarnation: address.incarnation, operation: 'op-' + randomUUID(),
    actor: 'parent', generation: 1, repo: 'expo/expo', task: 'fixed-probe', worker: 'worker' };
  const args = [a.task, a.repo, a.worker, sha(expected(a))];
  let proof: Proof | undefined;
  const policy: Policy = {
    active: () => true, conversationalSuccessor: () => true,
    reserved: (_, e) => e.operation === a.operation && e.actor === a.actor && e.generation === a.generation &&
      JSON.stringify(e.args) === JSON.stringify(args),
    stopped: (scope, held, ref) => provesStop(scope, held, ref, a, observer, proof),
  };
  const send = (actor: keyof typeof keys, revision: number, generation: number, action: string,
    values: string[], operation: string = randomUUID()) => {
    const packet = request(address, actor, keys[actor], { revision, generation, action, args: values }, Date.now(), operation);
    return inspect(packet, apply(file, hub, packet, policy), address);
  };
  // Each incoming parent starts without memory of any prior response.
  // Only this test harness owns the hub key. Parent processes receive their
  // own session key through stdin and never open the hub database.
  buildSync({ entryPoints: [join(import.meta.dirname, 'signed.ts')], outfile: join(root, 'signed.mjs'),
    bundle: true, platform: 'node', format: 'esm' });
  function parentPacket(actor: keyof typeof keys, edit: object | null, operation?: string) {
    const code = `
      import { createPrivateKey } from 'node:crypto';
      import { readFileSync } from 'node:fs';
      import { request } from './signed.mjs';
      const { address, actor, pem, edit, operation } = JSON.parse(readFileSync(0, 'utf8'));
      console.log(JSON.stringify(request(address, actor, createPrivateKey(pem), edit, Date.now(), operation)));
    `;
    const pem = keys[actor].export({ format: 'pem', type: 'pkcs8' });
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd: root, env: {}, encoding: 'utf8', input: JSON.stringify({ address, actor, pem, edit, operation }),
    }));
  }
  const original = parentPacket('parent', { revision: 1, generation: 1, action: 'intent', args }, a.operation);
  assert.equal(inspect(original, apply(file, hub, original, policy), address).replay, false);
  assert.equal(run('read', a), null);
  const attempt = () => new Promise<boolean>((resolve, reject) => {
    const child = execFile(...command('attempt'), { cwd: root, timeout: 15000 }, (err, stdout) => {
      if (err) return reject(err);
      try { resolve(JSON.parse(stdout).inserted); } catch (err) { reject(err); }
    });
    child.stdin!.end(JSON.stringify(a));
  });
  // Deliberately withhold both responses from the parents. Only the test
  // harness counts insertions. Reopen the parent and recover by read alone.
  assert.deepEqual((await Promise.all([attempt(), attempt()])).sort(), [false, true]);
  const restarted = parentPacket('parent', null);
  const snapshot = inspect(restarted, apply(file, hub, restarted, policy), address).view;
  assert.equal(snapshot.handoffs[0].intent.operation, a.operation);
  assert.equal(snapshot.handoffs[0].resolution, undefined);
  const contenders = ['helper', 'alternate'] as const;
  const packets = contenders.map(actor => parentPacket(actor, {
    revision: snapshot.revision, generation: 1, action: 'transfer',
    args: ['parent', actor, 'confirmed-in-conversation'],
  }));
  // Race two real SQLite writers with simulated operator confirmations.
  const receive = `
    import { createPrivateKey } from 'node:crypto';
    import { readFileSync } from 'node:fs';
    import { apply } from './signed.mjs';
    const { file, pem, packet } = JSON.parse(readFileSync(process.argv[1], 'utf8'));
    try {
      console.log(JSON.stringify(apply(file, createPrivateKey(pem), packet,
        { active: () => true, conversationalSuccessor: () => true })));
    } catch (err) { if (err.message !== 'Stale snapshot') throw err; console.log('null'); }
  `;
  const replies = await Promise.all(packets.map(async (packet, index) => {
    const path = join(root, 'input-' + index);
    writeFileSync(path, JSON.stringify({ file, packet, pem: hub.export({ format: 'pem', type: 'pkcs8' }) }),
      { flag: 'wx', mode: 0o600 });
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', receive, path],
      { cwd: root, env: {} });
    return JSON.parse(stdout);
  }));
  assert.equal(replies.filter(Boolean).length, 1);
  const winner = replies.findIndex(Boolean);
  const owner = contenders[winner];
  const takeover = inspect(packets[winner], replies[winner], address);
  assert.equal(takeover.view.owner, owner);
  assert.throws(() => send('parent', 3, 2, 'intent', args), /Fenced/);
  assert.throws(() => send(owner, 3, 2, 'intent', [...args.slice(0, 3), 'a'.repeat(64)]), /held/);
  const held = takeover.view.handoffs[0];
  const reconcile = (ref: string) => send(owner, 3, 2, 'reconcile', ['2', ref]);
  assert.throws(() => reconcile('no-evidence'), /Independent/);
  assert.equal(run('read', { ...a, operation: 'op-unrelated' }), null);
  const recovered: Proof = run('read', a);
  assert.ok(recovered);
  const ref = sha(recovered.signature);
  for (const field of ['operation', 'host', 'worker', 'repo', 'node', 'cwd', 'version', 'observer']) {
    assert.equal(provesStop(address, held, ref, { ...a, [field]: 'wrong' }, observer, recovered), false);
  }
  proof = { ...recovered, signature: Buffer.alloc(64).toString('base64') };
  assert.throws(() => reconcile(sha(proof!.signature)), /Independent/);
  proof = recovered;
  assert.throws(() => reconcile('wrong-ref'), /Independent/);
  assert.equal(reconcile(ref).view.handoffs[0].resolution?.args[1], ref);
  t.diagnostic(`${hostname()} -> ${a.host} ${a.version}: one committed attempt, verified stop`);
});

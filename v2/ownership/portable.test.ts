import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildSync } from 'esbuild';

test('independent shell clients exchange signed changes without a harness or shared database access', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'owner-client-'));
  t.after(() => rmSync(cwd, { recursive: true }));
  const outfile = process.env.LEDGER_OWNER_BUNDLE ?? join(cwd, 'owner.mjs');
  if (!process.env.LEDGER_OWNER_BUNDLE) buildSync({ entryPoints: [join(import.meta.dirname, 'portable.ts')], outfile, bundle: true, platform: 'node', format: 'esm' });
  const write = (file: string, value: unknown) => writeFileSync(join(cwd, file), JSON.stringify(value));
  function run(...args: string[]) {
    const result = spawnSync(process.execPath, [outfile, ...args], { cwd, env: {}, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const hub = ['receive', 'tree.db', 'hub.pem', 'roster.json', 'request.json'];
  const members = Object.fromEntries(['parent', 'helper', 'operator'].map(a => [a, run('key', a + '.pem').publicKey]));
  run('key', 'hub.pem');
  const setup = { root: 'release', owner: 'parent', repositories: ['expo/expo', 'facebook/react-native'], members };
  write('roster.json', setup);
  write('address.json', run('init', 'tree.db', 'hub.pem', 'roster.json'));
  function exchange(actor: string, revision?: number, action?: string, ...args: string[]) {
    if (revision) write('edit.json', { revision, generation: 1, action, args });
    write('request.json', run('request', 'address.json', actor, actor + '.pem', ...(revision ? ['edit.json'] : [])));
    write('receipt.json', run(...hub));
    return run('inspect', 'address.json', 'request.json', 'receipt.json').view;
  }
  assert.equal(exchange('helper').revision, 1);
  exchange('helper', 1, 'relay', '*', 'Coordinate the release');
  run(...hub); // Simulate a lost reply and a restarted receiver.
  const received = exchange('parent');
  assert.deepEqual(received.repositories, setup.repositories);
  assert.equal(received.instructions.length, 1);
  assert.deepEqual(received.instructions[0].relay.args, ['*', 'Coordinate the release']);
  exchange('parent', 2, 'ack', '2');
  exchange('parent', 3, 'ask', '2', 'Which release?');
  assert.deepEqual(exchange('helper').unanswered, [4]);
  write('roster.json', { ...setup, members: { parent: members.parent } });
  assert.throws(() => run(...hub), /refused/);
});

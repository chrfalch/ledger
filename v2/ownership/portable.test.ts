import { createPrivateKey } from 'node:crypto';
import { apply, request } from './signed.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  const address = run('init', 'tree.db', 'hub.pem', 'roster.json');
  write('address.json', address);
  function exchange(actor: string, revision?: number, action?: string, ...args: string[]) {
    if (revision) write('edit.json', { revision, generation: 1, action, args });
    write('request.json', run('request', 'address.json', actor, actor + '.pem', ...(revision ? ['edit.json'] : [])));
    write('receipt.json', run(...hub));
    return run('inspect', 'address.json', 'request.json', 'receipt.json').view;
  }
  // Seed a separate disposable, reserved handoff through the library.
  // The CLI never grants itself a reservation.
  const other = run('init', 'held.db', 'hub.pem', 'roster.json');
  const key = (name: string) => createPrivateKey(readFileSync(join(cwd, name + '.pem')));
  const digest = 'a'.repeat(64);
  const start = request(other, 'parent', key('parent'), { revision: 1, generation: 1,
    action: 'intent', args: ['task', 'expo/expo', 'helper', digest] }, Date.now(), 'op-trial');
  apply(join(cwd, 'held.db'), key('hub'), start, { active: () => true, reserved: () => true });
  write('other.json', other);
  write('edit.json', { revision: 2, generation: 1, action: 'supervise',
    args: ['2', 'op-trial', 'helper', digest, 'finished', 'checked-result'] });
  write('request.json', run('request', 'other.json', 'parent', 'parent.pem', 'edit.json'));
  write('receipt.json', run('receive', 'held.db', 'hub.pem', 'roster.json', 'request.json'));
  const settled = run('inspect', 'other.json', 'request.json', 'receipt.json');
  assert.equal(settled.view.handoffs[0].resolution.action, 'supervise');
  assert.equal(exchange('helper').revision, 1);
  const summary = run('check-in', 'address.json', 'request.json', 'receipt.json');
  assert.equal(summary.paused, false);
  assert.deepEqual(summary.held, []);
  assert.equal(summary.budget, null);
  exchange('helper', 1, 'relay', '*', 'Coordinate the release');
  assert.throws(() => run('check-in', 'address.json', 'request.json', 'receipt.json'), /refused/);
  run(...hub); // Simulate a lost reply and a restarted receiver.
  const received = exchange('parent');
  assert.deepEqual(received.repositories, setup.repositories);
  assert.equal(received.instructions.length, 1);
  assert.deepEqual(received.instructions[0].relay.args, ['*', 'Coordinate the release']);
  exchange('parent', 2, 'ack', '2');
  exchange('parent', 3, 'ask', '2', 'Which release?');
  assert.deepEqual(exchange('helper').unanswered, [4]);
  const packet = ['address.json', 'request.json', 'receipt.json'];
  const proposal = run('preview-transfer', ...packet);
  assert.equal(proposal.from, 'parent');
  assert.equal(proposal.to, 'helper');
  assert.equal(exchange('helper').owner, 'parent'); // cancellation leaves no trace
  const fresh = run('preview-transfer', ...packet);
  assert.throws(() => run('confirm-transfer', ...packet, 'helper.pem', proposal.digest), /refused/);
  const confirmed = run('confirm-transfer', ...packet, 'helper.pem', fresh.digest);
  write('request.json', confirmed);
  assert.throws(() => run(...hub), /refused/); // ordinary enrolment alone is insufficient
  write('roster.json', { ...setup, conversationalSuccessors: ['helper'] });
  run(...hub);
  write('receipt.json', run(...hub));
  const result = run('inspect', ...packet);
  assert.equal(result.replay, true);
  assert.equal(result.view.owner, 'helper');
  assert.equal(result.view.generation, 2);
  assert.deepEqual(result.view.unanswered, [4]);
  assert.equal(result.view.pending[0].needsAck, true);
  assert.throws(() => exchange('parent', 5, 'relay', '*', 'old writer'), /refused/);
  exchange('helper');
  write('roster.json', { ...setup, members: { parent: members.parent } });
  assert.throws(() => run(...hub), /refused/);
});

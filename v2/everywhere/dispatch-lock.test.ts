import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDispatcher, lockLimit } from './dispatcher.mjs';
import { dispatchStatus } from './machine.mjs';

// A Ledger directory whose lock sockets cannot be made refuses to start, so no
// claim is taken and then left without a record. @ref LLP 0023#unknown-attempts
test('a dispatcher refuses to start when its lock path would be too long', t => {
  const base = mkdtempSync(join(tmpdir(), 'dl-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'x'.repeat(lockLimit));
  assert.throws(() => createDispatcher({ root, origin: 'http://127.0.0.1:9', signer: async () => ({ keyId: 'k', signature: () => '' }) }), /too long for dispatch locks/);
  const short = join(base, 'r');
  assert.doesNotThrow(() => createDispatcher({ root: short, origin: 'http://127.0.0.1:9', signer: async () => ({ keyId: 'k', signature: () => '' }) }));
});

test('machine status shows a claim that failed before its record', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dl-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'dispatch-state.json'), JSON.stringify({ installation: 'mac-000000000001', claimError: 'EACCES', claimErrorAt: 1_000 }));
  writeFileSync(join(root, 'dispatch.json'), JSON.stringify({ installation: 'mac-000000000001', repositories: {} }));
  const status = await dispatchStatus(root, root);
  assert.equal(status?.claimError, 'EACCES');
  assert.equal(status?.lastClaimError, new Date(1_000).toISOString());
});

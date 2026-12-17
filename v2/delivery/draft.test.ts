import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DraftTrial, type DraftRequest, type DraftAuthority } from './draft.js';

const request: DraftRequest = {
  operation: 'one', principal: 'operator', account: 'bot', repo: 'test', run: 'r1', owner: 'worker-1',
  task: 'feature', branch: 'trial/feature', destination: 'main', base: 'a'.repeat(40), head: 'b'.repeat(40),
  manifest: 'c'.repeat(64), title: 'Together', body: 'Two children', action: 'draft',
};
const policy: DraftAuthority = {
  principal: 'operator', account: 'bot', repo: 'test', run: 'r1', owner: 'worker-1',
  namespace: 'trial', tasks: ['feature'], destinations: ['main'], expires: Date.now() + 60000,
  revoked: false, allowDraft: true,
};

test('lost reply recovers the original draft after restart without another publish', t => {
  const dir = mkdtempSync(join(tmpdir(), 'draft-'));
  const open = () => [new DatabaseSync(join(dir, 'hub')), new DatabaseSync(join(dir, 'forge'))] as const;
  let db = open();
  t.after(() => { db.forEach(d => d.close()); rmSync(dir, { recursive: true }); });
  const trial = new DraftTrial(...db, () => policy, () => true);
  trial.grant(request);
  assert.throws(() => trial.publish(request, 'after-create'), /Lost/);
  db.forEach(d => d.close());
  db = open();
  const resumed = new DraftTrial(...db, () => policy, () => true);
  assert.equal(resumed.reconcile(request), 1);
  assert.equal(resumed.reconcile(request), 1);
  assert.throws(() => resumed.publish(request), /consumed/);
  assert.throws(() => resumed.reconcile({ ...request, body: 'changed' }), /Unknown/);
  assert.equal(db[1].prepare('SELECT count(*) AS n FROM drafts').get()!.n, 1);
});

test('recheck current approval, destination, evidence and immutable grant before dispatch', t => {
  const hub = new DatabaseSync(':memory:'), forge = new DatabaseSync(':memory:');
  t.after(() => { hub.close(); forge.close(); });
  let current = policy, available = true;
  const trial = new DraftTrial(hub, forge, () => current, () => available);
  trial.grant(request);
  for (const change of [{ revoked: true }, { expires: 0 }, { owner: 'other' }, { account: 'personal' },
    { destinations: [] }, { tasks: [] }, { allowDraft: false }]) {
    current = { ...policy, ...change };
    assert.throws(() => trial.publish(request), /approval/);
  }
  current = policy;
  for (const change of [{ destination: 'release' }, { head: 'd'.repeat(40) }, { branch: 'trial/../main' },
    { title: 'Edited' }, { action: 'comment' }, { action: 'merge' }, { manifest: '0'.repeat(64) }])
    assert.throws(() => trial.publish({ ...request, ...change } as DraftRequest));
  available = false;
  assert.throws(() => trial.publish(request), /evidence/);
  available = true;
  assert.throws(() => trial.publish(request, 'before-create'), /Interrupted/);
  assert.equal(trial.reconcile(request), null);
  assert.throws(() => trial.publish(request), /consumed/);
  assert.equal(forge.prepare('SELECT count(*) AS n FROM drafts').get()!.n, 0);
});

test('a second operation cannot publish another draft for the same run and branch', t => {
  const hub = new DatabaseSync(':memory:'), forge = new DatabaseSync(':memory:');
  t.after(() => { hub.close(); forge.close(); });
  const trial = new DraftTrial(hub, forge, () => policy, () => true);
  trial.grant(request);
  assert.equal(trial.publish(request), 1);
  const duplicate = { ...request, operation: 'two' };
  trial.grant(duplicate);
  assert.throws(() => trial.publish(duplicate), /UNIQUE/);
  assert.equal(trial.reconcile(duplicate), null);
  assert.equal(trial.reconcile(request), 1);
  assert.equal(forge.prepare('SELECT count(*) AS n FROM drafts').get()!.n, 1);
});

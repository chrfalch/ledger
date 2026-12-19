import { test, type TestContext } from 'node:test';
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

// Disk fixtures for restart cases. The forge here accepts repeated creates, so
// only the hub's own durable records can stop a second draft.
function restartable(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'draft-'));
  const open = () => [new DatabaseSync(join(dir, 'hub')), new DatabaseSync(join(dir, 'forge'))] as const;
  let db = open(), current = policy;
  db[1].exec(`CREATE TABLE drafts(number INTEGER PRIMARY KEY, operation TEXT, digest TEXT NOT NULL,
    repo TEXT, run TEXT, branch TEXT, destination TEXT, head TEXT) STRICT`);
  t.after(() => { db.forEach(d => d.close()); rmSync(dir, { recursive: true }); });
  const connect = () => new DraftTrial(...db, () => current, () => true);
  return {
    connect,
    restart: () => { db.forEach(d => d.close()); db = open(); return connect(); },
    // A fresh, valid approval for the request, so that approval is not what refuses it.
    approve: (r: DraftRequest) => {
      current = { ...policy, account: r.account, run: r.run, owner: r.owner, destinations: [r.destination] };
    },
    drafts: () => Number(db[1].prepare('SELECT count(*) AS n FROM drafts').get()!.n),
  };
}

const successors: Partial<DraftRequest>[] = [
  { operation: 'retry' },
  { operation: 'edited', title: 'Edited', head: 'd'.repeat(40) },
  { operation: 'retargeted', destination: 'release' },
  { operation: 'next-run', run: 'r2' },
  { operation: 'handover', owner: 'worker-2', account: 'other-bot' },
];

for (const [fault, error, created] of [
  ['after-create', /Lost forge reply/, 1],
  ['before-create', /Interrupted before create/, 0],
] as const) {
  test(`an unanswered ${fault} attempt holds its branch against new operations across restarts`, t => {
    const fixture = restartable(t);
    let trial = fixture.connect();
    trial.grant(request);
    assert.throws(() => trial.publish(request, fault), error);
    for (const change of successors) {
      const next = { ...request, ...change };
      trial = fixture.restart();
      fixture.approve(next);
      trial.grant(next);
      trial = fixture.restart();
      assert.throws(() => trial.publish(next), /UNIQUE/, next.operation);
      assert.equal(fixture.drafts(), created, next.operation);
    }
    trial = fixture.restart();
    fixture.approve(request);
    assert.throws(() => trial.grant(request), /UNIQUE/);
    assert.throws(() => trial.publish(request), /consumed/);
    const receipt = created || null;
    assert.equal(trial.reconcile(request), receipt);
    trial = fixture.restart();
    assert.equal(trial.reconcile(request), receipt);
    const late = { ...request, operation: 'after-reconcile' };
    trial.grant(late);
    assert.throws(() => trial.publish(late), /UNIQUE/);
    assert.equal(fixture.drafts(), created);
  });
}

test('dispatch is refused while a caller transaction could roll back the attempt', t => {
  const hub = new DatabaseSync(':memory:'), forge = new DatabaseSync(':memory:');
  t.after(() => { hub.close(); forge.close(); });
  const trial = new DraftTrial(hub, forge, () => policy, () => true);
  trial.grant(request);
  hub.exec('BEGIN');
  assert.throws(() => trial.publish(request, 'after-create'), /commit before dispatch/);
  hub.exec('ROLLBACK');
  assert.equal(forge.prepare('SELECT count(*) AS n FROM drafts').get()!.n, 0);
  assert.equal(trial.publish(request), 1);
});

test('a review callback cannot leave a transaction open through dispatch', t => {
  const hub = new DatabaseSync(':memory:'), forge = new DatabaseSync(':memory:');
  t.after(() => { hub.close(); forge.close(); });
  const trial = new DraftTrial(hub, forge, () => policy, () => { hub.exec('BEGIN'); return true; });
  trial.grant(request);
  assert.throws(() => trial.publish(request), /commit before dispatch/);
  hub.exec('ROLLBACK');
  assert.equal(forge.prepare('SELECT count(*) AS n FROM drafts').get()!.n, 0);
});

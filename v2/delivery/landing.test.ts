import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { LandingJournal } from './landing.js';

function setup(t: TestContext) {
  const repo = mkdtempSync(join(tmpdir(), 'ledger-landing-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture',
    '-c', 'user.email=f@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args], {
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    encoding: 'utf8',
  }).trim();
  const file = join(repo, 'hub.sqlite');
  let db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(repo, { recursive: true }); });
  git('init', '-q', '-b', 'main');
  git('commit', '--allow-empty', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  const request = { run: 'r1', operation: 'open', revision: 1, base, baseRef: 'refs/heads/main' };
  const child = (id: string, parent = base) => ({
    run: 'r1', child: id, operation: 'land-' + id, evidence: 'review-' + id,
    sha: git('commit-tree', 'HEAD^{tree}', '-p', parent, '-m', id),
  });
  return { git, request, child, journal: new LandingJournal(db, repo),
    reopen() { db.close(); db = new DatabaseSync(file); return new LandingJournal(db, repo); },
    rows() { return db.prepare('SELECT * FROM landed ORDER BY rowid').all(); } };
}

test('lost creation and two lost push replies recover after sibling advance with one wait and wake each', t => {
  const f = setup(t);
  assert.throws(() => f.journal.create(f.request, true), /Lost creation/);
  const journal = f.reopen();
  const ref = journal.create(f.request);
  const a = f.child('api'), b = f.child('ui', a.sha);
  assert.throws(() => journal.land(a, true), /Lost push/);
  assert.throws(() => journal.land(b, true), /Lost push/);
  assert.equal(f.git('rev-parse', ref), b.sha);
  assert.equal(f.rows().length, 0);
  const resumed = f.reopen();
  const result = resumed.recover('r1');
  assert.equal(result.head, b.sha);
  assert.deepEqual(result.landings.map(l => l.sha), [a.sha, b.sha]);
  assert.deepEqual(resumed.land(a), result);
  assert.deepEqual(f.rows().map(r => [r.sha, r.state, r.reason, r.wake]),
    [a, b].map(c => [c.sha, 'waiting', 'landed', 'pending']));
  assert.throws(() => resumed.land({ ...a, evidence: 'changed' }), /Conflicting/);
});

test('existing branch with same base cannot be adopted', t => {
  const f = setup(t);
  f.git('branch', 'ledger/r1');
  assert.throws(() => f.journal.create(f.request), /frozen/);
  f.git('branch', '-D', 'ledger/r1');
  assert.throws(() => f.reopen().create(f.request), /frozen/);
});

test('stale sibling must reverify and unexplained fast-forward freezes the run', t => {
  const f = setup(t);
  const ref = f.journal.create(f.request);
  const a = f.child('api');
  f.journal.land(a);
  assert.throws(() => f.journal.land(f.child('ui')));
  const manual = f.child('manual', a.sha);
  f.git('update-ref', ref, manual.sha);
  assert.throws(() => f.journal.land(f.child('ui', manual.sha)), /frozen/);
  f.git('update-ref', ref, a.sha);
  assert.throws(() => f.reopen().recover('r1'), /frozen/);
  assert.equal(f.rows().length, 1);
});

test('missing push receipt blocks reconciliation even when the branch contains the exact SHA', t => {
  const f = setup(t);
  const ref = f.journal.create(f.request);
  assert.equal(f.journal.create(f.request), ref);
  const a = f.child('api');
  assert.throws(() => f.journal.land(a, true), /Lost push/);
  const marker = f.git('for-each-ref', '--format=%(refname)', '--points-at', a.sha, 'refs/ledger-receipts');
  f.git('update-ref', '-d', marker);
  assert.throws(() => f.reopen().recover('r1'), /frozen/);
  assert.equal(f.rows().length, 0);
  assert.equal(f.git('rev-parse', ref), a.sha);
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { DraftTrial, type DraftRequest } from './draft.js';
import { EvidenceStore } from './evidence.js';
import { prepareDraftHandoff } from './prepare.js';
import { LandingJournal } from './landing.js';

test('two child landings, retained combined review and one draft across two lost replies', t => {
  const root = mkdtempSync(join(tmpdir(), 'ledger-delivery-'));
  const repo = join(root, 'worker');
  mkdirSync(repo);
  const hub = new DatabaseSync(join(root, 'hub'));
  const forge = new DatabaseSync(join(root, 'forge'));
  const evidence = () => new EvidenceStore(join(root, 'artifacts'), join(root, 'replica'),
    (principal, action) => principal === (action === 'upload' ? 'worker' : 'reviewer'));
  let files = evidence();
  t.after(() => {
    files.close();
    hub.close();
    forge.close();
    rmSync(root, { recursive: true, force: true });
  });
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture',
    '-c', 'user.email=test@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd: repo, env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('commit', '-qm', 'base', '--allow-empty');
  const base = git('rev-parse', 'HEAD');
  const run = 'feature', task = 'parent', baseRef = 'refs/heads/main';
  const landing = new LandingJournal(hub, repo);
  const ref = landing.create({ run, operation: 'create', baseRef, base, revision: 1 });
  const testHead = () => execFileSync(process.execPath, ['--test', '--test-reporter=tap', 'feature.test.mjs'],
    { cwd: repo, env, encoding: 'utf8' });
  for (const child of ['first', 'second']) {
    git('switch', '-qc', child, ref);
    const first = child === 'first';
    writeFileSync(join(repo, 'feature.mjs'), first
      ? 'export const pending = tasks => tasks.filter(task => !task.done);\n'
      : 'export const summary = tasks => pending(tasks).map(task => task.title).join(", ");\n',
      { flag: 'a' });
    writeFileSync(join(repo, 'feature.test.mjs'), first
      ? `import assert from 'node:assert/strict';
import test from 'node:test';
import * as feature from './feature.mjs';
const tasks = [{ title: 'A', done: true }, { title: 'B' }, { title: 'C' }];
test('pending', () => assert.deepEqual(feature.pending(tasks), tasks.slice(1)));
`
      : `test('summary', () => assert.equal(feature.summary(tasks), 'B, C'));\n`, { flag: 'a' });
    git('add', 'feature.mjs', 'feature.test.mjs');
    git('commit', '-qm', child);
    const sha = git('rev-parse', 'HEAD');
    const request = { run, operation: 'land-' + child, child, sha,
      evidence: createHash('sha256').update(testHead()).digest('hex') };
    if (child === 'first') assert.throws(() => landing.land(request, true), /Lost push reply/);
    else landing.land(request);
    assert.equal(new LandingJournal(hub, repo).recover(run).head, sha);
  }
  const { head, landings } = landing.recover(run);
  assert.equal(landings.length, 2);
  git('switch', '-q', '--detach', head);
  const revision = { run, task, installation: 'worker', attempt: 'combined', base, head };
  const payload = { diff: git('diff', base, head), tests: testHead() };
  assert.match(payload.tests, /# pass 2/);
  const { digest } = files.publish('worker', 'review', revision, payload);
  const request: DraftRequest = { run, task, base, head, principal: 'operator', account: 'bot',
    repo: 'fixture', operation: 'draft', owner: 'worker', branch: ref.slice('refs/heads/'.length),
    destination: 'main', manifest: digest, title: 'Feature', body: 'Combined change', action: 'draft' };
  const draft = new DraftTrial(hub, forge, () => ({
    principal: 'operator', account: 'bot', repo: 'fixture', run, owner: 'worker',
    namespace: 'ledger', tasks: [task], destinations: ['main'], expires: Date.now() + 60000,
    revoked: false, allowDraft: true,
  }), r => git('rev-parse', baseRef) === r.base && landing.recover(run).head === r.head &&
    files.read('reviewer', 'review', revision, r.manifest).diff === git('diff', r.base, r.head));
  const result = prepareDraftHandoff({
    request, evidence: { store: files, reader: 'reviewer', upload: 'review', revision },
    pinned: { destination: baseRef.slice('refs/heads/'.length), branch: ref.slice('refs/heads/'.length),
      base: git('rev-parse', baseRef), head: git('rev-parse', ref), diff: git('diff', baseRef, ref) },
    tests: { status: 'passed', command: 'node --test --test-reporter=tap feature.test.mjs',
      base, head, passed: 2, failed: 0, exitCode: 0, outputSha256: createHash('sha256').update(payload.tests).digest('hex') },
  });
  if (!result.ok) assert.fail(JSON.stringify(result.blockers));
  assert.equal(result.handoff.publish, false);
  draft.grant(result.handoff.request);
  assert.throws(() => draft.publish(request, 'after-create'), /Lost forge reply/);
  files.close();
  rmSync(repo, { recursive: true });
  files = evidence();
  assert.deepEqual(files.read('reviewer', 'review', revision, digest), payload);
  assert.equal(draft.reconcile(request), 1);
  assert.equal(draft.reconcile(request), 1);
});

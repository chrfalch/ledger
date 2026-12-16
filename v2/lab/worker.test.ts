import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Plan } from './types.js';
import { buildDelivery, checkCheckout, collectEvidence, isApprovedPath, MAX_PATCH_BYTES } from './worker.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Lab Worker',
      GIT_AUTHOR_EMAIL: 'worker@example.invalid',
      GIT_COMMITTER_NAME: 'Lab Worker',
      GIT_COMMITTER_EMAIL: 'worker@example.invalid',
      GIT_TERMINAL_PROMPT: '0',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeRepoFile(root: string, rel: string, content: string | Buffer): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function makeFixture(t: TestContext, overrides: Partial<Plan> = {}) {
  const parentDir = mkdtempSync(join(tmpdir(), 'lab-worker-'));
  const root = join(parentDir, 'checkout');
  mkdirSync(root);
  t.after(() => rmSync(parentDir, { recursive: true, force: true }));

  git(root, ['init', '-b', 'trial/status-filter']);
  writeRepoFile(root, 'v2/canvas/Canvas.tsx', 'export const Canvas = () => "canvas";\n');
  writeRepoFile(root, 'README.md', 'disposable lab\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'base']);
  const base = git(root, ['rev-parse', 'HEAD']);

  const plan: Plan = {
    run: 'run-1',
    operation: 'op-1',
    revision: 1,
    task: 'Add tested canvas status filter',
    parent: 'm5-pro-1',
    worker: 'm5-pro-2',
    base,
    branch: 'trial/status-filter',
    root,
    paths: ['v2/canvas/Canvas.tsx', 'v2/canvas/filter/'],
    test: 'npm run test:v2:fast',
    provider: 'codex',
    model: 'gpt-5',
    account: 'lab-acct',
    mode: 'workspace-write',
    deadline: Date.now() + 600_000,
    budgetMs: 300_000,
    ...overrides,
  };

  function commitFile(rel: string, content: string | Buffer, msg = 'change'): string {
    writeRepoFile(root, rel, content);
    git(root, ['add', '--', rel]);
    git(root, ['commit', '-m', msg]);
    return git(root, ['rev-parse', 'HEAD']);
  }

  return { parentDir, root, base, plan, commitFile };
}

test('arrival check, direct commit evidence and delivery payload match lab contract', (t) => {
  const { root, base, plan } = makeFixture(t);
  const checked = checkCheckout(plan, {
    cwd: root,
    worker: plan.worker,
    provider: plan.provider,
    model: plan.model,
    account: plan.account,
    mode: plan.mode,
    now: plan.deadline - 10_000,
    elapsedMs: 1_000,
  });
  assert.deepEqual(checked, {
    root: realpathSync(root),
    branch: plan.branch,
    base,
    head: base,
  });

  writeRepoFile(root, 'v2/canvas/Canvas.tsx', 'export const Canvas = () => "filtered → ok";\n');
  writeRepoFile(root, 'v2/canvas/filter/status.ts', 'export const statuses = ["open", "done"] as const;\n');
  git(root, ['add', 'v2/canvas/Canvas.tsx', 'v2/canvas/filter/status.ts']);
  git(root, ['commit', '-m', 'Add status filter']);
  const commit = git(root, ['rev-parse', 'HEAD']);

  const delivery = buildDelivery(plan, {
    thread: 'thread-worker-1',
    test: plan.test,
    summary: 'npm run test:v2:fast passed (12/12)',
    usage: 'unavailable: local meter not attached in lab',
    cwd: root,
    now: plan.deadline - 5_000,
    elapsedMs: 25_000,
  });

  const expectedPatch = execFileSync(
    'git',
    ['diff', '--no-color', '--no-ext-diff', '--no-renames', base, commit],
    { cwd: root, encoding: 'utf8' },
  );
  assert.deepEqual(Object.keys(delivery.data).sort(), [
    'base',
    'commit',
    'patch',
    'paths',
    'summary',
    'test',
    'thread',
    'usage',
  ]);
  assert.equal(delivery.data.base, base);
  assert.equal(delivery.data.commit, commit);
  assert.deepEqual(delivery.data.paths, ['v2/canvas/Canvas.tsx', 'v2/canvas/filter/status.ts']);
  assert.equal(delivery.data.patch, expectedPatch);
  assert.equal(delivery.bytes, Buffer.byteLength(expectedPatch, 'utf8'));
  assert.equal(delivery.digest, createHash('sha256').update(expectedPatch, 'utf8').digest('hex'));
});

test('rejects non-disposable root, wrong cwd, nested repo subdir and linked worktree', (t) => {
  const { parentDir, root, plan } = makeFixture(t);

  assert.throws(() => checkCheckout({ ...plan, root: 'relative/path' }), /absolute path/);
  assert.throws(() => checkCheckout({ ...plan, root: join(parentDir, 'missing') }), /not found/);

  const subdir = join(root, 'v2');
  assert.throws(() => checkCheckout(plan, { cwd: subdir }), /does not match plan root/);
  assert.throws(() => checkCheckout({ ...plan, root: subdir }), /standalone disposable repository root/);

  const nonGit = join(parentDir, 'plain');
  mkdirSync(nonGit);
  assert.throws(() => checkCheckout({ ...plan, root: nonGit }), /not a git work tree/);

  const linked = join(parentDir, 'linked-wt');
  git(root, ['worktree', 'add', '-b', 'wt-branch', linked, plan.base]);
  assert.throws(
    () => checkCheckout({ ...plan, root: linked, branch: 'wt-branch' }),
    /standalone disposable repository root/,
  );
});

test('rejects remotes and local push destinations', (t) => {
  const { root, plan } = makeFixture(t);
  git(root, ['remote', 'add', 'origin', 'https://example.invalid/repo.git']);
  assert.throws(() => checkCheckout(plan), /no remotes/);

  git(root, ['remote', 'remove', 'origin']);
  checkCheckout(plan);

  git(root, ['config', '--local', 'branch.trial/status-filter.pushRemote', 'https://example.invalid/push.git']);
  assert.throws(() => checkCheckout(plan), /local remote or push/);
  git(root, ['config', '--local', '--unset', 'branch.trial/status-filter.pushRemote']);
  git(root, ['config', '--local', 'remote.pushDefault', 'origin']);
  assert.throws(() => checkCheckout(plan), /local remote or push/);
});

test('rejects branch mismatch, detached HEAD, dirty tree and non-direct commit history', (t) => {
  const { root, plan, commitFile } = makeFixture(t);

  git(root, ['checkout', '-b', 'wrong-branch']);
  assert.throws(() => checkCheckout(plan), /Branch mismatch/);

  git(root, ['checkout', '--detach', plan.base]);
  assert.throws(() => checkCheckout(plan), /Detached HEAD/);

  git(root, ['checkout', plan.branch]);
  writeRepoFile(root, 'untracked.txt', 'stray\n');
  assert.throws(() => checkCheckout(plan), /not clean/);
  rmSync(join(root, 'untracked.txt'));

  // No commit yet cannot deliver.
  assert.throws(() => collectEvidence(plan), /still at base/);

  // Empty commit rejected.
  git(root, ['commit', '--allow-empty', '-m', 'empty']);
  assert.throws(() => collectEvidence(plan), /no changed files/);
  git(root, ['reset', '--hard', plan.base]);

  // Two commits on base rejected (not direct single commit on pinned base).
  commitFile('v2/canvas/Canvas.tsx', 'export const Canvas = () => "one";\n', 'first');
  assert.throws(() => checkCheckout(plan), /does not match pinned base/);
  commitFile('v2/canvas/Canvas.tsx', 'export const Canvas = () => "two";\n', 'second');
  assert.throws(() => collectEvidence(plan), /must have single parent/);

  // Merge commit rejected even when first parent is pinned base.
  git(root, ['reset', '--hard', plan.base]);
  git(root, ['checkout', '-b', 'side']);
  commitFile('v2/canvas/filter/side.ts', 'export const side = 1;\n', 'side');
  git(root, ['checkout', plan.branch]);
  git(root, ['merge', '--no-ff', 'side', '-m', 'merge side']);
  assert.throws(() => collectEvidence(plan), /must have single parent/);
});

test('rejects context mismatches, expired deadline, exhausted budget and unapproved test', (t) => {
  const { plan, commitFile } = makeFixture(t);

  assert.throws(() => checkCheckout(plan, { account: 'other-acct' }), /Context mismatch for account/);
  assert.throws(() => checkCheckout(plan, { model: 'other-model' }), /Context mismatch for model/);
  assert.throws(() => checkCheckout(plan, { mode: 'danger-full-access' }), /Context mismatch for mode/);
  assert.throws(() => checkCheckout(plan, { now: plan.deadline }), /deadline exceeded/);
  assert.throws(() => checkCheckout(plan, { elapsedMs: plan.budgetMs }), /budget exhausted/);

  commitFile('v2/canvas/Canvas.tsx', 'export const Canvas = () => "v2";\n');
  assert.throws(
    () =>
      buildDelivery(plan, {
        thread: 'thread-1',
        test: 'npm run test:v2:fast -- --skip',
        summary: 'passed',
        usage: 'unavailable',
      }),
    /does not match approved plan test/,
  );
  assert.throws(
    () => buildDelivery(plan, { thread: 'thread-1', test: plan.test, summary: '  ', usage: 'ok' }),
    /summary is required/,
  );
  assert.throws(
    () => buildDelivery(plan, { thread: 'thread-1', test: plan.test, summary: 'ok', usage: '' }),
    /usage is required/,
  );
});

test('enforces approved paths, excludes secrets, transcripts, symlinks, binary and invalid UTF-8', (t) => {
  assert.equal(isApprovedPath('v2/canvas/Canvas.tsx', ['v2/canvas/Canvas.tsx']), true);
  assert.equal(isApprovedPath('v2/canvas/Canvas.tsx.bak', ['v2/canvas/Canvas.tsx']), false);
  assert.equal(isApprovedPath('v2/canvas/filter/a.ts', ['v2/canvas/filter/']), true);
  assert.equal(isApprovedPath('v2/canvas/filter2/a.ts', ['v2/canvas/filter/']), false);
  assert.equal(isApprovedPath('../escape.ts', ['../escape.ts']), false);
  assert.equal(isApprovedPath('.git/config', ['.git/']), false);
  assert.equal(isApprovedPath('v2/canvas/filter/.env', ['v2/canvas/filter/']), false);
  assert.equal(isApprovedPath('v2/canvas/filter/transcript.jsonl', ['v2/canvas/filter/']), false);

  const { root, plan, commitFile } = makeFixture(t);

  // Outside approved paths.
  commitFile('README.md', 'modified outside scope\n');
  assert.throws(() => collectEvidence(plan), /outside approved scope/);
  git(root, ['reset', '--hard', plan.base]);

  // Secret inside approved directory prefix.
  commitFile('v2/canvas/filter/.env.local', 'TOKEN=secret\n');
  assert.throws(() => collectEvidence(plan), /Secret or transcript/);
  git(root, ['reset', '--hard', plan.base]);

  // Transcript inside approved directory prefix.
  commitFile('v2/canvas/filter/transcript_full.jsonl', '{"msg":"x"}\n');
  assert.throws(() => collectEvidence(plan), /Secret or transcript/);
  git(root, ['reset', '--hard', plan.base]);

  // Symlink inside approved directory prefix.
  mkdirSync(join(root, 'v2/canvas/filter'), { recursive: true });
  symlinkSync('../Canvas.tsx', join(root, 'v2/canvas/filter/link.ts'));
  git(root, ['add', 'v2/canvas/filter/link.ts']);
  git(root, ['commit', '-m', 'add symlink']);
  assert.throws(() => collectEvidence(plan), /Unsupported file type/);
  git(root, ['reset', '--hard', plan.base]);

  // Binary file inside approved directory prefix.
  commitFile('v2/canvas/filter/icon.dat', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  assert.throws(() => collectEvidence(plan), /Binary file not allowed/);
  git(root, ['reset', '--hard', plan.base]);

  // Invalid UTF-8 bytes in a text-looking file.
  commitFile('v2/canvas/filter/bad.ts', Buffer.from([0x61, 0x3d, 0xff, 0xfe, 0x0a]));
  assert.throws(() => collectEvidence(plan), /not valid UTF-8/);
});

test('bounds UTF-8 patch size up to 256 KiB', (t) => {
  const { root, plan, commitFile } = makeFixture(t);
  commitFile('v2/canvas/filter/small.ts', 'export const x = "hello";\n');

  const ok = collectEvidence(plan);
  assert.ok(ok.bytes > 0 && ok.bytes <= MAX_PATCH_BYTES);
  assert.equal(collectEvidence(plan, { maxPatchBytes: ok.bytes }).bytes, ok.bytes);
  assert.throws(() => collectEvidence(plan, { maxPatchBytes: ok.bytes - 1 }), /Patch exceeds/);

  git(root, ['reset', '--hard', plan.base]);
  const bigLine = 'a'.repeat(1024) + '\n';
  commitFile('v2/canvas/filter/big.ts', bigLine.repeat(270));
  assert.throws(() => collectEvidence(plan), /Patch exceeds 262144 bytes/);
});

test('CLI check and deliver produce contract-shaped JSON and worker skill documents flow', (t) => {
  const { parentDir, root, plan, commitFile } = makeFixture(t);
  const runFile = join(parentDir, 'run.json');
  const deliverFile = join(parentDir, 'deliver.json');
  writeFileSync(runFile, JSON.stringify({ plan, state: 'dispatched', version: 2, next: 'claim' }));

  const checkOut = execFileSync(
    process.execPath,
    ['--import', 'tsx', 'v2/lab/worker.ts', 'check', runFile, '--cwd', root, '--worker', plan.worker],
    { encoding: 'utf8' },
  );
  assert.equal(JSON.parse(checkOut).base, plan.base);

  const commit = commitFile('v2/canvas/Canvas.tsx', 'export const Canvas = () => "cli";\n');
  const deliverSummary = JSON.parse(
    execFileSync(
      process.execPath,
      [
        '--import', 'tsx', 'v2/lab/worker.ts', 'deliver', runFile,
        '--expected', '3',
        '--request', '11111111-1111-4111-8111-111111111111',
        '--thread', 'thread-cli',
        '--test', plan.test,
        '--summary', 'all tests green',
        '--usage', 'unavailable: fixture run',
        '--cwd', root,
        '--out', deliverFile,
      ],
      { encoding: 'utf8' },
    ),
  );
  assert.equal(deliverSummary.commit, commit);
  assert.equal(statSync(deliverFile).mode & 0o777, 0o600);

  const payload = JSON.parse(readFileSync(deliverFile, 'utf8'));
  assert.equal(payload.expected, 3);
  assert.equal(payload.request, '11111111-1111-4111-8111-111111111111');
  assert.equal(payload.data.commit, commit);
  assert.equal(payload.data.test, plan.test);
  assert.equal(
    createHash('sha256').update(payload.data.patch, 'utf8').digest('hex'),
    deliverSummary.digest,
  );

  const skill = readFileSync('v2/skills/ledger-v2-worker/SKILL.md', 'utf8');
  for (const token of ['name: ledger-v2-worker', 'v2/lab/cli.ts', 'v2/lab/worker.ts', 'claim', 'progress', 'blocked', 'deliver']) {
    assert.ok(skill.includes(token), `SKILL.md missing ${token}`);
  }
});

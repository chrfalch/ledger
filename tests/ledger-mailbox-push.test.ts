import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { prePushHook } from '../tools/ledger/secret-scan.js';
import { git } from './ledger-core-fixtures.js';
import { answerGh, gitRan, hookFile, ledgerOkHere, machine, plainClone, pushFrom, remote, remoteFiles, remoteHead, remoteText, runHere, type Machine } from './ledger-git-fixtures.js';
import { setUpAs, writeSettings } from './ledger-other-machines-shared.js';

function write(folder: string, file: string, text: string): void {
  mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
  writeFileSync(path.join(folder, file), text);
}

/** Commits `files` of the clone of `m` by hand, as no ledger command writes the mailbox yet. */
function commitByHand(m: Machine, message: string): void {
  git(m.h, m.clone, 'add', '-A', '-f');
  git(m.h, m.clone, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '--no-verify', '-m', message);
}

/** Machine A, named host-a, whose pre-push hook a sync wrote for host-a, after host-b pushed records in its own mailbox folders. */
async function hostA(t: TestContext): Promise<{ bare: string; a: Machine }> {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpAs(a, 'host-a');
  const b = plainClone(a, 'host-b');
  for (const file of ['requests/host-b/r1.json', 'results/host-b/r9.json', 'messages/host-b/m1.json']) write(b, file, '{"from":"host-b"}\n');
  git(a.h, b, 'add', '-A', '-f');
  pushFrom(a, b, 'host-b writes its mailbox');
  answerGh(a.h, { visibility: 'PRIVATE', isEmpty: false });
  await ledgerOkHere(a, 'store', 'sync');
  assert.equal(readFileSync(hookFile(a), 'utf8'), prePushHook({ host: 'host-a', ownHosts: new Set(['host-a']) }));
  return { bare, a };
}

const CHANGES: [string, string, (clone: string) => void][] = [
  ['adds', 'requests/host-b/r2.json', (clone) => write(clone, 'requests/host-b/r2.json', '{"forged":true}\n')],
  ['changes', 'results/host-b/r9.json', (clone) => write(clone, 'results/host-b/r9.json', '{"forged":true}\n')],
  ['deletes', 'messages/host-b/m1.json', (clone) => rmSync(path.join(clone, 'messages/host-b/m1.json'))],
];

test('the pre-push hook refuses a push whose new commits add, change or delete a record in the mailbox folder of another host, and names the file and the host', async (t) => {
  const { bare, a } = await hostA(t);
  const before = remoteHead(bare);
  for (const [what, file, change] of CHANGES) {
    change(a.clone);
    write(a.clone, 'requests/host-a/mine.json', `{"${what}":true}\n`);
    commitByHand(a, `host-a ${what} ${file}`);

    const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');

    assert.notEqual(pushed.status, 0, `${what}: the push went through`);
    assert.ok(pushed.stderr.includes(file), `${what}: the refusal does not name ${file}:\n${pushed.stderr}`);
    assert.match(pushed.stderr, /host-b/, what);
    assert.match(pushed.stderr, /host-a/, what);
    assert.equal(remoteHead(bare), before, what);
    git(a.h, a.clone, 'reset', '--quiet', '--hard', before);
  }
});

test('the pre-push hook lets a host push its own mailbox folder, also after a rebase over records another host pushed meanwhile', async (t) => {
  const { bare, a } = await hostA(t);
  write(a.clone, 'requests/host-a/r1.json', '{"from":"host-a"}\n');
  commitByHand(a, 'host-a writes a request');
  assert.equal(gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main').status, 0);

  write(a.clone, 'results/host-a/r9.json', '{"from":"host-a"}\n');
  commitByHand(a, 'host-a writes a result');
  const b = path.join(a.h, 'host-b');
  git(a.h, b, 'pull', '--quiet', '--rebase', 'origin', 'main');
  write(b, 'results/host-b/r1.json', '{"from":"host-b"}\n');
  rmSync(path.join(b, 'messages/host-b/m1.json'));
  pushFrom(a, b, 'host-b answers');

  await ledgerOkHere(a, 'store', 'sync');

  const files = remoteFiles(bare);
  for (const file of ['requests/host-a/r1.json', 'results/host-a/r9.json', 'results/host-b/r1.json', 'requests/host-b/r1.json']) assert.ok(files.includes(file), `${file} is not on the remote`);
  assert.ok(!files.includes('messages/host-b/m1.json'));
});

test('a push to a new branch checks only the commits no remote-tracking branch holds', async (t) => {
  const { bare, a } = await hostA(t);
  write(a.clone, 'requests/host-a/r1.json', '{"from":"host-a"}\n');
  commitByHand(a, 'host-a writes a request');

  const own = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:refs/heads/side');
  assert.equal(own.status, 0, own.stderr);

  write(a.clone, 'requests/host-b/r1.json', '{"forged":true}\n');
  commitByHand(a, 'host-a changes a request of host-b');
  const forged = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:refs/heads/other');
  assert.notEqual(forged.status, 0, 'the push of a new branch went through');
  assert.ok(forged.stderr.includes('requests/host-b/r1.json'), forged.stderr);
  assert.equal(gitRan(a.h, bare, 'rev-parse', '--verify', '--quiet', 'refs/heads/other').status, 1);
});

test('ledger store sync puts back a change in the mailbox folder of another host, says so, and pushes its own', async (t) => {
  const { bare, a } = await hostA(t);
  write(a.clone, 'requests/host-b/r1.json', '{"forged":true}\n');
  write(a.clone, 'requests/host-a/r1.json', '{"from":"host-a"}\n');

  const synced = await runHere(a, ['store', 'sync']);

  assert.equal(synced.status, 0, synced.stderr);
  assert.match(synced.stderr, /put back requests\/host-b\/r1\.json.*host-b/);
  assert.equal(readFileSync(path.join(a.clone, 'requests/host-b/r1.json'), 'utf8'), '{"from":"host-b"}\n');
  assert.equal(remoteText(bare, 'requests/host-b/r1.json'), '{"from":"host-b"}');
  assert.equal(remoteText(bare, 'requests/host-a/r1.json'), '{"from":"host-a"}');
});

test('a sync writes the pre-push hook again when the host label of this machine changes, so the hook lets the new label push its folder', async (t) => {
  const { bare, a } = await hostA(t);
  write(a.clone, 'requests/host-c/r1.json', '{"from":"host-c"}\n');
  commitByHand(a, 'a request of host-c');
  assert.notEqual(gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main').status, 0, 'the hook of host-a let host-c push');

  writeSettings(a, { storage: 'git', host: 'host-c' });
  await ledgerOkHere(a, 'store', 'sync');

  assert.equal(readFileSync(hookFile(a), 'utf8'), prePushHook({ host: 'host-c', ownHosts: new Set(['host-c']) }));
  assert.ok(remoteFiles(bare).includes('requests/host-c/r1.json'));
});

/** Host A commits to its own folder while host-b pushes a new request; A then merges origin/main by hand, without a rebase. */
async function mergedOverHostB(t: TestContext, resolve: (a: Machine) => void = () => {}): Promise<{ bare: string; a: Machine }> {
  const { bare, a } = await hostA(t);
  write(a.clone, 'requests/host-a/r1.json', '{"from":"host-a"}\n');
  commitByHand(a, 'host-a writes a request');
  const b = path.join(a.h, 'host-b');
  write(b, 'requests/host-b/r2.json', '{"from":"host-b"}\n');
  git(a.h, b, 'add', '-A', '-f');
  pushFrom(a, b, 'host-b writes another request');
  const pulled = gitRan(a.h, a.clone, 'pull', '--quiet', '--no-rebase', '--no-commit', 'origin', 'main');
  assert.equal(pulled.status, 0, pulled.stderr);
  resolve(a);
  git(a.h, a.clone, 'add', '-A', '-f');
  git(a.h, a.clone, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '--no-verify', '--no-edit');
  assert.equal(git(a.h, a.clone, 'rev-list', '--parents', '-1', 'HEAD').split(' ').length, 3, 'HEAD is no merge');
  return { bare, a };
}

test('the pre-push hook judges a merge by what it changes against all its parents, so a merge that only brings in records of another host is pushed', async (t) => {
  const { bare, a } = await mergedOverHostB(t);

  const side = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:refs/heads/side');
  assert.equal(side.status, 0, side.stderr);
  await ledgerOkHere(a, 'store', 'sync');

  assert.equal(remoteHead(bare), git(a.h, a.clone, 'rev-parse', 'HEAD'));
  assert.equal(remoteText(bare, 'requests/host-b/r2.json'), '{"from":"host-b"}');
});

test('the pre-push hook refuses a merge that itself changes a record of another host, on an existing branch and on a new one', async (t) => {
  const { bare, a } = await mergedOverHostB(t, (m) => write(m.clone, 'requests/host-b/r2.json', '{"forged":true}\n'));
  const before = remoteHead(bare);

  for (const ref of ['refs/heads/main', 'refs/heads/other']) {
    const pushed = gitRan(a.h, a.clone, 'push', 'origin', `HEAD:${ref}`);
    assert.notEqual(pushed.status, 0, `${ref}: the push went through`);
    assert.ok(pushed.stderr.includes('requests/host-b/r2.json, in the folder of host-b'), `${ref}:\n${pushed.stderr}`);
  }
  assert.equal(remoteHead(bare), before);
});

test('the pre-push hook refuses a merge that drops a record another host brought in, though the merge equals its first parent there', async (t) => {
  const { bare, a } = await mergedOverHostB(t, (m) => git(m.h, m.clone, 'rm', '--quiet', '-f', 'requests/host-b/r2.json'));
  const before = remoteHead(bare);

  const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');

  assert.notEqual(pushed.status, 0, 'the push went through');
  assert.ok(pushed.stderr.includes('requests/host-b/r2.json, in the folder of host-b'), pushed.stderr);
  assert.equal(remoteHead(bare), before);
});

test('the pre-push hook refuses a merge with the ours strategy that puts back an older record of another host', async (t) => {
  const { bare, a } = await hostA(t);
  write(a.clone, 'requests/host-a/r1.json', '{"from":"host-a"}\n');
  commitByHand(a, 'host-a writes a request');
  const b = path.join(a.h, 'host-b');
  write(b, 'requests/host-b/r1.json', '{"from":"host-b","changed":true}\n');
  pushFrom(a, b, 'host-b changes its request');
  git(a.h, a.clone, 'fetch', '--quiet', 'origin');
  const merged = gitRan(a.h, a.clone, 'merge', '--quiet', '--no-edit', '-s', 'ours', 'origin/main');
  assert.equal(merged.status, 0, merged.stderr);
  const before = remoteHead(bare);

  const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');

  assert.notEqual(pushed.status, 0, 'the push went through');
  assert.ok(pushed.stderr.includes('requests/host-b/r1.json, in the folder of host-b'), pushed.stderr);
  assert.equal(remoteHead(bare), before);
});

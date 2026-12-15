// LLP 0004 "Requests" and "Project and checkout": the clone a start request asks of a machine with no checkout of its
// repo, and the clone that ledger go and the target's pickup share.
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { replaceGitForTests, type GitRunner } from '../tools/ledger/git.js';
import type { HostRecord } from '../tools/ledger/hosts.js';
import { cloneRepo, cloneTarget } from '../tools/ledger/repo-clone.js';

const KEY = 'github.com/me/app';
const record = (fields: Partial<HostRecord> = {}): HostRecord => ({ host: 'host-b', claims: [], repos: {}, reposFolder: '/Users/b/repos', writtenAt: '2026-12-12T10:00:00.000Z', ...fields });
const repo = (keys: string[] = [KEY], noRemote = false) => ({ keys, noRemote });

test('a machine with no checkout of the repo clones it from the address its key names into the folder of its label in its repos folder', () => {
  assert.deepEqual(cloneTarget(record(), repo()), { url: 'https://github.com/me/app.git', folder: '/Users/b/repos/me/app' });
});

test('a machine whose record names a checkout of the repo, by its key or an old key, needs no clone', () => {
  assert.equal(cloneTarget(record({ repos: { [KEY]: '/Users/b/code/app' } }), repo()), undefined);
  assert.equal(cloneTarget(record({ repos: { 'github.com/me/old-app': '/Users/b/code/app' } }), repo([KEY, 'github.com/me/old-app'])), undefined);
});

test('no clone is possible without a known repos folder, for a repo with no remote, a folder-name key or a path key, or a label outside the repos folder', () => {
  assert.equal(cloneTarget(record({ reposFolder: undefined }), repo()), undefined, 'no repos folder');
  assert.equal(cloneTarget(record(), repo([KEY], true)), undefined, 'no remote');
  assert.equal(cloneTarget(record(), repo(['app'])), undefined, 'a folder-name key');
  assert.equal(cloneTarget(record(), repo(['/Users/a/repos/app'])), undefined, 'a path key names a remote on the requester only');
  assert.equal(cloneTarget(record(), repo(['github.com/../..'])), undefined, 'a label outside the repos folder');
});

test('the folder follows the record\'s own repos folder', () => {
  assert.equal(cloneTarget(record({ reposFolder: '/Volumes/work/src' }), repo())?.folder, '/Volumes/work/src/me/app');
});

// ------------------------------------------------------------------------------------------------------- cloneRepo

function scratch(t: TestContext): string {
  const folder = realpathSync(mkdtempSync(path.join(tmpdir(), 'ledger-clone-repo-')));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

/** A git whose clone fails, after `during` runs, as another clone into the same owner folder might meanwhile. */
function failingClone(t: TestContext, during: () => void = () => {}): void {
  const runner: GitRunner = (_folder, args) => {
    if (args[0] !== 'clone') return { ok: true, stdout: '', stderr: '' };
    during();
    return { ok: false, status: 128, stdout: '', stderr: "fatal: repository 'https://github.com/me/lib.git/' not found\n" };
  };
  replaceGitForTests(runner);
  t.after(() => replaceGitForTests(undefined));
}

test('a failed clone removes the empty folders it made for it, innermost first, and leaves the folder that was there', (t) => {
  const home = scratch(t);
  failingClone(t);

  const failed = cloneRepo('https://github.com/me/lib.git', path.join(home, 'repos', 'me', 'lib'));

  assert.match(failed?.error ?? '', /not found/);
  assert.equal(existsSync(path.join(home, 'repos')), false);
  assert.ok(existsSync(home));
});

test('a failed clone leaves a repo that came into the owner folder it made meanwhile, and that folder', (t) => {
  const home = scratch(t);
  const sibling = path.join(home, 'repos', 'me', 'other');
  failingClone(t, () => {
    mkdirSync(sibling);
    writeFileSync(path.join(sibling, 'kept.txt'), 'another clone\n');
  });

  const failed = cloneRepo('https://github.com/me/lib.git', path.join(home, 'repos', 'me', 'lib'));

  assert.ok(failed !== undefined);
  assert.equal(readFileSync(path.join(sibling, 'kept.txt'), 'utf8'), 'another clone\n');
});

test('a clone whose folder cannot be made gives the error, without throwing, and runs no git', (t) => {
  const home = scratch(t);
  writeFileSync(path.join(home, 'repos'), 'a file, not a folder\n');
  let cloned = false;
  failingClone(t, () => {
    cloned = true;
  });

  const failed = cloneRepo('https://github.com/me/lib.git', path.join(home, 'repos', 'me', 'lib'));

  assert.match(failed?.error ?? '', /ENOTDIR|not a directory/);
  assert.equal(cloned, false);
  assert.equal(readFileSync(path.join(home, 'repos'), 'utf8'), 'a file, not a folder\n');
});

test('a parent folder another process makes between the check and the mkdir counts as there already, and stays when the clone fails', (t) => {
  const home = scratch(t);
  const owner = path.join(home, 'repos', 'me');
  const make = fs.mkdirSync;
  // Named imports of node:fs follow its CommonJS exports only once synced, so the stub reaches repo-clone too.
  t.mock.method(fs, 'mkdirSync', (folder: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
    if (folder === owner) make(owner);
    return make(folder, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  failingClone(t);

  const failed = cloneRepo('https://github.com/me/lib.git', path.join(owner, 'lib'));

  assert.match(failed?.error ?? '', /not found/, 'git ran, as the folder it needs is there');
  assert.ok(existsSync(owner), 'a folder this call did not make is not removed');
});

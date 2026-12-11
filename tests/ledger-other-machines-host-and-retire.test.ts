import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { GITIGNORE } from '../tools/ledger/clone.js';
import { readTimedText } from '../tools/ledger/files.js';
import { replaceGitForTests } from '../tools/ledger/git.js';
import type { FakeGit, FakeRepo } from './fixtures/fake-git.js';
import { REPO } from './helpers.js';
import { git, home, ledgerText, ok, repoKeyOf, shortLimits } from './ledger-core-fixtures.js';
import { APP, gitRan, GITHUB_TOKEN, hookContextHere, hookFile, ledgerOkHere, lineOf, machine, needsOperator, plainClone, quietEnv, remote, remoteFiles, remoteHead, remoteText, run, runHere, today, type Machine } from './ledger-git-fixtures.js';
import {
  GITIGNORE_BEFORE_ACTIVE,
  type Listed,
  SLUG,
  recordOf,
  writeSettings,
  setUpAs,
  startTask,
  editRecord,
  headText,
  inHead,
  listed,
  linesWith,
  worktreeOf,
  stubGit,
  unstubGit,
  twoMachinesInMemory,
} from './ledger-other-machines-shared.js';
import { memorySetup, type MemoryMachine, type MemoryWorld } from './memory-fixtures.js';

/** The context a session start of `m` in `cwd` gives the agent. */
async function sessionContextOf(m: MemoryMachine, cwd: string): Promise<string> {
  const ran = await m.runWith(cwd, { input: JSON.stringify({ hook_event_name: 'SessionStart', cwd }) }, 'hook', 'session-start');
  return ran.stdout === '' ? ok(ran) : (JSON.parse(ok(ran)) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
}

/** The pre-push hook ledger installed before active records existed: it lets only backlog and archive ledgers through. */
const HOOK_BEFORE_ACTIVE = readFileSync(path.join(REPO, 'tests/fixtures/ledger-pre-push-before-active.sh'), 'utf8');

/** Where git storage kept the copy of a worktree ledger of the machine `host` before active records. */
const legacyCopyOf = (host: string, slug = SLUG): string => `active/${host}/${APP}/${slug}.md`;

test('with a "host" that is no label, ledger store sync still commits and pushes a backlog ledger', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpAs(a, 'host-a');
  writeSettings(a, { storage: 'git', host: 'Work Laptop' });
  await ledgerOkHere(a, 'task', 'new', 'note', '--goal', 'Written while the host is wrong.');

  await ledgerOkHere(a, 'store', 'sync');

  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/note.json`), 'the backlog ledger is not on the remote');
});

test('with a "host" that is no label, a store write commits its ledger and leaves the active records as HEAD has them', async (t) => {
  const a = machine(t, remote(t));
  await setUpAs(a, 'host-a');
  const record = await startTask(a);
  const committed = headText(a, recordOf());
  editRecord(record, (text) => text.replace('## Next step\n', '## Next step\nNot committed yet.\n'));
  writeSettings(a, { storage: 'git', host: 'Work Laptop' });

  await ledgerOkHere(a, 'task', 'new', 'note', '--goal', 'Written while the host is wrong.');

  assert.ok(inHead(a, `backlog/${APP}/note.json`), 'the backlog ledger is not committed');
  assert.equal(headText(a, recordOf()), committed);
  assert.equal(readFileSync(record, 'utf8'), committed);
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
});

test('with a "host" that is no label, the session start in a worktree still prints its ledger', async (t) => {
  const { a } = await twoMachinesInMemory(t);
  writeSettings(a, { host: 'Work Laptop' });

  const context = await sessionContextOf(a, worktreeOf(a));

  assert.match(context, new RegExp(`^Task ${SLUG} in \\S*/${SLUG} — `, 'm'));
});

test('with a "host" that is no label, the session start still ends by its deadline when git stalls', async (t) => {
  const a = machine(t, remote(t));
  await setUpAs(a, 'host-a');
  await startTask(a);
  writeSettings(a, { storage: 'git', host: 'Work Laptop' });
  // The pull uses up its time, and so leaves the ledgers a fifth of the hook's limit; git in the repo then hangs.
  stubGit(a, '*" fetch "*|*"worktree list"*', 'exec sleep 10');
  const hookMs = 2000;

  const began = Date.now();
  const ran = run(a, ['hook', 'session-start'], { cwd: worktreeOf(a), env: { ...quietEnv(a), ...shortLimits({ hookMs }) }, input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: worktreeOf(a) }) });
  const took = Date.now() - began;
  unstubGit(a);

  assert.equal(ran.status, 0, ran.stderr);
  // The hook's limit, and some time for node to start.
  assert.ok(took < hookMs + 2_000, `the session start took ${took} ms`);
});

// --------------------------------------------------------------------------------------- clones from before records

async function cloneBeforeActive(t: TestContext): Promise<{ bare: string; a: Machine }> {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpAs(a, 'host-a');
  const other = plainClone(a);
  writeFileSync(path.join(other, '.gitignore'), GITIGNORE_BEFORE_ACTIVE);
  git(a.h, other, 'commit', '--quiet', '--allow-empty', '-am', 'the .gitignore before active records');
  git(a.h, other, 'push', '--quiet', '--no-verify', 'origin', 'HEAD:main');
  await ledgerOkHere(a, 'store', 'sync');
  writeFileSync(hookFile(a), HOOK_BEFORE_ACTIVE);
  chmodSync(hookFile(a), 0o755);
  return { bare, a };
}

test('ledger store sync leaves the .gitignore as it is while a merge is in progress in the clone', async (t) => {
  const { a } = await cloneBeforeActive(t);
  writeFileSync(path.join(a.clone, '.git/MERGE_HEAD'), git(a.h, a.clone, 'rev-parse', 'HEAD'));

  const synced = needsOperator(await runHere(a, ['store', 'sync']));

  assert.match(synced, /A merge is in progress/);
  assert.equal(readFileSync(path.join(a.clone, '.gitignore'), 'utf8'), GITIGNORE_BEFORE_ACTIVE);
});

test('a clone made before active records is repaired by ledger store sync, which then pushes the record', async (t) => {
  const { bare, a } = await cloneBeforeActive(t);
  await startTask(a);

  await ledgerOkHere(a, 'store', 'sync');

  assert.ok(remoteFiles(bare).includes(recordOf()), 'the record is not on the remote');
  assert.equal(readFileSync(path.join(a.clone, '.gitignore'), 'utf8'), GITIGNORE);
  assert.equal(remoteText(bare, '.gitignore'), GITIGNORE.trimEnd());
});

test('a clone made before active records is repaired by the session start, so a manual git push of the record goes through its hook', async (t) => {
  const { bare, a } = await cloneBeforeActive(t);
  await startTask(a);

  await hookContextHere(a, a.app);
  const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');

  assert.equal(pushed.status, 0, pushed.stderr);
  assert.ok(remoteFiles(bare).includes(recordOf()), 'the record is not on the remote');
  assert.equal(readFileSync(path.join(a.clone, '.gitignore'), 'utf8'), GITIGNORE);
  assert.equal(remoteText(bare, '.gitignore'), GITIGNORE.trimEnd());
});

/** A clone of `m` that holds, as committed, the copy of a worktree ledger of `host` that git storage kept before active records. */
function withLegacyCopy(m: Machine, host: string): string {
  const copy = legacyCopyOf(host);
  mkdirSync(path.dirname(path.join(m.clone, copy)), { recursive: true });
  writeFileSync(path.join(m.clone, copy), ledgerText({ slug: SLUG, main: m.app, goal: 'A copy from before active records.' }));
  git(m.h, m.clone, 'add', '-f', '--', copy);
  git(m.h, m.clone, 'commit', '--quiet', '-m', 'a copy from before active records');
  return copy;
}

test('a copy of a worktree ledger from before active records is ignored by reads, and the first write removes it in its commit', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpAs(a, 'host-a');
  await ledgerOkHere(a, 'store', 'sync');
  const copy = withLegacyCopy(a, 'host-z');

  assert.deepEqual((await listed(a)).filter(({ slug }) => slug === SLUG), [], 'the copy is listed as a task');
  assert.notEqual((await runHere(a, ['show', SLUG])).status, 0, 'the copy is shown as a ledger');
  assert.ok(existsSync(path.join(a.clone, copy)), 'a read removed the copy');

  await ledgerOkHere(a, 'task', 'new', 'note', '--goal', 'The first write.');

  assert.equal(existsSync(path.join(a.clone, copy)), false, 'the write left the copy on disk');
  assert.equal(inHead(a, copy), false, 'the write left the copy in HEAD');
  assert.equal(inHead(a, `backlog/${APP}/note.json`), true);
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
  await ledgerOkHere(a, 'store', 'sync');
  assert.ok(!remoteFiles(bare).includes(copy), 'the removal of the copy is not pushed');
});

test('the first write removes only the copies of worktree ledgers from before active records, and keeps every other file and folder in active/', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpAs(a, 'host-a');
  await startTask(a);
  await ledgerOkHere(a, 'store', 'sync');
  const copy = withLegacyCopy(a, 'host-z');
  const kept = [`active/host-z/${APP}/notes.txt`, `active/host-z/${APP}/old/draft.md`, `active/${APP}/backup/${SLUG}.json`].map((file) => path.join(a.clone, file));
  for (const file of kept) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'kept by hand\n');
  }

  await ledgerOkHere(a, 'task', 'new', 'note', '--goal', 'The first write.');

  assert.equal(existsSync(path.join(a.clone, copy)), false, 'the write left the copy on disk');
  for (const file of kept) assert.equal(existsSync(file) && readFileSync(file, 'utf8'), 'kept by hand\n', file);
  assert.deepEqual((await listed(a)).filter(({ slug }) => slug === SLUG).map(({ place }) => place), ['active']);
});

// --------------------------------------------------------------------------------------------------------- secret scan

test('a token in an active record blocks its push: file:line is named, the token is not printed, the commit stays local', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpAs(a, 'host-a');
  const record = await startTask(a);
  await ledgerOkHere(a, 'store', 'sync');
  await ledgerOkHere(a, 'notes', 'note', `Use ${GITHUB_TOKEN} to log in.`, '--task', SLUG);
  const hit = `${recordOf()}:${lineOf(readFileSync(record, 'utf8'), GITHUB_TOKEN)}`;
  const before = remoteHead(bare);

  const synced = needsOperator(await runHere(a, ['store', 'sync']));
  const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');

  assert.ok(synced.includes(hit), synced);
  assert.notEqual(pushed.status, 0, 'git push was not blocked');
  assert.ok(pushed.stderr.includes(hit), pushed.stderr);
  assert.ok(!`${synced}${pushed.stderr}`.includes(GITHUB_TOKEN), 'the token is printed');
  assert.equal(remoteHead(bare), before);
  assert.ok(headText(a, recordOf()).includes(GITHUB_TOKEN), 'the note is not committed');
  assert.equal(JSON.parse(readFileSync(a.status, 'utf8')).problem, 'secret');
});

// ----------------------------------------------------------------------------------------------------------- reading

test('readTimedText reads no file through a symbolic link that replaced the file after it was checked', (t) => {
  const h = home(t);
  const [ledger, secret] = [path.join(h, 'ledger.md'), path.join(h, 'secret.md')];
  writeFileSync(ledger, 'the ledger\n');
  writeFileSync(secret, 'secret text\n');
  // readTimedText checks the file it opened with fstatSync, so the swap comes right after that check.
  const fstat = fs.fstatSync;
  let swapped = false;
  t.mock.method(fs, 'fstatSync', ((descriptor: number, options?: fs.StatOptions) => {
    const stat = fstat(descriptor, options);
    if (!swapped) {
      swapped = true;
      rmSync(ledger);
      symlinkSync(secret, ledger);
    }
    return stat;
  }) as typeof fs.fstatSync);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const read = readTimedText(ledger);

  assert.ok(swapped, 'the read never reached the point where the test swaps the file for a link');
  assert.equal(read?.text, 'the ledger\n');
});

// --------------------------------------------------------------------------------------------------------- host rename

/** Machine A, named host-a, with a started task, then renamed host-a-renamed; `shown` is the ledger as A printed it before. */
async function renamedHost(t: TestContext, before: (a: Machine, record: string) => void = () => {}) {
  const a = machine(t, remote(t));
  await setUpAs(a, 'host-a');
  const record = await startTask(a);
  before(a, record);
  const shown = await ledgerOkHere(a, 'show', SLUG);
  writeSettings(a, { storage: 'git', host: 'host-a-renamed' });
  return { a, record, shown };
}

/** renamedHost on a memory store with the fake git. `key` is the repo key of app. */
async function renamedHostInMemory(t: TestContext, before: (a: MemoryWorld, key: string) => void = () => {}) {
  const a = memorySetup(t);
  writeSettings(a, { host: 'host-a' });
  const app = a.repos.addRepo(path.join(a.h, 'repos', 'app'));
  const key = repoKeyOf(app);
  ok(await a.run(app, 'task', 'new', SLUG, '--goal', 'Users cannot log in.'));
  ok(await a.run(app, 'go', SLUG));
  before(a, key);
  const shown = ok(await a.run(app, 'show', SLUG));
  writeSettings(a, { host: 'host-a-renamed' });
  return { a: { ...a, app }, key, shown };
}

test('starting a task notes its host label in ~/.claude/ledger-hosts.json, outside the store', async (t) => {
  const { a } = await renamedHost(t);

  assert.deepEqual(JSON.parse(readFileSync(path.join(a.h, '.claude/ledger-hosts.json'), 'utf8')), ['host-a']);
  assert.equal(git(a.h, a.clone, 'ls-files', '--', '*ledger-hosts*'), '');
});

test('after "host" changes, this machine lists its task as active here, not as one on its old host', async (t) => {
  const { a } = await renamedHostInMemory(t);

  const entries = (JSON.parse(ok(await a.run(a.app, 'list', '--json'))) as { tasks: Listed[] }).tasks.filter(({ slug }) => slug === SLUG);

  assert.deepEqual(entries.map(({ status, place, host }) => ({ status, place, host })), [{ status: 'active', place: 'active', host: undefined }]);
});

test('after "host" changes, ledger show prints the ledger of a task of this machine without the read-only line', async (t) => {
  const { a, shown } = await renamedHostInMemory(t);

  const ran = await a.run(a.app, 'show', SLUG);

  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stderr, '');
  assert.equal(ran.stdout, shown);
});

test('after "host" changes, ledger show --repo from a folder outside the repo prints the ledger without the read-only line', async (t) => {
  const { a, key, shown } = await renamedHostInMemory(t);

  assert.equal(ok(await a.run(a.app, 'show', SLUG, '--repo', key)), shown);
  assert.equal(ok(await a.run(a.h, 'show', SLUG, '--repo', key)), shown);
});

test('after "host" changes, a task of this machine filed under an old repo key is listed as active here and shown without the read-only line', async (t) => {
  const { a, shown } = await renamedHostInMemory(t, (m, key) => {
    assert.ok(m.store.active.move(key, SLUG, 'app'), 'the record could not move to the old key');
    m.store.aliases.add('app', key);
  });

  const tasks = (JSON.parse(ok(await a.run(a.app, 'list', '--json'))) as { tasks: Listed[] }).tasks.filter(({ slug }) => slug === SLUG);

  assert.deepEqual(tasks.map(({ place, host }) => ({ place, host })), [{ place: 'active', host: undefined }]);
  assert.equal(ok(await a.run(a.app, 'show', SLUG)), shown);
});

test('after "host" changes, notes, park, go and retire of a task this machine started go through, and the first write names the new host', async (t) => {
  const { a, key } = await renamedHostInMemory(t);

  ok(await a.run(a.app, 'notes', 'note', 'Written after the rename.', '--task', SLUG));
  assert.match(a.store.active.read(key, SLUG)?.text ?? '', /^- host: host-a-renamed$/m);
  assert.deepEqual(JSON.parse(readFileSync(path.join(a.h, '.claude/ledger-hosts.json'), 'utf8')), ['host-a', 'host-a-renamed']);

  ok(await a.run(a.app, 'task', 'park', SLUG, '--reason', 'waits for review'));
  ok(await a.run(a.app, 'go', SLUG));
  ok(await a.run(a.app, 'task', 'retire', SLUG, '--force'));
  assert.equal(a.store.active.has(key, SLUG), false);
});

// ------------------------------------------------------------------------------------------------------ retire halfway

/** A started task of host-a on a memory store with the fake git; `worktree` is its worktree. */
async function startedInMemory(t: TestContext) {
  const a = memorySetup(t);
  writeSettings(a, { host: 'host-a' });
  const app = a.repos.addRepo(path.join(a.h, 'repos', 'app'));
  ok(await a.run(app, 'task', 'new', SLUG, '--goal', 'Users cannot log in.'));
  ok(await a.run(app, 'go', SLUG));
  const repo = a.fake.state.repos[app];
  return { ...a, app, key: repoKeyOf(app), repo, worktree: worktreeOf({ app }), buildFolder: path.join(fs.realpathSync(app), '.claude/worktrees/.build', SLUG) };
}

/** `run`, while git worktree remove deletes the whole worktree folder and then fails, as when git stops halfway. */
async function whileRemovalFails<T>(m: { fake: FakeGit; worktree: string }, retire: () => Promise<T>): Promise<T> {
  const previous = replaceGitForTests((folder, args, env, timeout) => {
    if (args[0] !== 'worktree' || args[1] !== 'remove') return m.fake.runner(folder, args, env, timeout);
    rmSync(m.worktree, { recursive: true, force: true });
    return { ok: false, stdout: '', stderr: 'fatal: refused by the test' };
  });
  try {
    return await retire();
  } finally {
    replaceGitForTests(previous);
  }
}

test('a plain ledger task retire finishes a retire whose worktree removal deleted the folder and then failed', async (t) => {
  const a = await startedInMemory(t);
  const first = await whileRemovalFails(a, () => a.run(a.app, 'task', 'retire', SLUG, '--force'));
  assert.notEqual(first.status, 0, first.stdout);
  assert.equal(existsSync(a.worktree), false, 'the stub left the worktree folder');

  const second = await a.run(a.app, 'task', 'retire', SLUG);

  assert.equal(second.status, 0, second.stderr);
  assert.equal(a.store.active.has(a.key, SLUG), false, 'the record is left');
  assert.deepEqual(a.store.archive.list(a.key).map(({ name }) => name), [`${today()}-${SLUG}`]);
});

/** A started task whose forced retire archived it, then failed in a worktree removal that deleted the whole folder. */
async function retiredHalfway(t: TestContext, { unmerged = false } = {}) {
  const a = await startedInMemory(t);
  if (unmerged) {
    const base = a.repo.refs?.[`refs/heads/${SLUG}`] ?? assert.fail(`no branch ${SLUG}`);
    const work = 'a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9';
    a.repo.commits = { ...a.repo.commits, [work]: { subject: 'work', date: '2026-11-02', parent: base } };
    a.repo.refs = { ...a.repo.refs, [`refs/heads/${SLUG}`]: work };
  }
  mkdirSync(path.join(a.buildFolder, 'Debug-sim'), { recursive: true });
  assert.notEqual((await whileRemovalFails(a, () => a.run(a.app, 'task', 'retire', SLUG, '--force'))).status, 0, 'the first retire went through');
  assert.equal(existsSync(a.worktree), false, 'the stub left the worktree folder');
  return a;
}

const branchExists = (a: { repo: FakeRepo }, branch: string): boolean => a.repo.refs?.[`refs/heads/${branch}`] !== undefined;

/** Whether git still lists the worktree of the task, which a prune drops once its folder is gone. */
const stillListed = (a: { repo: FakeRepo; worktree: string }): boolean => (a.repo.worktrees ?? []).some(({ path: at }) => at === a.worktree);

test('a plain rerun of a retire whose worktree folder is gone prunes the worktree, deletes the merged branch and the build folder', async (t) => {
  const a = await retiredHalfway(t);
  assert.ok(branchExists(a, SLUG), 'the first retire deleted the branch');
  assert.ok(stillListed(a), 'the first retire pruned the worktree');

  const rerun = await a.run(a.app, 'task', 'retire', SLUG);

  assert.equal(rerun.status, 0, rerun.stderr);
  assert.equal(stillListed(a), false, 'the worktree is not pruned');
  assert.equal(branchExists(a, SLUG), false, 'the merged branch is kept');
  assert.match(rerun.stdout, new RegExp(`^deleted  branch ${SLUG}$`, 'm'));
  assert.ok(rerun.stdout.includes(`deleted  ${a.buildFolder}`), rerun.stdout);
});

test('a plain rerun of a retire whose worktree folder is gone keeps an unmerged branch and names it', async (t) => {
  const a = await retiredHalfway(t, { unmerged: true });

  const rerun = await a.run(a.app, 'task', 'retire', SLUG);

  assert.equal(rerun.status, 0, rerun.stderr);
  assert.equal(stillListed(a), false, 'the worktree is not pruned');
  assert.ok(branchExists(a, SLUG), 'the unmerged branch was deleted');
  assert.equal(linesWith(rerun.stdout, `kept     branch ${SLUG}, because it is not merged`).length, 1, rerun.stdout);
});

test('a plain rerun of a retire whose worktree folder is gone keeps the branch once another worktree has it checked out', async (t) => {
  const a = await retiredHalfway(t);
  assert.ok(a.fake.runner(a.app, ['worktree', 'prune'], process.env).ok, 'the worktree could not be pruned');
  const reused = path.join(a.h, 'reused');
  mkdirSync(reused);
  a.repo.worktrees = [...(a.repo.worktrees ?? []), { path: reused, branch: SLUG }];

  const rerun = await a.run(a.app, 'task', 'retire', SLUG);

  assert.equal(rerun.status, 0, rerun.stderr);
  assert.ok(branchExists(a, SLUG), 'the branch checked out in another worktree was deleted');
  assert.match(rerun.stdout, new RegExp(`^kept     branch ${SLUG}, because .*${reused}`, 'm'));
  assert.equal(a.store.active.has(a.key, SLUG), false, 'the record is left');
});

test('a plain rerun finishes the branch and the build folder of a retire that stopped as it deleted the branch', async (t) => {
  const a = machine(t, remote(t));
  await setUpAs(a, 'host-a');
  await startTask(a);
  const buildFolder = path.join(fs.realpathSync(a.app), '.claude/worktrees/.build', SLUG);
  mkdirSync(path.join(buildFolder, 'Debug-sim'), { recursive: true });
  // The retire stops for good there, as when its process is killed.
  // exit: without it the stub outlives its parent and still runs the real git, racing the check below.
  stubGit(a, '*"update-ref -d"*', 'kill -9 $PPID; exit 137');
  try {
    assert.notEqual(run(a, ['task', 'retire', SLUG]).status, 0, 'the first retire went through');
  } finally {
    unstubGit(a);
  }
  assert.equal(gitRan(a.h, a.app, 'rev-parse', '--verify', '--quiet', `refs/heads/${SLUG}`).status, 0, 'the first retire deleted the branch');

  const rerun = await runHere(a, ['task', 'retire', SLUG]);

  assert.equal(rerun.status, 0, rerun.stderr);
  assert.notEqual(gitRan(a.h, a.app, 'rev-parse', '--verify', '--quiet', `refs/heads/${SLUG}`).status, 0, 'the merged branch is kept');
  assert.ok(rerun.stdout.includes(`deleted  ${buildFolder}`), rerun.stdout);
  assert.equal(existsSync(path.join(a.clone, recordOf())), false, 'the record is left');
});

test('a plain retire of a task of this machine whose worktree folder is gone still needs --force when the archive holds no copy of it', async (t) => {
  const a = await startedInMemory(t);
  assert.ok(a.fake.runner(a.app, ['worktree', 'remove', '--force', a.worktree], process.env).ok, 'the worktree could not be removed');

  const refused = needsOperator(await a.run(a.app, 'task', 'retire', SLUG));

  assert.match(refused, /--force/);
  assert.ok(a.store.active.has(a.key, SLUG), 'the record is gone');
});

test('a plain retire of a task of this machine whose worktree folder is gone still needs --force when its archive copy holds other text', async (t) => {
  const a = await retiredHalfway(t);
  assert.ok(a.store.active.update(a.key, SLUG, (markdown) => markdown.replace('## Next step\n', '## Next step\nA line written after the archive copy.\n')));
  assert.match(a.store.active.read(a.key, SLUG)?.text ?? '', /A line written after the archive copy/);

  const refused = needsOperator(await a.run(a.app, 'task', 'retire', SLUG));

  assert.match(refused, /--force/);
  assert.ok(a.store.active.has(a.key, SLUG), 'the record is gone');
});

test('a plain rerun with --json of a retire whose worktree folder is gone gives its place as active', async (t) => {
  const a = await retiredHalfway(t);

  const retired = JSON.parse(ok(await a.run(a.app, 'task', 'retire', SLUG, '--json'))) as { place: string };

  assert.equal(retired.place, 'active');
});

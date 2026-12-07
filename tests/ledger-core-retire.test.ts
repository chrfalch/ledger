import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { REPO, snapshot } from './helpers.js';
import { activeFile, archivedTask, asCli, backlogTask, git, home, LEDGER_BIN, ledger, ledgerText, lineWith, ok, putActive, readLedgerFile, repoKeyOf, repository, runInProcessWith, spawn, storeFolder, THIS_HOST, worktreeTask, writeLedgerFile, type Ran } from './ledger-core-fixtures.js';
import { Failure } from '../tools/ledger/failure.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { executeRetire, planRetire, readRetire } from '../tools/ledger/retire.js';
import { shellWord, type Context } from '../tools/ledger/write.js';

/** A HOME with the repo ~/repos/app, whose untracked .claude/ folders git ignores, as a real repo's .gitignore does. */
function setup(t: TestContext) {
  const h = home(t);
  const app = repository(h, path.join(h, 'repos/app'));
  writeFileSync(path.join(app, '.git/info/exclude'), '.claude/\n');
  return { h, app };
}

const read = readLedgerFile;
const worktreeOf = (main: string, slug: string): string => path.join(main, '.claude/worktrees', slug);
const archiveFolder = (h: string, main: string): string => storeFolder(h, 'ledger-archive', main);
const archiveList = (h: string, main: string): string[] => (existsSync(archiveFolder(h, main)) ? readdirSync(archiveFolder(h, main)).sort() : []);
const buildRoot = (main: string): string => path.join(realpathSync(main), '.claude/worktrees/.build');

function today(): string {
  const date = new Date();
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
}

/** Replaces the `gh` on PATH with a shell script. */
function stubGh(h: string, script: string): void {
  const file = path.join(h, 'stub-bin/gh');
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
}

const mergedPr = (h: string, head: string): void => stubGh(h, `echo '[{"number":7,"headRefOid":"${head}"}]'`);
const noPr = (h: string): void => stubGh(h, "echo '[]'");

function failed(ran: Ran, pattern: RegExp, status = 1): void {
  assert.equal(ran.status, status, `exit ${status} expected; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.match(ran.stderr, pattern);
}

/** A refusal only a person can lift exits 6, so an agent asks the operator rather than adding --force. */
const needsOperator = (ran: Ran, pattern: RegExp): void => failed(ran, pattern, 6);

/** A commit on the worktree's branch, so it is one commit ahead of origin/main. */
function commitIn(h: string, worktree: string, name = 'work.txt'): string {
  writeFileSync(path.join(worktree, name), 'work\n');
  git(h, worktree, 'add', name);
  git(h, worktree, 'commit', '--quiet', '-m', `add ${name}`);
  return git(h, worktree, 'rev-parse', 'HEAD');
}

test('ledger retire --help names the slug, --dry-run and --force', (t) => {
  const { h } = setup(t);
  const stdout = ok(ledger(h, h, 'task', 'retire', '--help'));
  assert.match(stdout, /^Usage: ledger task retire \[options\] \[slug\]/m);
  for (const pattern of [/--dry-run/, /--force/]) assert.match(stdout, pattern);
  assert.match(ok(ledger(h, h, 'task', '--help')), /^\s+retire\b/m);
});

test('ledger retire with no slug retires the task of the worktree it runs in: archive copy, worktree gone, branch deleted', (t) => {
  const { h, app } = setup(t);
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  const text = read(file);
  const worktree = worktreeOf(app, 'fix-login');
  const stdout = ok(ledger(h, worktree, 'task', 'retire'));
  const copy = path.join(archiveFolder(h, app), `${today()}-fix-login.json`);
  assert.equal(read(copy), text);
  assert.match(stdout, new RegExp(`archived ${copy.replaceAll('/', '\\/')}`));
  assert.equal(existsSync(worktree), false);
  assert.match(stdout, /deleted +branch me\/fix-login/);
  assert.equal(git(h, app, 'branch', '--list', 'me/fix-login'), '');
});

test('ledger retire names the archive copy after the ledger title, not the branch or folder', (t) => {
  const { h, app } = setup(t);
  const worktree = worktreeOf(app, 'wip');
  git(h, app, 'worktree', 'add', '--quiet', '-b', 'me/wip', worktree, 'main');
  putActive(h, app, 'login-fix', ledgerText({ slug: 'login-fix', worktree, branch: 'me/wip' }));
  ok(ledger(h, app, 'task', 'retire', 'login-fix'));
  assert.deepEqual(archiveList(h, app), [`${today()}-login-fix.json`]);
});

test('ledger retire adds -2 when the day already has a different copy of that name', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  mkdirSync(archiveFolder(h, app), { recursive: true });
  writeFileSync(path.join(archiveFolder(h, app), `${today()}-fix-login.md`), 'an older task with the same slug\n');
  ok(ledger(h, app, 'task', 'retire', 'fix-login'));
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login-2.json`, `${today()}-fix-login.md`]);
});

test('ledger retire finds an identical copy already in the archive and archives once', (t) => {
  const { h, app } = setup(t);
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  mkdirSync(archiveFolder(h, app), { recursive: true });
  const earlier = path.join(archiveFolder(h, app), '2026-01-02-fix-login.md');
  writeFileSync(earlier, read(file));
  const stdout = ok(ledger(h, app, 'task', 'retire', 'fix-login'));
  assert.match(stdout, new RegExp(`already archived ${earlier.replaceAll('/', '\\/')}`));
  assert.deepEqual(archiveList(h, app), ['2026-01-02-fix-login.md']);
  assert.equal(existsSync(worktreeOf(app, 'fix-login')), false);
});

test('ledger retire copies .claude/evidence next to the archive copy, under the same name', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  writeFileSync(path.join(evidence, 'logs/build.log'), 'built\n');
  const stdout = ok(ledger(h, app, 'task', 'retire', 'fix-login'));
  const copied = path.join(archiveFolder(h, app), `${today()}-fix-login`);
  assert.equal(read(path.join(copied, 'red.txt')), 'failing\n');
  assert.equal(read(path.join(copied, 'logs/build.log')), 'built\n');
  assert.match(stdout, /archived evidence /);
});

/** A worktree with evidence whose first retire archives it and then fails, because git refuses to remove a locked worktree. */
function retiredOnceLocked(t: TestContext) {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  const evidence = path.join(worktree, '.claude/evidence');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  git(h, app, 'worktree', 'lock', worktree);
  failed(ledger(h, app, 'task', 'retire', 'fix-login'), new RegExp(`^Could not remove the worktree [^]*run ${retireCommand} again once git can remove the worktree\\.$`, 'm'));
  assert.ok(existsSync(worktree));
  git(h, app, 'worktree', 'unlock', worktree);
  return { h, app, worktree, evidence };
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const retireCommand = `${escapeRegExp(shellWord(LEDGER_BIN))} task retire`;

/**
 * The remedy names no file operation, so it holds for every store: it lists the archived evidence with show, through
 * the bin/ledger path, which runs without `ledger` on PATH.
 */
const differs = new RegExp(
  `^Not retired: .*\\.(md|json) is archived already, but its evidence differs from .*/\\.claude/evidence/\\. See what is archived in .*/ with \`${escapeRegExp(shellWord(LEDGER_BIN))} show \\d{4}-\\d{2}-\\d{2}-fix-login --evidence\`, then make the two match and run ${retireCommand} again\\.$`,
  'm',
);

test('ledger retire runs again after git could not remove the worktree: the same evidence is archived already, so it goes on with one archive copy', (t) => {
  const { h, app, worktree } = retiredOnceLocked(t);
  const ran = ledger(h, app, 'task', 'retire', 'fix-login');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /^already archived /m);
  assert.doesNotMatch(ran.stderr, /evidence/);
  assert.equal(existsSync(worktree), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login`, `${today()}-fix-login.json`]);
  assert.equal(read(path.join(archiveFolder(h, app), `${today()}-fix-login/red.txt`)), 'failing\n');
});

test('ledger retire refuses, even with --force, a rerun whose worktree got more evidence after the archive copy', (t) => {
  const { h, app, worktree, evidence } = retiredOnceLocked(t);
  writeFileSync(path.join(evidence, 'later.txt'), 'added after the first run\n');
  for (const flags of [[], ['--force']]) {
    needsOperator(ledger(h, app, 'task', 'retire', 'fix-login', ...flags), differs);
    assert.ok(existsSync(path.join(evidence, 'later.txt')));
    assert.ok(existsSync(worktree));
    assert.deepEqual(archiveList(h, app), [`${today()}-fix-login`, `${today()}-fix-login.json`]);
  }
});

test('ledger retire refuses, even with --force, an identical archive copy that has no evidence while the worktree has some, and changes nothing', (t) => {
  const { h, app } = setup(t);
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  mkdirSync(archiveFolder(h, app), { recursive: true });
  writeFileSync(path.join(archiveFolder(h, app), '2026-01-02-fix-login.md'), read(file));
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  for (const flags of [[], ['--force']]) {
    needsOperator(ledger(h, app, 'task', 'retire', 'fix-login', ...flags), differs);
    assert.ok(existsSync(file));
    assert.deepEqual(archiveList(h, app), ['2026-01-02-fix-login.md']);
  }
});

test('ledger retire quotes the archive name as one shell word in the show command it names', (t) => {
  const { h, app } = setup(t);
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  mkdirSync(archiveFolder(h, app), { recursive: true });
  writeFileSync(path.join(archiveFolder(h, app), "2026-01-02-fix login's copy.md"), read(file));
  mkdirSync(path.join(worktreeOf(app, 'fix-login'), '.claude/evidence'));
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), '.claude/evidence/red.txt'), 'failing\n');
  const name = escapeRegExp(shellWord("2026-01-02-fix login's copy"));
  needsOperator(ledger(h, app, 'task', 'retire', 'fix-login'), new RegExp(`with \`${escapeRegExp(shellWord(LEDGER_BIN))} show ${name} --evidence\`, then make the two match`));
});

/**
 * The bin/ledger of a copy of this checkout in a folder whose name has a space. The copy's node_modules links to every
 * package this checkout resolves, so bin/ledger finds its install and does not run npm ci.
 */
function spacedLedgerBin(h: string): string {
  const checkout = path.join(h, 'ledger checkout');
  for (const folder of ['bin', 'tools']) cpSync(path.join(REPO, folder), path.join(checkout, folder), { recursive: true });
  copyFileSync(path.join(REPO, 'package.json'), path.join(checkout, 'package.json'));
  const modules = path.join(checkout, 'node_modules');
  mkdirSync(modules);
  const folders = packageFolders(REPO);
  for (const found of folders) {
    for (const name of readdirSync(found)) if (!existsSync(path.join(modules, name))) symlinkSync(path.join(found, name), path.join(modules, name));
  }
  assert.ok(existsSync(path.join(modules, '.package-lock.json')), `No node_modules/.package-lock.json in ${folders.join(', ') || REPO}: run npm ci.`);
  return path.join(checkout, 'bin/ledger');
}

/**
 * The node_modules folders the packages of the checkout at `repo` resolve from, nearest first. A worktree inside its
 * main checkout also finds those of the folders up to the main checkout, but none above it count. A worktree elsewhere,
 * or a submodule, has only its own.
 */
function packageFolders(repo: string): string[] {
  const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repo, encoding: 'utf8' }).trim();
  const main = path.dirname(realpathSync(commonDir));
  const start = realpathSync(repo);
  const insideMain = isWithin(start, main);
  const folders: string[] = [];
  for (let folder = start; ; folder = path.dirname(folder)) {
    const found = path.join(folder, 'node_modules');
    if (existsSync(found)) folders.push(found);
    if (!insideMain || folder === main) return folders;
  }
}

const isWithin = (folder: string, ancestor: string): boolean => {
  const relative = path.relative(ancestor, folder);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

test('a folder is within itself and its ancestors, the root among them, and not within a sibling that shares its prefix', () => {
  assert.equal(isWithin('/repos/app', '/repos/app'), true);
  assert.equal(isWithin('/repos/app/.claude/worktrees/wt', '/repos/app'), true);
  assert.equal(isWithin('/repos/app/.claude/worktrees/wt', '/'), true);
  assert.equal(isWithin('/', '/'), true);
  assert.equal(isWithin('/repos/app2', '/repos/app'), false);
  assert.equal(isWithin('/repos', '/repos/app'), false);
});

test('the package folders of a checkout stop at its main checkout, the parent of the git common dir', (t) => {
  const { app } = setup(t);
  mkdirSync(path.join(path.dirname(app), 'node_modules/outside'), { recursive: true });
  mkdirSync(path.join(app, 'node_modules/inside'), { recursive: true });
  const worktree = path.join(app, '.claude/worktrees/wt');
  mkdirSync(worktree, { recursive: true });
  assert.deepEqual(packageFolders(worktree).map((folder) => realpathSync(folder)), [realpathSync(path.join(app, 'node_modules'))]);
});

test('the package folders of a worktree outside its main checkout are its own node_modules alone', (t) => {
  const { h, app } = setup(t);
  mkdirSync(path.join(h, 'node_modules/outside'), { recursive: true });
  const worktree = path.join(h, 'elsewhere/wt');
  git(h, app, 'worktree', 'add', '--quiet', '-b', 'elsewhere', worktree);
  mkdirSync(path.join(worktree, 'node_modules/own'), { recursive: true });
  assert.deepEqual(packageFolders(worktree), [path.join(worktree, 'node_modules')]);
});

test('ledger retire names its own bin/ledger in what to run, quoted as one shell word when its path has a space', (t) => {
  const { h, app } = setup(t);
  const bin = spacedLedgerBin(h);
  const command = escapeRegExp(shellWord(bin));
  failed(spawn(h, h, bin, ['task', 'retire', 'fix-login']), new RegExp(`is not inside a git repository\\. Run ${command} task retire in the repo of the task\\.$`, 'm'));
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  mkdirSync(archiveFolder(h, app), { recursive: true });
  writeFileSync(path.join(archiveFolder(h, app), '2026-01-02-fix-login.md'), read(file));
  mkdirSync(path.join(worktreeOf(app, 'fix-login'), '.claude/evidence'));
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), '.claude/evidence/red.txt'), 'failing\n');
  needsOperator(spawn(h, app, bin, ['task', 'retire', 'fix-login']), new RegExp(`with \`${command} show 2026-01-02-fix-login --evidence\`, then make the two match`));
});

test('ledger retire stops with a message, and no stack trace, when the archive copy cannot be written; it retires once the cause is fixed', { skip: process.getuid?.() === 0 }, (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  const evidence = path.join(worktree, '.claude/evidence');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  const archive = archiveFolder(h, app);
  mkdirSync(archive, { recursive: true });
  chmodSync(archive, 0o555);
  try {
    const first = ledger(h, app, 'task', 'retire', 'fix-login');
    failed(first, new RegExp(`^Could not archive fix-login: .*Fix the cause, then run ${retireCommand} again\\.$`, 'm'));
    assert.doesNotMatch(first.stderr, /^\s+at /m);
    assert.ok(first.stderr.includes(path.join(archive, `${today()}-fix-login.json`)), first.stderr);
    assert.ok(existsSync(worktree));
  } finally {
    chmodSync(archive, 0o755);
  }
  ok(ledger(h, app, 'task', 'retire', 'fix-login'));
  assert.equal(read(path.join(archive, `${today()}-fix-login/red.txt`)), 'failing\n');
});

test('ledger retire refuses, even with --force, an evidence file it cannot read, and the dry run names it', { skip: process.getuid?.() === 0 }, (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  const secret = path.join(evidence, 'logs/secret.txt');
  writeFileSync(secret, 'secret\n');
  chmodSync(secret, 0o000);
  t.after(() => existsSync(secret) && chmodSync(secret, 0o644));
  const plan = ok(ledger(h, app, 'task', 'retire', 'fix-login', '--dry-run'));
  assert.match(plan, /^It cannot be retired, not even with --force: .*\/\.claude\/evidence\/logs\/secret\.txt cannot be read \(EACCES\)/m);
  refusedEvenForced(h, app, new RegExp(`^Not retired: .*\\/\\.claude\\/evidence\\/logs\\/secret\\.txt cannot be read \\(EACCES\\), so the evidence cannot be archived\\. Make it readable, then run ${retireCommand} again\\.$`, 'm'));
});

test('ledger retire archives a relative symbolic link in the evidence as the same relative link', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  symlinkSync('red.txt', path.join(evidence, 'latest'));
  ok(ledger(h, app, 'task', 'retire', 'fix-login'));
  const copied = path.join(archiveFolder(h, app), `${today()}-fix-login`);
  assert.equal(readlinkSync(path.join(copied, 'latest')), 'red.txt');
  assert.equal(read(path.join(copied, 'latest')), 'failing\n');
});

/** Retire refuses, even with --force, and leaves the worktree and the archive as they were. */
function refusedEvenForced(h: string, app: string, pattern: RegExp): void {
  for (const flags of [[], ['--force']]) {
    needsOperator(ledger(h, app, 'task', 'retire', 'fix-login', ...flags), pattern);
    assert.ok(existsSync(activeFile(h, app, 'fix-login')));
    assert.deepEqual(archiveList(h, app), []);
  }
}

const outsideLink = (link: string): RegExp =>
  new RegExp(`^Not retired: ${link.replaceAll('/', '\\/')} is a symbolic link to .*, outside .*\\/\\.claude\\/evidence\\/\\. Replace it with the (file|folder) it points to, then run ${retireCommand} again\\.$`, 'm');

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

const textStepsOut = (link: string, target: string, inside: string): RegExp =>
  new RegExp(
    `^Not retired: the symbolic link ${escaped(link)} in .*\\/\\.claude\\/evidence\\/ has the text ${escaped(target)}, which steps outside the evidence folder\\. ` +
      `The link would break in the archive\\. Change its text to ${escaped(inside)}, then run ${retireCommand} again\\.$`,
    'm',
  );

const linksToEvidence = (link: string): RegExp =>
  new RegExp(`^Not retired: the symbolic link ${escaped(link)} in .*\\/\\.claude\\/evidence\\/ points to the evidence folder itself, so it makes a loop\\. Remove the link, then run ${retireCommand} again\\.$`, 'm');

const linksToHolder = (link: string, holder: string): RegExp =>
  new RegExp(`^Not retired: the symbolic link ${escaped(link)} in .*\\/\\.claude\\/evidence\\/ points to the folder ${escaped(holder)}, which holds it, so it makes a loop\\. Remove the link, then run ${retireCommand} again\\.$`, 'm');

const pointsOutside = (link: string, target: string): RegExp =>
  new RegExp(
    `^Not retired: the symbolic link ${escaped(link)} in .*\\/\\.claude\\/evidence\\/ points to ${escaped(target)}, outside the evidence folder\\. Replace it with the file it points to, then run ${retireCommand} again\\.$`,
    'm',
  );

test('ledger retire refuses, even with --force, a .claude/evidence that is itself a symbolic link', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  mkdirSync(path.join(worktree, '.claude/logs'));
  writeFileSync(path.join(worktree, '.claude/logs/red.txt'), 'failing\n');
  symlinkSync('logs', path.join(worktree, '.claude/evidence'));
  refusedEvenForced(h, app, outsideLink(path.join(worktree, '.claude/evidence')));
});

test('ledger retire refuses, even with --force, evidence with a link that leaves the folder, dangling or not; it names the first one', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  const evidence = path.join(worktree, '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  writeFileSync(path.join(worktree, '.claude/outside.txt'), 'outside\n');
  symlinkSync('../red.txt', path.join(evidence, 'logs/inside'));
  symlinkSync('../../outside.txt', path.join(evidence, 'logs/out'));
  refusedEvenForced(h, app, pointsOutside('logs/out', '../../outside.txt'));
  rmSync(path.join(evidence, 'logs/out'));
  symlinkSync('../../nowhere/gone.txt', path.join(evidence, 'logs/gone'));
  refusedEvenForced(h, app, pointsOutside('logs/gone', '../../nowhere/gone.txt'));
});

test('ledger retire refuses, even with --force, evidence it cannot read: the folder itself or a folder inside it', { skip: process.getuid?.() === 0 }, (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  writeFileSync(path.join(evidence, 'logs/build.log'), 'built\n');
  const unreadable = new RegExp(`^Not retired: .*\\/\\.claude\\/evidence(\\/logs)? cannot be read .*Make it readable, then run ${retireCommand} again\\.$`, 'm');
  for (const folder of [evidence, path.join(evidence, 'logs')]) {
    chmodSync(folder, 0o000);
    try {
      refusedEvenForced(h, app, unreadable);
    } finally {
      chmodSync(folder, 0o755);
    }
  }
});

test('ledger retire refuses, even with --force, a link whose text leaves the evidence folder, though it lands inside it now: absolute, or out and back in', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'b'), 'failing\n');
  symlinkSync('../evidence/b', path.join(evidence, 'a'));
  refusedEvenForced(h, app, textStepsOut('a', '../evidence/b', 'b'));
  rmSync(path.join(evidence, 'a'));
  symlinkSync(path.join(evidence, 'b'), path.join(evidence, 'c'));
  refusedEvenForced(h, app, textStepsOut('c', path.join(evidence, 'b'), 'b'));
});

test('ledger retire refuses, even with --force, a link in a subfolder whose text steps above the evidence folder and back in', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  writeFileSync(path.join(evidence, 'b'), 'failing\n');
  symlinkSync('../../evidence/b', path.join(evidence, 'logs/a'));
  refusedEvenForced(h, app, textStepsOut('logs/a', '../../evidence/b', '../b'));
});

test('ledger retire archives a link in a subfolder whose text steps up only inside the evidence folder, as the same link', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  writeFileSync(path.join(evidence, 'logs/b'), 'failing\n');
  symlinkSync('../logs/b', path.join(evidence, 'logs/a'));
  ok(ledger(h, app, 'task', 'retire', 'fix-login'));
  const copied = path.join(archiveFolder(h, app), `${today()}-fix-login`);
  assert.equal(readlinkSync(path.join(copied, 'logs/a')), '../logs/b');
  assert.equal(read(path.join(copied, 'logs/a')), 'failing\n');
});

test('ledger retire refuses, even with --force, a link to the evidence folder itself', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  symlinkSync('..', path.join(evidence, 'logs/up'));
  refusedEvenForced(h, app, linksToEvidence('logs/up'));
  unlinkSync(path.join(evidence, 'logs/up'));
  symlinkSync('.', path.join(evidence, 'here'));
  refusedEvenForced(h, app, linksToEvidence('here'));
});

test('ledger retire refuses, even with --force, a link to any folder that holds it, by its text or by where it lands', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs/x'), { recursive: true });
  writeFileSync(path.join(evidence, 'logs/build.log'), 'built\n');
  const cases: [link: string, target: string][] = [
    ['logs/a', '../../evidence/logs'],
    ['logs/x/a', '..'],
    ['logs/up', '.'],
  ];
  for (const [link, target] of cases) {
    symlinkSync(target, path.join(evidence, link));
    refusedEvenForced(h, app, linksToHolder(link, 'logs'));
    unlinkSync(path.join(evidence, link));
  }
});

test('ledger retire refuses, even with --force, evidence that holds a FIFO, before it copies or removes anything', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  const evidence = path.join(worktree, '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  execFileSync('mkfifo', [path.join(evidence, 'logs/pipe')]);
  const ledgerBefore = read(activeFile(h, app, 'fix-login'));
  refusedEvenForced(h, app, new RegExp(`^Not retired: logs\\/pipe in .*\\/\\.claude\\/evidence\\/ is not a file, a folder or a symbolic link\\. Move it out of the evidence folder, then run ${retireCommand} again\\.$`, 'm'));
  assert.equal(read(activeFile(h, app, 'fix-login')), ledgerBefore);
  assert.ok(lstatSync(path.join(evidence, 'logs/pipe')).isFIFO());
  assert.equal(read(path.join(evidence, 'red.txt')), 'failing\n');
});

test('ledger retire refuses, even with --force, a .claude/evidence that is not a folder', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), '.claude/evidence'), 'a file, not a folder\n');
  refusedEvenForced(h, app, new RegExp(`^Not retired: .*\\/\\.claude\\/evidence is not a folder, and evidence must be a folder\\..*then run ${retireCommand} again\\.$`, 'm'));
});

test('ledger retire refuses, even with --force, evidence in a folder it can list but not search', { skip: process.getuid?.() === 0 }, (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  writeFileSync(path.join(evidence, 'logs/build.log'), 'built\n');
  for (const folder of [evidence, path.join(evidence, 'logs')]) {
    chmodSync(folder, 0o444);
    try {
      refusedEvenForced(h, app, new RegExp(`^Not retired: .*\\/\\.claude\\/evidence(\\/logs)? cannot be read .*Make it readable, then run ${retireCommand} again\\.$`, 'm'));
    } finally {
      chmodSync(folder, 0o755);
    }
  }
});

test('ledger retire never attaches a leftover evidence folder to a new copy: a taken folder name takes the next -N', (t) => {
  const { h, app } = setup(t);
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  const leftover = path.join(archiveFolder(h, app), `${today()}-fix-login`);
  mkdirSync(leftover, { recursive: true });
  writeFileSync(path.join(leftover, 'old.txt'), 'from an earlier run\n');
  const text = read(file);
  ok(ledger(h, app, 'task', 'retire', 'fix-login'));
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login`, `${today()}-fix-login-2.json`]);
  assert.equal(read(path.join(archiveFolder(h, app), `${today()}-fix-login-2.json`)), text);
  assert.deepEqual(readdirSync(leftover), ['old.txt']);
});

test('ledger retire refuses uncommitted changes without --force, and --force retires anyway', (t) => {
  const { h, app } = setup(t);
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'scratch.txt'), 'not committed\n');
  needsOperator(ledger(h, app, 'task', 'retire', 'fix-login'), /^Not retired: it has 1 uncommitted change\. Add --force to retire it anyway\. Uncommitted changes are lost with the worktree\.$/m);
  assert.ok(existsSync(file));
  assert.deepEqual(archiveList(h, app), []);
  ok(ledger(h, app, 'task', 'retire', 'fix-login', '--force'));
  assert.equal(existsSync(worktreeOf(app, 'fix-login')), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login.json`]);
});

test('ledger retire refuses an unmerged branch without --force; --force retires and keeps the branch', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const head = commitIn(h, worktreeOf(app, 'fix-login'));
  noPr(h);
  needsOperator(ledger(h, app, 'task', 'retire', 'fix-login'), /^Not retired: its branch is not merged\. Add --force/m);
  assert.ok(existsSync(worktreeOf(app, 'fix-login')));
  const stdout = ok(ledger(h, app, 'task', 'retire', 'fix-login', '--force'));
  assert.match(stdout, /kept +branch me\/fix-login, because it is not merged/);
  assert.equal(git(h, app, 'rev-parse', 'me/fix-login'), head);
});

test('ledger retire lists every reason together when a worktree is both dirty and unmerged', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  commitIn(h, worktreeOf(app, 'fix-login'));
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'a.txt'), 'x');
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'b.txt'), 'x');
  noPr(h);
  needsOperator(ledger(h, app, 'task', 'retire', 'fix-login'), /^Not retired: it has 2 uncommitted changes; its branch is not merged\. Add --force/m);
});

/** Ignores `patterns` in every checkout of the repo, as a .gitignore would, without changing a tracked file. */
function ignoreIn(app: string, patterns: string[]): void {
  writeFileSync(path.join(app, '.git/info/exclude'), ['.claude/', ...patterns, ''].join('\n'));
}

test('ledger retire refuses ignored files that would be deleted, names them, and keeps the worktree; --force retires anyway', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  ignoreIn(app, ['.env.local', 'node_modules/']);
  const worktree = worktreeOf(app, 'fix-login');
  writeFileSync(path.join(worktree, '.env.local'), 'SECRET=1\n');
  mkdirSync(path.join(worktree, 'node_modules'));
  writeFileSync(path.join(worktree, 'node_modules/x.js'), '');
  needsOperator(
    ledger(h, app, 'task', 'retire', 'fix-login'),
    /^Not retired: it holds 1 ignored file or folder that would be deleted: \.env\.local\. Add --force to retire it anyway\. Ignored files are lost with the worktree\.$/m,
  );
  assert.ok(existsSync(path.join(worktree, '.env.local')));
  assert.deepEqual(archiveList(h, app), []);
  ok(ledger(h, app, 'task', 'retire', 'fix-login', '--force'));
  assert.equal(existsSync(worktree), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login.json`]);
});

test('ledger retire does not count ignored files that come back on their own: build and package folders, .DS_Store, logs', (t) => {
  const { h, app } = setup(t);
  // Tracked files in ios/ and packages/a/, as in a real app, so git lists the ignored folders inside them, not the folders.
  for (const file of ['ios/Podfile', 'packages/a/package.json']) {
    mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
    writeFileSync(path.join(app, file), '');
    git(h, app, 'add', file);
  }
  git(h, app, 'commit', '--quiet', '-m', 'app');
  git(h, app, 'push', '--quiet', 'origin', 'main');
  worktreeTask(h, app, { slug: 'fix-login' });
  ignoreIn(app, ['node_modules/', 'build/', 'Pods/', 'dist/', '.DS_Store', '*.log', '*.tsbuildinfo']);
  const worktree = worktreeOf(app, 'fix-login');
  for (const folder of ['node_modules', 'build', 'ios/Pods', 'packages/a/dist']) {
    mkdirSync(path.join(worktree, folder), { recursive: true });
    writeFileSync(path.join(worktree, folder, 'x'), '');
  }
  for (const file of ['.DS_Store', 'ios/.DS_Store', 'npm-debug.log', 'tsconfig.tsbuildinfo']) writeFileSync(path.join(worktree, file), '');
  ok(ledger(h, app, 'task', 'retire', 'fix-login'));
  assert.equal(existsSync(worktree), false);
});

test('ledger retire does not count an ignored .claude/evidence/ as lost, since it archives it', (t) => {
  const { h, app } = setup(t);
  // A tracked file in .claude/, as in a repo that ships skills, so git lists the ignored evidence folder, not .claude/.
  mkdirSync(path.join(app, '.claude'));
  writeFileSync(path.join(app, '.claude/settings.json'), '{}\n');
  git(h, app, 'add', '--force', '.claude/settings.json');
  git(h, app, 'commit', '--quiet', '-m', 'settings');
  git(h, app, 'push', '--quiet', 'origin', 'main');
  writeFileSync(path.join(app, '.git/info/exclude'), '.claude/evidence/\n.claude/worktrees/\n');
  worktreeTask(h, app, { slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  writeFileSync(path.join(evidence, 'logs/build.log'), 'built\n');
  ok(ledger(h, app, 'task', 'retire', 'fix-login'));
  assert.equal(existsSync(worktreeOf(app, 'fix-login')), false);
  assert.equal(read(path.join(archiveFolder(h, app), `${today()}-fix-login`, 'red.txt')), 'failing\n');
});

test('ledger retire does not count top-level ignored ios/ and android/, which expo prebuild makes again, but counts a nested ios/', (t) => {
  const { h, app } = setup(t);
  mkdirSync(path.join(app, 'packages/a'), { recursive: true });
  writeFileSync(path.join(app, 'packages/a/package.json'), '');
  git(h, app, 'add', 'packages/a/package.json');
  git(h, app, 'commit', '--quiet', '-m', 'app');
  git(h, app, 'push', '--quiet', 'origin', 'main');
  worktreeTask(h, app, { slug: 'fix-login' });
  worktreeTask(h, app, { slug: 'nested' });
  ignoreIn(app, ['ios/', 'android/']);
  for (const slug of ['fix-login', 'nested']) {
    const worktree = worktreeOf(app, slug);
    for (const file of ['ios/Podfile.lock', 'android/app/build.gradle']) {
      mkdirSync(path.dirname(path.join(worktree, file)), { recursive: true });
      writeFileSync(path.join(worktree, file), '');
    }
  }
  mkdirSync(path.join(worktreeOf(app, 'nested'), 'packages/a/ios'));
  writeFileSync(path.join(worktreeOf(app, 'nested'), 'packages/a/ios/Podfile.lock'), '');
  ok(ledger(h, app, 'task', 'retire', 'fix-login'));
  assert.equal(existsSync(worktreeOf(app, 'fix-login')), false);
  needsOperator(ledger(h, app, 'task', 'retire', 'nested'), /^Not retired: it holds 1 ignored file or folder that would be deleted: packages\/a\/ios\/\. Add --force/m);
});

test('ledger retire refuses and names ignored files whose names git quotes: a space, a non-ASCII letter', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  ignoreIn(app, ['secret notes.txt', 'nøkkel.env']);
  const worktree = worktreeOf(app, 'fix-login');
  for (const name of ['secret notes.txt', 'nøkkel.env']) {
    writeFileSync(path.join(worktree, name), 'SECRET=1\n');
    needsOperator(ledger(h, app, 'task', 'retire', 'fix-login'), new RegExp(`^Not retired: it holds 1 ignored file or folder that would be deleted: ${escapeRegExp(name)}\\. Add --force`, 'm'));
    rmSync(path.join(worktree, name));
  }
  assert.ok(existsSync(worktree));
});

test('ledger retire does not count ignored files that tools make again: Xcode, Gradle, Expo, Python, ESLint, vendor/bundle', (t) => {
  const { h, app } = setup(t);
  mkdirSync(path.join(app, 'vendor'));
  writeFileSync(path.join(app, 'vendor/README'), '');
  git(h, app, 'add', 'vendor/README');
  git(h, app, 'commit', '--quiet', '-m', 'vendor');
  git(h, app, 'push', '--quiet', 'origin', 'main');
  worktreeTask(h, app, { slug: 'fix-login' });
  worktreeTask(h, app, { slug: 'bundled' });
  const folders = ['xcuserdata', '.cxx', '.kotlin', '__pycache__', '.venv', '.pytest_cache', 'vendor/bundle'];
  const files = ['.xcode.env.local', 'local.properties', 'expo-env.d.ts', '.eslintcache'];
  ignoreIn(app, [...folders.map((folder) => `/${folder}/`), ...files, '/bundle/']);
  const worktree = worktreeOf(app, 'fix-login');
  for (const folder of folders) {
    mkdirSync(path.join(worktree, folder), { recursive: true });
    writeFileSync(path.join(worktree, folder, 'x'), '');
  }
  for (const file of files) writeFileSync(path.join(worktree, file), '');
  ok(ledger(h, app, 'task', 'retire', 'fix-login'));
  assert.equal(existsSync(worktree), false);
  mkdirSync(path.join(worktreeOf(app, 'bundled'), 'bundle'));
  writeFileSync(path.join(worktreeOf(app, 'bundled'), 'bundle/x'), '');
  needsOperator(ledger(h, app, 'task', 'retire', 'bundled'), /^Not retired: it holds 1 ignored file or folder that would be deleted: bundle\/\. Add --force/m);
});

test('ledger retire lists at most five ignored paths, then how many more, folders with their slash', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  ignoreIn(app, ['*.local', 'secrets/']);
  const worktree = worktreeOf(app, 'fix-login');
  mkdirSync(path.join(worktree, 'secrets'));
  writeFileSync(path.join(worktree, 'secrets/key'), '');
  writeFileSync(path.join(worktree, 'a.local'), '');
  needsOperator(ledger(h, app, 'task', 'retire', 'fix-login'), /it holds 2 ignored files and folders that would be deleted: a\.local, secrets\/\. Add --force/m);
  for (const name of ['b', 'c', 'd', 'e', 'f']) writeFileSync(path.join(worktree, `${name}.local`), '');
  needsOperator(ledger(h, app, 'task', 'retire', 'fix-login'), /it holds 7 ignored files and folders that would be deleted: a\.local, b\.local, c\.local, d\.local, e\.local and 2 more\. Add --force/m);
});

test('ledger retire names uncommitted changes and ignored files together when a worktree has both', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  ignoreIn(app, ['.env.local']);
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), '.env.local'), '');
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'scratch.txt'), '');
  needsOperator(
    ledger(h, app, 'task', 'retire', 'fix-login'),
    /^Not retired: it has 1 uncommitted change; it holds 1 ignored file or folder that would be deleted: \.env\.local\. Add --force to retire it anyway\. Uncommitted changes and ignored files are lost with the worktree\.$/m,
  );
});

test('ledger retire --dry-run --json shows ignored files as a blocker --force lifts', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  ignoreIn(app, ['.env.local']);
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), '.env.local'), '');
  const plan = JSON.parse(ledger(h, app, 'task', 'retire', 'fix-login', '--dry-run', '--json').stdout);
  assert.deepEqual(plan.blockers, [{ kind: 'ignored', reason: 'it holds 1 ignored file or folder that would be deleted: .env.local', forceable: true }]);
});

test('ledger task abandon refuses ignored files without --force too', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  ignoreIn(app, ['.env.local']);
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), '.env.local'), '');
  needsOperator(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed'), /^Not abandoned: it holds 1 ignored file or folder that would be deleted: \.env\.local\. Add --force to abandon it anyway\./m);
  assert.ok(existsSync(worktreeOf(app, 'fix-login')));
});

test('ledger retire counts a merged PR that ends at HEAD as merged: no --force, and the branch is deleted', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const head = commitIn(h, worktreeOf(app, 'fix-login'));
  mergedPr(h, head);
  const stdout = ok(ledger(h, app, 'task', 'retire', 'fix-login'));
  assert.match(stdout, /deleted +branch me\/fix-login/);
  assert.equal(git(h, app, 'branch', '--list', 'me/fix-login'), '');
});

test('ledger retire does not count a merged PR that ends at another commit: it needs --force and keeps the branch', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const merged = commitIn(h, worktreeOf(app, 'fix-login'), 'one.txt');
  const head = commitIn(h, worktreeOf(app, 'fix-login'), 'two.txt');
  mergedPr(h, merged);
  needsOperator(ledger(h, app, 'task', 'retire', 'fix-login'), /^Not retired: its branch is not merged\./m);
  const stdout = ok(ledger(h, app, 'task', 'retire', 'fix-login', '--force'));
  assert.match(stdout, /kept +branch me\/fix-login, because/);
  assert.equal(git(h, app, 'rev-parse', 'me/fix-login'), head);
});

test('ledger retire fetches the default branch first, so work merged on origin since the last fetch counts', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  commitIn(h, worktree);
  noPr(h);
  // Pushed by URL, so this checkout's origin/main stays where it was until a fetch.
  git(h, worktree, 'push', '--quiet', path.join(h, 'remotes/app.git'), 'HEAD:main');
  const stdout = ok(ledger(h, app, 'task', 'retire', 'fix-login'));
  assert.match(stdout, /deleted +branch me\/fix-login/);
});

test('ledger retire warns when the fetch fails and still decides on origin/main as it was', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  // Moved rather than renamed in the config, so the repo keeps its key, which comes from the origin's address.
  renameSync(path.join(h, 'remotes/app.git'), path.join(h, 'remotes/moved.git'));
  const ran = ledger(h, app, 'task', 'retire', 'fix-login');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /^warning: .*fetch.*origin main/m);
  assert.equal(existsSync(worktreeOf(app, 'fix-login')), false);
});

test('ledger retire warns when gh cannot tell about PRs, and decides on the commit count alone', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const ran = ledger(h, app, 'task', 'retire', 'fix-login');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /^warning: .*gh pr list/m);
});

/** A worktree task whose folder holds bin/ledger, tracked in the repo, as one that deploy ran from does. */
function deployedFromWorktree(t: TestContext) {
  const { h, app } = setup(t);
  mkdirSync(path.join(app, 'bin'));
  writeFileSync(path.join(app, 'bin/ledger'), '');
  git(h, app, 'add', 'bin/ledger');
  git(h, app, 'commit', '--quiet', '-m', 'add bin/ledger');
  git(h, app, 'push', '--quiet', 'origin', 'main');
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  mkdirSync(path.join(h, '.local/bin'), { recursive: true });
  mkdirSync(path.join(h, '.claude/bin'), { recursive: true });
  return { h, app, worktree };
}

const relinkWarning = (app: string, worktree: string): RegExp =>
  new RegExp(`^warning: ~/\\.local/bin/ledger points into ${escapeRegExp(worktree)}, which retire removes.*cd ${escapeRegExp(shellWord(app))} && bin/deploy$`, 'm');

test('ledger retire warns, in its dry run too, when the installed ledger links into the worktree it removes, and names the main checkout to deploy from', (t) => {
  const { h, app, worktree } = deployedFromWorktree(t);
  symlinkSync(path.join(worktree, 'bin/ledger'), path.join(h, '.local/bin/ledger'));
  const dryRun = ledger(h, app, 'task', 'retire', 'fix-login', '--dry-run');
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.match(dryRun.stderr, relinkWarning(app, worktree));
  const ran = ledger(h, app, 'task', 'retire', 'fix-login');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, relinkWarning(app, worktree));
  assert.equal(ran.stderr.split('\n').filter((line) => line.includes('bin/deploy')).length, 1);
  assert.equal(existsSync(worktree), false);
});

test('ledger retire does not warn about the installed ledger when its links point elsewhere or nowhere', (t) => {
  const { h, app, worktree } = deployedFromWorktree(t);
  symlinkSync(LEDGER_BIN, path.join(h, '.claude/bin/ledger'));
  symlinkSync(path.join(h, 'gone/bin/ledger'), path.join(h, '.local/bin/ledger'));
  const ran = ledger(h, app, 'task', 'retire', 'fix-login');
  assert.equal(ran.status, 0, ran.stderr);
  assert.doesNotMatch(ran.stderr, /bin\/deploy/);
  assert.equal(existsSync(worktree), false);
});

test('ledger retire --dry-run prints the plan and changes nothing, blockers included', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login', parent: 'epic' });
  worktreeTask(h, app, { slug: 'epic', children: ['- fix-login'] });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'scratch.txt'), 'x');
  const before = snapshot(h);
  const stdout = ok(ledger(h, app, 'task', 'retire', 'fix-login', '--dry-run'));
  assert.deepEqual(snapshot(h), before);
  assert.match(stdout, /dry run/i);
  assert.match(lineWith(stdout, `${today()}-fix-login.json`), /archive/);
  assert.match(stdout, /evidence/);
  assert.match(stdout, /epic/);
  assert.match(stdout, /--force/);
  assert.match(stdout, /1 uncommitted change/);
});

test('ledger retire --dry-run of a parent lists its active children', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'epic', children: ['- part'] });
  backlogTask(h, app, { slug: 'part', parent: 'epic' });
  const before = snapshot(h);
  const stdout = ok(ledger(h, app, 'task', 'retire', 'epic', '--dry-run'));
  assert.deepEqual(snapshot(h), before);
  assert.match(stdout, /active children: part/);
});

test('ledger retire of a backlog task archives and deletes its ledger, and never asks git or gh about a branch', (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'later' });
  const text = read(file);
  stubGh(h, `touch ${JSON.stringify(path.join(h, 'gh-was-called'))}; exit 1`);
  const stdout = ok(ledger(h, app, 'task', 'retire', 'later'));
  assert.equal(existsSync(file), false);
  assert.equal(read(path.join(archiveFolder(h, app), `${today()}-later.json`)), text);
  assert.match(stdout, /removed +.*later\.md/);
  assert.equal(existsSync(path.join(h, 'gh-was-called')), false);
});

test('ledger retire refuses a backlog task whose slug is archived already, archives nothing, and names ledger task discard', (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'kid' });
  const text = read(file);
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });

  needsOperator(ledger(h, app, 'task', 'retire', 'kid'), /ledger task discard kid/);

  assert.deepEqual(archiveList(h, app), ['2026-11-02-kid.md']);
  assert.equal(read(file), text);
});

test('ledger retire of a revived backlog task with content archives it as usual, next to the copy it revived', (t) => {
  const { h, app } = setup(t);
  copyFileSync(path.join(REPO, 'ledger.template.md'), path.join(h, '.claude/ledger.template.md'));
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });
  ok(ledger(h, app, 'task', 'new', 'kid', '--revive', '--goal', 'Again.'));
  ok(ledger(h, app, 'notes', 'plan', 'add', 'write the tests', '--owner', 'opus-implementer', '--task', 'kid'));

  ok(ledger(h, app, 'task', 'retire', 'kid'));

  assert.deepEqual(archiveList(h, app), ['2026-11-02-kid.md', `${today()}-kid.json`]);
});

test('ledger retire --force refuses a backlog task whose slug is archived already too', (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'kid' });
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });

  needsOperator(ledger(h, app, 'task', 'retire', 'kid', '--force'), /ledger task discard kid/);

  assert.deepEqual(archiveList(h, app), ['2026-11-02-kid.md']);
  assert.ok(existsSync(file));
});

test('ledger retire --repo refuses a backlog task whose slug is archived already, from any folder', (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'kid' });
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });

  needsOperator(ledger(h, h, 'task', 'retire', 'kid', '--repo', repoKeyOf(app)), /ledger task discard kid/);

  assert.deepEqual(archiveList(h, app), ['2026-11-02-kid.md']);
  assert.ok(existsSync(file));
});

test('ledger retire refuses a backlog task whose slug is archived under the key that this repo key is an old alias of', (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'kid' });
  const key = 'github.com/me/app';
  const store = fileStore(ledgerPaths(h));
  store.aliases.add(repoKeyOf(app), key);
  store.archive.write(key, '2026-11-02-kid', ledgerText({ slug: 'kid', main: app, branch: 'me/kid' }));

  needsOperator(ledger(h, app, 'task', 'retire', 'kid'), /ledger task discard kid/);

  assert.deepEqual(archiveList(h, app), []);
  assert.ok(existsSync(file));
});

test('ledger retire run again finishes when the archive copy it wrote is under the key that this repo key is an old alias of', (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'kid' });
  const key = 'github.com/me/app';
  const store = fileStore(ledgerPaths(h));
  store.aliases.add(repoKeyOf(app), key);
  store.archive.write(key, `${today()}-kid`, read(file));

  ok(ledger(h, app, 'task', 'retire', 'kid'));

  assert.equal(existsSync(file), false);
  assert.deepEqual(store.archive.list(key).map(({ name }) => name), [`${today()}-kid`]);
  assert.deepEqual(archiveList(h, app), []);
});

test('ledger retire takes no archive name that a copy under the key this repo key is an old alias of holds, on the same day', (t) => {
  const { h, app } = setup(t);
  const key = 'github.com/me/app';
  const store = fileStore(ledgerPaths(h));
  store.aliases.add(repoKeyOf(app), key);
  store.archive.write(key, `${today()}-kid`, ledgerText({ slug: 'kid', main: app, branch: 'me/kid' }));
  store.backlog.write(repoKeyOf(app), 'kid', ledgerText({ slug: 'kid', main: app, branch: 'kid' }).replace('## Next step', `## Notes\n${today()} revived ${today()}-kid\n\n## Next step`));

  ok(ledger(h, app, 'task', 'retire', 'kid'));

  assert.deepEqual(archiveList(h, app), [`${today()}-kid-2.json`]);
  assert.deepEqual(store.archive.list(key).map(({ name }) => name), [`${today()}-kid`]);
});

test('ledger retire of a backlog task whose slug is archived only in another repo archives it as usual', (t) => {
  const { h, app } = setup(t);
  const lib = repository(h, path.join(h, 'repos/lib'));
  const file = backlogTask(h, app, { slug: 'kid' });
  archivedTask(h, lib, '2026-11-02', { slug: 'kid' });

  ok(ledger(h, app, 'task', 'retire', 'kid'));

  assert.equal(existsSync(file), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-kid.json`]);
});

test('ledger retire stops with a message when the backlog ledger cannot be deleted, and names the command to run again', { skip: process.getuid?.() === 0 }, (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'later' });
  chmodSync(path.dirname(file), 0o555);
  try {
    failed(ledger(h, app, 'task', 'retire', 'later'), new RegExp(`^Could not delete the backlog ledger .*later\\.md: .*Fix the cause, then run ${retireCommand} again\\.$`, 'm'));
    assert.ok(existsSync(file));
  } finally {
    chmodSync(path.dirname(file), 0o755);
  }
});

test('ledger retire refuses a parent with active children, names them, and --force retires it', (t) => {
  const { h, app } = setup(t);
  const epic = worktreeTask(h, app, { slug: 'epic', children: ['- a', '- b (started 2026-11-01)', '- done (retired 2026-11-02)'] });
  backlogTask(h, app, { slug: 'a', parent: 'epic' });
  worktreeTask(h, app, { slug: 'b', parent: 'epic' });
  archivedTask(h, app, '2026-11-02', { slug: 'done', parent: 'epic' });
  needsOperator(ledger(h, app, 'task', 'retire', 'epic'), /^epic has active children: a, b\. Retire them first, or pass --force\.$/m);
  assert.ok(existsSync(epic));
  assert.deepEqual(archiveList(h, app), ['2026-11-02-done.md']);
  ok(ledger(h, app, 'task', 'retire', 'epic', '--force'));
  assert.equal(existsSync(worktreeOf(app, 'epic')), false);
});

test('ledger retire reads child status from disk: children archived with no (retired) mark do not block', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'epic', children: ['- a', '- b (started 2026-11-01)'] });
  archivedTask(h, app, '2026-11-03', { slug: 'a', parent: 'epic' });
  archivedTask(h, app, '2026-11-04', { slug: 'b', parent: 'epic' });
  ok(ledger(h, app, 'task', 'retire', 'epic'));
  assert.equal(existsSync(worktreeOf(app, 'epic')), false);
});

test('ledger retire of a backlog parent with an active child is refused too', (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'epic', children: ['- part'] });
  worktreeTask(h, app, { slug: 'part', parent: 'epic' });
  needsOperator(ledger(h, app, 'task', 'retire', 'epic'), /^epic has active children: part\. Retire them first, or pass --force\.$/m);
  assert.ok(existsSync(file));
});

const HAND_BACK = 'Hand back to epic: continue it in its own session.';

test('ledger retire marks the child retired in its parent, copies its report, and with no parent thread hands back to the parent instead of finalizing it', (t) => {
  const { h, app } = setup(t);
  const epic = worktreeTask(h, app, { slug: 'epic', children: ['- part (started 2026-11-01)', '- other'] });
  worktreeTask(h, app, { slug: 'part', parent: 'epic', report: ['PR #12 merged.', '# not a heading'] });
  archivedTask(h, app, '2026-11-02', { slug: 'other', parent: 'epic' });
  const stdout = ok(ledger(h, app, 'task', 'retire', 'part'));
  const text = read(epic);
  assert.match(text, new RegExp(`^- part \\(retired ${today()}\\)$`, 'm'));
  assert.match(text, /^- other$/m);
  assert.match(text, /## Child reports\n### part\nPR #12 merged\.\n\\# not a heading\n/);
  assert.ok(stdout.split('\n').includes(HAND_BACK), stdout);
  assert.doesNotMatch(stdout, /Finalize|finalize|no active children left/);
});

test('ledger retire keeps a hand-written suffix when it marks the parent line, and hands back to the parent while a sibling is active too', (t) => {
  const { h, app } = setup(t);
  const epic = worktreeTask(h, app, { slug: 'epic', children: ['- part (started 2026-11-01; PR #12)', '- sibling'] });
  worktreeTask(h, app, { slug: 'part', parent: 'epic' });
  backlogTask(h, app, { slug: 'sibling', parent: 'epic' });
  const stdout = ok(ledger(h, app, 'task', 'retire', 'part'));
  assert.match(read(epic), new RegExp(`^- part \\(retired ${today()}; PR #12\\)$`, 'm'));
  assert.ok(stdout.split('\n').includes(HAND_BACK), stdout);
  assert.doesNotMatch(stdout, /Start |sibling/);
});

test('ledger retire marks a child retired in a parent in another repo, copies its report there, and hands back to it', (t) => {
  const { h, app } = setup(t);
  const lib = repository(h, path.join(h, 'repos/lib'));
  writeFileSync(path.join(lib, '.git/info/exclude'), '.claude/\n');
  const epic = worktreeTask(h, lib, { slug: 'epic', children: [`- part @ ${app}`] });
  worktreeTask(h, app, { slug: 'part', parent: `epic @ ${lib}`, report: ['Done in app.'] });
  const stdout = ok(ledger(h, app, 'task', 'retire', 'part'));
  const text = read(epic);
  assert.match(text, new RegExp(`^- part @ ${app.replaceAll('/', '\\/')} \\(retired ${today()}\\)$`, 'm'));
  assert.match(text, new RegExp(`### part@${app.replaceAll('/', '\\/')}\\nDone in app\\.`));
  assert.ok(stdout.split('\n').includes(HAND_BACK), stdout);
  assert.doesNotMatch(stdout, /Finalize|finalize|no active children left/);
});

/** The line that tells the agent to wake the parent's thread, which goes on with /ledger:go of the parent. */
const wakeLine = (thread: string, child: string, parent: string, environment?: string): string =>
  `Wake the thread of ${parent}: call t3_thread_send with threadId "${thread}", ${environment === undefined ? '' : `environmentId "${environment}", `}mode "queue" and message "Child ${child} of ${parent} was retired. Run /ledger:go ${parent}."`;

test('ledger retire of a child wakes the thread its parent Location names, with its environment, and tells it to run /ledger:go of the parent', (t) => {
  const { h, app } = setup(t);
  const epic = worktreeTask(h, app, { slug: 'epic', children: ['- part', '- sibling'] });
  worktreeTask(h, app, { slug: 'part', parent: 'epic' });
  backlogTask(h, app, { slug: 'sibling', parent: 'epic' });
  withLocation(epic, '- thread: T-loc', '- environment: E-loc');
  ok(ledger(h, app, 'notes', 'note', '--task', 'epic', 'fleet thread T-fleet'));
  const stdout = ok(ledger(h, app, 'task', 'retire', 'part'));
  assert.ok(stdout.split('\n').includes(wakeLine('T-loc', 'part', 'epic', 'E-loc')), stdout);
  assert.doesNotMatch(stdout, /T-fleet|Hand back|Finalize|\/ledger-t3:fleet|Continue epic from its ledger/);
});

/** A child `part` of `epic`, which is active on another machine: this machine has only a read-only copy of its ledger. */
function remoteParent(t: TestContext, ...bullets: string[]) {
  const { h, app } = setup(t);
  const parent = ledgerText({ slug: 'epic', main: app, worktree: worktreeOf(app, 'epic'), children: ['- part'] });
  const epic = putActive(h, app, 'epic', parent.replace('- design refs: none', ['- design refs: none', '- host: other-mac', ...bullets].join('\n')));
  worktreeTask(h, app, { slug: 'part', parent: 'epic', report: ['Done.'] });
  return { h, app, epic };
}

test('ledger retire of a child whose parent is active on another machine still wakes the parent thread, and says to mark it there', (t) => {
  const { h, app, epic } = remoteParent(t, '- thread: T-far', '- environment: E-far');
  const before = read(epic);
  const ran = ledger(h, app, 'task', 'retire', 'part');
  const stdout = ok(ran);
  assert.ok(stdout.split('\n').includes(wakeLine('T-far', 'part', 'epic', 'E-far')), stdout);
  assert.match(ran.stderr, /the parent epic is active on other-mac, and this machine has only a read-only copy of its ledger, so no ## Children line is marked and the report is not copied\. Do both there\./);
  assert.equal(read(epic), before);
  assert.equal(existsSync(worktreeOf(app, 'part')), false);
});

test('ledger retire of a child whose parent on another machine names no thread hands back to the parent', (t) => {
  const { h, app } = remoteParent(t);
  const stdout = ok(ledger(h, app, 'task', 'retire', 'part'));
  assert.ok(stdout.split('\n').includes(HAND_BACK), stdout);
  assert.doesNotMatch(stdout, /t3_thread_send|Finalize/);
});

/** A child `part` of the active task `epic`, which has the backlog child `sibling` too and records `bullets` under ## Location. */
function childOfEpic(t: TestContext, ...bullets: string[]) {
  const { h, app } = setup(t);
  withLocation(worktreeTask(h, app, { slug: 'epic', children: ['- part', '- sibling'] }), ...bullets);
  worktreeTask(h, app, { slug: 'part', parent: 'epic' });
  backlogTask(h, app, { slug: 'sibling', parent: 'epic' });
  return { h, app };
}

test('ledger retire of a child whose parent records its thread only in a fleet thread note wakes nothing and hands back to the parent', (t) => {
  const { h, app } = childOfEpic(t);
  ok(ledger(h, app, 'notes', 'note', '--task', 'epic', 'fleet thread T-1 environment E-1'));
  const stdout = ok(ledger(h, app, 'task', 'retire', 'part'));
  assert.doesNotMatch(stdout, /t3_thread_send|T-1/);
  assert.ok(stdout.split('\n').includes(HAND_BACK), stdout);
});

test('ledger retire of a child whose parent records no thread wakes nothing and hands back to the parent', (t) => {
  const { h, app } = childOfEpic(t);
  const stdout = ok(ledger(h, app, 'task', 'retire', 'part'));
  assert.doesNotMatch(stdout, /t3_thread_send|fleet/);
  assert.ok(stdout.split('\n').includes(HAND_BACK), stdout);
});

test("ledger retire run in the parent's own thread wakes nothing", async (t) => {
  const { h, app } = childOfEpic(t, '- thread: T-1');
  const stdout = ok(await runInProcessWith(h, app, { env: { T3CODE_THREAD_ID: 'T-1' } }, 'task', 'retire', 'part'));
  assert.doesNotMatch(stdout, /t3_thread_send|Hand back/);
  assert.equal(existsSync(worktreeOf(app, 'part')), false);
});

test('ledger task abandon of a child and ledger retire --dry-run wake no parent thread', (t) => {
  const { h, app } = childOfEpic(t, '- thread: T-1');
  assert.doesNotMatch(ok(ledger(h, app, 'task', 'retire', 'part', '--dry-run')), /t3_thread_send/);
  const abandoned = ledger(h, app, 'task', 'abandon', 'part', '--reason', 'not needed');
  assert.equal(abandoned.status, 0, abandoned.stderr);
  assert.doesNotMatch(abandoned.stdout + abandoned.stderr, /t3_thread_send/);
  assert.equal(existsSync(worktreeOf(app, 'part')), false);
});

test('ledger task abandon of a child hands back to the parent, with or without a parent thread, and wakes nothing', (t) => {
  for (const bullets of [[], ['- thread: T-loc', '- environment: E-loc']]) {
    const { h, app } = setup(t);
    withLocation(worktreeTask(h, app, { slug: 'epic', children: ['- part'] }), ...bullets);
    worktreeTask(h, app, { slug: 'part', parent: 'epic' });
    const abandoned = ledger(h, app, 'task', 'abandon', 'part', '--reason', 'not needed');
    assert.equal(abandoned.status, 0, abandoned.stderr);
    assert.ok(abandoned.stdout.split('\n').includes(HAND_BACK), abandoned.stdout);
    assert.doesNotMatch(abandoned.stdout + abandoned.stderr, /t3_thread_send|T-loc/);
  }
});

test('ledger task abandon --dry-run of a child shows the hand-back line it would print', (t) => {
  const { h, app } = childOfEpic(t, '- thread: T-1');
  const stdout = ok(ledger(h, app, 'task', 'abandon', 'part', '--reason', 'not needed', '--dry-run'));
  assert.ok(stdout.split('\n').includes(`Then it prints: ${HAND_BACK}`), stdout);
  assert.doesNotMatch(stdout, /t3_thread_send/);
});

test('ledger retire of a child whose parent has no live ledger warns, and still hands back to the parent', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'part', parent: 'epic' });
  const ran = ledger(h, app, 'task', 'retire', 'part');
  assert.ok(ok(ran).split('\n').includes(HAND_BACK), ran.stdout);
  assert.match(ran.stderr, /the parent epic has no live ledger, so no ## Children line is marked and the report is not copied\./);
});

test('ledger retire of a child whose parent has two live ledgers warns, and still wakes the thread of the parent', (t) => {
  const { h, app } = setup(t);
  withLocation(worktreeTask(h, app, { slug: 'epic', children: ['- part'] }), '- thread: T-loc');
  withLocation(putActive(h, app, 'epic-copy', ledgerText({ slug: 'epic', worktree: worktreeOf(app, 'epic-copy'), children: ['- part'] })), '- thread: T-loc');
  worktreeTask(h, app, { slug: 'part', parent: 'epic' });
  const ran = ledger(h, app, 'task', 'retire', 'part');
  assert.ok(ok(ran).split('\n').includes(wakeLine('T-loc', 'part', 'epic')), ran.stdout);
  assert.match(ran.stderr, /the parent epic has 2 ledgers \(.*\), so no ## Children line is marked and the report is not copied\./);
});

test('ledger retire of a child whose parent repo has no checkout here warns, and still wakes the thread of the parent on that machine', (t) => {
  const { h, app } = setup(t);
  const far = path.join(h, 'far-machine/lib');
  const parent = ledgerText({ slug: 'umbrella', main: far, worktree: worktreeOf(far, 'umbrella'), children: [`- part @ ${app}`] });
  putActive(h, far, 'umbrella', parent.replace('- design refs: none', '- design refs: none\n- host: far-machine\n- thread: T-far\n- environment: E-far'), 'github.com/me/lib');
  worktreeTask(h, app, { slug: 'part', parent: `umbrella @ ${far}` });
  const ran = ledger(h, app, 'task', 'retire', 'part');
  assert.ok(ok(ran).split('\n').includes(wakeLine('T-far', `part @ ${app}`, 'umbrella', 'E-far')), ran.stdout);
  assert.match(ran.stderr, /no ## Children line of the parent umbrella is marked and the report is not copied/);
});

/** Adds `bullets` under ## Location of the ledger `file`. */
function withLocation(file: string, ...bullets: string[]): void {
  writeLedgerFile(file, read(file).replace('- design refs: none\n', `- design refs: none\n${bullets.map((bullet) => `${bullet}\n`).join('')}`));
}

const settleLines = (stdout: string): string[] => stdout.split('\n').filter((line) => line.startsWith('settle-thread'));

test('ledger retire settles the T3 thread the ledger records, with one line after it deleted the active ledger, when the task is on this machine', (t) => {
  for (const host of [[], [`- host: ${THIS_HOST}`]]) {
    const { h, app } = setup(t);
    const file = worktreeTask(h, app, { slug: 'fix-login' });
    withLocation(file, ...host, '- thread: T-1');
    const lines = ok(ledger(h, app, 'task', 'retire', 'fix-login')).split('\n');
    assert.deepEqual(settleLines(lines.join('\n')), ['settle-thread T-1']);
    const removedActive = lines.findIndex((line) => line === `removed  ${file}`);
    assert.ok(removedActive !== -1 && lines.indexOf('settle-thread T-1') > removedActive, lines.join('\n'));
  }
});

test('ledger task retire --help and ledger task abandon --help name settling the T3 thread', (t) => {
  const { h } = setup(t);
  for (const verb of ['retire', 'abandon']) assert.match(ok(ledger(h, h, 'task', verb, '--help')).replace(/\s+/g, ' '), /T3 thread/);
});

test('ledger retire run in the thread it settles still prints the line, as T3 settles the calling thread when its turn ends', async (t) => {
  const { h, app } = setup(t);
  withLocation(worktreeTask(h, app, { slug: 'fix-login' }), '- thread: T-1');
  const stdout = ok(await runInProcessWith(h, app, { env: { T3CODE_THREAD_ID: 'T-1' } }, 'task', 'retire', 'fix-login'));
  assert.deepEqual(settleLines(stdout), ['settle-thread T-1']);
});

test('ledger task abandon settles the T3 thread the ledger records too', (t) => {
  const { h, app } = setup(t);
  withLocation(worktreeTask(h, app, { slug: 'fix-login' }), '- thread: T-1');
  assert.deepEqual(settleLines(ok(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'not needed'))), ['settle-thread T-1']);
});

test('ledger retire --dry-run lists settling the T3 thread as a step after deleting the active ledger, and prints no settle-thread line', (t) => {
  const { h, app } = setup(t);
  withLocation(worktreeTask(h, app, { slug: 'fix-login' }), '- thread: T-1');
  const stdout = ok(ledger(h, app, 'task', 'retire', 'fix-login', '--dry-run'));
  assert.match(stdout, /^\d+\. delete the active ledger .*\n\d+\. settle the T3 thread T-1$/m);
  assert.deepEqual(settleLines(stdout), []);
});

test('ledger retire settles no thread when the ledger records none', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  assert.doesNotMatch(ok(ledger(h, app, 'task', 'retire', 'fix-login', '--dry-run')), /thread/);
  assert.deepEqual(settleLines(ok(ledger(h, app, 'task', 'retire', 'fix-login'))), []);
});

test('ledger retire settles no thread that another active task of the repo records, as that task still works in it', (t) => {
  const { h, app } = setup(t);
  withLocation(worktreeTask(h, app, { slug: 'fix-login' }), '- thread: T-1');
  withLocation(worktreeTask(h, app, { slug: 'next-up' }), '- thread: T-1');
  assert.doesNotMatch(ok(ledger(h, app, 'task', 'retire', 'fix-login', '--dry-run')), /thread/);
  assert.deepEqual(settleLines(ok(ledger(h, app, 'task', 'retire', 'fix-login'))), []);
  assert.deepEqual(settleLines(ok(ledger(h, app, 'task', 'retire', 'next-up'))), ['settle-thread T-1']);
});

test('a retire plan settles no thread of a ledger that names a host while this machine has no host label, as no host can be matched', (t) => {
  const { h, app } = setup(t);
  withLocation(worktreeTask(h, app, { slug: 'fix-login' }), `- host: ${THIS_HOST}`, '- thread: T-1');
  asCli(t, h);
  const paths = ledgerPaths(h);
  const kinds = (store: Context['store']): string[] => planRetire(readRetire({ paths, cwd: app, store }, 'fix-login'), { force: false }).actions.map(({ kind }) => kind);
  assert.ok(kinds(fileStore(paths)).includes('settle-thread'));
  assert.ok(!kinds({ ...fileStore(paths), host: undefined, ownHosts: undefined }).includes('settle-thread'));
});

test('ledger retire --force of a task on another machine settles no thread: its T3 thread runs on that machine', (t) => {
  const { h, app } = setup(t);
  const worktree = path.join(h, 'other-machine/app/.claude/worktrees/far');
  putActive(h, app, 'far', ledgerText({ slug: 'far', main: app, worktree }).replace('- design refs: none\n', '- design refs: none\n- host: other-machine\n- thread: T-1\n'));
  assert.deepEqual(settleLines(ok(ledger(h, app, 'task', 'retire', 'far', '--force'))), []);
});

test('ledger retire only warns when the parent named in the ledger is not found', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'part', parent: 'nowhere' });
  const ran = ledger(h, app, 'task', 'retire', 'part');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /^warning: .*nowhere/m);
  assert.equal(existsSync(worktreeOf(app, 'part')), false);
});

test('ledger retire resolves no slug in the main checkout, an unknown slug and a shared slug to messages', (t) => {
  const { h, app } = setup(t);
  failed(ledger(h, app, 'task', 'retire'), new RegExp(`^No task ledger in or above .*Give a slug: ${retireCommand} <slug>\\.$`, 'm'));
  failed(ledger(h, app, 'task', 'retire', 'nothing'), /^No task ledger is named "nothing"/m);
  // One repo files one active ledger per slug, so the second is under an old key of the repo, as a conversion can leave it.
  fileStore(ledgerPaths(h)).aliases.add('app', repoKeyOf(app));
  for (const [folder, key] of [['one', undefined], ['two', 'app']] as const) {
    const worktree = worktreeOf(app, folder);
    git(h, app, 'worktree', 'add', '--quiet', '-b', `me/${folder}`, worktree, 'main');
    putActive(h, app, 'same', ledgerText({ slug: 'same', worktree, branch: `me/${folder}` }), key);
  }
  needsOperator(ledger(h, app, 'task', 'retire', 'same'), /^Several task ledgers are named "same"/m);
  assert.deepEqual(archiveList(h, app), []);
});

test('ledger retire refuses the main checkout', (t) => {
  const { h, app } = setup(t);
  const file = putActive(h, app, 'in-main', ledgerText({ slug: 'in-main', worktree: app }));
  needsOperator(ledger(h, app, 'task', 'retire', 'in-main', '--force'), /is the main checkout, not a linked worktree/);
  needsOperator(ledger(h, app, 'task', 'abandon', 'in-main', '--reason', 'not needed'), /is the main checkout, not a linked worktree/);
  assert.ok(existsSync(file));
  assert.deepEqual(archiveList(h, app), []);
});

test('ownXcodeFolders is the folder <main>/.claude/worktrees/.build/<worktree name> once it exists', async (t) => {
  // Imported here, so the other tests of this file run while the module is missing.
  const { ownXcodeFolders } = await import('../tools/ledger/worktrees.js');
  const { h, app } = setup(t);
  asCli(t, h);
  worktreeTask(h, app, { slug: 'fix-login' });
  const inside = path.join(worktreeOf(app, 'fix-login'), '.claude');
  assert.deepEqual(ownXcodeFolders(inside), []);
  mkdirSync(path.join(buildRoot(app), 'fix-login/Debug-sim'), { recursive: true });
  assert.deepEqual(ownXcodeFolders(inside), [path.join(buildRoot(app), 'fix-login')]);
});

test('ledger retire deletes the whole build folder bin/cc-dd-path made for the worktree, and no other', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  worktreeTask(h, app, { slug: 'fix-login-2' });
  const worktree = worktreeOf(app, 'fix-login');
  const printed = ['Debug-sim', 'Release-sim'].map((config) => ok(spawn(h, worktree, path.join(REPO, 'bin/cc-dd-path'), [config])).trim());
  assert.deepEqual(printed, [path.join(buildRoot(app), 'fix-login/Debug-sim'), path.join(buildRoot(app), 'fix-login/Release-sim')]);
  const kept = [ok(spawn(h, worktreeOf(app, 'fix-login-2'), path.join(REPO, 'bin/cc-dd-path'), ['Debug-sim'])).trim(), ok(spawn(h, app, path.join(REPO, 'bin/cc-dd-path'), ['Debug-sim'])).trim()];

  ok(ledger(h, app, 'task', 'retire', 'fix-login'));
  assert.equal(existsSync(path.join(buildRoot(app), 'fix-login')), false);
  for (const folder of kept) assert.ok(existsSync(folder), folder);
});

test('ledger retire deletes no build folder, and warns, when .claude/worktrees/.build or a folder above it is a symbolic link', (t) => {
  for (const linked of ['.claude', '.claude/worktrees', '.claude/worktrees/.build']) {
    const { h, app } = setup(t);
    const target = path.join(h, 'elsewhere', linked);
    mkdirSync(target, { recursive: true });
    mkdirSync(path.dirname(path.join(app, linked)), { recursive: true });
    symlinkSync(target, path.join(app, linked));
    worktreeTask(h, app, { slug: 'fix-login' });
    const object = path.join(app, '.claude/worktrees/.build/fix-login/Debug-sim/app.o');
    mkdirSync(path.dirname(object), { recursive: true });
    writeFileSync(object, 'object');
    const ran = ledger(h, app, 'task', 'retire', 'fix-login');
    assert.match(ran.stdout + ran.stderr, /is a symbolic link/, linked);
    assert.ok(existsSync(object), linked);
  }
});

test('ledger retire keeps the build folder of a worktree whose name another worktree shares regardless of case, and warns', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  git(h, app, 'worktree', 'add', '--quiet', '-b', 'me/other', path.join(h, 'elsewhere/Fix-Login'), 'main');
  const folder = path.join(buildRoot(app), 'fix-login/Debug-sim');
  mkdirSync(folder, { recursive: true });
  const ran = ledger(h, app, 'task', 'retire', 'fix-login');
  assert.match(ran.stdout + ran.stderr, /Fix-Login/);
  assert.ok(existsSync(folder));
});

test("ledger retire moves the worktree's own build folder to a trash folder and deletes it without waiting", (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const own = path.join(buildRoot(app), 'fix-login');
  const other = path.join(buildRoot(app), '.main');
  for (const folder of [own, other]) {
    mkdirSync(path.join(folder, 'Debug-sim/Build'), { recursive: true });
    writeFileSync(path.join(folder, 'Debug-sim/Build/app.o'), 'object');
  }
  // An rm that takes 8 s on anything in the build folders, so a delete in the foreground would hold retire up.
  writeFileSync(path.join(h, 'stub-bin/rm'), '#!/bin/sh\ncase "$*" in */.claude/worktrees/.build/*) sleep 8 ;; esac\nexec /bin/rm "$@"\n');
  chmodSync(path.join(h, 'stub-bin/rm'), 0o755);
  const started = Date.now();
  const stdout = ok(ledger(h, app, 'task', 'retire', 'fix-login'));
  assert.ok(Date.now() - started < 6000, 'retire does not wait for the delete');
  assert.match(stdout, new RegExp(`deleted +${own.replaceAll('/', '\\/').replaceAll('.', '\\.')}$`, 'm'));
  assert.equal(existsSync(own), false);
  assert.ok(existsSync(other));
  assert.ok(readdirSync(buildRoot(app)).some((name) => name.startsWith('.cc-trash-')), 'the folder waits in a trash folder');
});

test('ledger retire never takes an archive <name>.md that is a symbolic link to the live ledger for a copy: it writes a real one', (t) => {
  const { h, app } = setup(t);
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  const later = backlogTask(h, app, { slug: 'later' });
  const texts = [read(file), read(later)];
  mkdirSync(archiveFolder(h, app), { recursive: true });
  symlinkSync(file, path.join(archiveFolder(h, app), '2026-01-02-fix-login.md'));
  symlinkSync(later, path.join(archiveFolder(h, app), '2026-01-02-later.md'));
  for (const [slug, text] of [['fix-login', texts[0]], ['later', texts[1]]]) {
    const stdout = ok(ledger(h, app, 'task', 'retire', slug));
    assert.doesNotMatch(stdout, /already archived/);
    const copy = path.join(archiveFolder(h, app), `${today()}-${slug}.json`);
    assert.ok(lstatSync(copy).isFile(), `${copy} is a file`);
    assert.equal(read(copy), text);
  }
});

/**
 * A forced retire of `slug`, planned in this process; carrying it out runs `meanwhile` right after the archive copy is
 * written, or, with `beforeRemoval`, right before the store is asked to delete the backlog or active ledger.
 */
function retireWithChange(t: TestContext, h: string, app: string, slug: string, meanwhile: () => void, beforeRemoval = false): () => void {
  asCli(t, h);
  const paths = ledgerPaths(h);
  const real = fileStore(paths);
  const store = {
    ...real,
    archive: {
      ...real.archive,
      write: (...args: Parameters<typeof real.archive.write>) => {
        real.archive.write(...args);
        if (!beforeRemoval) meanwhile();
      },
    },
    backlog: {
      ...real.backlog,
      remove: (...args: Parameters<typeof real.backlog.remove>) => {
        if (beforeRemoval) meanwhile();
        return real.backlog.remove(...args);
      },
    },
    active: {
      ...real.active,
      remove: (...args: Parameters<typeof real.active.remove>) => {
        if (beforeRemoval) meanwhile();
        return real.active.remove(...args);
      },
    },
  };
  const context: Context = { paths, cwd: app, store };
  const plan = planRetire(readRetire(context, slug), { force: true });
  assert.equal(plan.blocked, false);
  return () => executeRetire(context, plan, { line: () => {}, warn: () => {} });
}

function stopsWith(run: () => void, pattern: RegExp): void {
  assert.throws(run, (error) => {
    assert.ok(error instanceof Failure);
    assert.equal(error.exitCode, 1);
    assert.match(error.message, pattern);
    assert.match(error.message, new RegExp(`Nothing was removed\\. Run ${retireCommand} again\\.$`));
    return true;
  });
}

test('ledger retire stops, even with --force, and keeps the worktree when the ledger changes after the archive copy is written', (t) => {
  const { h, app } = setup(t);
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  const run = retireWithChange(t, h, app, 'fix-login', () => writeLedgerFile(file, `${read(file)}- a late decision\n`));
  stopsWith(run, /^Stopped before removing the worktree .*\/fix-login: the ledger .*\/fix-login\.json changed after the archive copy .*\/[0-9-]+-fix-login\.json was written\./);
  assert.ok(existsSync(worktreeOf(app, 'fix-login')));
  assert.match(read(file), /a late decision/);
});

test('ledger retire stops, even with --force, and keeps the worktree when the evidence changes after the archive copy is written', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  const run = retireWithChange(t, h, app, 'fix-login', () => writeFileSync(path.join(evidence, 'late.txt'), 'late\n'));
  stopsWith(run, /^Stopped before removing the worktree .*: the evidence .*\/\.claude\/evidence\/ changed after the archive copy .* was written\./);
  assert.ok(existsSync(path.join(evidence, 'late.txt')));
});

test('ledger retire stops and keeps the backlog ledger when it changes after the archive copy is written', (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'later' });
  const run = retireWithChange(t, h, app, 'later', () => writeFileSync(file, `${read(file)}- a late note\n`));
  stopsWith(run, /^Stopped before removing the backlog ledger .*\/later\.md: the ledger .*\/later\.md changed after the archive copy .*-later\.json was written\./);
  assert.match(read(file), /a late note/);
});

test('ledger retire keeps the backlog ledger when it changes between the check and the removal', (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'later' });
  const run = retireWithChange(t, h, app, 'later', () => writeFileSync(file, `${read(file)}- a late note\n`), true);
  stopsWith(run, /^Stopped before removing the backlog ledger .*\/later\.md: the ledger .*\/later\.md changed after the archive copy .*-later\.json was written\./);
  assert.match(read(file), /a late note/);
});

test('ledger retire leaves the active ledger, and says so, when it changes after the worktree is removed', (t) => {
  const { h, app } = setup(t);
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  const run = retireWithChange(t, h, app, 'fix-login', () => writeLedgerFile(file, `${read(file)}- a late note\n`), true);
  assert.throws(run, (error) => error instanceof Failure && /^The worktree is removed and the ledger archived, but the active ledger .*fix-login\.json is left: it changed after the archive copy .* was written\. Retire it with .* task retire fix-login --force\.$/.test(error.message));
  assert.equal(existsSync(worktreeOf(app, 'fix-login')), false);
  assert.match(read(file), /a late note/);
});

test('ledger retire refuses a parent whose child has no ledger anywhere, even when its line says retired; --force retires it', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'epic', children: [`- lost @ ${app} (retired 2026-10-01)`] });
  needsOperator(ledger(h, app, 'task', 'retire', 'epic'), /^Not retired: child lost has no ledger anywhere\. Remove its line under ## Children, or pass --force\.$/m);
  assert.ok(existsSync(worktreeOf(app, 'epic')));
  assert.match(ok(ledger(h, app, 'task', 'retire', 'epic', '--dry-run')), /^Retiring it needs --force: child lost has no ledger anywhere\.$/m);
  ok(ledger(h, app, 'task', 'retire', 'epic', '--force'));
  assert.equal(existsSync(worktreeOf(app, 'epic')), false);
});

test('ledger retire asks gh for the default branch when origin/HEAD is not set', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  git(h, app, 'push', '--quiet', 'origin', 'main:trunk');
  git(h, app, 'remote', 'set-head', 'origin', '-d');
  stubGh(h, `case "$1 $2" in "repo view") echo '{"defaultBranchRef":{"name":"trunk"}}' ;; *) echo '[]' ;; esac`);
  const ran = ledger(h, app, 'task', 'retire', 'fix-login', '--dry-run');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /^branch +me\/fix-login · no commits ahead of origin\/trunk · /m);
  assert.doesNotMatch(ran.stderr, /default branch/);
});

test('ledger retire guesses main, with a warning that names the guess, when neither origin/HEAD nor gh names the default branch', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  git(h, app, 'remote', 'set-head', 'origin', '-d');
  const ran = ledger(h, app, 'task', 'retire', 'fix-login', '--dry-run');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /^warning: .*default branch.*gh repo view failed.*guess(es)? main\b/m);
  assert.match(ran.stdout, /^branch +me\/fix-login · no commits ahead of origin\/main · /m);
});

test('ledger retire asks gh for merged PRs by head branch and merged state, with a limit far above the default 30', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const calls = path.join(h, 'gh-calls');
  stubGh(h, `echo "$@" >> ${JSON.stringify(calls)}\necho '[]'`);
  ok(ledger(h, app, 'task', 'retire', 'fix-login'));
  const lines = read(calls).trim().split('\n');
  const prList = lines.find((line) => line.startsWith('pr list ')) ?? assert.fail(lines.join('\n'));
  assert.match(prList, /--head me\/fix-login\b/);
  assert.match(prList, /--state merged\b/);
  const limit = /--limit (\d+)/.exec(prList)?.[1];
  assert.ok(limit !== undefined && Number(limit) >= 1000, prList);
  assert.equal(lines.some((line) => line.startsWith('repo view')), false, 'origin/HEAD is set, so gh is not asked for the default branch');
});

test('ledger retire --dry-run --json names the open PR of a branch that is not merged, and asks for none once it is', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  worktreeTask(h, app, { slug: 'shipped' });
  const calls = path.join(h, 'gh-calls');
  stubGh(h, `echo "$@" >> ${JSON.stringify(calls)}\ncase "$*" in *"--state all"*) echo '[{"state":"CLOSED","number":11},{"state":"OPEN","number":12}]' ;; *) echo '[]' ;; esac`);
  git(h, worktreeOf(app, 'fix-login'), 'commit', '--quiet', '--allow-empty', '-m', 'work');

  const open = JSON.parse(ledger(h, app, 'task', 'retire', 'fix-login', '--dry-run', '--json').stdout);
  assert.equal(open.worktree.merged, false);
  assert.equal(open.worktree.openPr, 12);

  rmSync(calls);
  const merged = JSON.parse(ledger(h, app, 'task', 'retire', 'shipped', '--dry-run', '--json').stdout);
  assert.equal(merged.worktree.merged, true);
  assert.equal(merged.worktree.openPr, undefined);
  assert.equal(read(calls).includes('--state all'), false, read(calls));
});

test('ledger task --help lists abandon, and its own help names the slug, --reason, --dry-run and --force', (t) => {
  const { h } = setup(t);
  assert.match(ok(ledger(h, h, 'task', '--help')), /^\s+abandon\b/m);
  const stdout = ok(ledger(h, h, 'task', 'abandon', '--help'));
  assert.match(stdout, /^Usage: ledger task abandon \[options\] \[slug\]/m);
  for (const pattern of [/--reason/, /--dry-run/, /--force/]) assert.match(stdout, pattern);
});

test('ledger task abandon refuses a missing, empty or multi-line --reason, and changes nothing', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const before = snapshot(h);
  for (const reason of [undefined, '', '   ', 'no longer needed\nby anyone']) {
    const ran = ledger(h, app, 'task', 'abandon', 'fix-login', ...(reason === undefined ? [] : ['--reason', reason]));
    assert.notEqual(ran.status, 0, `reason ${JSON.stringify(reason)}; stdout:\n${ran.stdout}`);
    assert.match(ran.stderr, /reason/, `reason ${JSON.stringify(reason)}`);
    assert.deepEqual(snapshot(h), before, `reason ${JSON.stringify(reason)}`);
  }
});

test('ledger task abandon retires a task whose branch is not merged, without --force, and keeps the branch', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const head = commitIn(h, worktreeOf(app, 'fix-login'));
  noPr(h);
  const stdout = ok(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed'));
  assert.equal(existsSync(worktreeOf(app, 'fix-login')), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login.json`]);
  assert.match(stdout, /kept +branch me\/fix-login/);
  assert.doesNotMatch(stdout, /deleted +branch/);
  assert.equal(git(h, app, 'rev-parse', 'me/fix-login'), head);
});

test('ledger task abandon with no slug abandons the task of the worktree it runs in', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  commitIn(h, worktreeOf(app, 'fix-login'));
  noPr(h);
  ok(ledger(h, worktreeOf(app, 'fix-login'), 'task', 'abandon', '--reason', 'no longer needed'));
  assert.equal(existsSync(worktreeOf(app, 'fix-login')), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login.json`]);
});

test('ledger task abandon writes "<date> abandoned: <reason>" to the notes of the archived ledger', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  commitIn(h, worktreeOf(app, 'fix-login'));
  noPr(h);
  ok(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', '  the API it fixed was removed  '));
  const archived = read(path.join(archiveFolder(h, app), `${today()}-fix-login.json`));
  assert.match(archived, new RegExp(`^## Notes\\n(?:.*\\n)*${today()} abandoned: the API it fixed was removed$`, 'm'));
});

test('ledger task abandon of a backlog task archives it with the reason', (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'later' });
  ok(ledger(h, app, 'task', 'abandon', 'later', '--reason', 'done another way'));
  assert.equal(existsSync(file), false);
  assert.match(read(path.join(archiveFolder(h, app), `${today()}-later.json`)), new RegExp(`^${today()} abandoned: done another way$`, 'm'));
});

test('ledger task abandon refuses uncommitted changes without --force, and --force abandons anyway', (t) => {
  const { h, app } = setup(t);
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'scratch.txt'), 'not committed\n');
  needsOperator(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed'), /1 uncommitted change[^]*--force/);
  assert.ok(existsSync(file));
  assert.deepEqual(archiveList(h, app), []);
  ok(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--force'));
  assert.equal(existsSync(worktreeOf(app, 'fix-login')), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login.json`]);
});

test('ledger task abandon refuses a parent with active children without --force, and --force abandons it', (t) => {
  const { h, app } = setup(t);
  const epic = worktreeTask(h, app, { slug: 'epic', children: ['- part'] });
  backlogTask(h, app, { slug: 'part', parent: 'epic' });
  needsOperator(ledger(h, app, 'task', 'abandon', 'epic', '--reason', 'no longer needed'), /epic has active children: part\./);
  assert.ok(existsSync(epic));
  assert.deepEqual(archiveList(h, app), []);
  ok(ledger(h, app, 'task', 'abandon', 'epic', '--reason', 'no longer needed', '--force'));
  assert.equal(existsSync(worktreeOf(app, 'epic')), false);
});

test('ledger task abandon --dry-run prints the plan and changes nothing; an unmerged branch is no blocker and is kept', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  commitIn(h, worktreeOf(app, 'fix-login'));
  noPr(h);
  const before = snapshot(h);
  const stdout = ok(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--dry-run'));
  assert.deepEqual(snapshot(h), before);
  assert.match(stdout, /dry run/i);
  assert.match(lineWith(stdout, `${today()}-fix-login.json`), /archive/);
  assert.match(stdout, /keep the branch me\/fix-login/);
  assert.doesNotMatch(stdout, /delete the branch/);

  const plan = JSON.parse(ok(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--dry-run', '--json')));
  assert.deepEqual(snapshot(h), before);
  assert.equal(plan.blocked, false);
  assert.deepEqual(plan.blockers, []);
  assert.ok(plan.steps.some((step: string) => step.startsWith('keep the branch me/fix-login')), plan.steps.join('\n'));
  assert.ok(!plan.steps.some((step: string) => step.startsWith('delete the branch')), plan.steps.join('\n'));
});

test('ledger task abandon --dry-run names uncommitted changes as a blocker and changes nothing', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  commitIn(h, worktreeOf(app, 'fix-login'));
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'scratch.txt'), 'x');
  noPr(h);
  const before = snapshot(h);
  const plan = JSON.parse(ok(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--dry-run', '--json')));
  assert.deepEqual(snapshot(h), before);
  assert.deepEqual(plan.blockers.map(({ kind }: { kind: string }) => kind), ['dirty']);
});

const abandonCommand = `${escapeRegExp(shellWord(LEDGER_BIN))} task abandon`;

test('ledger task abandon names abandon in its refusals: "Not abandoned:", and to abandon it anyway', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'scratch.txt'), 'not committed\n');
  needsOperator(
    ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed'),
    /^Not abandoned: it has 1 uncommitted change\. Add --force to abandon it anyway\. Uncommitted changes are lost with the worktree\.$/m,
  );
});

test('ledger task abandon names the abandon to run again, with its slug and the same reason quoted as one shell word', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  mkdirSync(path.join(worktree, '.claude/logs'));
  symlinkSync('logs', path.join(worktree, '.claude/evidence'));
  const ran = ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed');
  needsOperator(ran, new RegExp(`^Not abandoned: .*then run ${abandonCommand} fix-login --reason 'no longer needed' again\\.$`, 'm'));
  assert.doesNotMatch(ran.stderr, /task retire/);
});

test('ledger task abandon names abandon in its slug hints', (t) => {
  const { h, app } = setup(t);
  failed(ledger(h, app, 'task', 'abandon', '--reason', 'no longer needed'), new RegExp(`^No task ledger in or above .*Give a slug: ${abandonCommand} <slug> --reason 'no longer needed'\\.$`, 'm'));
  failed(ledger(h, app, 'task', 'abandon', 'nothing', '--reason', 'gone'), /^No task ledger is named "nothing" .*Nothing was abandoned\./m);
});

/** Abandons the active task `slug`, written as `markdown` with a worktree that is not on this machine: refused, then done with --force. */
function abandonNotHere(h: string, app: string, slug: string, markdown: string, refusal: RegExp): void {
  const file = putActive(h, app, slug, markdown);
  needsOperator(ledger(h, app, 'task', 'abandon', slug, '--reason', 'no longer needed'), refusal);
  assert.doesNotMatch(read(file), /abandoned:/);
  assert.deepEqual(archiveList(h, app), []);
  ok(ledger(h, app, 'task', 'abandon', slug, '--reason', 'no longer needed', '--force'));
  assert.equal(existsSync(file), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-${slug}.json`]);
  assert.match(read(path.join(archiveFolder(h, app), `${today()}-${slug}.json`)), new RegExp(`^${today()} abandoned: no longer needed$`, 'm'));
}

test('ledger task abandon --force of a task whose worktree is on another machine archives it with the note', (t) => {
  const { h, app } = setup(t);
  const worktree = path.join(h, 'other-machine/app/.claude/worktrees/far');
  abandonNotHere(h, app, 'far', ledgerText({ slug: 'far', main: app, worktree }), /^Not abandoned: .*may be live on another machine\. Add --force/m);
});

test('ledger task abandon --force of a lost task archives it with the note', (t) => {
  const { h, app } = setup(t);
  const worktree = worktreeOf(app, 'gone');
  const markdown = ledgerText({ slug: 'gone', main: app, worktree }).replace(`- worktree: ${worktree}\n`, `- worktree: ${worktree}\n- lost: 2026-11-01 — folder ${worktree} not found\n`);
  abandonNotHere(h, app, 'gone', markdown, /^Not abandoned: it is marked lost since 2026-11-01.*Add --force/m);
});

test('ledger task abandon of a detached HEAD with unmerged commits needs --force, as no branch keeps them and they would be lost', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  git(h, worktree, 'checkout', '--quiet', '--detach');
  commitIn(h, worktree);
  noPr(h);
  const plan = JSON.parse(ok(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--dry-run', '--json')));
  assert.deepEqual(plan.blockers.map(({ kind, forceable }: { kind: string; forceable: boolean }) => ({ kind, forceable })), [{ kind: 'unmerged', forceable: true }]);
  assert.match(plan.blockers[0].reason, /would be lost/);
  needsOperator(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed'), /^Not abandoned: .*would be lost\. Add --force to abandon it anyway\./m);
  assert.ok(existsSync(worktree));
  ok(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--force'));
  assert.equal(existsSync(worktree), false);
});

test('ledger task abandon --dry-run says abandoning needs --force, and names what cannot be abandoned even with it', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  writeFileSync(path.join(worktree, 'scratch.txt'), 'not committed\n');
  mkdirSync(path.join(worktree, '.claude/logs'));
  symlinkSync('logs', path.join(worktree, '.claude/evidence'));
  const stdout = ok(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--dry-run'));
  assert.match(stdout, /^Abandoning it needs --force: it has 1 uncommitted change\.$/m);
  assert.match(stdout, /^It cannot be abandoned, not even with --force: /m);
  assert.doesNotMatch(stdout, /retir/i);
});

test('ledger task abandon says abandon guesses main when neither origin/HEAD nor gh names the default branch', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  git(h, app, 'remote', 'set-head', 'origin', '-d');
  const ran = ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--dry-run');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /^warning: .*default branch.*Abandon guesses main\.$/m);
});

test('ledger task abandon outside a repository says to run the abandon, with its slug and reason, in the repo of the task', (t) => {
  const { h } = setup(t);
  const hint = (slug: string): RegExp => new RegExp(`is not inside a git repository\\. Run ${abandonCommand} ${escapeRegExp(slug)} --reason 'no longer needed' in the repo of the task\\.$`, 'm');
  failed(ledger(h, h, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed'), hint('fix-login'));
  failed(ledger(h, h, 'task', 'abandon', '--reason', 'no longer needed'), hint('<slug>'));
});

test('ledger task abandon of a child marks it retired in its parent and copies its report there', (t) => {
  const { h, app } = setup(t);
  const epic = worktreeTask(h, app, { slug: 'epic', children: ['- part (started 2026-11-01)'] });
  worktreeTask(h, app, { slug: 'part', parent: 'epic', report: ['Dropped: done another way.'] });
  ok(ledger(h, app, 'task', 'abandon', 'part', '--reason', 'done another way'));
  const text = read(epic);
  assert.match(text, new RegExp(`^- part \\(retired ${today()}\\)$`, 'm'));
  assert.match(text, /## Child reports\n### part\nDropped: done another way\.\n/);
});

/** The lines of the first section headed `heading`, the ledger's own one, without blank lines; none when it has no such section. */
function sectionLines(markdown: string, heading: string): string[] {
  const lines = markdown.split('\n');
  const start = lines.indexOf(heading);
  if (start === -1) return [];
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  return lines.slice(start + 1, end === -1 ? undefined : end).filter((line) => line !== '');
}

test("ledger task abandon adds its note to the live ledger's own ## Notes before it archives, and the archive copy holds that noted ledger", (t) => {
  const { h, app } = setup(t);
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  git(h, app, 'worktree', 'lock', worktreeOf(app, 'fix-login'));
  failed(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed'), /^Could not remove the worktree /m);
  assert.deepEqual(sectionLines(read(file), '## Notes'), [`${today()} abandoned: no longer needed`]);
  assert.equal(read(path.join(archiveFolder(h, app), `${today()}-fix-login.json`)), read(file));
});

test('ledger task abandon run again after a failure, another day with another reason, adds no second note and finds the archive copy it wrote', (t) => {
  const { h, app } = setup(t);
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  git(h, app, 'worktree', 'lock', worktree);
  failed(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed'), /^Could not remove the worktree /m);
  git(h, app, 'worktree', 'unlock', worktree);
  const copy = path.join(archiveFolder(h, app), `${today()}-fix-login.json`);
  const noted = read(file).replace(`${today()} abandoned:`, '2000-01-01 abandoned:');
  for (const ledgerFile of [file, copy]) writeLedgerFile(ledgerFile, noted);

  const stdout = ok(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'done another way'));
  assert.match(stdout, /^already archived /m);
  assert.doesNotMatch(stdout, /added the note/);
  assert.equal(existsSync(worktree), false);
  assert.equal(existsSync(file), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login.json`]);
  assert.equal(read(copy), noted);
  assert.deepEqual(sectionLines(noted, '## Notes'), ['2000-01-01 abandoned: no longer needed']);
});

test('ledger task abandon --dry-run lists adding the note as its first step and changes nothing; a refused abandon adds no note', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const step = `add the note "${today()} abandoned: no longer needed" to the ledger's ## Notes`;
  const before = snapshot(h);
  assert.match(ok(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--dry-run')), new RegExp(`^1\\. ${escapeRegExp(step)}$`, 'm'));
  assert.equal(JSON.parse(ok(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--dry-run', '--json'))).steps[0], step);
  assert.deepEqual(snapshot(h), before);

  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'scratch.txt'), 'not committed\n');
  const dirty = snapshot(h);
  needsOperator(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed'), /^Not abandoned: it has 1 uncommitted change\./m);
  assert.deepEqual(snapshot(h), dirty);
});

test('ledger task abandon adds no note and archives nothing when the ledger changes after it was read', (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'later' });
  asCli(t, h);
  const paths = ledgerPaths(h);
  const context: Context = { paths, cwd: app, store: fileStore(paths) };
  const plan = planRetire(readRetire(context, 'later', { verb: 'abandon', reason: 'done another way' }), { force: false });
  writeFileSync(file, `${read(file)}- a late note\n`);
  assert.throws(
    () => executeRetire(context, plan, { line: () => {}, warn: () => {} }),
    (error) =>
      error instanceof Failure &&
      new RegExp(`^Could not add the note to .*/later\\.md: the ledger changed after it was read\\. Nothing was changed\\. Run ${abandonCommand} later --reason 'done another way' again\\.$`).test(error.message),
  );
  assert.doesNotMatch(read(file), /abandoned:/);
  assert.deepEqual(archiveList(h, app), []);
});

/** When a change reaches the ledger of an abandon: once the store has listed it, as the task and its children are read, or once the plan is made. */
type Moment = 'after reading' | 'after planning';

/** The run of an abandon of the active task `slug`, planned in this process without --force; `meanwhile` changes the store once, at `moment`. */
function abandonWithChange(h: string, app: string, slug: string, moment: Moment, meanwhile: () => void): () => void {
  const paths = ledgerPaths(h);
  const real = fileStore(paths);
  let pending = moment === 'after reading';
  const list = (repo: string) => {
    const listed = real.active.list(repo);
    if (pending && listed.some(({ name }) => name === slug)) {
      pending = false;
      meanwhile();
    }
    return listed;
  };
  const context: Context = { paths, cwd: app, store: { ...real, active: { ...real.active, list } } };
  const plan = planRetire(readRetire(context, slug, { verb: 'abandon', reason: 'no longer needed' }), { force: false });
  assert.equal(plan.blocked, false);
  if (moment === 'after planning') meanwhile();
  return () => executeRetire(context, plan, { line: () => {}, warn: () => {} });
}

function stopsBeforeNote(run: () => void, file: string, slug: string, message?: string): void {
  assert.throws(
    run,
    (error) => {
      assert.ok(error instanceof Failure);
      assert.equal(error.message, `Could not add the note to ${file}: the ledger changed after it was read. Nothing was changed. Run ${shellWord(LEDGER_BIN)} task abandon ${slug} --reason 'no longer needed' again.`);
      return true;
    },
    message,
  );
}

/** The active task `slug` has no note, no archive copy and its worktree still. */
function notAbandoned(h: string, app: string, slug: string, file: string): void {
  assert.doesNotMatch(read(file), /abandoned:/);
  assert.deepEqual(archiveList(h, app), []);
  assert.ok(existsSync(worktreeOf(app, slug)));
}

test('ledger task abandon adds no note, archives nothing and removes nothing when an active ledger changes after it was read', (t) => {
  const { h, app } = setup(t);
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  asCli(t, h);
  for (const moment of ['after planning', 'after reading'] as const) {
    const decision = `- a late decision, ${moment}`;
    stopsBeforeNote(abandonWithChange(h, app, 'fix-login', moment, () => writeLedgerFile(file, `${read(file)}${decision}\n`)), file, 'fix-login', `no failure ${moment}`);
    notAbandoned(h, app, 'fix-login', file);
    assert.ok(read(file).includes(decision), moment);
  }
});

test('ledger task abandon adds no note, archives nothing and removes nothing when another session claims the task after the plan is made', (t) => {
  const { h, app } = setup(t);
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  asCli(t, h);
  const claim = () => ok(ledger(h, worktreeOf(app, 'fix-login'), 'task', 'claim', '--session', 'other-session'));
  stopsBeforeNote(abandonWithChange(h, app, 'fix-login', 'after planning', claim), file, 'fix-login');
  notAbandoned(h, app, 'fix-login', file);
  assert.match(read(file), /^- claim: session other-session since /m);
});

test('ledger task abandon of a parent that gains a child link after its children were read adds no note, archives nothing and removes nothing without --force; run again, it names the child', (t) => {
  const { h, app } = setup(t);
  const epic = worktreeTask(h, app, { slug: 'epic' });
  backlogTask(h, app, { slug: 'part', parent: 'epic' });
  asCli(t, h);
  const link = () => writeLedgerFile(epic, read(epic).replace('## Report\n', '## Children\n- part\n\n## Report\n'));
  stopsBeforeNote(abandonWithChange(h, app, 'epic', 'after reading', link), epic, 'epic');
  notAbandoned(h, app, 'epic', epic);
  assert.match(read(epic), /^- part$/m);
  needsOperator(ledger(h, app, 'task', 'abandon', 'epic', '--reason', 'no longer needed'), /^Not abandoned: epic has active children: part\./m);
});

test('ledger task abandon of a parent that gains a child link and another abandon note after it was read adds no note of its own, archives nothing and removes nothing; run again, it names the child', (t) => {
  const { h, app } = setup(t);
  const epic = worktreeTask(h, app, { slug: 'epic' });
  backlogTask(h, app, { slug: 'part', parent: 'epic' });
  asCli(t, h);
  const other = '2000-01-01 abandoned: done another way';
  const linkAndNote = () => writeLedgerFile(epic, `${read(epic).replace('## Report\n', '## Children\n- part\n\n## Report\n')}\n## Notes\n${other}\n`);
  stopsBeforeNote(abandonWithChange(h, app, 'epic', 'after reading', linkAndNote), epic, 'epic');
  assert.deepEqual(sectionLines(read(epic), '## Notes'), [other]);
  assert.match(read(epic), /^- part$/m);
  assert.deepEqual(archiveList(h, app), []);
  assert.ok(existsSync(worktreeOf(app, 'epic')));
  needsOperator(ledger(h, app, 'task', 'abandon', 'epic', '--reason', 'no longer needed'), /^Not abandoned: epic has active children: part\./m);
});

test('ledger task abandon archives the ledger it read and noted, though its goal changed and changed back after the read: a rerun finds that one copy', (t) => {
  const { h, app } = setup(t);
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  git(h, app, 'worktree', 'lock', worktree);
  asCli(t, h);
  const original = read(file);
  const run = abandonWithChange(h, app, 'fix-login', 'after reading', () => writeLedgerFile(file, original.replace('Goal of fix-login.', 'Another goal.')));
  writeLedgerFile(file, original);
  assert.throws(run, /Could not remove the worktree /);
  assert.deepEqual(sectionLines(read(file), '## Notes'), [`${today()} abandoned: no longer needed`]);
  assert.equal(read(path.join(archiveFolder(h, app), `${today()}-fix-login.json`)), read(file));

  git(h, app, 'worktree', 'unlock', worktree);
  assert.match(ok(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed')), /^already archived /m);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login.json`]);
  assert.equal(existsSync(worktree), false);
});

test('ledger task abandon adds its note before it archives: an archive write that fails finds the note in the live ledger and leaves no copy', (t) => {
  const { h, app } = setup(t);
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  asCli(t, h);
  const paths = ledgerPaths(h);
  const real = fileStore(paths);
  let atArchive: string | undefined;
  const write = (): void => {
    atArchive = read(file);
    throw new Error('the disk is full');
  };
  const context: Context = { paths, cwd: app, store: { ...real, archive: { ...real.archive, write } } };
  const plan = planRetire(readRetire(context, 'fix-login', { verb: 'abandon', reason: 'no longer needed' }), { force: false });
  assert.throws(() => executeRetire(context, plan, { line: () => {}, warn: () => {} }), /Could not archive fix-login: the disk is full\./);
  assert.deepEqual(sectionLines(atArchive ?? '', '## Notes'), [`${today()} abandoned: no longer needed`]);
  assert.deepEqual(sectionLines(read(file), '## Notes'), [`${today()} abandoned: no longer needed`]);
  assert.deepEqual(archiveList(h, app), []);
  assert.ok(existsSync(worktreeOf(app, 'fix-login')));
});

/**
 * A worktree task with evidence, whose record names this machine, and a retire that archived it and removed its
 * worktree, then stopped, as the store could not delete the active ledger.
 */
function retiredWorktreeRemoved(t: TestContext) {
  const { h, app } = setup(t);
  const file = worktreeTask(h, app, { slug: 'fix-login' });
  writeLedgerFile(file, read(file).replace('- design refs: none\n', `- design refs: none\n- host: ${THIS_HOST}\n`));
  const worktree = worktreeOf(app, 'fix-login');
  mkdirSync(path.join(worktree, '.claude/evidence'));
  writeFileSync(path.join(worktree, '.claude/evidence/red.txt'), 'failing\n');
  asCli(t, h);
  const paths = ledgerPaths(h);
  const real = fileStore(paths);
  const remove = (): boolean => {
    throw new Error('the disk is full');
  };
  const context: Context = { paths, cwd: app, store: { ...real, active: { ...real.active, remove } } };
  const plan = planRetire(readRetire(context, 'fix-login'), { force: false });
  assert.throws(() => executeRetire(context, plan, { line: () => {}, warn: () => {} }), /The worktree is removed and the ledger archived, but the active ledger .* is left: the disk is full\./);
  assert.equal(existsSync(worktree), false);
  return { h, app, file };
}

test('ledger task abandon finishes a retire that archived the task and removed its worktree, as a retire run again does, and says the reason is not saved', (t) => {
  const { h, app, file } = retiredWorktreeRemoved(t);
  const copy = path.join(archiveFolder(h, app), `${today()}-fix-login.json`);
  const archived = read(copy);
  const before = snapshot(h);
  const plan = JSON.parse(ok(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--dry-run', '--json')));
  assert.deepEqual(snapshot(h), before);
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(plan.steps.slice(0, 2), ['add no note: a retire already archived the ledger, so the reason is not saved', `leave the archive as it is: the ledger is archived already at ${copy}`]);

  const ran = ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, new RegExp(`^warning: the reason is not saved: a retire already archived fix-login to ${escapeRegExp(copy)}, and an archive copy is never changed\\.$`, 'm'));
  assert.doesNotMatch(ran.stderr, /evidence/);
  assert.match(ran.stdout, /^already archived /m);
  assert.equal(existsSync(file), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login`, `${today()}-fix-login.json`]);
  assert.equal(read(copy), archived);
  assert.equal(read(path.join(archiveFolder(h, app), `${today()}-fix-login/red.txt`)), 'failing\n');
});

test('ledger task abandon after a retire that archived the ledger but could not remove the worktree removes it, keeps the one archive copy as it is, and says the reason is not saved', (t) => {
  const { h, app, worktree } = retiredOnceLocked(t);
  const copy = path.join(archiveFolder(h, app), `${today()}-fix-login.json`);
  const archived = read(copy);
  const ran = ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'done another way');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /^warning: the reason is not saved: a retire already archived fix-login to /m);
  assert.equal(existsSync(worktree), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login`, `${today()}-fix-login.json`]);
  assert.equal(read(copy), archived);
  assert.doesNotMatch(archived, /abandoned:/);
  assert.equal(read(path.join(archiveFolder(h, app), `${today()}-fix-login/red.txt`)), 'failing\n');
});

test('ledger task abandon after a retire refuses, as a retire run again does, even with --force, when the worktree has evidence the archive copy lacks, and changes nothing', (t) => {
  const { h, app, evidence } = retiredOnceLocked(t);
  writeFileSync(path.join(evidence, 'later.txt'), 'added after the retire\n');
  const before = snapshot(h);
  needsOperator(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', 'done another way', '--force'), /^Not abandoned: .*fix-login\.json is archived already, but its evidence differs from .*\/\.claude\/evidence\/\./m);
  assert.deepEqual(snapshot(h), before);
});

/** Abandons the child `part` of `epic`, whose report is `report`, which copies that report to the parent; then abandons `epic`. Gives the archived epic. */
function abandonParentWithReport(t: TestContext, report: string[]): string {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'epic', children: ['- part'] });
  worktreeTask(h, app, { slug: 'part', parent: 'epic', report });
  ok(ledger(h, app, 'task', 'abandon', 'part', '--reason', 'superseded'));
  ok(ledger(h, app, 'task', 'abandon', 'epic', '--reason', 'no longer needed'));
  return read(path.join(archiveFolder(h, app), `${today()}-epic.json`));
}

test('ledger task abandon writes its note to the parent ledger, though a child report copied there has an abandoned: line', (t) => {
  const archived = abandonParentWithReport(t, ['2026-11-20 abandoned: superseded']);
  assert.deepEqual(sectionLines(archived, '## Notes'), [`${today()} abandoned: no longer needed`]);
  assert.deepEqual(sectionLines(archived, '## Child reports'), ['### part', '2026-11-20 abandoned: superseded']);
});

test("ledger task abandon writes its note to the parent's own ## Notes, not under the last child report copied there", (t) => {
  const archived = abandonParentWithReport(t, ['Dropped: done another way.']);
  assert.deepEqual(sectionLines(archived, '## Notes'), [`${today()} abandoned: no longer needed`]);
  assert.deepEqual(sectionLines(archived, '## Child reports'), ['### part', 'Dropped: done another way.']);
});

test('ledger task abandon refuses a reason with a line break before or after it, and changes nothing', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const before = snapshot(h);
  for (const reason of ['\nno longer needed', 'no longer needed\n', '\r\nno longer needed\r\n']) {
    failed(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', reason), /^The reason to abandon a task must be one line\.$/m);
    assert.deepEqual(snapshot(h), before, `reason ${JSON.stringify(reason)}`);
  }
});

test('ledger task abandon with an empty reason names its own bin/ledger in the command to run', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  failed(ledger(h, app, 'task', 'abandon', 'fix-login', '--reason', ' '), new RegExp(`^An abandoned task needs a reason: ${abandonCommand} <slug> --reason <text>$`, 'm'));
});

test('ledger task abandon says "Not abandoned:" when active children stop it', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'epic', children: ['- part'] });
  backlogTask(h, app, { slug: 'part', parent: 'epic' });
  needsOperator(ledger(h, app, 'task', 'abandon', 'epic', '--reason', 'no longer needed'), /^Not abandoned: epic has active children: part\. Retire them first, or pass --force\.$/m);
});

// --- A backlog task of a repo with no checkout, retired by --repo ---

const EXACT = 'github.com/me/exact2';
const KERB = 'github.com/me/kerb-racer';

/** Replaces git and gh on PATH with scripts that leave a mark, for a command that must run neither. */
function markCalls(h: string): string {
  const mark = path.join(h, 'git-or-gh-was-called');
  for (const tool of ['git', 'gh']) {
    const file = path.join(h, 'stub-bin', tool);
    writeFileSync(file, `#!/bin/sh\ntouch ${JSON.stringify(mark)}\nexit 1\n`);
    chmodSync(file, 0o755);
  }
  return mark;
}

/** The operator's case: a child in exact2 whose parent is in kerb-racer, both in the backlog, with neither repo checked out. */
function uncheckedOut(t: TestContext) {
  const h = home(t);
  const [exact, kerb] = [path.join(h, 'repos/exact2'), path.join(h, 'repos/kerb-racer')];
  const store = fileStore(ledgerPaths(h));
  const child = 'ios-silent-and-volume-signals';
  store.backlog.write(EXACT, child, ledgerText({ slug: child, main: exact, branch: child, parent: `ios-game-sound @ ${kerb}`, report: ['Dropped: the game has no sound yet.'] }));
  store.backlog.write(KERB, 'ios-game-sound', ledgerText({ slug: 'ios-game-sound', main: kerb, branch: 'ios-game-sound', children: [`- ${child} @ ${exact}`] }));
  return { h, exact, kerb, store, child };
}

test('ledger retire --repo archives a backlog task of a repo with no checkout, run outside any git repo, and runs neither git nor gh', (t) => {
  const { h, store, child } = uncheckedOut(t);
  const text = store.backlog.read(EXACT, child)?.text;
  const mark = markCalls(h);
  ok(ledger(h, h, 'task', 'retire', child, '--repo', 'me/exact2'));
  assert.equal(store.backlog.has(EXACT, child), false);
  assert.equal(store.archive.read(EXACT, `${today()}-${child}`)?.text, text);
  assert.equal(existsSync(mark), false, 'git or gh was called');
});

test('ledger retire --repo takes the repo key too, and records the retirement in a parent in another repo with no checkout', (t) => {
  const { h, exact, kerb, store, child } = uncheckedOut(t);
  const stdout = ok(ledger(h, h, 'task', 'retire', child, '--repo', EXACT));
  const parent = store.backlog.read(KERB, 'ios-game-sound')?.text ?? assert.fail('the parent is gone');
  assert.match(parent, new RegExp(`^- ${child} @ ${exact.replaceAll('/', '\\/')} \\(retired ${today()}\\)$`, 'm'));
  assert.match(parent, new RegExp(`### ${child}@${exact.replaceAll('/', '\\/')}\\nDropped: the game has no sound yet\\.`));
  assert.ok(stdout.split('\n').includes('Hand back to ios-game-sound: continue it in its own session.'), stdout);
});

test('ledger retire --repo --dry-run prints the plan of a backlog task with no checkout and changes nothing', (t) => {
  const { h, child } = uncheckedOut(t);
  const before = snapshot(h);
  const stdout = ok(ledger(h, h, 'task', 'retire', child, '--repo', 'me/exact2', '--dry-run'));
  assert.deepEqual(snapshot(h), before);
  assert.match(stdout, /dry run/i);
  assert.match(stdout, /delete the backlog ledger /);
  assert.match(stdout, /mark ios-silent-and-volume-signals @ .* retired under ## Children of ios-game-sound/);
});

test('ledger retire --repo refuses an active task and points to ledger store repair --lost', (t) => {
  const { h, store } = uncheckedOut(t);
  store.active.write(EXACT, 'live', ledgerText({ slug: 'live', main: path.join(h, 'repos/exact2'), worktree: path.join(h, 'repos/exact2/.claude/worktrees/live'), branch: 'live' }));
  const before = snapshot(h);
  needsOperator(ledger(h, h, 'task', 'retire', 'live', '--repo', 'me/exact2'), /ledger store repair .*--lost/);
  assert.deepEqual(snapshot(h), before);
});

test('ledger retire --repo refuses a slug two backlog ledgers of the repo share with exit 6, as a person must rename one', (t) => {
  const { h, store, child } = uncheckedOut(t);
  store.aliases.add('old-exact2', EXACT);
  store.backlog.write('old-exact2', child, ledgerText({ slug: child, main: path.join(h, 'repos/exact2'), branch: child }));
  const before = snapshot(h);
  needsOperator(ledger(h, h, 'task', 'retire', child, '--repo', 'me/exact2'), new RegExp(`^Several task ledgers are named "${child}"`, 'm'));
  assert.deepEqual(snapshot(h), before);
});

test('ledger retire --repo refuses a short label two repos share with exit 6, as a person must pick the repo', (t) => {
  const { h, store, child } = uncheckedOut(t);
  store.backlog.write('gitlab.com/me/exact2', child, ledgerText({ slug: child, branch: child }));
  const before = snapshot(h);
  needsOperator(ledger(h, h, 'task', 'retire', child, '--repo', 'me/exact2'), /^--repo me\/exact2 names 2 repos: github\.com\/me\/exact2, gitlab\.com\/me\/exact2\./m);
  assert.deepEqual(snapshot(h), before);
});

test('ledger retire --repo names what it cannot find: a repo the store does not know, or a slug that repo has no task of', (t) => {
  const { h } = uncheckedOut(t);
  const before = snapshot(h);
  failed(ledger(h, h, 'task', 'retire', 'ios-game-sound', '--repo', 'me/nowhere'), /me\/nowhere/);
  failed(ledger(h, h, 'task', 'retire', 'nothing', '--repo', 'me/exact2'), /^No task ledger is named "nothing" in the repo me\/exact2\./m);
  assert.deepEqual(snapshot(h), before);
});

/** A parent in kerb-racer whose child in exact2 has a ledger that names no main, so only the parent's line says where exact2 is. */
function childWithoutMain(t: TestContext) {
  const { h, exact, kerb, store, child } = uncheckedOut(t);
  store.backlog.write(EXACT, child, ledgerText({ slug: child, branch: child, parent: `ios-game-sound @ ${kerb}`, report: ['Dropped: the game has no sound yet.'] }));
  return { h, exact, store, child };
}

test('ledger retire --repo refuses a parent whose live child in another repo names no main, as a normal retire does', (t) => {
  const { h } = childWithoutMain(t);
  const before = snapshot(h);
  needsOperator(ledger(h, h, 'task', 'retire', 'ios-game-sound', '--repo', 'me/kerb-racer'), /^ios-game-sound has active children: ios-silent-and-volume-signals @ .*Retire them first, or pass --force\.$/m);
  assert.deepEqual(snapshot(h), before);
});

test('ledger retire --repo marks the parent of a child that names no main as retired', (t) => {
  const { h, exact, store, child } = childWithoutMain(t);
  ok(ledger(h, h, 'task', 'retire', child, '--repo', 'me/exact2'));
  const parent = store.backlog.read(KERB, 'ios-game-sound')?.text ?? assert.fail('the parent is gone');
  assert.match(parent, new RegExp(`^- ${child} @ ${exact.replaceAll('/', '\\/')} \\(retired ${today()}\\)$`, 'm'));
});

test('ledger retire and abandon do not count .claude/build-folders-pruned as an uncommitted change when .claude is not gitignored', (t) => {
  const h = home(t);
  const app = repository(h, path.join(h, 'repos/app'));
  worktreeTask(h, app, { slug: 'fix-login' });
  const fixWorktree = worktreeOf(app, 'fix-login');
  mkdirSync(path.join(fixWorktree, '.claude'), { recursive: true });
  const fixMarker = path.join(fixWorktree, '.claude/build-folders-pruned');
  writeFileSync(fixMarker, 'pruned\n');

  const plan = JSON.parse(ok(ledger(h, app, 'task', 'retire', 'fix-login', '--dry-run', '--json')));
  assert.equal(plan.worktree.dirty, 0);
  assert.equal(plan.blocked, false);
  assert.deepEqual(plan.blockers, []);
  assert.equal(existsSync(fixMarker), true);

  ok(ledger(h, app, 'task', 'retire', 'fix-login'));
  assert.equal(existsSync(fixWorktree), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login.json`]);

  worktreeTask(h, app, { slug: 'drop-login' });
  const dropWorktree = worktreeOf(app, 'drop-login');
  mkdirSync(path.join(dropWorktree, '.claude'), { recursive: true });
  writeFileSync(path.join(dropWorktree, '.claude/build-folders-pruned'), 'pruned\n');

  ok(ledger(h, app, 'task', 'abandon', 'drop-login', '--reason', 'no longer needed'));
  assert.equal(existsSync(dropWorktree), false);
});

test('ledger retire still counts any other uncommitted file alongside .claude/build-folders-pruned, inside or outside .claude', (t) => {
  const h = home(t);
  const app = repository(h, path.join(h, 'repos/app'));
  worktreeTask(h, app, { slug: 'inside' });
  const inside = worktreeOf(app, 'inside');
  mkdirSync(path.join(inside, '.claude'), { recursive: true });
  writeFileSync(path.join(inside, '.claude/build-folders-pruned'), 'pruned\n');
  writeFileSync(path.join(inside, '.claude/extra.txt'), 'keep\n');
  needsOperator(ledger(h, app, 'task', 'retire', 'inside'), /^Not retired: it has 1 uncommitted change\. Add --force/m);

  worktreeTask(h, app, { slug: 'outside' });
  const outside = worktreeOf(app, 'outside');
  mkdirSync(path.join(outside, '.claude'), { recursive: true });
  writeFileSync(path.join(outside, '.claude/build-folders-pruned'), 'pruned\n');
  writeFileSync(path.join(outside, 'scratch.txt'), 'wip\n');
  needsOperator(ledger(h, app, 'task', 'retire', 'outside'), /^Not retired: it has 1 uncommitted change\. Add --force/m);
});

test('ledger retire still blocks on an untracked file when status.showUntrackedFiles is no', (t) => {
  const h = home(t);
  const app = repository(h, path.join(h, 'repos/app'));
  worktreeTask(h, app, { slug: 'hidden-untracked' });
  const worktree = worktreeOf(app, 'hidden-untracked');
  git(h, worktree, 'config', 'status.showUntrackedFiles', 'no');
  writeFileSync(path.join(worktree, 'draft.txt'), 'wip\n');

  const plan = JSON.parse(ok(ledger(h, app, 'task', 'retire', 'hidden-untracked', '--dry-run', '--json')));
  assert.equal(plan.worktree.dirty, 1);
  assert.equal(plan.blocked, true);

  needsOperator(ledger(h, app, 'task', 'retire', 'hidden-untracked'), /^Not retired: it has 1 uncommitted change\. Add --force/m);
  assert.equal(existsSync(worktree), true);
});

test('ledger retire counts a staged .claude/build-folders-pruned as an uncommitted change in both dry run and real run', (t) => {
  const h = home(t);
  const app = repository(h, path.join(h, 'repos/app'));
  worktreeTask(h, app, { slug: 'staged-marker' });
  const worktree = worktreeOf(app, 'staged-marker');
  mkdirSync(path.join(worktree, '.claude'), { recursive: true });
  writeFileSync(path.join(worktree, '.claude/build-folders-pruned'), 'pruned\n');
  git(h, worktree, 'add', '.claude/build-folders-pruned');

  const plan = JSON.parse(ok(ledger(h, app, 'task', 'retire', 'staged-marker', '--dry-run', '--json')));
  assert.equal(plan.worktree.dirty, 1);
  assert.equal(plan.blocked, true);

  needsOperator(ledger(h, app, 'task', 'retire', 'staged-marker'), /^Not retired: it has 1 uncommitted change\. Add --force/m);
  assert.equal(existsSync(worktree), true);
});

test('ledger retire of a done task with an unmerged branch retires without --force and keeps the branch', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  const head = commitIn(h, worktree);
  noPr(h);
  ok(ledger(h, app, 'task', 'done', 'fix-login'));

  const plan = JSON.parse(ok(ledger(h, app, 'task', 'retire', 'fix-login', '--dry-run', '--json')));
  assert.equal(plan.blocked, false);
  assert.deepEqual(plan.blockers, []);

  const stdout = ok(ledger(h, app, 'task', 'retire', 'fix-login'));
  assert.match(stdout, /kept +branch me\/fix-login, because it is not merged/);
  assert.equal(existsSync(worktree), false);
  assert.equal(git(h, app, 'rev-parse', 'me/fix-login'), head);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login.json`]);
});

test('ledger retire of a task that is not done still refuses an unmerged branch without --force', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  commitIn(h, worktree);
  noPr(h);

  needsOperator(ledger(h, app, 'task', 'retire', 'fix-login'), /^Not retired: its branch is not merged\. Add --force/m);
  assert.equal(existsSync(worktree), true);
});

test('ledger retire of a done task on a detached HEAD with unmerged commits still refuses without --force', (t) => {
  const { h, app } = setup(t);
  worktreeTask(h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  git(h, worktree, 'checkout', '--quiet', '--detach');
  commitIn(h, worktree);
  noPr(h);
  ok(ledger(h, app, 'task', 'done', 'fix-login'));

  const plan = JSON.parse(ok(ledger(h, app, 'task', 'retire', 'fix-login', '--dry-run', '--json')));
  assert.deepEqual(plan.blockers.map(({ kind, forceable }: { kind: string; forceable: boolean }) => ({ kind, forceable })), [{ kind: 'unmerged', forceable: true }]);
  assert.match(plan.blockers[0].reason, /would be lost/);

  needsOperator(ledger(h, app, 'task', 'retire', 'fix-login'), /^Not retired: .*would be lost\. Add --force to retire it anyway\./m);
  assert.equal(existsSync(worktree), true);
  ok(ledger(h, app, 'task', 'retire', 'fix-login', '--force'));
  assert.equal(existsSync(worktree), false);
});

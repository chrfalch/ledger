import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { REPO } from './helpers.js';
import { activeFile, git, LEDGER_BIN, runInProcess, ledgerText, ok, putActive, spawn } from './ledger-core-fixtures.js';
import { shellWord } from '../tools/ledger/write.js';
import { addWorktree } from '../tools/ledger/git.js';
import { setup, realSetup, read, worktreeOf, archiveFolder, archiveList, today, failed, needsOperator, retiredOnceLocked, escapeRegExp, retireCommand } from './ledger-core-retire-shared.js';

test('ledger retire --help names the slug, --dry-run and --force', async (t) => {
  const { h } = setup(t);
  const stdout = ok(await runInProcess(h, h, 'task', 'retire', '--help'));
  assert.match(stdout, /^Usage: ledger task retire \[options\] \[slug\]/m);
  for (const pattern of [/--dry-run/, /--force/]) assert.match(stdout, pattern);
  assert.match(ok(await runInProcess(h, h, 'task', '--help')), /^\s+retire\b/m);
});

test('ledger retire with no slug retires the task of the worktree it runs in: archive copy, worktree gone, branch deleted', async (t) => {
  // Real git: the removal of a clean worktree, and the deletion of its branch with update-ref.
  const { h, app, addTask } = realSetup(t);
  const file = addTask({ slug: 'fix-login' });
  const text = read(file);
  const worktree = worktreeOf(app, 'fix-login');
  const stdout = ok(await runInProcess(h, worktree, 'task', 'retire'));
  const copy = path.join(archiveFolder(h, app), `${today()}-fix-login.json`);
  assert.equal(read(copy), text);
  assert.match(stdout, new RegExp(`archived ${copy.replaceAll('/', '\\/')}`));
  assert.equal(existsSync(worktree), false);
  assert.match(stdout, /deleted +branch me\/fix-login/);
  assert.equal(git(h, app, 'branch', '--list', 'me/fix-login'), '');
});

test('ledger retire names the archive copy after the ledger title, not the branch or folder', async (t) => {
  const { h, app } = setup(t);
  const worktree = worktreeOf(app, 'wip');
  assert.equal(addWorktree(app, worktree, 'me/wip', 'main'), undefined);
  putActive(h, app, 'login-fix', ledgerText({ slug: 'login-fix', worktree, branch: 'me/wip' }));
  ok(await runInProcess(h, app, 'task', 'retire', 'login-fix'));
  assert.deepEqual(archiveList(h, app), [`${today()}-login-fix.json`]);
});

test('ledger retire adds -2 when the day already has a different copy of that name', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  mkdirSync(archiveFolder(h, app), { recursive: true });
  writeFileSync(path.join(archiveFolder(h, app), `${today()}-fix-login.md`), 'an older task with the same slug\n');
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login-2.json`, `${today()}-fix-login.md`]);
});

test('ledger retire finds an identical copy already in the archive and archives once', async (t) => {
  const { h, app, addTask } = setup(t);
  const file = addTask({ slug: 'fix-login' });
  mkdirSync(archiveFolder(h, app), { recursive: true });
  const earlier = path.join(archiveFolder(h, app), '2026-01-02-fix-login.md');
  writeFileSync(earlier, read(file));
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  assert.match(stdout, new RegExp(`already archived ${earlier.replaceAll('/', '\\/')}`));
  assert.deepEqual(archiveList(h, app), ['2026-01-02-fix-login.md']);
  assert.equal(existsSync(worktreeOf(app, 'fix-login')), false);
});

test('ledger retire copies .claude/evidence next to the archive copy, under the same name', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  writeFileSync(path.join(evidence, 'logs/build.log'), 'built\n');
  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  const copied = path.join(archiveFolder(h, app), `${today()}-fix-login`);
  assert.equal(read(path.join(copied, 'red.txt')), 'failing\n');
  assert.equal(read(path.join(copied, 'logs/build.log')), 'built\n');
  assert.match(stdout, /archived evidence /);
});

/**
 * The remedy names no file operation, so it holds for every store: it lists the archived evidence with show, through
 * the bin/ledger path, which runs without `ledger` on PATH.
 */
const differs = new RegExp(
  `^Not retired: .*\\.(md|json) is archived already, but its evidence differs from .*/\\.claude/evidence/\\. See what is archived in .*/ with \`${escapeRegExp(shellWord(LEDGER_BIN))} show \\d{4}-\\d{2}-\\d{2}-fix-login --evidence\`, then make the two match and run ${retireCommand} again\\.$`,
  'm',
);

test('ledger retire runs again after git could not remove the worktree: the same evidence is archived already, so it goes on with one archive copy', async (t) => {
  const { h, app, worktree } = await retiredOnceLocked(t);
  const ran = await runInProcess(h, app, 'task', 'retire', 'fix-login');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /^already archived /m);
  assert.doesNotMatch(ran.stderr, /evidence/);
  assert.equal(existsSync(worktree), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login`, `${today()}-fix-login.json`]);
  assert.equal(read(path.join(archiveFolder(h, app), `${today()}-fix-login/red.txt`)), 'failing\n');
});

test('ledger retire refuses, even with --force, a rerun whose worktree got more evidence after the archive copy', async (t) => {
  const { h, app, worktree, evidence } = await retiredOnceLocked(t);
  writeFileSync(path.join(evidence, 'later.txt'), 'added after the first run\n');
  for (const flags of [[], ['--force']]) {
    needsOperator(await runInProcess(h, app, 'task', 'retire', 'fix-login', ...flags), differs);
    assert.ok(existsSync(path.join(evidence, 'later.txt')));
    assert.ok(existsSync(worktree));
    assert.deepEqual(archiveList(h, app), [`${today()}-fix-login`, `${today()}-fix-login.json`]);
  }
});

test('ledger retire refuses, even with --force, an identical archive copy that has no evidence while the worktree has some, and changes nothing', async (t) => {
  const { h, app, addTask } = setup(t);
  const file = addTask({ slug: 'fix-login' });
  mkdirSync(archiveFolder(h, app), { recursive: true });
  writeFileSync(path.join(archiveFolder(h, app), '2026-01-02-fix-login.md'), read(file));
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  for (const flags of [[], ['--force']]) {
    needsOperator(await runInProcess(h, app, 'task', 'retire', 'fix-login', ...flags), differs);
    assert.ok(existsSync(file));
    assert.deepEqual(archiveList(h, app), ['2026-01-02-fix-login.md']);
  }
});

test('ledger retire quotes the archive name as one shell word in the show command it names', async (t) => {
  const { h, app, addTask } = setup(t);
  const file = addTask({ slug: 'fix-login' });
  mkdirSync(archiveFolder(h, app), { recursive: true });
  writeFileSync(path.join(archiveFolder(h, app), "2026-01-02-fix login's copy.md"), read(file));
  mkdirSync(path.join(worktreeOf(app, 'fix-login'), '.claude/evidence'));
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), '.claude/evidence/red.txt'), 'failing\n');
  const name = escapeRegExp(shellWord("2026-01-02-fix login's copy"));
  needsOperator(await runInProcess(h, app, 'task', 'retire', 'fix-login'), new RegExp(`with \`${escapeRegExp(shellWord(LEDGER_BIN))} show ${name} --evidence\`, then make the two match`));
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
  // Real git, which packageFolders asks.
  const { app } = realSetup(t);
  mkdirSync(path.join(path.dirname(app), 'node_modules/outside'), { recursive: true });
  mkdirSync(path.join(app, 'node_modules/inside'), { recursive: true });
  const worktree = path.join(app, '.claude/worktrees/wt');
  mkdirSync(worktree, { recursive: true });
  assert.deepEqual(packageFolders(worktree).map((folder) => realpathSync(folder)), [realpathSync(path.join(app, 'node_modules'))]);
});

test('the package folders of a worktree outside its main checkout are its own node_modules alone', (t) => {
  const { h, app } = realSetup(t);
  mkdirSync(path.join(h, 'node_modules/outside'), { recursive: true });
  const worktree = path.join(h, 'elsewhere/wt');
  git(h, app, 'worktree', 'add', '--quiet', '-b', 'elsewhere', worktree);
  mkdirSync(path.join(worktree, 'node_modules/own'), { recursive: true });
  assert.deepEqual(packageFolders(worktree), [path.join(worktree, 'node_modules')]);
});

test('ledger retire names its own bin/ledger in what to run, quoted as one shell word when its path has a space', (t) => {
  // Real git, for the bin/ledger process.
  const { h, app, addTask } = realSetup(t);
  const bin = spacedLedgerBin(h);
  const command = escapeRegExp(shellWord(bin));
  failed(spawn(h, h, bin, ['task', 'retire', 'fix-login']), new RegExp(`is not inside a git repository\\. Run ${command} task retire in the repo of the task\\.$`, 'm'));
  const file = addTask({ slug: 'fix-login' });
  mkdirSync(archiveFolder(h, app), { recursive: true });
  writeFileSync(path.join(archiveFolder(h, app), '2026-01-02-fix-login.md'), read(file));
  mkdirSync(path.join(worktreeOf(app, 'fix-login'), '.claude/evidence'));
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), '.claude/evidence/red.txt'), 'failing\n');
  needsOperator(spawn(h, app, bin, ['task', 'retire', 'fix-login']), new RegExp(`with \`${command} show 2026-01-02-fix-login --evidence\`, then make the two match`));
});

test('ledger retire stops with a message, and no stack trace, when the archive copy cannot be written; it retires once the cause is fixed', { skip: process.getuid?.() === 0 }, async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  const evidence = path.join(worktree, '.claude/evidence');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  const archive = archiveFolder(h, app);
  mkdirSync(archive, { recursive: true });
  chmodSync(archive, 0o555);
  try {
    const first = await runInProcess(h, app, 'task', 'retire', 'fix-login');
    failed(first, new RegExp(`^Could not archive fix-login: .*Fix the cause, then run ${retireCommand} again\\.$`, 'm'));
    assert.doesNotMatch(first.stderr, /^\s+at /m);
    assert.ok(first.stderr.includes(path.join(archive, `${today()}-fix-login.json`)), first.stderr);
    assert.ok(existsSync(worktree));
  } finally {
    chmodSync(archive, 0o755);
  }
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  assert.equal(read(path.join(archive, `${today()}-fix-login/red.txt`)), 'failing\n');
});

test('ledger retire refuses, even with --force, an evidence file it cannot read, and the dry run names it', { skip: process.getuid?.() === 0 }, async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  const secret = path.join(evidence, 'logs/secret.txt');
  writeFileSync(secret, 'secret\n');
  chmodSync(secret, 0o000);
  t.after(() => existsSync(secret) && chmodSync(secret, 0o644));
  const plan = ok(await runInProcess(h, app, 'task', 'retire', 'fix-login', '--dry-run'));
  assert.match(plan, /^It cannot be retired, not even with --force: .*\/\.claude\/evidence\/logs\/secret\.txt cannot be read \(EACCES\)/m);
  await refusedEvenForced(h, app, new RegExp(`^Not retired: .*\\/\\.claude\\/evidence\\/logs\\/secret\\.txt cannot be read \\(EACCES\\), so the evidence cannot be archived\\. Make it readable, then run ${retireCommand} again\\.$`, 'm'));
});

test('ledger retire archives a relative symbolic link in the evidence as the same relative link', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  symlinkSync('red.txt', path.join(evidence, 'latest'));
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  const copied = path.join(archiveFolder(h, app), `${today()}-fix-login`);
  assert.equal(readlinkSync(path.join(copied, 'latest')), 'red.txt');
  assert.equal(read(path.join(copied, 'latest')), 'failing\n');
});

/** Retire refuses, even with --force, and leaves the worktree and the archive as they were. */
async function refusedEvenForced(h: string, app: string, pattern: RegExp): Promise<void> {
  for (const flags of [[], ['--force']]) {
    needsOperator(await runInProcess(h, app, 'task', 'retire', 'fix-login', ...flags), pattern);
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

test('ledger retire refuses, even with --force, a .claude/evidence that is itself a symbolic link', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  mkdirSync(path.join(worktree, '.claude/logs'));
  writeFileSync(path.join(worktree, '.claude/logs/red.txt'), 'failing\n');
  symlinkSync('logs', path.join(worktree, '.claude/evidence'));
  await refusedEvenForced(h, app, outsideLink(path.join(worktree, '.claude/evidence')));
});

test('ledger retire refuses, even with --force, evidence with a link that leaves the folder, dangling or not; it names the first one', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  const evidence = path.join(worktree, '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  writeFileSync(path.join(worktree, '.claude/outside.txt'), 'outside\n');
  symlinkSync('../red.txt', path.join(evidence, 'logs/inside'));
  symlinkSync('../../outside.txt', path.join(evidence, 'logs/out'));
  await refusedEvenForced(h, app, pointsOutside('logs/out', '../../outside.txt'));
  rmSync(path.join(evidence, 'logs/out'));
  symlinkSync('../../nowhere/gone.txt', path.join(evidence, 'logs/gone'));
  await refusedEvenForced(h, app, pointsOutside('logs/gone', '../../nowhere/gone.txt'));
});

test('ledger retire refuses, even with --force, evidence it cannot read: the folder itself or a folder inside it', { skip: process.getuid?.() === 0 }, async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  writeFileSync(path.join(evidence, 'logs/build.log'), 'built\n');
  const unreadable = new RegExp(`^Not retired: .*\\/\\.claude\\/evidence(\\/logs)? cannot be read .*Make it readable, then run ${retireCommand} again\\.$`, 'm');
  for (const folder of [evidence, path.join(evidence, 'logs')]) {
    chmodSync(folder, 0o000);
    try {
      await refusedEvenForced(h, app, unreadable);
    } finally {
      chmodSync(folder, 0o755);
    }
  }
});

test('ledger retire refuses, even with --force, a link whose text leaves the evidence folder, though it lands inside it now: absolute, or out and back in', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'b'), 'failing\n');
  symlinkSync('../evidence/b', path.join(evidence, 'a'));
  await refusedEvenForced(h, app, textStepsOut('a', '../evidence/b', 'b'));
  rmSync(path.join(evidence, 'a'));
  symlinkSync(path.join(evidence, 'b'), path.join(evidence, 'c'));
  await refusedEvenForced(h, app, textStepsOut('c', path.join(evidence, 'b'), 'b'));
});

test('ledger retire refuses, even with --force, a link in a subfolder whose text steps above the evidence folder and back in', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  writeFileSync(path.join(evidence, 'b'), 'failing\n');
  symlinkSync('../../evidence/b', path.join(evidence, 'logs/a'));
  await refusedEvenForced(h, app, textStepsOut('logs/a', '../../evidence/b', '../b'));
});

test('ledger retire archives a link in a subfolder whose text steps up only inside the evidence folder, as the same link', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  writeFileSync(path.join(evidence, 'logs/b'), 'failing\n');
  symlinkSync('../logs/b', path.join(evidence, 'logs/a'));
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  const copied = path.join(archiveFolder(h, app), `${today()}-fix-login`);
  assert.equal(readlinkSync(path.join(copied, 'logs/a')), '../logs/b');
  assert.equal(read(path.join(copied, 'logs/a')), 'failing\n');
});

test('ledger retire refuses, even with --force, a link to the evidence folder itself', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  symlinkSync('..', path.join(evidence, 'logs/up'));
  await refusedEvenForced(h, app, linksToEvidence('logs/up'));
  unlinkSync(path.join(evidence, 'logs/up'));
  symlinkSync('.', path.join(evidence, 'here'));
  await refusedEvenForced(h, app, linksToEvidence('here'));
});

test('ledger retire refuses, even with --force, a link to any folder that holds it, by its text or by where it lands', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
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
    await refusedEvenForced(h, app, linksToHolder(link, 'logs'));
    unlinkSync(path.join(evidence, link));
  }
});

test('ledger retire refuses, even with --force, evidence that holds a FIFO, before it copies or removes anything', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  const evidence = path.join(worktree, '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  writeFileSync(path.join(evidence, 'red.txt'), 'failing\n');
  execFileSync('mkfifo', [path.join(evidence, 'logs/pipe')]);
  const ledgerBefore = read(activeFile(h, app, 'fix-login'));
  await refusedEvenForced(h, app, new RegExp(`^Not retired: logs\\/pipe in .*\\/\\.claude\\/evidence\\/ is not a file, a folder or a symbolic link\\. Move it out of the evidence folder, then run ${retireCommand} again\\.$`, 'm'));
  assert.equal(read(activeFile(h, app, 'fix-login')), ledgerBefore);
  assert.ok(lstatSync(path.join(evidence, 'logs/pipe')).isFIFO());
  assert.equal(read(path.join(evidence, 'red.txt')), 'failing\n');
});

test('ledger retire refuses, even with --force, a .claude/evidence that is not a folder', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), '.claude/evidence'), 'a file, not a folder\n');
  await refusedEvenForced(h, app, new RegExp(`^Not retired: .*\\/\\.claude\\/evidence is not a folder, and evidence must be a folder\\..*then run ${retireCommand} again\\.$`, 'm'));
});

test('ledger retire refuses, even with --force, evidence in a folder it can list but not search', { skip: process.getuid?.() === 0 }, async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const evidence = path.join(worktreeOf(app, 'fix-login'), '.claude/evidence');
  mkdirSync(path.join(evidence, 'logs'), { recursive: true });
  writeFileSync(path.join(evidence, 'logs/build.log'), 'built\n');
  for (const folder of [evidence, path.join(evidence, 'logs')]) {
    chmodSync(folder, 0o444);
    try {
      await refusedEvenForced(h, app, new RegExp(`^Not retired: .*\\/\\.claude\\/evidence(\\/logs)? cannot be read .*Make it readable, then run ${retireCommand} again\\.$`, 'm'));
    } finally {
      chmodSync(folder, 0o755);
    }
  }
});

test('ledger retire never attaches a leftover evidence folder to a new copy: a taken folder name takes the next -N', async (t) => {
  const { h, app, addTask } = setup(t);
  const file = addTask({ slug: 'fix-login' });
  const leftover = path.join(archiveFolder(h, app), `${today()}-fix-login`);
  mkdirSync(leftover, { recursive: true });
  writeFileSync(path.join(leftover, 'old.txt'), 'from an earlier run\n');
  const text = read(file);
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login`, `${today()}-fix-login-2.json`]);
  assert.equal(read(path.join(archiveFolder(h, app), `${today()}-fix-login-2.json`)), text);
  assert.deepEqual(readdirSync(leftover), ['old.txt']);
});

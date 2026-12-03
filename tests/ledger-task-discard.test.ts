import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileStore } from '../tools/ledger/file-store.js';
import { openStore } from '../tools/ledger/open-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { REPO, snapshot } from './helpers.js';
import { archivedTask, backlogTask, fakeRepository, fakeWorktreeTask, hasLedgerFile, home, ledgerText, noSqlite, ok, repoKeyOf, runInProcess, storeFolder, useFakeGit, type Ran } from './ledger-core-fixtures.js';

// A copy of a retired task that a stuck sync brought back must go without a second archive entry.

function setup(t: TestContext) {
  const h = home(t);
  copyFileSync(path.join(REPO, 'ledger.template.md'), path.join(h, '.claude/ledger.template.md'));
  const fake = useFakeGit(t);
  const app = fakeRepository(fake, h, path.join(h, 'repos/app'));
  return { h, app, fake };
}

const backlogFile = (h: string, main: string, slug: string): string => path.join(storeFolder(h, 'ledger-backlog', main), `${slug}.json`);
const archiveFolder = (h: string, main: string): string => storeFolder(h, 'ledger-archive', main);
const archiveList = (h: string, main: string): string[] => (existsSync(archiveFolder(h, main)) ? readdirSync(archiveFolder(h, main)).sort() : []);

/** A backlog ledger as `ledger task new` writes it: a goal, and no plan, decisions, report, step reports or notes. */
async function emptyBacklog(h: string, app: string, slug: string, ...options: string[]): Promise<string> {
  ok(await runInProcess(h, app, 'task', 'new', slug, '--goal', `Goal of ${slug}.`, ...options));
  return backlogFile(h, app, slug);
}

/** An empty ledger, as `emptyBacklog` writes it, archived on `date`; --revive, as the slug may be archived already. */
async function emptyArchive(h: string, app: string, slug: string, date: string): Promise<string> {
  const archived = path.join(archiveFolder(h, app), `${date}-${slug}.json`);
  mkdirSync(path.dirname(archived), { recursive: true });
  renameSync(await emptyBacklog(h, app, slug, '--revive'), archived);
  return archived;
}

function refused(ran: Ran, pattern?: RegExp): string {
  assert.notEqual(ran.status, 0, `the discard should be refused; stdout:\n${ran.stdout}`);
  assert.match(ran.stderr, /\bkid\b/);
  if (pattern !== undefined) assert.match(ran.stderr, pattern);
  return ran.stderr;
}

test('ledger task discard --help names the slug, --dry-run and --json', async (t) => {
  const { h, app } = setup(t);
  const stdout = ok(await runInProcess(h, app, 'task', 'discard', '--help'));
  assert.match(stdout, /^Usage: ledger task discard \[options\] <slug>/m);
  for (const pattern of [/--dry-run/, /--json/]) assert.match(stdout, pattern);
});

test('ledger task discard deletes a backlog ledger whose slug is archived in this repo, and archives nothing', async (t) => {
  const { h, app } = setup(t);
  const stale = backlogTask(h, app, { slug: 'kid' });
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });
  const archive = snapshot(archiveFolder(h, app));

  const stdout = ok(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.equal(hasLedgerFile(stale), false, 'the backlog ledger is still there');
  assert.deepEqual(snapshot(archiveFolder(h, app)), archive);
  assert.match(stdout, /\bkid\b/);
  assert.match(stdout, /deleted|discarded/i);
});

test('ledger task discard deletes an empty backlog ledger that was never archived', async (t) => {
  const { h, app } = setup(t);
  const file = await emptyBacklog(h, app, 'kid');

  ok(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.equal(existsSync(file), false);
  assert.deepEqual(archiveList(h, app), []);
});

test('ledger task discard with no backlog ledger deletes no archive entry, though the newest is empty and an older one exists, and says it never deletes one', async (t) => {
  const { h, app } = setup(t);
  archivedTask(h, app, '2026-10-01', { slug: 'kid' });
  await emptyArchive(h, app, 'kid', '2026-11-02');
  assert.deepEqual(archiveList(h, app), ['2026-10-01-kid.md', '2026-11-02-kid.json']);
  const before = snapshot(h);

  refused(await runInProcess(h, app, 'task', 'discard', 'kid'), /never an archive copy/);

  assert.deepEqual(snapshot(h), before);
});

test('ledger task discard refuses a backlog ledger with content that was never archived, and changes nothing', async (t) => {
  const { h, app } = setup(t);
  backlogTask(h, app, { slug: 'kid' });
  const before = snapshot(h);

  refused(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.deepEqual(snapshot(h), before);
});

// Each of these alone is content, so the ledger is no empty one to throw away.
const CONTENT: [what: string, args: string[]][] = [
  ['a plan step', ['notes', 'plan', 'add', 'write the tests', '--owner', 'opus-implementer']],
  ['a decision', ['notes', 'decide', 'Keep files', '--because', 'they are simple', '--tag', 'observed']],
  ['a report to the parent', ['notes', 'report', '--parent', 'Done.']],
  ['a note', ['notes', 'note', 'Worth keeping.']],
];

for (const [what, args] of CONTENT) {
  test(`ledger task discard refuses a backlog ledger never archived that holds only ${what}, and changes nothing`, async (t) => {
    const { h, app } = setup(t);
    await emptyBacklog(h, app, 'kid');
    ok(await runInProcess(h, app, ...args, '--task', 'kid'));
    const before = snapshot(h);

    refused(await runInProcess(h, app, 'task', 'discard', 'kid'));

    assert.deepEqual(snapshot(h), before);
  });
}

test('ledger task discard refuses a revived backlog ledger with content, and changes nothing', async (t) => {
  const { h, app } = setup(t);
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });
  await emptyBacklog(h, app, 'kid', '--revive');
  ok(await runInProcess(h, app, 'notes', 'plan', 'add', 'write the tests', '--owner', 'opus-implementer', '--task', 'kid'));
  const before = snapshot(h);

  refused(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.deepEqual(snapshot(h), before);
});

test('ledger task discard deletes a revived backlog ledger that holds nothing but its revive note, and keeps the archive copy', async (t) => {
  const { h, app } = setup(t);
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });
  const file = await emptyBacklog(h, app, 'kid', '--revive');

  const stdout = ok(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.equal(existsSync(file), false);
  assert.deepEqual(archiveList(h, app), ['2026-11-02-kid.md']);
  assert.doesNotMatch(stdout, /leftover/);
});

test('ledger task discard refuses a backlog ledger whose revive note names no archive copy of its slug, and changes nothing', async (t) => {
  const { h, app } = setup(t);
  const archived = archivedTask(h, app, '2026-11-02', { slug: 'kid' });
  await emptyBacklog(h, app, 'kid', '--revive');
  rmSync(archived);
  const before = snapshot(h);

  refused(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.deepEqual(snapshot(h), before);
});

test('ledger task discard finds the backlog ledger and archive copy filed under the key that this repo key is an old alias of', async (t) => {
  const { h, app } = setup(t);
  const key = 'github.com/me/app';
  const store = fileStore(ledgerPaths(h));
  store.aliases.add(repoKeyOf(app), key);
  store.backlog.write(key, 'kid', ledgerText({ slug: 'kid', main: app, branch: 'kid' }));
  store.archive.write(key, '2026-11-02-kid', ledgerText({ slug: 'kid', main: app, branch: 'me/kid' }));

  const stdout = ok(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.equal(store.backlog.has(key, 'kid'), false, 'the backlog ledger is still there');
  assert.deepEqual(store.archive.list(key).map(({ name }) => name), ['2026-11-02-kid']);
  assert.match(stdout, /leftover copy of 2026-11-02-kid/);
});

test('ledger task discard refuses, and changes nothing, for a ledger filed as kid whose record is of another task with content, though kid is archived', async (t) => {
  const { h, app } = setup(t);
  fileStore(ledgerPaths(h)).backlog.write(repoKeyOf(app), 'kid', ledgerText({ slug: 'keep', main: app, branch: 'keep' }));
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });
  const before = snapshot(h);

  refused(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.deepEqual(snapshot(h), before);
});

test('ledger task discard deletes a leftover copy of kid filed under another name, as ledger list names it by the slug in its record', async (t) => {
  const { h, app } = setup(t);
  const store = fileStore(ledgerPaths(h));
  store.backlog.write(repoKeyOf(app), 'other', ledgerText({ slug: 'kid', main: app, branch: 'kid' }));
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });

  const stdout = ok(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.equal(store.backlog.has(repoKeyOf(app), 'other'), false, 'the leftover copy is still there');
  assert.deepEqual(archiveList(h, app), ['2026-11-02-kid.md']);
  assert.match(stdout, /leftover copy of 2026-11-02-kid/);
});

test('ledger task discard refuses a backlog ledger with content whose slug is archived only in another repo', async (t) => {
  const { h, app, fake } = setup(t);
  const lib = fakeRepository(fake, h, path.join(h, 'repos/lib'));
  backlogTask(h, app, { slug: 'kid' });
  archivedTask(h, lib, '2026-11-02', { slug: 'kid' });
  const before = snapshot(h);

  refused(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.deepEqual(snapshot(h), before);
});

test('ledger task discard refuses an active task, says to retire it, and changes nothing', async (t) => {
  const { h, app, fake } = setup(t);
  const record = fakeWorktreeTask(fake, h, app, { slug: 'kid' });
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });
  const before = snapshot(h);

  refused(await runInProcess(h, app, 'task', 'discard', 'kid'), /retire/);

  assert.ok(existsSync(record));
  assert.deepEqual(snapshot(h), before);
});

test('ledger task discard refuses a single archive entry with content, and changes nothing', async (t) => {
  const { h, app } = setup(t);
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });
  const before = snapshot(h);

  refused(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.deepEqual(snapshot(h), before);
});

test('ledger task discard refuses a single archive entry even when it is empty, and changes nothing', async (t) => {
  const { h, app } = setup(t);
  await emptyArchive(h, app, 'kid', '2026-11-02');
  const before = snapshot(h);

  refused(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.deepEqual(snapshot(h), before);
});

test('ledger task discard refuses a single empty archive entry, and changes nothing, when an old key of the repo is the URI encoding of its key', async (t) => {
  const { h, app } = setup(t);
  await emptyArchive(h, app, 'kid', '2026-11-02');
  fileStore(ledgerPaths(h)).aliases.add(encodeURIComponent(repoKeyOf(app)), repoKeyOf(app));
  const before = snapshot(h);

  refused(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.deepEqual(snapshot(h), before);
});

test('ledger task discard deletes neither archive copy when two archive folders each hold one, though the backlog folder of one key is a link to the other', async (t) => {
  const { h, app } = setup(t);
  const old = 'github.com/me/old';
  const newest = await emptyArchive(h, app, 'kid', '2026-11-02');
  const oldArchive = path.join(h, '.claude/ledger-archive', encodeURIComponent(old));
  mkdirSync(oldArchive);
  copyFileSync(newest, path.join(oldArchive, path.basename(newest)));
  symlinkSync(storeFolder(h, 'ledger-backlog', app), path.join(h, '.claude/ledger-backlog', encodeURIComponent(old)));
  fileStore(ledgerPaths(h)).aliases.add(old, repoKeyOf(app));
  const before = snapshot(h);

  refused(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.deepEqual(snapshot(h), before);
});

// SQLite gives a copy no folder, so nothing tells that its one entry was listed twice.
test('ledger task discard deletes no archive entry of the SQLite store, where a repo key made an alias of itself lists its one empty entry twice', { skip: noSqlite }, async (t) => {
  const { h, app } = setup(t);
  writeFileSync(path.join(h, '.claude/ledger-settings.json'), JSON.stringify({ storage: 'sqlite' }));
  const key = repoKeyOf(app);
  ok(await runInProcess(h, app, 'task', 'new', 'kid', '--goal', 'Goal of kid.'));
  const store = openStore(ledgerPaths(h), 'sqlite', { backgroundSync: false });
  const empty = store.backlog.read(key, 'kid')?.text ?? assert.fail('task new wrote no backlog ledger kid');
  assert.ok(store.backlog.remove(key, 'kid', empty));
  store.archive.write(key, '2026-11-02-kid', empty);
  store.aliases.add(key, key);
  store.close?.();

  refused(await runInProcess(h, app, 'task', 'discard', 'kid'));

  const after = openStore(ledgerPaths(h), 'sqlite', { backgroundSync: false });
  t.after(() => after.close?.());
  assert.deepEqual(after.archive.list(key).map(({ name }) => name), ['2026-11-02-kid']);
});

test('ledger task discard refuses a newest archive entry with content when there are several, and changes nothing', async (t) => {
  const { h, app } = setup(t);
  await emptyArchive(h, app, 'kid', '2026-10-01');
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });
  const before = snapshot(h);

  refused(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.deepEqual(snapshot(h), before);
});

/** An archive copy of `slug` on `date` that holds no task record, so the store lists it as unreadable. */
function unreadableArchive(h: string, app: string, slug: string, date: string): void {
  const file = path.join(archiveFolder(h, app), `${date}-${slug}.json`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '{ "slug": ');
}

test('ledger task discard with no backlog ledger says it never deletes an archive copy, and changes nothing, though an archive copy of the slug cannot be read', async (t) => {
  const { h, app } = setup(t);
  archivedTask(h, app, '2026-09-01', { slug: 'kid' });
  await emptyArchive(h, app, 'kid', '2026-10-01');
  unreadableArchive(h, app, 'kid', '2026-11-02');
  const before = snapshot(h);

  refused(await runInProcess(h, app, 'task', 'discard', 'kid'), /never an archive copy/);

  assert.deepEqual(snapshot(h), before);
});

test('ledger task discard refuses a revived backlog ledger, and changes nothing, when the archive copy it revived cannot be read', async (t) => {
  const { h, app } = setup(t);
  archivedTask(h, app, '2026-10-01', { slug: 'kid' });
  unreadableArchive(h, app, 'kid', '2026-11-02');
  fileStore(ledgerPaths(h)).backlog.write(repoKeyOf(app), 'kid', ledgerText({ slug: 'kid', main: app, branch: 'kid' }).replace('## Next step', '## Notes\n2026-11-20 revived 2026-11-02-kid\n\n## Next step'));
  const before = snapshot(h);

  const ran = await runInProcess(h, app, 'task', 'discard', 'kid');
  refused(ran, /2026-11-02-kid/);
  assert.equal(ran.status, 1);

  assert.deepEqual(snapshot(h), before);
});

/** A backlog ledger filed as `name` that holds no task record, so the store lists it as unreadable. */
function unreadableBacklog(h: string, app: string, name: string): void {
  const file = backlogFile(h, app, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '{ "slug": ');
}

// A backlog ledger is the task its record names, so one that cannot be read may be the slug's under any name.
for (const name of ['kid', 'other']) {
  test(`ledger task discard refuses, and changes nothing, when the backlog ledger ${name} cannot be read, though the newest of two archive copies is empty`, async (t) => {
    const { h, app } = setup(t);
    archivedTask(h, app, '2026-10-01', { slug: 'kid' });
    await emptyArchive(h, app, 'kid', '2026-11-02');
    unreadableBacklog(h, app, name);
    const before = snapshot(h);

    const ran = await runInProcess(h, app, 'task', 'discard', 'kid');
    refused(ran, new RegExp(`${name}\\.json`));
    assert.equal(ran.status, 1);

    assert.deepEqual(snapshot(h), before);
  });
}

test('ledger task discard refuses a backlog copy, and changes nothing, when an archive file whose name tells no slug cannot be read', async (t) => {
  const { h, app } = setup(t);
  archivedTask(h, app, '2026-10-01', { slug: 'kid' });
  await emptyArchive(h, app, 'kid', '2026-11-02');
  fileStore(ledgerPaths(h)).backlog.write(repoKeyOf(app), 'kid', ledgerText({ slug: 'kid', main: app, branch: 'kid' }));
  writeFileSync(path.join(archiveFolder(h, app), 'copy-of-kid.json'), '{ "slug": ');
  const before = snapshot(h);

  refused(await runInProcess(h, app, 'task', 'discard', 'kid'), /copy-of-kid\.json/);

  assert.deepEqual(snapshot(h), before);
});

test('ledger task discard with no backlog ledger deletes no archive entry, also when the archive copy that cannot be read is of another slug', async (t) => {
  const { h, app } = setup(t);
  archivedTask(h, app, '2026-10-01', { slug: 'kid' });
  await emptyArchive(h, app, 'kid', '2026-11-02');
  unreadableArchive(h, app, 'other', '2026-11-03');
  const before = snapshot(h);

  refused(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.deepEqual(snapshot(h), before);
});

test('ledger task discard is not stopped by an archive copy of another slug that cannot be read', async (t) => {
  const { h, app } = setup(t);
  const stale = backlogTask(h, app, { slug: 'kid' });
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });
  unreadableArchive(h, app, 'other', '2026-11-03');

  ok(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.equal(hasLedgerFile(stale), false, 'the leftover copy is still there');
  assert.deepEqual(archiveList(h, app), ['2026-11-02-kid.md', '2026-11-03-other.json']);
});

// A copy may be filed under another task's name, as <date>-feature-kid, named after its branch.
test('ledger task discard deletes no archive entry while a dated archive file named for another slug cannot be read', async (t) => {
  const { h, app } = setup(t);
  archivedTask(h, app, '2026-10-01', { slug: 'kid' });
  await emptyArchive(h, app, 'kid', '2026-11-02');
  unreadableArchive(h, app, 'feature-kid', '2026-11-03');
  const before = snapshot(h);

  refused(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.deepEqual(snapshot(h), before);
});

// The store reads one file a name: the record hides the Markdown, which may be the task. Only a person can tell which
// file to keep, so it exits 6.
test('ledger task discard refuses with exit 6, and changes nothing, while a backlog record hides a Markdown ledger of the same name', async (t) => {
  const { h, app } = setup(t);
  const store = fileStore(ledgerPaths(h));
  store.backlog.write(repoKeyOf(app), 'kid', ledgerText({ slug: 'keep', main: app, branch: 'keep' }));
  writeFileSync(path.join(storeFolder(h, 'ledger-backlog', app), 'kid.md'), '{ "slug": ');
  store.backlog.write(repoKeyOf(app), 'other', ledgerText({ slug: 'kid', main: app, branch: 'kid' }));
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });
  const before = snapshot(h);

  const ran = await runInProcess(h, app, 'task', 'discard', 'kid');
  refused(ran, /kid\.json/);
  assert.equal(ran.status, 6);

  assert.deepEqual(snapshot(h), before);
});

test('ledger task discard refuses an unknown slug, and changes nothing', async (t) => {
  const { h, app } = setup(t);
  backlogTask(h, app, { slug: 'other' });
  const before = snapshot(h);

  refused(await runInProcess(h, app, 'task', 'discard', 'kid'));

  assert.deepEqual(snapshot(h), before);
});

test('ledger task discard --dry-run changes nothing and names what it would delete', async (t) => {
  const { h, app } = setup(t);
  backlogTask(h, app, { slug: 'kid' });
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });
  const before = snapshot(h);

  const stdout = ok(await runInProcess(h, app, 'task', 'discard', 'kid', '--dry-run'));

  assert.deepEqual(snapshot(h), before);
  assert.match(stdout, /dry run|would/i);
  assert.match(stdout, /\bkid\b/);
});

test('ledger task discard --dry-run with no backlog ledger refuses, and changes nothing, though the newest archive entry is empty', async (t) => {
  const { h, app } = setup(t);
  archivedTask(h, app, '2026-10-01', { slug: 'kid' });
  await emptyArchive(h, app, 'kid', '2026-11-02');
  const before = snapshot(h);

  refused(await runInProcess(h, app, 'task', 'discard', 'kid', '--dry-run'), /never an archive copy/);

  assert.deepEqual(snapshot(h), before);
});

test('ledger task discard --json prints one JSON object with ok true, and ok false when refused', async (t) => {
  const { h, app } = setup(t);
  const stale = backlogTask(h, app, { slug: 'kid' });
  archivedTask(h, app, '2026-11-02', { slug: 'kid' });

  const done = JSON.parse(ok(await runInProcess(h, app, 'task', 'discard', 'kid', '--json'))) as { ok: boolean };
  assert.equal(done.ok, true);
  assert.equal(hasLedgerFile(stale), false);

  const again = await runInProcess(h, app, 'task', 'discard', 'kid', '--json');
  assert.notEqual(again.status, 0);
  assert.equal((JSON.parse(again.stdout) as { ok: boolean }).ok, false);
});

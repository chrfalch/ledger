import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { activityLogFile, readActivityAfter, readRecentActivity, rotateActivityLog, taskOfClonePath, type ActivityEntry } from '../tools/ledger/activity-log.js';
import { fail } from '../tools/ledger/failure.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { REPO } from './helpers.js';
import { backlogTask, fakeRepository, home, ok, repoKeyOf, runInProcessWith, useFakeGit, type Ran } from './ledger-core-fixtures.js';
import { answerGh, APP_KEY, hookContextHere, ledgerOkHere, machine, quietEnv, remote, runHere, setUpHere, type Machine } from './ledger-git-fixtures.js';
import { memoryStore } from './memory-store.js';

const ON = { LEDGER_ACTIVITY: 'on' };

/** The entries of the log of `h`, line by line as written; none when there is no log. */
function logged(h: string): ActivityEntry[] {
  const file = activityLogFile(h);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ActivityEntry);
}

/** An entry without its time, once that is checked to be an ISO time. */
function withoutTime({ at, ...rest }: ActivityEntry): Omit<ActivityEntry, 'at'> {
  assert.equal(new Date(at).toISOString(), at);
  return rest;
}

/** A repo `app` with the backlog tasks alpha and beta in file storage, and a run in it that logs activity. */
function setup(t: TestContext, { storeFor }: { storeFor?: (h: string) => LedgerStore } = {}) {
  const h = home(t);
  copyFileSync(path.join(REPO, 'ledger.template.md'), path.join(h, '.claude/ledger.template.md'));
  const store = storeFor?.(h);
  const app = fakeRepository(useFakeGit(t), h, path.join(h, 'repos/app'));
  backlogTask(h, app, { slug: 'alpha' }, { store });
  backlogTask(h, app, { slug: 'beta' }, { store });
  const run = (args: string[], env: NodeJS.ProcessEnv = ON, input?: string): Promise<Ran> => runInProcessWith(h, app, { env, store, input }, ...args);
  return { h, app, repo: repoKeyOf(app), run };
}

const entry = (fields: Partial<ActivityEntry> & Pick<ActivityEntry, 'slug'>): string =>
  `${JSON.stringify({ v: 1, at: '2026-12-01T10:00:00.000Z', repo: 'github.com/me/app', source: 'command', command: 'notes note', exit: 0, result: 'ok', ...fields })}\n`;

test('a write logs one entry for the task it changed: its repo, slug, command words, exit 0 and ok', async (t) => {
  const { h, repo, run } = setup(t);
  ok(await run(['notes', 'note', 'A note.', '--task', 'alpha']));
  assert.deepEqual(logged(h).map(withoutTime), [{ v: 1, repo, slug: 'alpha', source: 'command', command: 'notes note', exit: 0, result: 'ok' }]);
});

test('a run that changes a task several times logs it once, and each task a run changes gets its own entry', async (t) => {
  const { h, repo, run } = setup(t);
  ok(await run(['notes', 'batch', '--task', 'beta'], ON, JSON.stringify([['note', 'One.'], ['note', 'Two.'], ['next', 'Three.']])));
  ok(await run(['task', 'new', 'gamma', '--goal', 'A third task.']));
  assert.deepEqual(
    logged(h).map(({ repo: logRepo, slug, command }) => [logRepo, slug, command]),
    [
      [repo, 'beta', 'notes batch'],
      [repo, 'gamma', 'task new'],
    ],
  );
});

test('a read logs nothing, and neither does the status line', async (t) => {
  const { h, app, run } = setup(t);
  ok(await run(['show', 'alpha']));
  ok(await run(['list', '--no-pr-check']));
  ok(await run(['list', '--json', '--no-pr-check']));
  await run(['statusline', app]);
  assert.equal(existsSync(activityLogFile(h)), false);
});

test('no argument or option value reaches the log, only the command words', async (t) => {
  const { h, run } = setup(t);
  const secret = 'ghp_secret-goal-text-9f8e7d';
  ok(await run(['notes', 'note', `Remember ${secret}`, '--task', 'alpha']));
  ok(await run(['notes', 'decide', `Use ${secret}`, '--because', `because ${secret}`, '--tag', 'observed', '--task', 'beta']));
  ok(await run(['task', 'new', 'gamma', '--goal', `Goal ${secret}`]));
  const text = readFileSync(activityLogFile(h), 'utf8');
  assert.doesNotMatch(text, /secret|Remember|Goal|because|observed/);
  assert.deepEqual(
    logged(h).map(({ command }) => command),
    ['notes note', 'notes decide', 'task new'],
  );
});

test('a run that fails after it changed a task logs it with the exit code and the first line of the error, cut to 120 characters', async (t) => {
  const message = `${'Label colours could not be written '.repeat(8)}\nA second line that the log leaves out.`;
  const storeFor = (h: string): LedgerStore => {
    const memory = memoryStore({ home: h });
    return { ...memory, labels: { ...memory.labels, register: () => fail(message) } };
  };
  const { h, repo, run } = setup(t, { storeFor });
  const ran = await run(['notes', 'label', 'add', 'urgent', '--task', 'alpha']);
  assert.equal(ran.status, 1, ran.stderr);
  const [only, ...more] = logged(h);
  assert.deepEqual(more, []);
  assert.deepEqual(withoutTime(only), { v: 1, repo, slug: 'alpha', source: 'command', command: 'notes label add', exit: 1, result: message.split('\n')[0].slice(0, 120) });
  assert.equal(only.result.length, 120);
});

test('a run refused before it wrote logs nothing', async (t) => {
  const { h, run } = setup(t);
  assert.notEqual((await run(['notes', 'label', 'add', 'Not A Label!', '--task', 'alpha'])).status, 0);
  assert.notEqual((await run(['notes', 'note', 'A note.', '--task', 'nowhere'])).status, 0);
  assert.notEqual((await run(['notes', 'note'])).status, 0);
  assert.equal(existsSync(activityLogFile(h)), false);
});

test('LEDGER_ACTIVITY=off logs nothing', async (t) => {
  const { h, run } = setup(t);
  ok(await run(['notes', 'note', 'A note.', '--task', 'alpha'], { LEDGER_ACTIVITY: 'off' }));
  assert.equal(existsSync(activityLogFile(h)), false);
});

test('a log over 512 KB becomes ledger-activity.jsonl.1, in place of an older one, before the next entry is written', async (t) => {
  const { h, run } = setup(t);
  const file = activityLogFile(h);
  writeFileSync(`${file}.1`, entry({ slug: 'oldest' }));
  const line = entry({ slug: 'old' });
  const full = line.repeat(Math.ceil((512 * 1024 + 1) / line.length));
  writeFileSync(file, full);
  ok(await run(['notes', 'note', 'A note.', '--task', 'alpha']));
  assert.equal(readFileSync(`${file}.1`, 'utf8'), full);
  assert.deepEqual(
    logged(h).map(({ slug }) => slug),
    ['alpha'],
  );

  // At 512 KB or less, the next entry is appended.
  writeFileSync(file, line.repeat(Math.floor((512 * 1024) / line.length)));
  const before = statSync(file).size;
  ok(await run(['notes', 'note', 'Another note.', '--task', 'beta']));
  assert.ok(statSync(file).size > before);
  assert.equal(readFileSync(`${file}.1`, 'utf8'), full);
});

test('readRecentActivity gives the last entries across ledger-activity.jsonl.1 and the log, oldest first, skipping lines that are no entry', (t) => {
  const h = home(t);
  const file = activityLogFile(h);
  assert.deepEqual(readRecentActivity(h, 10), []);
  writeFileSync(`${file}.1`, [entry({ slug: 'one' }), 'not json\n', entry({ slug: 'two' })].join(''));
  writeFileSync(
    file,
    [
      entry({ slug: 'three' }),
      `${JSON.stringify({ v: 2, at: '2026-12-01T10:00:00.000Z', repo: 'r', slug: 'future', source: 'command', command: 'x', exit: 0, result: 'ok' })}\n`,
      `${JSON.stringify({ v: 1, slug: 'partial' })}\n`,
      '\n',
      entry({ slug: 'four', source: 'sync', command: 'store pull', host: 'other-mac' }),
      entry({ slug: 'five', exit: 1, result: 'It failed.' }),
    ].join(''),
  );
  assert.deepEqual(
    readRecentActivity(h, 10).map(({ slug }) => slug),
    ['one', 'two', 'three', 'four', 'five'],
  );
  assert.deepEqual(
    readRecentActivity(h, 3).map(({ slug }) => slug),
    ['three', 'four', 'five'],
  );
  assert.deepEqual(readRecentActivity(h, 0), []);
  assert.equal(readRecentActivity(h, 10)[3].host, 'other-mac');
});

test('readRecentActivity reads the log alone when there is no ledger-activity.jsonl.1', (t) => {
  const h = home(t);
  writeFileSync(activityLogFile(h), entry({ slug: 'one' }) + entry({ slug: 'two' }));
  assert.deepEqual(
    readRecentActivity(h, 5).map(({ slug }) => slug),
    ['one', 'two'],
  );
});

test('readActivityAfter gives the entries after a position and the position to read from next', (t) => {
  const h = home(t);
  const file = activityLogFile(h);
  assert.deepEqual(readActivityAfter(h), { entries: [], position: undefined });

  writeFileSync(file, entry({ slug: 'one' }) + 'garbage\n' + entry({ slug: 'two' }));
  const first = readActivityAfter(h);
  assert.deepEqual(
    first.entries.map(({ slug }) => slug),
    ['one', 'two'],
  );
  assert.equal(first.position?.offset, statSync(file).size);
  assert.deepEqual(readActivityAfter(h, first.position), { entries: [], position: first.position });

  // A line still being written is left for the next read.
  const three = entry({ slug: 'three' });
  appendFileSync(file, three + three.slice(0, 20));
  const second = readActivityAfter(h, first.position);
  assert.deepEqual(
    second.entries.map(({ slug }) => slug),
    ['three'],
  );
  assert.equal(second.position?.offset, (first.position?.offset ?? 0) + Buffer.byteLength(three));
  appendFileSync(file, three.slice(20));
  assert.deepEqual(
    readActivityAfter(h, second.position).entries.map(({ slug }) => slug),
    ['three'],
  );
});

test('readActivityAfter with no position reads ledger-activity.jsonl.1 and then the log', (t) => {
  const h = home(t);
  const file = activityLogFile(h);
  writeFileSync(`${file}.1`, entry({ slug: 'one' }));
  assert.deepEqual(
    readActivityAfter(h).entries.map(({ slug }) => slug),
    ['one'],
  );
  writeFileSync(file, entry({ slug: 'two' }));
  const { entries, position } = readActivityAfter(h);
  assert.deepEqual(
    entries.map(({ slug }) => slug),
    ['one', 'two'],
  );
  assert.equal(position?.offset, statSync(file).size);
});

test('readActivityAfter reads a log that is not the one it read from its start, after the rest of that one from ledger-activity.jsonl.1', (t) => {
  const h = home(t);
  const file = activityLogFile(h);
  writeFileSync(file, entry({ slug: 'one' }));
  const { position } = readActivityAfter(h);
  appendFileSync(file, entry({ slug: 'two' }));
  renameSync(file, `${file}.1`);
  // Longer than the offset, so only the file's identity tells that it is another log.
  writeFileSync(file, ['three', 'four', 'five'].map((slug) => entry({ slug })).join(''));
  const after = readActivityAfter(h, position);
  assert.deepEqual(
    after.entries.map(({ slug }) => slug),
    ['two', 'three', 'four', 'five'],
  );
  assert.equal(after.position?.offset, statSync(file).size);
  assert.deepEqual(readActivityAfter(h, after.position).entries, []);
});

test('readActivityAfter reads the rest of a log rotated before the next was written, then the next from its start', (t) => {
  const h = home(t);
  const file = activityLogFile(h);
  writeFileSync(file, entry({ slug: 'one' }));
  const { position } = readActivityAfter(h);
  appendFileSync(file, entry({ slug: 'two' }));
  renameSync(file, `${file}.1`);
  const rotated = readActivityAfter(h, position);
  assert.deepEqual(
    rotated.entries.map(({ slug }) => slug),
    ['two'],
  );
  writeFileSync(file, entry({ slug: 'three' }));
  assert.deepEqual(
    readActivityAfter(h, rotated.position).entries.map(({ slug }) => slug),
    ['three'],
  );
});

test('readActivityAfter loses the rest of a log rotated twice since it read it, and reads nothing twice', (t) => {
  const h = home(t);
  const file = activityLogFile(h);
  writeFileSync(file, entry({ slug: 'one' }));
  const { position } = readActivityAfter(h);
  appendFileSync(file, entry({ slug: 'lost' }));
  renameSync(file, `${file}.1`);
  writeFileSync(file, entry({ slug: 'also-lost' }));
  renameSync(file, `${file}.1`);
  writeFileSync(file, entry({ slug: 'three' }));
  assert.deepEqual(
    readActivityAfter(h, position).entries.map(({ slug }) => slug),
    ['three'],
  );
});

test('readActivityAfter reads the log from its start for an offset that is no whole byte count within it, as for a log rewritten in place', (t) => {
  const h = home(t);
  const file = activityLogFile(h);
  writeFileSync(file, entry({ slug: 'one' }) + entry({ slug: 'two' }));
  const { position } = readActivityAfter(h);
  assert.ok(position !== undefined);
  for (const offset of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, position.offset + 1]) {
    const after = readActivityAfter(h, { ...position, offset });
    assert.deepEqual(
      after.entries.map(({ slug }) => slug),
      ['one', 'two'],
      String(offset),
    );
    assert.deepEqual(after.position, position, String(offset));
  }
  writeFileSync(file, entry({ slug: 'new' }));
  assert.deepEqual(
    readActivityAfter(h, position).entries.map(({ slug }) => slug),
    ['new'],
  );
});

test('an entry read from the log holds only the fields of an entry, as entries reach other devices', (t) => {
  const h = home(t);
  writeFileSync(activityLogFile(h), `${entry({ slug: 'one' }).trimEnd().slice(0, -1)},"goal":"A secret goal.","args":["--goal"]}\n${entry({ slug: 'two', host: 'other-mac' })}`);
  assert.deepEqual(readActivityAfter(h).entries, [
    { v: 1, at: '2026-12-01T10:00:00.000Z', repo: 'github.com/me/app', slug: 'one', source: 'command', command: 'notes note', exit: 0, result: 'ok' },
    { v: 1, at: '2026-12-01T10:00:00.000Z', repo: 'github.com/me/app', slug: 'two', source: 'command', command: 'notes note', exit: 0, result: 'ok', host: 'other-mac' },
  ]);
});

test('readActivityAfter skips a log it cannot read', (t) => {
  const h = home(t);
  mkdirSync(activityLogFile(h));
  assert.deepEqual(readActivityAfter(h), { entries: [], position: undefined });
});

/** The names of the log, ledger-activity.jsonl.1 and anything else of the log's in its folder. */
const logFiles = (h: string): string[] =>
  readdirSync(path.dirname(activityLogFile(h)))
    .filter((name) => name.startsWith(path.basename(activityLogFile(h))))
    .sort();

test('rotateActivityLog renames the log it was given to ledger-activity.jsonl.1, in place of an older one', (t) => {
  const h = home(t);
  const file = activityLogFile(h);
  writeFileSync(`${file}.1`, entry({ slug: 'oldest' }));
  writeFileSync(file, entry({ slug: 'old' }));
  rotateActivityLog(h, statSync(file, { bigint: true }));
  assert.equal(readFileSync(`${file}.1`, 'utf8'), entry({ slug: 'old' }));
  assert.deepEqual(logFiles(h), ['ledger-activity.jsonl.1']);
});

test('rotateActivityLog keeps a log that another process wrote after it rotated the one given, so that one stays in ledger-activity.jsonl.1', (t) => {
  const h = home(t);
  const file = activityLogFile(h);
  writeFileSync(file, entry({ slug: 'full' }));
  const seen = statSync(file, { bigint: true });
  // Another process saw the same full log, rotated it first and wrote a fresh one.
  renameSync(file, `${file}.1`);
  writeFileSync(file, entry({ slug: 'fresh' }));
  const fresh = statSync(file, { bigint: true }).ino;

  rotateActivityLog(h, seen);
  assert.equal(readFileSync(`${file}.1`, 'utf8'), entry({ slug: 'full' }));
  assert.equal(readFileSync(file, 'utf8'), entry({ slug: 'fresh' }));
  assert.equal(statSync(file, { bigint: true }).ino, fresh, 'the same file, so a reader keeps its place in it');
  assert.deepEqual(logFiles(h), ['ledger-activity.jsonl', 'ledger-activity.jsonl.1']);

  // Rotated by another process that has not written a fresh log yet: nothing to do.
  renameSync(file, `${file}.1`);
  rotateActivityLog(h, seen);
  assert.equal(readFileSync(`${file}.1`, 'utf8'), entry({ slug: 'fresh' }));
  assert.deepEqual(logFiles(h), ['ledger-activity.jsonl.1']);
});

test('taskOfClonePath maps a record or Markdown ledger of the git clone to its repo and slug, and anything else to nothing', () => {
  const repo = 'github.com/me/app';
  const folder = encodeURIComponent(repo);
  assert.deepEqual(taskOfClonePath(`backlog/${folder}/fix-login.json`), { repo, slug: 'fix-login' });
  assert.deepEqual(taskOfClonePath(`active/${folder}/fix-login.json`), { repo, slug: 'fix-login' });
  assert.deepEqual(taskOfClonePath(`backlog/${folder}/fix-login.md`), { repo, slug: 'fix-login' });
  assert.deepEqual(taskOfClonePath(`archive/${folder}/2026-11-02-fix-login.json`), { repo, slug: 'fix-login' });
  assert.deepEqual(taskOfClonePath('backlog/old-folder-key/fix-login.json'), { repo: 'old-folder-key', slug: 'fix-login' });
  for (const other of [`meter/${folder}/fix-login.jsonl`, 'labels/urgent.json', 'hosts/mac.json', 'fleet/settings.json', '.ledger-data', '.gitignore', `active/${folder}/host/fix-login.json`, `backlog/${folder}/notes.txt`, `archive/${folder}/fix-login.json`]) {
    assert.equal(taskOfClonePath(other), undefined, other);
  }
});

/** Machine b set up after a pushed the tasks first and second; then a changed second and pushed, which b has not pulled. */
async function behind(t: TestContext): Promise<{ a: Machine; b: Machine }> {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(a, 'task', 'new', 'second', '--goal', 'Second.');
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  await ledgerOkHere(a, 'notes', 'note', 'Changed on a.', '--task', 'second');
  await ledgerOkHere(a, 'task', 'new', 'third', '--goal', 'Third.');
  await ledgerOkHere(a, 'store', 'sync');
  return { a, b };
}

const loggingEnv = (m: Machine): NodeJS.ProcessEnv => ({ ...quietEnv(m), ...ON });

test('a pull that brings in another machine changes logs a sync entry for each task it changed, and none for the others', async (t) => {
  const { b } = await behind(t);
  ok(await runHere(b, ['store', 'pull'], { env: loggingEnv(b) }));
  assert.deepEqual(
    logged(b.h)
      .map(withoutTime)
      .sort((x, y) => x.slug.localeCompare(y.slug)),
    ['second', 'third'].map((slug) => ({ v: 1, repo: APP_KEY, slug, source: 'sync', command: 'store pull', exit: 0, result: 'ok' })),
  );
});

test('a pull logs no sync entry for a change this machine made, and a pull that brings nothing logs nothing', async (t) => {
  const { b } = await behind(t);
  ok(await runHere(b, ['notes', 'note', 'Changed on b.', '--task', 'first'], { env: loggingEnv(b) }));
  ok(await runHere(b, ['store', 'pull'], { env: loggingEnv(b) }));
  ok(await runHere(b, ['store', 'pull'], { env: loggingEnv(b) }));
  assert.deepEqual(
    logged(b.h).map(({ slug, source, command }) => [slug, source, command]),
    [
      ['first', 'command', 'notes note'],
      ['second', 'sync', 'store pull'],
      ['third', 'sync', 'store pull'],
    ],
  );
});

test('the pull of a session start logs its sync entries under the hook command', async (t) => {
  const { b } = await behind(t);
  await hookContextHere(b, b.h, loggingEnv(b));
  assert.deepEqual(
    logged(b.h).map(({ slug, source, command }) => [slug, source, command]),
    [
      ['second', 'sync', 'hook'],
      ['third', 'sync', 'hook'],
    ],
  );
});

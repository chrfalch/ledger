import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { activityLogFile, noticingChanges, readActivityAfter, readRecentActivity, rotateActivityLog, RunActivity, taskOfClonePath, type ActivityEntry } from '../tools/ledger/activity-log.js';
import { fail } from '../tools/ledger/failure.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { REPO } from './helpers.js';
import { backlogTask, fakeRepository, git, home, ledgerText, ok, repoKeyOf, runInProcessWith, useFakeGit, type Ran } from './ledger-core-fixtures.js';
import { answerGh, APP, APP_KEY, hookContextHere, ledgerOkHere, machine, quietEnv, remote, runHere, setUpHere, type Machine } from './ledger-git-fixtures.js';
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
  return { h, app, repo: repoKeyOf(app), run, store };
}

const entry = (fields: Partial<ActivityEntry> & Pick<ActivityEntry, 'slug'>): string =>
  `${JSON.stringify({ v: 1, at: '2026-12-01T10:00:00.000Z', repo: 'github.com/me/app', source: 'command', command: 'notes note', exit: 0, result: 'ok', ...fields })}\n`;

test('a write logs one entry for the task it changed: its repo, slug, command words, exit 0 and ok', async (t) => {
  const { h, repo, run } = setup(t);
  writeFileSync(path.join(h, '.claude/ledger-settings.json'), JSON.stringify({ host: 'work-laptop' }));
  ok(await run(['notes', 'note', 'A note.', '--task', 'alpha']));
  assert.deepEqual(logged(h).map(withoutTime), [{ v: 1, repo, slug: 'alpha', source: 'command', command: 'notes note', exit: 0, result: 'ok', host: 'work-laptop' }]);
});

test('a command entry names the host label of the machine that ran it', async (t) => {
  const { h, run } = setup(t);
  writeFileSync(path.join(h, '.claude/ledger-settings.json'), JSON.stringify({ host: 'work-laptop' }));
  ok(await run(['notes', 'note', 'A note.', '--task', 'alpha']));
  assert.deepEqual(
    logged(h).map(({ slug, host }) => [slug, host]),
    [['alpha', 'work-laptop']],
  );
});

test('a command entry has no host where the store knows no host label of this machine', async (t) => {
  const { h, run } = setup(t, { storeFor: (h) => memoryStore({ home: h }) });
  ok(await run(['notes', 'note', 'A note.', '--task', 'alpha']));
  assert.deepEqual(
    logged(h).map((logEntry) => [logEntry.slug, 'host' in logEntry]),
    [['alpha', false]],
  );
});

test('a run that changes a task several times logs it once', async (t) => {
  const { h, repo, run, store } = setup(t, { storeFor: (h) => memoryStore({ home: h }) });
  ok(await run(['notes', 'plan', 'add', 'Write the tests.', '--owner', 'opus-implementer', '--task', 'alpha'], { LEDGER_ACTIVITY: 'off' }));
  ok(await run(['task', 'retire', 'alpha']));
  // Two writes to alpha: its archive copy, and the removal of its backlog ledger.
  assert.equal(store?.backlog.has(repo, 'alpha'), false);
  assert.equal(store?.archive.list(repo).length, 1);
  assert.deepEqual(
    logged(h).map(({ slug, command }) => [slug, command]),
    [['alpha', 'task retire']],
  );
});

test('a run that changes two tasks logs an entry for each', async (t) => {
  const { h, repo, run } = setup(t);
  ok(await run(['tree', 'add', 'alpha', 'beta']));
  assert.deepEqual(
    logged(h)
      .map(({ repo: logRepo, slug, command }) => [logRepo, slug, command])
      .sort(),
    [
      [repo, 'alpha', 'tree add'],
      [repo, 'beta', 'tree add'],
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

test('a run that fails after it changed a task logs it with the exit code and a result word, never the error text', async (t) => {
  const message = 'Label colours could not be written to /Users/someone/secret-folder-7c1e/labels.json.';
  const storeFor = (h: string): LedgerStore => {
    const memory = memoryStore({ home: h });
    return { ...memory, labels: { ...memory.labels, register: () => fail(message) } };
  };
  const { h, repo, run } = setup(t, { storeFor });
  const ran = await run(['notes', 'label', 'add', 'urgent', '--task', 'alpha']);
  assert.equal(ran.status, 1, ran.stderr);
  assert.deepEqual(logged(h).map(withoutTime), [{ v: 1, repo, slug: 'alpha', source: 'command', command: 'notes label add', exit: 1, result: 'failed' }]);
  assert.doesNotMatch(readFileSync(activityLogFile(h), 'utf8'), /secret-folder|colours/);
});

test('the result of an entry is a word chosen by its exit code', (t) => {
  const h = home(t);
  const results = [0, 1, 2, 3, 4, 5, 6, 7, 130].map((exit) => {
    const activity = new RunActivity();
    activity.note({ repo: 'github.com/me/app', slug: `exit-${exit}`, source: 'command' });
    activity.log(h, new Date('2026-12-01T10:00:00.000Z'), exit);
    return [exit, logged(h).at(-1)?.result];
  });
  assert.deepEqual(results, [
    [0, 'ok'],
    [1, 'failed'],
    [2, 'not found or refused'],
    [3, 'held or in another repo'],
    [4, 'no main line'],
    [5, 'install failed'],
    [6, 'needs operator'],
    [7, 'exit 7'],
    [130, 'exit 130'],
  ]);
});

test('an entry read from the log takes its result from its exit code, so no text a line holds there leaves the machine', (t) => {
  const h = home(t);
  writeFileSync(activityLogFile(h), entry({ slug: 'one', exit: 3, result: 'No checkout of /Users/someone/private/app' }) + entry({ slug: 'two', exit: 0, result: 'whatever' }));
  assert.deepEqual(
    readActivityAfter(h).entries.map(({ result }) => result),
    ['held or in another repo', 'ok'],
  );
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

test('a store whose collections inherit their methods is wrapped whole: reads and writes work, and the writes are logged', async (t) => {
  // Each method on a prototype, where an object spread does not copy it.
  const inheriting = <T extends object>(from: T): T => Object.create(from) as T;
  const storeFor = (h: string): LedgerStore => {
    const memory = memoryStore({ home: h });
    return inheriting({ ...memory, backlog: inheriting(memory.backlog), active: inheriting(memory.active), archive: inheriting(memory.archive) });
  };
  const { h, repo, run } = setup(t, { storeFor });
  assert.match(ok(await run(['show', 'alpha'])), /Goal of alpha\./);
  ok(await run(['notes', 'note', 'A note.', '--task', 'alpha']));
  assert.deepEqual(
    logged(h).map(({ repo: logRepo, slug }) => [logRepo, slug]),
    [[repo, 'alpha']],
  );
});

test('noticingChanges names an archive copy by the slug its ledger holds, as a later copy of one day is <date>-<slug>-2', (t) => {
  const repo = 'github.com/me/app';
  const changed: string[] = [];
  const noticed = noticingChanges(memoryStore({ home: home(t) }), (_, slug) => changed.push(slug));
  noticed.archive.write(repo, '2026-12-01-alpha', ledgerText({ slug: 'alpha' }));
  noticed.archive.write(repo, '2026-12-01-alpha-2', ledgerText({ slug: 'alpha' }));
  noticed.archive.write(repo, '2026-12-01-kid-2', ledgerText({ slug: 'kid-2' }));
  noticed.archive.move(repo, '2026-12-01-alpha-2', 'github.com/me/moved');
  noticed.archive.remove('github.com/me/moved', '2026-12-01-alpha-2');
  assert.deepEqual(changed, ['alpha', 'alpha', 'kid-2', 'alpha', 'alpha', 'alpha']);
});

/** Runs `code`, a module, in a child Node, so that a read or write that blocks stops the child and not the test. */
function inChild(code: string): { status: number | null; stdout: string; stderr: string } {
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: REPO, encoding: 'utf8', timeout: 10_000 });
  return { status, stdout, stderr };
}

const ACTIVITY_LOG_MODULE = JSON.stringify(pathToFileURL(path.join(REPO, 'tools/ledger/activity-log.ts')).href);

test('a named pipe at the log, or at ledger-activity.jsonl.1, is neither written nor read, and blocks nothing', { skip: process.platform === 'win32' && 'no mkfifo' }, (t) => {
  const h = home(t);
  const file = activityLogFile(h);
  execFileSync('mkfifo', [file]);
  execFileSync('mkfifo', [`${file}.1`]);
  const ran = inChild(`
    import { RunActivity, readActivityAfter } from ${ACTIVITY_LOG_MODULE};
    const home = ${JSON.stringify(h)};
    const activity = new RunActivity();
    activity.note({ repo: 'github.com/me/app', slug: 'alpha', source: 'command' });
    activity.log(home, new Date(), 0);
    console.log(JSON.stringify(readActivityAfter(home)));
  `);
  assert.equal(ran.status, 0, `ran out of time or failed: ${ran.stderr}`);
  assert.deepEqual(JSON.parse(ran.stdout), { entries: [] });
  assert.ok(statSync(file).isFIFO());
});

test('a log that is a link to a regular file is written and read through the link', (t) => {
  const h = home(t);
  const file = activityLogFile(h);
  const target = path.join(h, 'elsewhere.jsonl');
  writeFileSync(target, entry({ slug: 'one' }));
  symlinkSync(target, file);
  const activity = new RunActivity();
  activity.named('notes note');
  activity.note({ repo: 'github.com/me/app', slug: 'two', source: 'command' });
  activity.log(h, new Date('2026-12-01T10:00:00.000Z'), 0);
  assert.deepEqual(
    readActivityAfter(h).entries.map(({ slug }) => slug),
    ['one', 'two'],
  );
  assert.ok(lstatSync(file).isSymbolicLink());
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

test('a reader drops an entry whose command is not command words, and leaves out a host that is no host label', (t) => {
  const h = home(t);
  writeFileSync(
    activityLogFile(h),
    [
      entry({ slug: 'kept' }),
      entry({ slug: 'path', command: 'notes note /Users/someone/secret' }),
      entry({ slug: 'quoted', command: 'notes note "A secret"' }),
      entry({ slug: 'capital', command: 'notes note Secret' }),
      entry({ slug: 'spaced', command: 'notes  note' }),
      entry({ slug: 'none', command: '' }),
      entry({ slug: 'host', source: 'sync', host: 'studio-2' }),
      entry({ slug: 'no-host', source: 'sync', host: 'Someone’s Mac at /Users/someone' }),
    ].join(''),
  );
  assert.deepEqual(
    readActivityAfter(h).entries.map(({ slug, host }) => [slug, host]),
    [
      ['kept', undefined],
      ['host', 'studio-2'],
      ['no-host', undefined],
    ],
  );
});

test('a reader drops an entry whose time or slug is not one', (t) => {
  const h = home(t);
  writeFileSync(
    activityLogFile(h),
    [
      entry({ slug: 'kept' }),
      entry({ slug: '/Users/someone/secret' }),
      entry({ slug: 'a secret' }),
      entry({ slug: 'bad-time', at: 'private text' }),
      entry({ slug: 'no-zone', at: '2026-12-10 10:00' }),
    ].join(''),
  );
  assert.deepEqual(
    readActivityAfter(h).entries.map(({ slug }) => slug),
    ['kept'],
  );
});

/** The command names under `words` that `ledger <words> --help` lists. */
async function subcommands(h: string, words: string[]): Promise<string[]> {
  const help = ok(await runInProcessWith(h, h, {}, ...words, '--help'));
  // The block ends at its first blank line, before any examples.
  const listed = (help.split('\nCommands:\n')[1] ?? '').split('\n\n')[0];
  return [...listed.matchAll(/^ {2}([a-z][^\s[<]*)/gm)].map(([, name]) => name).filter((name) => name !== 'help');
}

test('a reader keeps the entry of every command ledger has, the hidden ones included', async (t) => {
  const h = home(t);
  const commands: string[][] = [['hook'], ['session']];
  const walk = async (words: string[]): Promise<void> => {
    for (const name of await subcommands(h, words)) {
      commands.push([...words, name]);
      await walk([...words, name]);
    }
  };
  await walk([]);
  assert.ok(commands.some((words) => words.join(' ') === 'notes label add'));
  writeFileSync(activityLogFile(h), commands.map((words) => entry({ slug: 'one', command: words.join(' ') })).join(''));
  assert.deepEqual(
    readActivityAfter(h).entries.map(({ command }) => command),
    commands.map((words) => words.join(' ')),
  );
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

test('taskOfClonePath names an archive copy whose ledger names no slug by its name', () => {
  const folder = encodeURIComponent('github.com/me/app');
  assert.deepEqual(taskOfClonePath(`archive/${folder}/2026-11-02-untitled.md`, () => ''), { repo: 'github.com/me/app', slug: 'untitled' });
  assert.deepEqual(taskOfClonePath(`archive/${folder}/2026-11-02-fix-login-2.json`, () => 'fix-login'), { repo: 'github.com/me/app', slug: 'fix-login' });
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

test('a second retire of a task on one day logs the task by its slug, on the machine that retired it and on the one that pulls it', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  const createAndRetire = async (create: string[]): Promise<void> => {
    await ledgerOkHere(a, 'task', 'new', 'alpha', ...create);
    await ledgerOkHere(a, 'notes', 'plan', 'add', 'Write the tests.', '--owner', 'opus-implementer', '--task', 'alpha');
    ok(await runHere(a, ['task', 'retire', 'alpha'], { env: loggingEnv(a) }));
  };
  await createAndRetire(['--goal', 'First.']);
  await createAndRetire(['--revive', '--goal', 'Again.']);
  await ledgerOkHere(a, 'store', 'sync');
  ok(await runHere(b, ['store', 'pull'], { env: loggingEnv(b) }));
  assert.deepEqual(
    logged(a.h).map(({ slug, source }) => [slug, source]),
    [
      ['alpha', 'command'],
      ['alpha', 'command'],
    ],
  );
  assert.deepEqual(
    logged(b.h).map(({ slug, source }) => [slug, source]),
    [['alpha', 'sync']],
  );
});

/** `env` with a git first on its PATH that notes each call in the file it returns, then runs the git `env` finds. */
function countingGit(h: string, env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; calls: () => string[] } {
  const real = execFileSync('sh', ['-c', 'command -v git'], { env, encoding: 'utf8' }).trim();
  const bin = path.join(h, 'counting-bin');
  const log = path.join(h, 'git-calls.txt');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  return { env: { ...env, PATH: `${bin}${path.delimiter}${env.PATH ?? ''}` }, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []) };
}

test('a pull reads the slugs of all the archive copies it brought in one git call, and names a copy whose ledger names none by its name', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  for (const slug of ['alpha', 'beta', 'gamma']) {
    await ledgerOkHere(a, 'task', 'new', slug, '--goal', 'A task.');
    await ledgerOkHere(a, 'notes', 'plan', 'add', 'Write the tests.', '--owner', 'opus-implementer', '--task', slug);
    await ledgerOkHere(a, 'task', 'retire', slug);
  }
  writeFileSync(path.join(a.clone, 'archive', APP, '2026-11-02-untitled.md'), '## Goal\nA copy with no title.\n');
  git(a.h, a.clone, 'add', '--', 'archive');
  git(a.h, a.clone, 'commit', '--quiet', '-m', 'An archive copy with no title');
  await ledgerOkHere(a, 'store', 'sync');

  const counting = countingGit(b.h, loggingEnv(b));
  ok(await runHere(b, ['store', 'pull'], { env: counting.env }));
  assert.deepEqual(
    logged(b.h)
      .map(({ slug }) => slug)
      .sort(),
    ['alpha', 'beta', 'gamma', 'untitled'],
  );
  assert.equal(counting.calls().filter((call) => /^-C \S+ (?:show|cat-file) /.test(call)).length, 1, counting.calls().join('\n'));
});

/** Writes the settings of `m`: git storage, under the host label `host`. */
const hostOf = (m: Machine, host: string): void => writeFileSync(path.join(m.h, '.claude/ledger-settings.json'), JSON.stringify({ storage: 'git', host }));

/** Machines a and b, with the host labels machine-a and machine-b, after b set up from what a pushed: the tasks first and second. */
async function namedMachines(t: TestContext): Promise<{ a: Machine; b: Machine }> {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  hostOf(a, 'machine-a');
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(a, 'task', 'new', 'second', '--goal', 'Second.');
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  hostOf(b, 'machine-b');
  return { a, b };
}

/** Commits on `m`, by hand, an archive copy with no title named `name`, with `trailer` after the message. */
function commitCopy(m: Machine, name: string, text: string, trailer?: string): void {
  mkdirSync(path.join(m.clone, 'archive', APP), { recursive: true });
  writeFileSync(path.join(m.clone, 'archive', APP, `${name}.md`), `## Goal\n${text}\n`);
  git(m.h, m.clone, 'add', '--', 'archive');
  git(m.h, m.clone, 'commit', '--quiet', '-m', `Copy ${name}`, ...(trailer === undefined ? [] : ['-m', trailer]));
}

const slugsAndHosts = (h: string): [string, string, string | undefined][] =>
  logged(h)
    .map(({ slug, source, host }): [string, string, string | undefined] => [slug, source, host])
    .sort(([x], [y]) => x.localeCompare(y));

test('a sync entry names the machine whose commit brought the change, read for the whole pull in one git call', async (t) => {
  const { a, b } = await namedMachines(t);
  await ledgerOkHere(a, 'notes', 'note', 'Changed on a.', '--task', 'second');
  await ledgerOkHere(a, 'task', 'new', 'third', '--goal', 'Third.');
  await ledgerOkHere(a, 'store', 'sync');
  const counting = countingGit(b.h, loggingEnv(b));
  ok(await runHere(b, ['store', 'pull'], { env: counting.env }));
  assert.deepEqual(slugsAndHosts(b.h), [
    ['second', 'sync', 'machine-a'],
    ['third', 'sync', 'machine-a'],
  ]);
  assert.equal(counting.calls().filter((call) => /^-C \S+ log .*%\(trailers/.test(call)).length, 1, counting.calls().join('\n'));
});

test('a pull that rebases the commits of this machine names the other machine for what it pulled, never this one', async (t) => {
  const { a, b } = await namedMachines(t);
  const lines = Array.from({ length: 10 }, (_, index) => `Line ${index + 1}.`);
  commitCopy(a, '2026-11-02-shared', lines.join('\n'), 'Ledger-Host: machine-a');
  await ledgerOkHere(a, 'store', 'sync');
  await ledgerOkHere(b, 'store', 'pull');
  commitCopy(a, '2026-11-02-shared', ['Changed on a.', ...lines.slice(1)].join('\n'), 'Ledger-Host: machine-a');
  await ledgerOkHere(a, 'notes', 'note', 'Changed on a.', '--task', 'second');
  await ledgerOkHere(a, 'store', 'sync');
  // The pull puts the copy back as the remote has it, in a commit of b's newer than a's.
  commitCopy(b, '2026-11-02-shared', [...lines.slice(0, -1), 'Changed on b.'].join('\n'), 'Ledger-Host: machine-b');
  ok(await runHere(b, ['notes', 'note', 'Changed on b.', '--task', 'first'], { env: loggingEnv(b) }));
  ok(await runHere(b, ['store', 'pull'], { env: loggingEnv(b) }));
  assert.deepEqual(slugsAndHosts(b.h), [
    ['first', 'command', 'machine-b'],
    ['second', 'sync', 'machine-a'],
    ['shared', 'sync', 'machine-a'],
  ]);
});

test('a sync entry names the machine of the newest pulled commit that changed the file', async (t) => {
  const { a, b } = await namedMachines(t);
  commitCopy(a, '2026-11-02-older-c', 'One.', 'Ledger-Host: machine-c');
  commitCopy(a, '2026-11-03-older-d', 'One.', 'Ledger-Host: machine-d');
  commitCopy(a, '2026-11-02-older-c', 'Two.', 'Ledger-Host: machine-d');
  commitCopy(a, '2026-11-03-older-d', 'Two.', 'Ledger-Host: machine-c');
  await ledgerOkHere(a, 'store', 'sync');
  ok(await runHere(b, ['store', 'pull'], { env: loggingEnv(b) }));
  assert.deepEqual(slugsAndHosts(b.h), [
    ['older-c', 'sync', 'machine-d'],
    ['older-d', 'sync', 'machine-c'],
  ]);
});

test('a sync entry has no host where the newest commit of its change has no Ledger-Host trailer, one that is no host label, or this machine\'s own', async (t) => {
  const { a, b } = await namedMachines(t);
  commitCopy(a, '2026-11-02-bare', 'A copy.');
  commitCopy(a, '2026-11-02-odd', 'A copy.', 'Ledger-Host: Someone’s Mac');
  commitCopy(a, '2026-11-02-own', 'A copy.', 'Ledger-Host: machine-b');
  commitCopy(a, '2026-11-02-named-before', 'One.', 'Ledger-Host: machine-c');
  commitCopy(a, '2026-11-02-named-before', 'Two.');
  await ledgerOkHere(a, 'store', 'sync');
  ok(await runHere(b, ['store', 'pull'], { env: loggingEnv(b) }));
  const entries = logged(b.h);
  assert.deepEqual(entries.map(({ slug }) => slug).sort(), ['bare', 'named-before', 'odd', 'own']);
  assert.deepEqual(
    entries.filter((logEntry) => 'host' in logEntry),
    [],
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

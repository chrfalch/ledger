import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { type TestContext, type TestOptions } from 'node:test';
import { FORMAT } from '../tools/ledger/clone.js';
import { Failure, NEEDS_OPERATOR } from '../tools/ledger/failure.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { serializeLedger } from '../tools/ledger/format.js';
import { gitStore } from '../tools/ledger/git-store.js';
import { meterOf } from '../tools/ledger/meter.js';
import { meterEventIn, meterLogEvents, type MeterEvent } from '../tools/ledger/meter-log.js';
import { migrateStorage } from '../tools/ledger/migrate.js';
import { openStore } from '../tools/ledger/open-store.js';
import { ledgerPaths, type LedgerPaths } from '../tools/ledger/paths.js';
import { switchRootOn } from '../tools/ledger/root.js';
import { parseRecord } from '../tools/ledger/record.js';
import { readStorage, type Storage } from '../tools/ledger/settings.js';
import { sqliteFile, sqliteStore } from '../tools/ledger/sqlite-store.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { activeTasks, archivedTasks, backlogTasks, type Task } from '../tools/ledger/tasks.js';
import { sleep } from '../tools/ledger/wait.js';
import { REPO } from './helpers.js';
import { backlogTask, fakeClock, git, home, ledgerText, noSqlite, ok, repoFixtures, repoKeyOf, runInProcess, runInProcessWith, worktreeOf, type Ran } from './ledger-core-fixtures.js';
import { memoryStore } from './memory-store.js';

const NOW = '2030-06-15T12:00:00.000Z';
const minute = (count: number): string => new Date(Date.parse(NOW) + count * 60_000).toISOString();
const ASKED = { kind: 'question', at: minute(5), answered: minute(7), session: 's1' } satisfies MeterEvent;
const OFFERED = { kind: 'clear-point', at: minute(8), answered: minute(9), session: 's1' } satisfies MeterEvent;
const PLANNED = { kind: 'stage', at: minute(10), stage: 'plan', outcome: 'pass', session: 's1' } satisfies MeterEvent;
const KEY = 'github.com/me/app';
const text = (slug: string): string => ledgerText({ slug, main: '/repos/app' });
const asked = (at: string, fields: Partial<Extract<MeterEvent, { kind: 'question' }>> = {}): MeterEvent => ({ kind: 'question', at, ...fields });
const runsAsRoot = process.getuid?.() === 0 && 'root reads and writes a file whatever its mode';
const sqliteDatabase = (h: string): import('node:sqlite').DatabaseSync => new (createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')).DatabaseSync(sqliteFile(h));

const openGitStore = (h: string): LedgerStore => {
  const clone = path.join(h, '.claude/ledger-data');
  if (!existsSync(clone)) {
    spawnSync('git', ['init', '--quiet', clone]);
    writeFileSync(path.join(clone, '.ledger-data'), `${JSON.stringify({ format: FORMAT })}\n`);
  }
  return gitStore(ledgerPaths(h), { backgroundSync: false });
};

/**
 * The behaviour of the meter log every store shares; with `only`, just the tests whose titles hold one of its parts. A
 * part no title holds fails the file, so a renamed test cannot drop out unseen.
 */
function meterContract(name: string, open: (h: string) => LedgerStore, { skip = false, only }: { skip?: string | false; only?: string[] } = {}): void {
  const unmatched = new Set(only);
  const contractTest = (title: string, options: TestOptions, run: (t: TestContext) => void): void => {
    const parts = only?.filter((part) => title.includes(part));
    for (const part of parts ?? []) unmatched.delete(part);
    if (parts === undefined || parts.length > 0) test(title, options, run);
  };
  const opened = (t: TestContext, h = home(t)): LedgerStore => {
    const store = open(h);
    t.after(() => store.close?.());
    return store;
  };

  contractTest(`${name}: a meter log reads back each event once, sorted by time, events of one time in the order they were appended`, { skip }, (t) => {
    const { meter } = opened(t);
    assert.deepEqual(meter.read(KEY, 'fix'), []);
    assert.deepEqual(meter.append(KEY, 'fix', [PLANNED, OFFERED, ASKED]), [PLANNED, OFFERED, ASKED]);
    assert.deepEqual(meter.append(KEY, 'fix', [{ ...PLANNED }]), []);
    assert.deepEqual(meter.append(KEY, 'fix', [{ session: 's1', outcome: 'pass', stage: 'plan', at: PLANNED.at, kind: 'stage' }]), [], 'the same event with its keys in another order');
    const samePlanTime = asked(PLANNED.at);
    assert.deepEqual(meter.append(KEY, 'fix', [samePlanTime, samePlanTime]), [samePlanTime]);
    assert.deepEqual(meter.read(KEY, 'fix'), [ASKED, OFFERED, PLANNED, samePlanTime]);
  });

  contractTest(`${name}: a question or clear point told again counts once, with the first time it was answered`, { skip }, (t) => {
    const { meter } = opened(t);
    const unanswered = asked(ASKED.at, { session: 's1' });
    const offered: MeterEvent = { kind: 'clear-point', at: OFFERED.at, session: 's1' };
    assert.deepEqual(meter.append(KEY, 'fix', [unanswered, offered]), [unanswered, offered]);
    assert.deepEqual(meter.append(KEY, 'fix', [ASKED]), [ASKED], 'its answer adds to the question');
    assert.deepEqual(meter.append(KEY, 'fix', [unanswered, { ...ASKED, answered: minute(8) }]), [], 'neither tells more than the answer it has');
    const answeredLater: MeterEvent = { ...offered, answered: minute(10) };
    assert.deepEqual(meter.append(KEY, 'fix', [answeredLater, OFFERED]), [answeredLater, OFFERED], 'an earlier answer tells more');
    const otherSession = asked(ASKED.at, { session: 's2' });
    assert.deepEqual(meter.append(KEY, 'fix', [otherSession]), [otherSession], 'a question of another session is another question');
    assert.deepEqual(meter.read(KEY, 'fix'), [ASKED, otherSession, OFFERED]);
  });

  contractTest(`${name}: events sort by the time they hold, not by its text, years after 9999 and before 0 too`, { skip }, (t) => {
    const { meter } = opened(t);
    const times = ['+010000-01-01T00:00:00.000Z', NOW, '-000002-01-01T00:00:00.000Z', '-000001-01-01T00:00:00.000Z'];
    meter.append(KEY, 'fix', times.map((at) => asked(at)));
    assert.deepEqual(
      meter.read(KEY, 'fix').map(({ at }) => at),
      [times[2], times[3], times[1], times[0]],
    );
  });

  contractTest(`${name}: each log is its own, by repo key and slug, which a store opened again reads and logs lists`, { skip }, (t) => {
    const h = home(t);
    const store = open(h);
    store.meter.append(KEY, 'fix', [PLANNED]);
    store.meter.append(KEY, 'fix-login', [ASKED]);
    store.meter.append('github.com/me/lib', 'fix', [OFFERED]);
    store.commit?.();
    store.close?.();
    const again = opened(t, h);
    assert.deepEqual([again.meter.read(KEY, 'fix'), again.meter.read(KEY, 'fix-login'), again.meter.read('github.com/me/lib', 'fix')], [[PLANNED], [ASKED], [OFFERED]]);
    assert.deepEqual(again.meter.logs(), [
      { repo: KEY, slug: 'fix' },
      { repo: KEY, slug: 'fix-login' },
      { repo: 'github.com/me/lib', slug: 'fix' },
    ]);
  });

  contractTest(`${name}: append refuses an event that is no meter event, and adds none of the events given with it`, { skip }, (t) => {
    const { meter } = opened(t);
    const refused: unknown[] = [
      null,
      { kind: 'lunch', at: NOW },
      { kind: 'session', at: NOW },
      { kind: 'session', at: NOW, session: 's1', answered: NOW },
      { kind: 'stage', at: 'yesterday', stage: 'plan', outcome: 'pass' },
      { kind: 'stage', at: '2030-06-15T12:00:00Z', stage: 'plan', outcome: 'pass' },
      { kind: 'stage', at: '2030-02-30T12:00:00.000Z', stage: 'plan', outcome: 'pass' },
      { kind: 'stage', at: NOW, outcome: 'pass' },
      { kind: 'stage', at: NOW, stage: 'plan' },
      { kind: 'stage', at: NOW, stage: 'plan', outcome: 7 },
      { kind: 'stage', at: NOW, stage: 'plan', outcome: 'pass', session: 'two words' },
      { kind: 'stage', at: NOW, stage: 'plan', outcome: 'pass', revived: '' },
      { kind: 'question', at: NOW, answered: 'later' },
      { kind: 'question', at: NOW, answered: minute(-1) },
      { kind: 'question', at: NOW, clearPoint: true },
      { kind: 'clear-point', at: NOW, stage: 'plan' },
    ];
    for (const event of refused) assert.throws(() => meter.append(KEY, 'fix', [PLANNED, event as MeterEvent]), /is no meter event/, JSON.stringify(event));
    assert.deepEqual(meter.read(KEY, 'fix'), []);
  });

  contractTest(`${name}: a meter log leaves the ledgers as they are, and no write, move or removal of a ledger touches it`, { skip }, (t) => {
    const store = opened(t);
    store.backlog.write(KEY, 'fix', text('fix'));
    store.active.write(KEY, 'live', text('live'));
    store.archive.write(KEY, '2030-06-01-old', text('old'));
    const ledgers = [store.backlog.read(KEY, 'fix'), store.active.read(KEY, 'live'), store.archive.read(KEY, '2030-06-01-old')];
    for (const slug of ['fix', 'live', 'old']) store.meter.append(KEY, slug, [PLANNED]);
    assert.deepEqual([store.backlog.read(KEY, 'fix'), store.active.read(KEY, 'live'), store.archive.read(KEY, '2030-06-01-old')], ledgers);

    store.backlog.write(KEY, 'fix', text('rewritten'));
    assert.ok(store.backlog.move(KEY, 'fix', 'github.com/me/lib'));
    assert.ok(store.active.remove(KEY, 'live', store.active.read(KEY, 'live')!.text));
    assert.ok(store.archive.move(KEY, '2030-06-01-old', 'github.com/me/lib'));
    for (const slug of ['fix', 'live', 'old']) assert.deepEqual(store.meter.read(KEY, slug), [PLANNED], slug);
  });

  contractTest(`${name}: remove takes out each event the events given hold, keeps one that tells more, and the log is gone once it holds none`, { skip }, (t) => {
    const { meter } = opened(t);
    const unanswered = asked(ASKED.at, { session: 's1' });
    meter.append(KEY, 'fix', [PLANNED, unanswered]);
    meter.append(KEY, 'fix', [ASKED]);
    meter.append(KEY, 'other', [PLANNED]);
    assert.equal(meter.remove(KEY, 'fix', [PLANNED, unanswered]), false, 'the answer appended later stays');
    assert.deepEqual(meter.read(KEY, 'fix'), [ASKED]);
    assert.equal(meter.remove(KEY, 'fix', [ASKED]), true);
    assert.deepEqual(meter.read(KEY, 'fix'), []);
    assert.deepEqual(meter.logs(), [{ repo: KEY, slug: 'other' }]);
    assert.equal(meter.remove(KEY, 'none', [PLANNED]), true, 'a log there is not is gone');
  });

  contractTest(`${name}: a session event told again at another time counts once, at the time first told; one of another session or revived copy is another event`, { skip }, (t) => {
    const { meter } = opened(t);
    const entered: MeterEvent = { kind: 'session', at: minute(5), session: 's1' };
    assert.deepEqual(meter.append(KEY, 'fix', [entered]), [entered]);
    assert.deepEqual(meter.append(KEY, 'fix', [{ ...entered, at: minute(1) }, { ...entered, at: minute(9) }]), []);
    const others: MeterEvent[] = [
      { kind: 'session', at: minute(6), session: 's2' },
      { kind: 'session', at: minute(7), session: 's1', revived: '2030-06-01-fix' },
    ];
    assert.deepEqual(meter.append(KEY, 'fix', others), others);
    assert.deepEqual(meter.read(KEY, 'fix'), [entered, ...others]);
  });

  if (unmatched.size > 0) throw new Error(`${name}: no meter contract test holds ${[...unmatched].join(', ')}`);
}

meterContract('file store', (h) => fileStore(ledgerPaths(h)));
meterContract('sqlite store', (h) => sqliteStore({ home: h }), { skip: noSqlite });
// The memory store takes the place of git storage, whose meter logs are the file store's in the clone; the git store
// tests below check what it commits, and these two that it removes events and that its ledger moves and removals, which
// put back and check what HEAD holds, leave a meter log alone.
meterContract('git store', openGitStore, { only: ['remove takes out each event', 'no write, move or removal of a ledger touches it'] });
meterContract('memory store', (h) => memoryStore({ home: h }));

test('meterEventIn takes a stage event only with its outcome', () => {
  assert.deepEqual(meterEventIn(PLANNED), PLANNED);
  assert.equal(meterEventIn({ kind: 'stage', at: NOW, stage: 'plan' }), undefined);
  assert.equal(meterEventIn({ kind: 'stage', at: NOW, stage: 'plan', outcome: '' }), undefined);
});

test('meterEventIn takes a session event only with its session, and with no fields of another kind', () => {
  const entered = { kind: 'session', at: NOW, session: 's1' } satisfies MeterEvent;
  assert.deepEqual(meterEventIn(entered), entered);
  assert.deepEqual(meterEventIn({ revived: '2030-06-01-fix', session: 's1', at: NOW, kind: 'session' }), { ...entered, revived: '2030-06-01-fix' });
  for (const refused of [{ kind: 'session', at: NOW }, { ...entered, answered: NOW }, { ...entered, stage: 'plan' }, { ...entered, session: '' }, { ...entered, at: 'now' }]) {
    assert.equal(meterEventIn(refused), undefined, JSON.stringify(refused));
  }
});

test('meterLogEvents reads two session events of one session as one, the first told, wherever it sorts', () => {
  const lines = [minute(5), minute(1)].map((at) => JSON.stringify({ kind: 'session', at, session: 's1' }));
  assert.deepEqual(meterLogEvents(lines), [{ kind: 'session', at: minute(5), session: 's1' }]);
});

const meterFolder = (h: string, repo = KEY): string => path.join(h, '.claude/ledger-meter', encodeURIComponent(repo));

test('file store: the meter log of a task is one JSON Lines file beside the ledger folders, named by repo key and slug alone', (t) => {
  const h = home(t);
  const store = fileStore(ledgerPaths(h));
  store.archive.write(KEY, '2030-06-01-fix', text('fix'));
  store.meter.append(KEY, 'fix', [PLANNED, ASKED]);
  assert.equal(readFileSync(path.join(meterFolder(h), 'fix.jsonl'), 'utf8'), `${JSON.stringify(PLANNED)}\n${JSON.stringify(ASKED)}\n`);
});

test('file store: a read leaves out a line that is no meter event, and an append after a line a write cut short starts a line of its own', (t) => {
  const h = home(t);
  const store = fileStore(ledgerPaths(h));
  store.meter.append(KEY, 'fix', [PLANNED]);
  appendFileSync(path.join(meterFolder(h), 'fix.jsonl'), ['not json', '{"kind":"lunch","at":"2030-06-15T12:00:00.000Z"}', '{"kind":"question","at":"noon"}', '{"kind":"question","at":"2030-06-15T'].join('\n'));
  assert.deepEqual(store.meter.read(KEY, 'fix'), [PLANNED]);
  assert.deepEqual(store.meter.append(KEY, 'fix', [ASKED]), [ASKED]);
  assert.deepEqual(store.meter.read(KEY, 'fix'), [ASKED, PLANNED]);
});

test('file store: a meter log or folder that cannot be read is an error, not an empty log, for a read, an append and a listing', { skip: runsAsRoot }, (t) => {
  const h = home(t);
  const store = fileStore(ledgerPaths(h));
  store.meter.append(KEY, 'fix', [PLANNED]);
  const log = path.join(meterFolder(h), 'fix.jsonl');
  chmodSync(log, 0o000);
  try {
    assert.throws(() => store.meter.read(KEY, 'fix'), /fix\.jsonl cannot be read, so its meter events are not known/);
    assert.throws(() => store.meter.append(KEY, 'fix', [ASKED]), /fix\.jsonl cannot be read/);
  } finally {
    chmodSync(log, 0o644);
  }
  chmodSync(meterFolder(h), 0o000);
  try {
    assert.throws(() => store.meter.logs(), /cannot be read, so the meter logs in it are not known/);
    assert.throws(() => store.meter.read(KEY, 'fix'), /cannot be read/);
  } finally {
    chmodSync(meterFolder(h), 0o755);
  }
  assert.deepEqual(store.meter.read(KEY, 'fix'), [PLANNED]);
});

test('file store: a meter log is never read or written through a symbolic link, at the log or at a folder above it', (t) => {
  const h = home(t);
  const store = fileStore(ledgerPaths(h));
  const outside = path.join(h, 'outside.txt');
  writeFileSync(outside, 'mine\n');
  mkdirSync(meterFolder(h), { recursive: true });
  symlinkSync(outside, path.join(meterFolder(h), 'fix.jsonl'));
  assert.throws(() => store.meter.append(KEY, 'fix', [PLANNED]), /fix\.jsonl is no plain file/);
  assert.throws(() => store.meter.read(KEY, 'fix'), /fix\.jsonl is no plain file/);

  const elsewhere = path.join(h, 'elsewhere');
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, meterFolder(h, 'github.com/me/lib'));
  assert.throws(() => store.meter.append('github.com/me/lib', 'fix', [PLANNED]), /is a symbolic link, so ledger reads and writes no meter log through it/);
  const linkedRoot = fileStore(ledgerPaths(path.join(h, 'other-home')));
  mkdirSync(path.join(h, 'other-home/.claude'), { recursive: true });
  symlinkSync(elsewhere, path.join(h, 'other-home/.claude/ledger-meter'));
  assert.throws(() => linkedRoot.meter.append(KEY, 'fix', [PLANNED]), /is a symbolic link/);
  assert.throws(() => linkedRoot.meter.logs(), /is a symbolic link/);

  assert.equal(readFileSync(outside, 'utf8'), 'mine\n');
  assert.deepEqual(readdirSync(elsewhere), []);
});

test('file store: a record that cannot be read and is written anew leaves its task each meter event, as meterOf reads them', (t) => {
  const h = home(t);
  const store = fileStore(ledgerPaths(h));
  store.active.write(KEY, 'fix', text('fix'));
  // Between the first write of the record and its rewrite, so the event comes before the birth of the record written anew.
  sleep(20);
  const planned: MeterEvent = { kind: 'stage', at: new Date().toISOString(), stage: 'plan', outcome: 'pass' };
  store.meter.append(KEY, 'fix', [planned]);
  sleep(20);
  writeFileSync(store.active.location(KEY, 'fix'), '<<<<<<< a conflict git left\n');
  store.active.write(KEY, 'fix', text('fix'));
  const task = activeTasks(store).find(({ slug }) => slug === 'fix');
  assert.ok(task);
  assert.deepEqual(meterOf(store, task), [planned]);
});

const MINIMAL_LEDGER = ['# Task ledger — fix', '', '## Goal', 'Fix the login.', '', '## Location', '- main: /repos/app', '', '## Next step', 'Write the test.', ''].join('\n');

// What the ledger of base commit ec13c17, from before meter logs, writes for MINIMAL_LEDGER: byte for byte what an older ledger reads.
const OLDER_RECORD = [
  '{',
  '  "version": 1,',
  '  "slug": "fix",',
  '  "main": "/repos/app",',
  '  "goal": "Fix the login.",',
  '  "plan": {',
  '    "steps": [],',
  '    "exampleRow": false',
  '  },',
  '  "decisions": [],',
  '  "constraints": [],',
  '  "questions": [],',
  '  "stepReports": [],',
  '  "report": [],',
  '  "children": [],',
  '  "notes": [],',
  '  "next": "Write the test."',
  '}',
  '',
].join('\n');

const sqliteRecord = (h: string): string => {
  const db = sqliteDatabase(h);
  try {
    return (db.prepare("SELECT record FROM records WHERE place = 'active' AND repo = ? AND name = 'fix'").get(KEY) as { record: string }).record;
  } finally {
    db.close();
  }
};

for (const { name, open, recordOf, skip = false } of [
  { name: 'file store', open: (h: string) => fileStore(ledgerPaths(h)), recordOf: (_: string, store: LedgerStore) => readFileSync(store.active.location(KEY, 'fix'), 'utf8') },
  { name: 'git store', open: openGitStore, recordOf: (_: string, store: LedgerStore) => readFileSync(store.active.location(KEY, 'fix'), 'utf8') },
  { name: 'sqlite store', open: (h: string) => sqliteStore({ home: h }), recordOf: (h: string) => sqliteRecord(h), skip: noSqlite },
]) {
  test(`${name}: a record a meter log was appended for is byte for byte what a ledger from before meter logs wrote, so an older ledger reads it`, { skip }, (t) => {
    const h = home(t);
    const store = open(h);
    t.after(() => store.close?.());
    store.active.write(KEY, 'fix', MINIMAL_LEDGER);
    store.meter.append(KEY, 'fix', [PLANNED, ASKED, OFFERED]);
    store.active.write(KEY, 'fix', MINIMAL_LEDGER);
    store.commit?.();
    assert.equal(recordOf(h, store), OLDER_RECORD);
  });
}

test('git store: the meter log is committed as meter/<repo folder>/<slug>.jsonl in the clone', (t) => {
  const h = home(t);
  const store = openGitStore(h);
  store.meter.append(KEY, 'fix', [PLANNED]);
  store.commit?.();
  store.close?.();
  const clone = path.join(h, '.claude/ledger-data');
  const shown = spawnSync('git', ['-C', clone, 'show', `HEAD:meter/${encodeURIComponent(KEY)}/fix.jsonl`], { encoding: 'utf8' });
  assert.equal(shown.stdout, `${JSON.stringify(PLANNED)}\n`, shown.stderr);
});

test('sqlite store: a database from before the meter gains its table when opened to write; opened read-only it reads none', { skip: noSqlite }, (t) => {
  const h = home(t);
  sqliteStore({ home: h }).close?.();
  const db = sqliteDatabase(h);
  db.exec('DROP TABLE meter_events');
  db.close();

  const readOnly = sqliteStore({ home: h }, { readOnly: true });
  assert.deepEqual([readOnly.meter.read(KEY, 'fix'), readOnly.meter.logs()], [[], []]);
  readOnly.close?.();
  const store = sqliteStore({ home: h });
  t.after(() => store.close?.());
  assert.deepEqual(store.meter.append(KEY, 'fix', [PLANNED]), [PLANNED]);
  assert.deepEqual(store.meter.read(KEY, 'fix'), [PLANNED]);
});

test('sqlite store: a row that is no meter event is left out, and keeps out no event that is one', { skip: noSqlite }, (t) => {
  const h = home(t);
  const store = sqliteStore({ home: h });
  t.after(() => store.close?.());
  store.meter.append(KEY, 'fix', [PLANNED]);
  const unanswered = asked(ASKED.at, { session: 's1' });
  const db = sqliteDatabase(h);
  const insert = db.prepare('INSERT INTO meter_events VALUES (?, ?, ?)');
  insert.run(KEY, 'fix', '{"kind":"lunch","at":"2030-06-15T12:00:00.000Z"}');
  insert.run(KEY, 'fix', JSON.stringify({ ...unanswered, at: '2030-06-15T12:05:00Z' }));
  insert.run(KEY, 'fix', JSON.stringify({ ...unanswered, answered: 'later' }));
  insert.run(KEY, 'fix', 'not json');
  db.close();
  assert.deepEqual(store.meter.read(KEY, 'fix'), [PLANNED]);
  assert.deepEqual(store.meter.append(KEY, 'fix', [unanswered]), [unanswered]);
  assert.deepEqual(store.meter.read(KEY, 'fix'), [unanswered, PLANNED]);
});

/** A home whose store setting is file storage, with a backlog task, an archive copy and three meter logs, one of a task there is none of. */
function fileHome(t: TestContext): { h: string; file: LedgerStore } {
  const h = home(t);
  writeFileSync(path.join(h, '.claude/ledger-settings.json'), JSON.stringify({ storage: 'file' }));
  const file = fileStore(ledgerPaths(h));
  file.backlog.write(KEY, 'idea', text('idea'));
  file.archive.write(KEY, '2030-06-01-old', text('old'));
  file.meter.append(KEY, 'idea', [PLANNED, ASKED]);
  file.meter.append(KEY, 'old', [OFFERED]);
  file.meter.append(KEY, 'gone', [PLANNED]);
  return { h, file };
}

const sqliteMeter = <T>(h: string, look: (store: LedgerStore) => T): T => {
  const store = sqliteStore({ home: h });
  try {
    return look(store);
  } finally {
    store.close?.();
  }
};

test('ledger store migrate copies every meter log both ways, says how many with how many events, and with --remove-source leaves none in the source', { skip: noSqlite }, (t) => {
  const { h } = fileHome(t);
  const dry: string[] = [];
  migrateStorage(ledgerPaths(h), 'sqlite', { removeSource: true, dryRun: true }, (line) => dry.push(line));
  assert.ok(dry.includes('would copy 3 meter logs with 4 events'), dry.join('\n'));
  assert.match(dry.at(-1) ?? '', /^Would copy .* and 3 meter logs; would remove .* and 3 meter logs\.$/);

  const lines: string[] = [];
  migrateStorage(ledgerPaths(h), 'sqlite', { removeSource: true, dryRun: false }, (line) => lines.push(line));
  assert.ok(lines.includes('copied 3 meter logs with 4 events'), lines.join('\n'));
  assert.match(lines.at(-1) ?? '', /^Copied .* and 3 meter logs; removed .* and 3 meter logs\.$/);
  assert.deepEqual(fileStore(ledgerPaths(h)).meter.logs(), []);
  const later = asked(minute(20));
  sqliteMeter(h, (sqlite) => {
    assert.deepEqual([sqlite.meter.read(KEY, 'idea'), sqlite.meter.read(KEY, 'old'), sqlite.meter.read(KEY, 'gone')], [[ASKED, PLANNED], [OFFERED], [PLANNED]]);
    sqlite.meter.append(KEY, 'idea', [later]);
  });

  migrateStorage(ledgerPaths(h), 'file', { removeSource: true, dryRun: false }, () => {});
  assert.deepEqual(fileStore(ledgerPaths(h)).meter.read(KEY, 'idea'), [ASKED, PLANNED, later]);
  sqliteMeter(h, (sqlite) => assert.deepEqual(sqlite.meter.logs(), []));
});

type Opener = (paths: LedgerPaths, storage: Storage, readOnly?: boolean) => LedgerStore;
const opened = (paths: LedgerPaths, storage: Storage, readOnly = false): LedgerStore => openStore(paths, storage, { backgroundSync: false, readOnly });

test('ledger store migrate that stops takes back each meter event it appended to the target, and leaves the source as it was', { skip: noSqlite }, (t) => {
  const { h } = fileHome(t);
  const differs: Opener = (paths, storage, readOnly) => {
    const store = opened(paths, storage, readOnly);
    return storage === 'sqlite' ? { ...store, meter: { ...store.meter, read: () => [] } } : store;
  };
  assert.throws(
    () => migrateStorage(ledgerPaths(h), 'sqlite', { removeSource: true, dryRun: false }, () => {}, differs),
    /Every copy it made in the SQLite storage was removed again\.[\s\S]*meter log of idea in github\.com\/me\/app/,
  );
  sqliteMeter(h, (sqlite) => assert.deepEqual(sqlite.meter.logs(), []));
  assert.equal(readStorage(h), 'file');
  assert.deepEqual(fileStore(ledgerPaths(h)).meter.read(KEY, 'idea'), [ASKED, PLANNED]);
  assert.equal(fileStore(ledgerPaths(h)).meter.logs().length, 3);
});

test('ledger store migrate that stops leaves the target each meter log it had as it was, one whose question the copy appended the answer of too', { skip: noSqlite }, (t) => {
  const { h } = fileHome(t);
  const unanswered = asked(ASKED.at, { session: ASKED.session });
  sqliteMeter(h, (sqlite) => sqlite.meter.append(KEY, 'idea', [unanswered]));
  const full: Opener = (paths, storage, readOnly) => {
    const store = opened(paths, storage, readOnly);
    const copy = (): void => {
      throw new Error('disk full');
    };
    return storage === 'sqlite' ? { ...store, labels: { ...store.labels, copy } } : store;
  };
  assert.throws(() => migrateStorage(ledgerPaths(h), 'sqlite', { removeSource: true, dryRun: false }, () => {}, full), /disk full[\s\S]*Every copy it made in the SQLite storage was removed again\./);
  sqliteMeter(h, (sqlite) => assert.deepEqual([sqlite.meter.logs(), sqlite.meter.read(KEY, 'idea')], [[{ repo: KEY, slug: 'idea' }], [unanswered]]));
  assert.deepEqual(fileStore(ledgerPaths(h)).meter.read(KEY, 'idea'), [ASKED, PLANNED]);
});

test('ledger store migrate copies an event appended to the source while it copied, and --remove-source keeps one appended after that', { skip: noSqlite }, (t) => {
  const { h } = fileHome(t);
  const late = asked(minute(30));
  const straggler = asked(minute(40));
  let straggled = false;
  const racing: Opener = (paths, storage, readOnly) => {
    const store = opened(paths, storage, readOnly);
    if (storage === 'sqlite') {
      // The last thing the copy does, after it read the source.
      const copy = (entries: Parameters<LedgerStore['labels']['copy']>[0]): void => {
        fileStore(paths).meter.append(KEY, 'idea', [late]);
        fileStore(paths).meter.append(KEY, 'new', [late]);
        store.labels.copy(entries);
      };
      return { ...store, labels: { ...store.labels, copy } };
    }
    const remove = (repo: string, slug: string, events: readonly MeterEvent[]): boolean => {
      if (!straggled) store.meter.append(KEY, 'idea', [straggler]);
      straggled = true;
      return store.meter.remove(repo, slug, events);
    };
    return { ...store, meter: { ...store.meter, remove } };
  };
  const lines: string[] = [];
  migrateStorage(ledgerPaths(h), 'sqlite', { removeSource: true, dryRun: false }, (line) => lines.push(line), racing);

  sqliteMeter(h, (sqlite) => assert.deepEqual([sqlite.meter.read(KEY, 'idea'), sqlite.meter.read(KEY, 'new')], [[ASKED, PLANNED, late], [late]]));
  assert.ok(lines.includes('copied 2 meter events appended to the file storage while it copied'), lines.join('\n'));
  assert.ok(lines.includes(`kept the meter log of idea in ${KEY} in the source: it holds what the SQLite storage does not`), lines.join('\n'));
  assert.deepEqual(fileStore(ledgerPaths(h)).meter.logs(), [{ repo: KEY, slug: 'idea' }]);
  assert.deepEqual(fileStore(ledgerPaths(h)).meter.read(KEY, 'idea'), [straggler]);
});

test('ledger store migrate --remove-source keeps a meter log in the source when the target lost one of its events after the check', { skip: noSqlite }, (t) => {
  const { h } = fileHome(t);
  const losing: Opener = (paths, storage, readOnly) => {
    const store = opened(paths, storage, readOnly);
    if (storage !== 'sqlite') return store;
    const commit = (expected?: Parameters<NonNullable<LedgerStore['commit']>>[0]): void => {
      store.commit?.(expected);
      store.meter.remove(KEY, 'idea', [ASKED]);
    };
    return { ...store, commit };
  };
  const lines: string[] = [];
  migrateStorage(ledgerPaths(h), 'sqlite', { removeSource: true, dryRun: false }, (line) => lines.push(line), losing);

  sqliteMeter(h, (sqlite) => assert.deepEqual(sqlite.meter.read(KEY, 'idea'), [PLANNED]));
  assert.ok(lines.includes(`kept the meter log of idea in ${KEY} in the source: it holds what the SQLite storage does not`), lines.join('\n'));
  const file = fileStore(ledgerPaths(h));
  assert.deepEqual(file.meter.read(KEY, 'idea'), [ASKED, PLANNED]);
  assert.deepEqual(file.meter.logs(), [{ repo: KEY, slug: 'idea' }]);
});

test('ledger store migrate --remove-source keeps a meter log in the source when the target log cannot be read after the commit', { skip: noSqlite }, (t) => {
  const { h } = fileHome(t);
  const unreadable: Opener = (paths, storage, readOnly) => {
    const store = opened(paths, storage, readOnly);
    if (storage !== 'sqlite') return store;
    let committed = false;
    const commit = (expected?: Parameters<NonNullable<LedgerStore['commit']>>[0]): void => {
      store.commit?.(expected);
      committed = true;
    };
    const read = (repo: string, slug: string): MeterEvent[] => {
      if (committed) throw new Error('disk I/O error');
      return store.meter.read(repo, slug);
    };
    return { ...store, commit, meter: { ...store.meter, read } };
  };
  const lines: string[] = [];
  migrateStorage(ledgerPaths(h), 'sqlite', { removeSource: true, dryRun: false }, (line) => lines.push(line), unreadable);

  assert.ok(lines.includes(`kept the meter log of idea in ${KEY} in the source: it holds what the SQLite storage does not`), lines.join('\n'));
  assert.deepEqual(fileStore(ledgerPaths(h)).meter.read(KEY, 'idea'), [ASKED, PLANNED]);
});

test('ledger store migrate stops with exit 6 and changes nothing when a meter log of the source is too large to read', { skip: noSqlite }, (t) => {
  const { h } = fileHome(t);
  const huge: Opener = (paths, storage, readOnly) => {
    const store = opened(paths, storage, readOnly);
    const read = (repo: string, slug: string): MeterEvent[] => {
      if (slug === 'old') throw new RangeError('Invalid string length');
      return store.meter.read(repo, slug);
    };
    return storage === 'file' ? { ...store, meter: { ...store.meter, read } } : store;
  };
  assert.throws(
    () => migrateStorage(ledgerPaths(h), 'sqlite', { removeSource: true, dryRun: false }, () => {}, huge),
    (error) => error instanceof Failure && error.exitCode === NEEDS_OPERATOR && /nothing changed.*meter log of old in github\.com\/me\/app.*Invalid string length/s.test(error.message),
  );
  assert.equal(readStorage(h), 'file');
  sqliteMeter(h, (sqlite) => assert.deepEqual([sqlite.meter.logs(), sqlite.backlog.repos()], [[], []]));
  assert.equal(fileStore(ledgerPaths(h)).meter.logs().length, 3);
  assert.deepEqual(fileStore(ledgerPaths(h)).backlog.list(KEY).map(({ name }) => name), ['idea']);
});

test('ledger store migrate that copied everything but cannot switch the setting says the copy is complete and how to finish, and removes nothing', { skip: noSqlite }, (t) => {
  const { h } = fileHome(t);
  const settings = path.join(h, '.claude/ledger-settings.json');
  const broken = '{"storage": "file",';
  const breaking: Opener = (paths, storage, readOnly) => {
    const store = opened(paths, storage, readOnly);
    // A hand edit that leaves the settings file broken, made once the copy is checked.
    const commit = (expected?: Parameters<NonNullable<LedgerStore['commit']>>[0]): void => {
      store.commit?.(expected);
      writeFileSync(settings, broken);
    };
    return storage === 'sqlite' ? { ...store, commit } : store;
  };
  assert.throws(
    () => migrateStorage(ledgerPaths(h), 'sqlite', { removeSource: true, dryRun: false }, () => {}, breaking),
    (error) =>
      error instanceof Failure &&
      error.exitCode === NEEDS_OPERATOR &&
      /copy in the SQLite storage is complete/.test(error.message) &&
      /still names "file"/.test(error.message) &&
      /nothing was removed from the file storage/.test(error.message) &&
      /set "storage" to "sqlite"/.test(error.message),
  );
  assert.equal(readFileSync(settings, 'utf8'), broken);
  sqliteMeter(h, (sqlite) => assert.deepEqual(sqlite.meter.read(KEY, 'idea'), [ASKED, PLANNED]));
  assert.equal(fileStore(ledgerPaths(h)).meter.logs().length, 3);
  assert.deepEqual(fileStore(ledgerPaths(h)).backlog.list(KEY).map(({ name }) => name), ['idea']);
});

test('ledger store migrate stops, switches nothing and copies no meter event, when a meter log of the source cannot be read', { skip: noSqlite || runsAsRoot }, (t) => {
  const { h } = fileHome(t);
  const log = path.join(meterFolder(h), 'idea.jsonl');
  chmodSync(log, 0o000);
  try {
    assert.throws(() => migrateStorage(ledgerPaths(h), 'sqlite', { removeSource: true, dryRun: false }, () => {}), /idea\.jsonl cannot be read, so its meter events are not known/);
  } finally {
    chmodSync(log, 0o644);
  }
  assert.equal(readStorage(h), 'file');
  if (existsSync(sqliteFile(h))) sqliteMeter(h, (sqlite) => assert.deepEqual(sqlite.meter.logs(), []));
  assert.deepEqual(fileStore(ledgerPaths(h)).meter.read(KEY, 'idea'), [ASKED, PLANNED]);
});

test('ledger store migrate --fleet-only copies, reads and removes no meter log', { skip: noSqlite }, (t) => {
  const { h, file } = fileHome(t);
  file.fleet.write({ auto: true }, new Date());
  switchRootOn(h, new Date(), 30);
  const touched: string[] = [];
  const watched: Opener = (paths, storage, readOnly) => {
    const store = opened(paths, storage, readOnly);
    const meter = new Proxy(store.meter, {
      get: (target, method: keyof LedgerStore['meter']) => (...args: unknown[]) => {
        touched.push(`${storage} ${method}`);
        return (target[method] as (...a: unknown[]) => unknown)(...args);
      },
    });
    return { ...store, meter };
  };
  migrateStorage(ledgerPaths(h), 'sqlite', { removeSource: true, dryRun: false, fleetOnly: true }, () => {}, watched);
  assert.deepEqual(touched, []);
  sqliteMeter(h, (sqlite) => assert.deepEqual([sqlite.fleet.read()?.dispatch, sqlite.meter.logs()], [{ auto: true }, []]));
  assert.equal(fileStore(ledgerPaths(h)).meter.logs().length, 3);
});

test('ledger store migrate --dry-run stops with exit 6, and says why, when a meter log of the source cannot be read', { skip: noSqlite || runsAsRoot }, (t) => {
  const { h } = fileHome(t);
  const log = path.join(meterFolder(h), 'idea.jsonl');
  chmodSync(log, 0o000);
  try {
    assert.throws(
      () => migrateStorage(ledgerPaths(h), 'sqlite', { removeSource: true, dryRun: true }, () => {}),
      (error: unknown) => error instanceof Failure && error.exitCode === NEEDS_OPERATOR && /not every meter log of the file storage can be read\./.test(error.message),
    );
  } finally {
    chmodSync(log, 0o644);
  }
});

/** The repo ~/repos/app with the active task fix-login; `realGit` as in repoFixtures. */
function setup(t: TestContext, { realGit = false } = {}) {
  const h = home(t);
  copyFileSync(path.join(REPO, 'ledger.template.md'), path.join(h, '.claude/ledger.template.md'));
  const repos = repoFixtures(t, h, { realGit });
  const app = repos.addRepo(path.join(h, 'repos/app'));
  if (realGit) writeFileSync(path.join(app, '.git/info/exclude'), '.claude/\n');
  repos.addTask(app, { slug: 'fix-login' });
  const clock = fakeClock(NOW);
  const store = (): LedgerStore => fileStore(ledgerPaths(h));
  const key = repoKeyOf(app);
  const meterWith = (env: NodeJS.ProcessEnv, cwd: string, ...args: string[]): Promise<Ran> => runInProcessWith(h, cwd, { clock, env }, 'task', 'meter', ...args);
  const meter = (cwd: string, ...args: string[]): Promise<Ran> => meterWith({}, cwd, ...args);
  return { h, app, key, clock, store, meter, meterWith, worktree: worktreeOf(app, 'fix-login'), metered: (slug = 'fix-login') => store().meter.read(key, slug) };
}

function silent(ran: Ran): void {
  assert.deepEqual(ran, { status: 0, stdout: '', stderr: '' });
}

test('ledger task meter question adds a question at the time it was asked, with the time it was answered and its session, to the task --task names', async (t) => {
  const { app, meter, meterWith, metered } = setup(t);
  ok(await meter(app, 'question', '--task', 'fix-login', '--asked', '2030-06-15T11:00:00Z', '--answered', '2030-06-15T13:02:30.5+02:00', '--session', 's1'));
  const added = JSON.parse(ok(await meterWith({ CLAUDE_CODE_SESSION_ID: 's2' }, app, 'question', '--task', 'fix-login', '--asked', '2030-06-15T10:00:00.000Z', '--json'))) as unknown;
  const event = { kind: 'question', at: '2030-06-15T10:00:00.000Z', session: 's2' };
  assert.deepEqual(added, { ok: true, slug: 'fix-login', added: true, event });
  assert.deepEqual(metered(), [event, { kind: 'question', at: '2030-06-15T11:00:00.000Z', answered: '2030-06-15T11:02:30.500Z', session: 's1' }]);
});

test('ledger task meter clear-point adds a clear point the operator was offered to the task of the worktree, once, and its answer when it comes', async (t) => {
  const { worktree, meter, metered } = setup(t);
  const offer = (...args: string[]): Promise<Ran> => meter(worktree, 'clear-point', '--asked', NOW, '--session', 's1', ...args);
  assert.equal(ok(await offer()), 'Added the clear point to the meter of fix-login.\n');
  assert.equal(ok(await offer()), 'The meter of fix-login has the clear point already.\n');
  assert.equal(ok(await offer('--answered', minute(2))), 'Added the clear point to the meter of fix-login.\n');
  assert.deepEqual(metered(), [{ kind: 'clear-point', at: NOW, answered: minute(2), session: 's1' }]);
});

test('ledger task meter says on stderr why it added nothing, and exits 0 as a hook runs it: a time that is no ISO time with a zone, an answer before its question, no session id, and a meter it cannot write', async (t) => {
  const { h, worktree, meter, metered } = setup(t);
  const addedNothing = (ran: Ran, reason: string): void => {
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stdout, '');
    assert.ok(ran.stderr.startsWith(`ledger task meter added nothing: ${reason}`), ran.stderr);
  };
  addedNothing(await meter(worktree, 'question', '--asked', 'yesterday'), '--asked takes a time such as 2026-11-20T12:00:00Z, not "yesterday".');
  addedNothing(await meter(worktree, 'question', '--asked', '2030-06-15T11:00:00'), '--asked takes a time such as 2026-11-20T12:00:00Z, not "2030-06-15T11:00:00".');
  addedNothing(await meter(worktree, 'question', '--asked', '2030-02-30T11:00:00Z'), '--asked takes a time');
  addedNothing(await meter(worktree, 'clear-point', '--asked', '2030-06-15T11:00:00Z', '--answered', 'soon'), '--answered takes a time such as');
  addedNothing(await meter(worktree, 'question', '--asked', '2030-06-15T11:00:00Z', '--answered', '2030-06-15T10:59:59Z'), '--answered 2030-06-15T10:59:59Z comes before --asked 2030-06-15T11:00:00Z.');
  addedNothing(await meter(worktree, 'question', '--asked', NOW, '--session', 'two words'), '"two words" is no session id: a session id is one word, with no spaces.');
  const ran = await meter(worktree, 'question', '--asked', 'yesterday', '--json');
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), { ok: false, error: '--asked takes a time such as 2026-11-20T12:00:00Z, not "yesterday".' });

  const folder = path.join(h, '.claude/ledger-meter');
  writeFileSync(folder, 'a file where the meter folder would be\n');
  addedNothing(await meter(worktree, 'question', '--asked', NOW), '');
  rmSync(folder);
  assert.deepEqual(metered(), []);
});

test('ledger task meter exits 1 for a command line it cannot take, which is no state a hook meets: no --asked, or an option with no value', async (t) => {
  const { worktree, meter } = setup(t);
  for (const args of [['question'], ['session', '--at']]) assert.equal((await meter(worktree, ...args)).status, 1, args.join(' '));
});

test('ledger task meter session adds the session to the task of the worktree once, at the time first told', async (t) => {
  const { worktree, meter, metered } = setup(t);
  const tag = (at: string): Promise<Ran> => meter(worktree, 'session', '--at', at, '--session', 's1');
  assert.equal(ok(await tag('2030-06-15T14:00:00+02:00')), 'Added the session to the meter of fix-login.\n');
  assert.equal(ok(await tag(minute(3))), 'The meter of fix-login has the session already.\n');
  assert.deepEqual(metered(), [{ kind: 'session', at: NOW, session: 's1' }]);
});

test('ledger task meter session adds the session CLAUDE_CODE_SESSION_ID names, at the time now, to the task --task names', async (t) => {
  const { app, meterWith, metered } = setup(t);
  const added = JSON.parse(ok(await meterWith({ CLAUDE_CODE_SESSION_ID: 's2' }, app, 'session', '--task', 'fix-login', '--json'))) as unknown;
  const event = { kind: 'session', at: NOW, session: 's2' };
  assert.deepEqual(added, { ok: true, slug: 'fix-login', added: true, event });
  assert.deepEqual(metered(), [event]);
});

test('ledger task meter session says on stderr why it added nothing, and exits 0: no session id, and a time that is no ISO time with a zone', async (t) => {
  const { worktree, meterWith, metered } = setup(t);
  const noSession = { CLAUDE_CODE_SESSION_ID: '' };
  const addedNothing = (ran: Ran, reason: string): void => {
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stdout, '');
    assert.ok(ran.stderr.startsWith(`ledger task meter added nothing: ${reason}`), ran.stderr);
  };
  addedNothing(await meterWith(noSession, worktree, 'session'), 'No session id: pass --session <id>, or run this in a Claude Code session, which sets CLAUDE_CODE_SESSION_ID.');
  addedNothing(await meterWith(noSession, worktree, 'session', '--at', 'yesterday', '--session', 's1'), '--at takes a time such as 2026-11-20T12:00:00Z, not "yesterday".');
  const ran = await meterWith(noSession, worktree, 'session', '--json');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match((JSON.parse(ran.stdout) as { error: string }).error, /^No session id/);
  assert.deepEqual(metered(), []);
});

test('ledger task meter prints nothing and exits 0 where no --task is given and no task resolves: a main checkout, and a folder outside any repo', async (t) => {
  const { h, app, meter, metered } = setup(t);
  silent(await meter(app, 'question', '--asked', NOW));
  silent(await meter(h, 'clear-point', '--asked', NOW));
  const ran = await meter(app, 'question', '--asked', NOW, '--json');
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), { ok: false, error: 'No task in this folder.', task: null });
  assert.deepEqual(metered(), []);
});

test('ledger task meter session --json outside a task folder says there is no task, with task null, and exits 0', async (t) => {
  const { app, meter, metered } = setup(t);
  const ran = await meter(app, 'session', '--at', NOW, '--session', 's1', '--json');
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), { ok: false, error: 'No task in this folder.', task: null });
  assert.deepEqual(metered(), []);
});

test('ledger task meter says on stderr why it added nothing, and exits 0, for a --task that names no task', async (t) => {
  const { app, meter, metered } = setup(t);
  const ran = await meter(app, 'question', '--asked', NOW, '--task', 'nothing');
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /^ledger task meter added nothing: .*nothing/);
  const json = await meter(app, 'question', '--asked', NOW, '--task', 'nothing', '--json');
  assert.equal(json.status, 0, json.stderr);
  const { ok: added, error } = JSON.parse(json.stdout) as { ok: boolean; error: string };
  assert.equal(added, false);
  assert.equal(`ledger task meter added nothing: ${error}\n`, ran.stderr);
  assert.deepEqual(metered(), []);
});

test('ledger task meter is hidden from the help of ledger task', async (t) => {
  const { h, app } = setup(t);
  assert.doesNotMatch(ok(await runInProcess(h, app, 'task', '--help')), /\bmeter\b/);
});

const archiveCopy = (store: LedgerStore, key: string, slug: string): Task => {
  const [copy] = archivedTasks(store, key).filter((task) => task.slug === slug);
  assert.ok(copy, `no archive copy of ${slug}`);
  return copy;
};

test('meterOf reads the events of a task under each key of its repo: its key now, and an old key that is an alias of it', (t) => {
  const h = home(t);
  const store = fileStore(ledgerPaths(h));
  const old = 'github.com/me/old-app';
  store.backlog.write(old, 'idea', text('idea'));
  store.aliases.add(old, KEY);
  store.meter.append(old, 'idea', [OFFERED, PLANNED]);
  store.meter.append(KEY, 'idea', [ASKED, PLANNED]);
  const task = backlogTasks(store).find(({ slug }) => slug === 'idea');
  assert.ok(task);
  assert.deepEqual(meterOf(store, task), [ASKED, OFFERED, PLANNED]);
});

test('meterOf keeps the tasks of one slug apart: a task that took up a retired slug again reads its own events, and the archive copy those from before', async (t) => {
  const { h, app, key, clock, meter } = setup(t, { realGit: true });
  backlogTask(h, app, { slug: 'idea' });
  ok(await meter(app, 'question', '--task', 'idea', '--asked', minute(1)));
  ok(await runInProcessWith(h, app, { clock }, 'task', 'retire', 'idea'));
  ok(await runInProcessWith(h, app, { clock }, 'task', 'new', 'idea', '--goal', 'Again.', '--revive'));
  ok(await meter(app, 'question', '--task', 'idea', '--asked', minute(2)));

  const store = fileStore(ledgerPaths(h));
  const copy = archiveCopy(store, key, 'idea');
  const revived = backlogTasks(store).find(({ slug }) => slug === 'idea');
  assert.ok(revived);
  assert.deepEqual(meterOf(store, revived), [asked(minute(2), { revived: copy.name })]);
  assert.deepEqual(meterOf(store, copy), [asked(minute(1))]);
});

test('ledger notes remove note refuses the note that says which archive copy a task revived, as meterOf reads the task by it', async (t) => {
  const { h, app, key, clock, meter } = setup(t, { realGit: true });
  backlogTask(h, app, { slug: 'idea' });
  ok(await meter(app, 'question', '--task', 'idea', '--asked', minute(1)));
  ok(await runInProcessWith(h, app, { clock }, 'task', 'retire', 'idea'));
  ok(await runInProcessWith(h, app, { clock }, 'task', 'new', 'idea', '--goal', 'Again.', '--revive'));
  ok(await meter(app, 'question', '--task', 'idea', '--asked', minute(2)));

  const revivedTask = (): Task => {
    const task = backlogTasks(fileStore(ledgerPaths(h))).find(({ slug }) => slug === 'idea');
    assert.ok(task);
    return task;
  };
  const copy = archiveCopy(fileStore(ledgerPaths(h)), key, 'idea');
  const notes = parseRecord(serializeLedger(revivedTask().ledger)).notes;
  const n = notes.findIndex((note) => note.endsWith(` revived ${copy.name}`)) + 1;
  assert.ok(n > 0, notes.join('\n'));
  const before = meterOf(fileStore(ledgerPaths(h)), revivedTask());
  assert.deepEqual(before, [asked(minute(2), { revived: copy.name })]);

  const ran = await runInProcessWith(h, app, { clock }, 'notes', 'remove', 'note', String(n), '--task', 'idea');
  assert.notEqual(ran.status, 0, ran.stdout);
  assert.match(ran.stderr, new RegExp(`Note ${n} of idea says it revived ${copy.name}`));
  assert.deepEqual(meterOf(fileStore(ledgerPaths(h)), revivedTask()), before);
});

test('ledger go keeps the meter of a backlog task, an event appended while it starts too', async (t) => {
  const { h, app, key, clock, metered } = setup(t);
  backlogTask(h, app, { slug: 'idea' });
  const inner = fileStore(ledgerPaths(h));
  inner.meter.append(key, 'idea', [PLANNED]);
  const racing: LedgerStore = {
    ...inner,
    backlog: {
      ...inner.backlog,
      remove: (repo, slug, expected) => {
        inner.meter.append(key, 'idea', [ASKED]);
        return inner.backlog.remove(repo, slug, expected);
      },
    },
  };
  ok(await runInProcessWith(h, app, { clock, store: racing }, 'go', 'idea'));
  assert.ok(inner.active.has(key, 'idea'));
  assert.deepEqual(metered('idea'), [ASKED, PLANNED]);
});

test('ledger task retire leaves an active and a backlog task each meter event, as meterOf reads them from the archive copy', async (t) => {
  const { h, app, key, worktree, clock, store } = setup(t, { realGit: true });
  backlogTask(h, app, { slug: 'idea' });
  store().meter.append(key, 'fix-login', [PLANNED]);
  store().meter.append(key, 'idea', [ASKED]);
  ok(await runInProcessWith(h, worktree, { clock }, 'task', 'retire'));
  ok(await runInProcessWith(h, app, { clock }, 'task', 'retire', 'idea'));
  assert.deepEqual([meterOf(store(), archiveCopy(store(), key, 'fix-login')), meterOf(store(), archiveCopy(store(), key, 'idea'))], [[PLANNED], [ASKED]]);
});

test('ledger task retire run again, after it stopped past the archive copy, leaves the task each event appended before and between the runs', { skip: runsAsRoot }, async (t) => {
  const { h, app, key, clock, meter } = setup(t, { realGit: true });
  const file = backlogTask(h, app, { slug: 'idea' });
  ok(await meter(app, 'question', '--task', 'idea', '--asked', minute(1)));
  chmodSync(path.dirname(file), 0o555);
  let first: Ran;
  try {
    first = await runInProcessWith(h, app, { clock }, 'task', 'retire', 'idea');
  } finally {
    chmodSync(path.dirname(file), 0o755);
  }
  assert.equal(first.status, 1, first.stdout);
  const store = fileStore(ledgerPaths(h));
  assert.ok(store.archive.has(key, `${clock.today()}-idea`), 'the first run wrote no archive copy');
  assert.ok(store.backlog.has(key, 'idea'), 'the first run removed the backlog ledger');
  assert.match(ok(await meter(app, 'question', '--task', 'idea', '--asked', minute(2))), /^Added the question to the meter of idea\./);
  assert.match(ok(await runInProcessWith(h, app, { clock }, 'task', 'retire', 'idea')), /already archived/);
  assert.deepEqual(meterOf(store, archiveCopy(store, key, 'idea')), [asked(minute(1)), asked(minute(2))]);
});

test('a stage call warns, and still records the stage and exits 0, when its event cannot be appended to the meter', async (t) => {
  const { h, worktree, store, key } = setup(t);
  writeFileSync(path.join(h, '.claude/ledger-meter'), 'a file where the meter folder would be\n');
  const ran = await runInProcess(h, worktree, 'notes', 'stage', 'plan', 'pass');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /^warning: The stage was recorded, but not added to the meter of fix-login: /m);
  assert.match(store().active.read(key, 'fix-login')?.text ?? '', /stage plan pass/i);
});

/** Git storage with the active task wt in a worktree of ~/repos/app; nothing uncommitted in the clone. */
function gitTask(t: TestContext) {
  const h = home(t);
  const clone = path.join(h, '.claude/ledger-data');
  const store = openGitStore(h);
  store.close?.();
  writeFileSync(path.join(h, '.claude/ledger-settings.json'), JSON.stringify({ storage: 'git' }));
  const app = repoFixtures(t, h, { realGit: true }).addRepo(path.join(h, 'repos/app'));
  writeFileSync(path.join(app, '.git/info/exclude'), '.claude/\n');
  const worktree = worktreeOf(app, 'wt');
  git(h, app, 'worktree', 'add', '--quiet', '-b', 'me/wt', worktree, 'main');
  const key = repoKeyOf(app);
  const seeding = gitStore(ledgerPaths(h), { backgroundSync: false });
  assert.ok(seeding.active.create(key, 'wt', ledgerText({ slug: 'wt', main: app, worktree, branch: 'me/wt', base: 'origin/main' })));
  seeding.close?.();
  assert.equal(git(h, clone, 'status', '--porcelain'), '');
  const record = `active/${encodeURIComponent(key)}/wt.json`;
  return { h, clone, key, worktree, record, env: { LEDGER_TEST_NO_BACKGROUND_SYNC: '1' }, clock: fakeClock(NOW) };
}

test('git store: when a stage call appends its stage event, HEAD already holds the stage it records', async (t) => {
  const { h, clone, key, worktree, record, env, clock } = gitTask(t);
  const inner = gitStore(ledgerPaths(h), { backgroundSync: false });
  const headAtAppend: string[] = [];
  const append: LedgerStore['meter']['append'] = (repo, slug, events) => {
    headAtAppend.push(git(h, clone, 'show', `HEAD:${record}`));
    return inner.meter.append(repo, slug, events);
  };
  ok(await runInProcessWith(h, worktree, { clock, env, store: { ...inner, meter: { ...inner.meter, append } } }, 'notes', 'stage', 'plan', 'pass'));
  inner.close?.();
  assert.equal(headAtAppend.length, 1);
  assert.match(headAtAppend[0], /"stage": "red"/, 'HEAD did not hold the stage when its event was appended');
  assert.equal(git(h, clone, 'status', '--porcelain'), '');
  assert.match(git(h, clone, 'show', `HEAD:meter/${encodeURIComponent(key)}/wt.jsonl`), /"kind":"stage","at":"2030-06-15T12:00:00.000Z","stage":"plan","outcome":"pass"/);
});

test('git store: a stage call whose commit fails adds no stage event, warns, and leaves the stage written for the next commit', async (t) => {
  const { h, clone, worktree, env, clock } = gitTask(t);
  // A git running now holds the index, so the commit fails.
  const lock = path.join(clone, '.git/index.lock');
  writeFileSync(lock, '');
  let ran: Ran;
  try {
    ran = await runInProcessWith(h, worktree, { clock, env }, 'notes', 'stage', 'plan', 'pass');
  } finally {
    rmSync(lock);
  }
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /^warning: The stage was recorded, but not added to the meter of wt: /m);
  assert.equal(existsSync(path.join(clone, 'meter')), false, 'a stage event was kept for a stage git storage did not commit');
  assert.match(git(h, clone, 'status', '--porcelain'), /^ ?M active\//m);
});

test('git store: a question and a clear point make no commit of their own, and the next write that commits takes them with it', async (t) => {
  const { h, clone, key, worktree, env, clock } = gitTask(t);
  const head = git(h, clone, 'rev-parse', 'HEAD');
  const log = `meter/${encodeURIComponent(key)}/wt.jsonl`;
  const meter = (kind: string, at: string): Promise<Ran> => runInProcessWith(h, worktree, { clock, env }, 'task', 'meter', kind, '--asked', at, '--answered', minute(1), '--session', 's1');
  ok(await meter('question', NOW));
  ok(await meter('clear-point', minute(1)));

  assert.equal(git(h, clone, 'rev-parse', 'HEAD'), head);
  assert.equal(git(h, clone, 'status', '--porcelain', '--untracked-files=all'), `?? ${log}`);

  ok(await runInProcessWith(h, worktree, { clock, env }, 'notes', 'note', 'A note.'));

  assert.equal(git(h, clone, 'rev-list', '--count', `${head}..HEAD`), '1');
  assert.equal(git(h, clone, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.deepEqual(meterLogEvents(git(h, clone, 'show', `HEAD:${log}`).split('\n')), [
    { kind: 'question', at: NOW, answered: minute(1), session: 's1' },
    { kind: 'clear-point', at: minute(1), answered: minute(1), session: 's1' },
  ]);
});

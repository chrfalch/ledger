import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { FORMAT } from '../tools/ledger/clone.js';
import { fillLedger, setGoal } from '../tools/ledger/edit.js';
import { Failure } from '../tools/ledger/failure.js';
import { parseLedger } from '../tools/ledger/format.js';
import { openStore } from '../tools/ledger/open-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { parseRecord } from '../tools/ledger/record.js';
import type { Storage } from '../tools/ledger/settings.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { REPO, snapshot } from './helpers.js';
import { archivedTask, backlogTask, git, home, ledgerText, noSqlite, ok, repoFixtures, repoKeyOf, runInProcessWith, type Ran } from './ledger-core-fixtures.js';

const STORAGES = ['file', 'sqlite', 'git'] as const;

type Setup = { h: string; app: string; storage: Storage; addRepo: (main: string) => string; run: (cwd: string, ...args: string[]) => Promise<Ran> };

/** The repo ~/repos/app in a HOME that keeps its ledgers in `storage`; real git for git storage, whose clone the fake git does not run. */
function setup(t: TestContext, storage: Storage = 'file'): Setup {
  const h = home(t);
  copyFileSync(path.join(REPO, 'ledger.template.md'), path.join(h, '.claude/ledger.template.md'));
  if (storage !== 'file') writeFileSync(path.join(h, '.claude/ledger-settings.json'), JSON.stringify({ storage }));
  if (storage === 'git') {
    const clone = path.join(h, '.claude/ledger-data');
    git(h, h, 'init', '--quiet', clone);
    writeFileSync(path.join(clone, '.ledger-data'), `${JSON.stringify({ format: FORMAT })}\n`);
  }
  const realGit = storage === 'git';
  const { addRepo } = repoFixtures(t, h, { realGit });
  const app = addRepo(path.join(h, 'repos/app'));
  if (realGit) writeFileSync(path.join(app, '.git/info/exclude'), '.claude/\n');
  const run = (cwd: string, ...args: string[]): Promise<Ran> => runInProcessWith(h, cwd, { env: { LEDGER_TEST_NO_BACKGROUND_SYNC: '1' } }, ...args);
  return { h, app, storage, addRepo, run };
}

/** Runs `use` on the store of `s`, closed after. */
function withStore<T>({ h, storage }: Setup, use: (store: LedgerStore) => T): T {
  const store = openStore(ledgerPaths(h), storage, { backgroundSync: false });
  try {
    return use(store);
  } finally {
    store.close?.();
  }
}

/** The text of the live ledger `slug` of the repo at `main`, as the store gives it: the active one, else the backlog one. */
const ledgerOf = (s: Setup, slug: string, main = s.app): string =>
  withStore(s, (store) => (store.active.read(repoKeyOf(main), slug) ?? store.backlog.read(repoKeyOf(main), slug))?.text) ?? assert.fail(`no live ledger ${slug}`);

/** Where the store keeps the backlog ledger `slug` of this repo. */
const backlogLocation = (s: Setup, slug: string): string => withStore(s, (store) => store.backlog.location(repoKeyOf(s.app), slug));

const hasBacklog = (s: Setup, slug: string): boolean => withStore(s, (store) => store.backlog.read(repoKeyOf(s.app), slug) !== undefined);

/** Writes `text` as the backlog ledger `slug` of this repo. */
const putBacklog = (s: Setup, slug: string, text: string): void => withStore(s, (store) => store.backlog.write(repoKeyOf(s.app), slug, text));

/** A backlog task as `ledger task new` writes it: a code task with a goal. */
async function newTask(s: Setup, slug: string, main = s.app): Promise<void> {
  ok(await s.run(main, 'task', 'new', slug, '--goal', `Goal of ${slug}.`));
}

const kindLines = (text: string): string[] => text.split('\n').filter((line) => line.startsWith('- kind:'));

/** `text` with `line` added under ## Location, as a record keeps a stage. */
const withLocationLine = (text: string, line: string): string => text.replace(/^## Location\n/m, `## Location\n${line}\n`);

function refused(ran: Ran, pattern: RegExp, status = 1): void {
  assert.equal(ran.status, status, `the command should exit ${status}; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.match(ran.stderr, pattern);
}

type Json = Record<string, unknown>;
const parsed = (ran: Ran): Json => JSON.parse(ran.stdout) as Json;

/** Goals a ledger would not read back: a heading, or a line that reads as the template's placeholder. */
const UNREADABLE_GOALS = ['## Summary', '# Fix login', '#hashtag first', '<one paragraph — what done looks like>', '  <todo>  '];

/** Goals that open a code fence, which the first bare fence of that kind after them closes. */
const FENCE_GOALS = ['~~~markdown', '```ts', '~~~', '```'];

/** A ## Notes section with a bare fenced block of each kind, for a fence goal to close at. */
const FENCED_NOTES = ['## Notes', '~~~', 'a tilde block', '~~~', '', '```', 'a backtick block', '```', ''].join('\n');

test('ledger task edit --help names the slug, --goal, --kind and --json', async (t) => {
  const s = setup(t);
  const stdout = ok(await s.run(s.app, 'task', 'edit', '--help'));
  assert.match(stdout, /^Usage: ledger task edit \[options\] <slug>/m);
  for (const pattern of [/--goal <text>/, /--kind <kind>/, /--json/, /code, docs, investigation/]) assert.match(stdout, pattern);
});

test('ledger task new refuses a goal that starts with # or is a placeholder, and writes no task', async (t) => {
  const s = setup(t);
  for (const goal of UNREADABLE_GOALS) {
    const before = snapshot(s.h);
    refused(await s.run(s.app, 'task', 'new', 'kid', '--goal', goal), /goal/);
    assert.equal(hasBacklog(s, 'kid'), false, `a task was written for ${JSON.stringify(goal)}`);
    assert.deepEqual(snapshot(s.h), before, goal);
  }
});

test('ledger task new refuses a goal that opens a code fence, and writes no task', async (t) => {
  const s = setup(t);
  for (const goal of FENCE_GOALS) {
    const before = snapshot(s.h);
    refused(await s.run(s.app, 'task', 'new', 'kid', '--goal', goal), /goal/);
    assert.equal(hasBacklog(s, 'kid'), false, `a task was written for ${goal}`);
    assert.deepEqual(snapshot(s.h), before, goal);
  }
});

test('setGoal and fillLedger refuse a goal that makes the sections after it read as part of it, without the goal rules of the commands', () => {
  const ledger = `${ledgerText({ slug: 'kid', main: '/repos/app', branch: 'kid' })}\n${FENCED_NOTES}`;
  const template = `${readFileSync(path.join(REPO, 'ledger.template.md'), 'utf8')}\n${FENCED_NOTES}`;
  for (const goal of FENCE_GOALS) {
    assert.throws(() => setGoal(ledger, goal), Failure, goal);
    assert.throws(() => fillLedger(template, { slug: 'kid', goal }), Failure, goal);
  }
  assert.equal(parseLedger(setGoal(ledger, 'A goal.') ?? '').goal, 'A goal.');
  assert.equal(parseLedger(fillLedger(template, { slug: 'kid', goal: 'A goal.' })).goal, 'A goal.');
});

test('file store: ledger task edit of a backlog ledger kept as Markdown from before records prints, in --json, the record that took its place', async (t) => {
  const s = setup(t);
  const markdown = backlogTask(s.h, s.app, { slug: 'kid' });
  const record = markdown.replace(/\.md$/, '.json');

  const object = parsed(await s.run(s.app, 'task', 'edit', 'kid', '--goal', 'A new goal.', '--json'));

  assert.equal(object.main, s.app);
  assert.equal(object.ledger, record);
  assert.deepEqual([existsSync(markdown), existsSync(record)], [false, true]);
});

test('ledger task edit of a slug that two live ledgers of one repo share exits 6 for a person to pick, and changes nothing', async (t) => {
  const s = setup(t);
  const first = backlogTask(s.h, s.app, { slug: 'twin' });
  writeFileSync(path.join(path.dirname(first), 'twin-copy.md'), ledgerText({ slug: 'twin', main: s.app, branch: 'twin' }));
  const before = snapshot(s.h);

  refused(await s.run(s.app, 'task', 'edit', 'twin', '--goal', 'A new goal.'), /2 ledgers in the repo at .* have the slug twin/, 6);
  const ran = await s.run(s.app, 'task', 'edit', 'twin', '--goal', 'A new goal.', '--json');

  assert.equal(ran.status, 6, ran.stdout);
  assert.equal(parsed(ran).needsOperator, true);
  assert.deepEqual(snapshot(s.h), before);
});

for (const storage of STORAGES) {
  const skip = storage === 'sqlite' && noSqlite;

  test(`${storage} store: ledger task edit --goal replaces the goal of a backlog task and changes no other line`, { skip }, async (t) => {
    const s = setup(t, storage);
    await newTask(s, 'kid');
    const before = ledgerOf(s, 'kid');

    const stdout = ok(await s.run(s.app, 'task', 'edit', 'kid', '--goal', 'Make login work offline.'));

    assert.equal(ledgerOf(s, 'kid'), before.replace('Goal of kid.', 'Make login work offline.'));
    assert.equal(parseLedger(ledgerOf(s, 'kid')).goal, 'Make login work offline.');
    assert.match(stdout, /\bkid\b/);
  });

  test(`${storage} store: ledger task edit --goal writes the goal on one line, as ledger task new does`, { skip }, async (t) => {
    const s = setup(t, storage);
    await newTask(s, 'kid');

    ok(await s.run(s.app, 'task', 'edit', 'kid', '--goal', '  Login fails offline.\n\n  Done when it works.  '));

    assert.equal(parseLedger(ledgerOf(s, 'kid')).goal, 'Login fails offline. Done when it works.');
    assert.match(ledgerOf(s, 'kid'), /^## Goal\nLogin fails offline\. Done when it works\.\n\n## Location$/m);
  });

  test(`${storage} store: ledger task edit --goal replaces a goal of several lines with the one given`, { skip }, async (t) => {
    const s = setup(t, storage);
    putBacklog(s, 'kid', ledgerText({ slug: 'kid', main: s.app, branch: 'kid', goal: 'First line.\nSecond line.' }));

    ok(await s.run(s.app, 'task', 'edit', 'kid', '--goal', 'One line.'));

    assert.match(ledgerOf(s, 'kid'), /^## Goal\nOne line\.\n\n## Location$/m);
  });

  test(`${storage} store: ledger task edit refuses a goal that starts with # or is a placeholder, and writes nothing`, { skip }, async (t) => {
    const s = setup(t, storage);
    await newTask(s, 'kid');
    for (const goal of UNREADABLE_GOALS) {
      const before = snapshot(s.h);
      refused(await s.run(s.app, 'task', 'edit', 'kid', '--goal', goal), /goal/);
      assert.deepEqual(snapshot(s.h), before, goal);
    }
    assert.equal(parseLedger(ledgerOf(s, 'kid')).goal, 'Goal of kid.');
  });

  test(`${storage} store: ledger task edit refuses a goal that opens a code fence in a ledger with fenced notes, and writes nothing`, { skip }, async (t) => {
    const s = setup(t, storage);
    await newTask(s, 'kid');
    putBacklog(s, 'kid', `${withLocationLine(ledgerOf(s, 'kid').replace('- kind: code', '- kind: docs'), '- stage: build')}\n${FENCED_NOTES}`);
    const record = parseRecord(ledgerOf(s, 'kid'));
    assert.deepEqual([record.kind, record.stage, record.notes.includes('a tilde block')], ['docs', 'build', true]);
    const before = snapshot(s.h);

    for (const goal of FENCE_GOALS) {
      refused(await s.run(s.app, 'task', 'edit', 'kid', '--goal', goal), /goal/);
      assert.deepEqual(snapshot(s.h), before, goal);
    }
  });

  test(`${storage} store: ledger task edit --kind replaces the kind line of a backlog task`, { skip }, async (t) => {
    const s = setup(t, storage);
    await newTask(s, 'kid');
    const before = ledgerOf(s, 'kid');

    ok(await s.run(s.app, 'task', 'edit', 'kid', '--kind', 'docs'));

    assert.deepEqual(kindLines(ledgerOf(s, 'kid')), ['- kind: docs']);
    assert.equal(ledgerOf(s, 'kid'), before.replace('- kind: code', '- kind: docs'));
  });

  test(`${storage} store: ledger task edit --kind adds a kind line to a task that has none`, { skip }, async (t) => {
    const s = setup(t, storage);
    putBacklog(s, 'kid', ledgerText({ slug: 'kid', main: s.app, branch: 'kid' }));
    assert.deepEqual(kindLines(ledgerOf(s, 'kid')), []);

    ok(await s.run(s.app, 'task', 'edit', 'kid', '--kind', 'investigation'));

    assert.deepEqual(kindLines(ledgerOf(s, 'kid')), ['- kind: investigation']);
  });

  test(`${storage} store: ledger task edit changes the goal and kind of a parked active task at once, and keeps it parked`, { skip }, async (t) => {
    const s = setup(t, storage);
    await newTask(s, 'epic');
    ok(await s.run(s.app, 'go', 'epic'));
    ok(await s.run(s.app, 'task', 'park', 'epic', '--reason', 'later'));

    ok(await s.run(s.app, 'task', 'edit', 'epic', '--goal', 'A new goal.', '--kind', 'docs'));

    const after = parseLedger(ledgerOf(s, 'epic'));
    assert.equal(after.goal, 'A new goal.');
    assert.deepEqual(kindLines(ledgerOf(s, 'epic')), ['- kind: docs']);
    assert.equal(after.location.status?.value, 'parked');
    assert.equal(hasBacklog(s, 'epic'), false, 'the edit went to a backlog copy');
  });

  test(`${storage} store: ledger task edit with neither --goal nor --kind exits 1, names both, and changes nothing`, { skip }, async (t) => {
    const s = setup(t, storage);
    await newTask(s, 'kid');
    const before = snapshot(s.h);

    refused(await s.run(s.app, 'task', 'edit', 'kid'), /--goal.*--kind|--kind.*--goal/);

    assert.deepEqual(snapshot(s.h), before);
  });

  test(`${storage} store: ledger task edit refuses a goal with no text, and changes nothing`, { skip }, async (t) => {
    const s = setup(t, storage);
    await newTask(s, 'kid');
    const before = snapshot(s.h);

    refused(await s.run(s.app, 'task', 'edit', 'kid', '--goal', '  \n '), /goal/);

    assert.deepEqual(snapshot(s.h), before);
  });

  test(`${storage} store: ledger task edit refuses an unknown kind, names the kinds, and changes nothing`, { skip }, async (t) => {
    const s = setup(t, storage);
    await newTask(s, 'kid');
    const before = snapshot(s.h);

    refused(await s.run(s.app, 'task', 'edit', 'kid', '--kind', 'nonsense', '--goal', 'A new goal.'), /code, docs, investigation/);

    assert.deepEqual(snapshot(s.h), before);
  });

  test(`${storage} store: ledger task edit refuses a kind without the current stage of the task, names both, and writes nothing, the goal included`, { skip }, async (t) => {
    const s = setup(t, storage);
    await newTask(s, 'kid');
    putBacklog(s, 'kid', withLocationLine(ledgerOf(s, 'kid'), '- stage: red'));
    const before = snapshot(s.h);

    refused(await s.run(s.app, 'task', 'edit', 'kid', '--kind', 'docs', '--goal', 'A new goal.'), /\bred\b[^]*\bdocs\b/);

    assert.deepEqual(snapshot(s.h), before);
  });

  test(`${storage} store: ledger task edit takes a kind that has the current stage of the task`, { skip }, async (t) => {
    const s = setup(t, storage);
    await newTask(s, 'kid');
    putBacklog(s, 'kid', withLocationLine(ledgerOf(s, 'kid'), '- stage: build'));

    ok(await s.run(s.app, 'task', 'edit', 'kid', '--kind', 'docs'));

    assert.deepEqual(kindLines(ledgerOf(s, 'kid')), ['- kind: docs']);
  });

  test(`${storage} store: ledger task edit changes the kind of a task at stage finished, whatever stages the new kind has`, { skip }, async (t) => {
    const s = setup(t, storage);
    await newTask(s, 'kid');
    putBacklog(s, 'kid', withLocationLine(ledgerOf(s, 'kid'), '- stage: finished'));

    ok(await s.run(s.app, 'task', 'edit', 'kid', '--kind', 'investigation'));

    assert.deepEqual(kindLines(ledgerOf(s, 'kid')), ['- kind: investigation']);
    assert.equal(parseRecord(ledgerOf(s, 'kid')).stage, 'finished');
  });

  test(`${storage} store: ledger task edit takes <slug>@<path> for a task of the repo at <path>`, { skip }, async (t) => {
    const s = setup(t, storage);
    const lib = s.addRepo(path.join(s.h, 'repos/lib'));
    await newTask(s, 'part', lib);

    ok(await s.run(s.app, 'task', 'edit', `part@${lib}`, '--goal', 'Goal in lib.'));

    assert.equal(parseLedger(ledgerOf(s, 'part', lib)).goal, 'Goal in lib.');
  });

  test(`${storage} store: ledger task edit of a slug no task has exits 1 and names it`, { skip }, async (t) => {
    const s = setup(t, storage);
    // A store makes its database or sets up its clone when a command first opens it, which is no write of the edit.
    ok(await s.run(s.app, 'list'));
    const before = snapshot(s.h);

    refused(await s.run(s.app, 'task', 'edit', 'ghost', '--goal', 'A goal.'), /\bghost\b/);

    assert.deepEqual(snapshot(s.h), before);
  });

  test(`${storage} store: ledger task edit of a retired task exits 1, says it is retired, and changes no archive copy`, { skip }, async (t) => {
    const s = setup(t, storage);
    withStore(s, (store) => archivedTask(s.h, s.app, '2026-11-02', { slug: 'kid' }, 'kid', { store }));
    const before = snapshot(s.h);

    refused(await s.run(s.app, 'task', 'edit', 'kid', '--kind', 'docs'), /\bkid\b.*retired/);

    assert.deepEqual(snapshot(s.h), before);
  });

  test(`${storage} store: ledger task edit --json prints the slug and the values given`, { skip }, async (t) => {
    const s = setup(t, storage);
    await newTask(s, 'kid');

    const ran = await s.run(s.app, 'task', 'edit', 'kid', '--goal', 'A new goal.', '--kind', 'docs', '--json');

    assert.equal(ran.status, 0, ran.stderr);
    const object = parsed(ran);
    assert.equal(object.ok, true);
    assert.equal(object.slug, 'kid');
    assert.equal(object.goal, 'A new goal.');
    assert.equal(object.kind, 'docs');
    assert.equal(object.changed, true);
    assert.equal(object.main, s.app);
    assert.equal(object.ledger, backlogLocation(s, 'kid'));

    const goalOnly = parsed(await s.run(s.app, 'task', 'edit', 'kid', '--goal', 'Another goal.', '--json'));
    assert.equal(goalOnly.goal, 'Another goal.');
    assert.equal('kind' in goalOnly, false);
  });

  test(`${storage} store: ledger task edit --json prints one error object on failure, and exits 1`, { skip }, async (t) => {
    const s = setup(t, storage);
    await newTask(s, 'kid');

    for (const args of [['ghost', '--goal', 'A goal.'], ['kid'], ['kid', '--kind', 'nonsense'], ['kid', '--goal', '## Summary']]) {
      const ran = await s.run(s.app, 'task', 'edit', ...args, '--json');
      assert.equal(ran.status, 1, args.join(' '));
      const object = parsed(ran);
      assert.deepEqual(Object.keys(object).sort(), ['error', 'ok']);
      assert.equal(object.ok, false);
      assert.equal(typeof object.error, 'string');
    }
  });

  test(`${storage} store: ledger task edit with the goal and kind the task has already succeeds, writes nothing, and says so`, { skip }, async (t) => {
    const s = setup(t, storage);
    await newTask(s, 'kid');
    const before = snapshot(s.h);

    const stdout = ok(await s.run(s.app, 'task', 'edit', 'kid', '--goal', 'Goal of kid.', '--kind', 'code'));
    const object = parsed(await s.run(s.app, 'task', 'edit', 'kid', '--goal', 'Goal of kid.', '--json'));

    assert.deepEqual(snapshot(s.h), before);
    assert.match(stdout, /\bkid\b.*nothing/i);
    assert.equal(object.ok, true);
    assert.equal(object.changed, false);
    assert.equal(object.main, s.app);
    assert.equal(object.ledger, backlogLocation(s, 'kid'));
  });

  test(`${storage} store: ledger task edit --kind code of a task with no kind line writes nothing, as such a task is code`, { skip }, async (t) => {
    const s = setup(t, storage);
    putBacklog(s, 'kid', ledgerText({ slug: 'kid', main: s.app, branch: 'kid' }));
    const before = snapshot(s.h);

    const object = parsed(await s.run(s.app, 'task', 'edit', 'kid', '--kind', 'code', '--json'));

    assert.equal(object.changed, false);
    assert.deepEqual(snapshot(s.h), before);
  });
}

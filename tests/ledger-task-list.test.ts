import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { FORMAT } from '../tools/ledger/clone.js';
import { addWorktree } from '../tools/ledger/git.js';
import { openStore } from '../tools/ledger/open-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { sqliteFile } from '../tools/ledger/sqlite-store.js';
import { REPO } from './helpers.js';
import { commandEnv, git, home, LEDGER_BIN, runInProcess, runInProcessWith, ledgerText, noSqlite, ok, repoFixtures, repoKeyOf, repository, worktreeOf, type Ran } from './ledger-core-fixtures.js';
import { matrixStore, runStore, type MatrixStorage } from './memory-fixtures.js';

/** The rows of the table older versions kept the task list in, 0 when the database has no such table. */
function oldTaskListRows(h: string): number {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(sqliteFile(h), { readOnly: true });
  try {
    if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'registry'`).get() === undefined) return 0;
    return Number((db.prepare('SELECT count(*) AS rows FROM registry').get() as { rows: number }).rows);
  } finally {
    db.close();
  }
}

function storageHome(t: TestContext, storage: MatrixStorage): string {
  const h = home(t);
  copyFileSync(path.join(REPO, 'ledger.template.md'), path.join(h, '.claude/ledger.template.md'));
  if (storage === 'sqlite' || storage === 'git') writeFileSync(path.join(h, '.claude/ledger-settings.json'), JSON.stringify({ storage }));
  if (storage === 'git') {
    const clone = path.join(h, '.claude/ledger-data');
    git(h, h, 'init', '--quiet', clone);
    writeFileSync(path.join(clone, '.ledger-data'), `${JSON.stringify({ format: FORMAT })}\n`);
  }
  return h;
}

/** A HOME in `storage` whose repos are in the fake git, and the ledger run in this process on its store. */
function fakeWorld(t: TestContext, storage: MatrixStorage) {
  const h = storageHome(t, storage);
  const { addRepo } = repoFixtures(t, h);
  const run = (cwd: string, ...args: string[]): Promise<Ran> => runInProcessWith(h, cwd, { store: runStore(h, storage) }, ...args);
  return { h, addRepo, run };
}

const withDesignRefs = (text: string, line: string | undefined): string =>
  text.replace('- design refs: none\n', line === undefined ? '' : `${line}\n`);

const DESIGN_REFS: { slug: string; line?: string; designRefs?: string[] | 'none' }[] = [
  { slug: 'refs', line: '- design refs: 3, LLP 0004', designRefs: ['3', 'LLP 0004'] },
  { slug: 'none', line: '- design refs: none', designRefs: 'none' },
  { slug: 'placeholder', line: '- design refs: <LLP numbers, comma-separated, or none>' },
  { slug: 'unset' },
];

for (const storage of ['file', 'sqlite', 'git'] as const) {
  test(`${storage} store: a task list read, a write and a session start cache no task list`, { skip: storage === 'sqlite' && noSqlite }, async (t) => {
    const h = storageHome(t, storage);
    const app = repository(h, path.join(h, 'repos/app'));
    const worktree = worktreeOf(app, 'task');
    git(h, app, 'worktree', 'add', '--quiet', '-b', 'me/task', worktree, 'main');
    mkdirSync(path.join(worktree, '.claude'));
    const store = openStore(ledgerPaths(h), storage, { backgroundSync: false });
    store.active.create(repoKeyOf(app), 'task', ledgerText({ slug: 'task', worktree, branch: 'me/task' }));
    store.close?.();

    ok(await runInProcess(h, app, 'list'));
    ok(await runInProcess(h, app, 'task', 'new', 'idea', '--goal', 'An idea.'));
    ok(await runInProcess(h, worktree, 'notes', 'note', 'A note.'));
    const started = spawnSync(LEDGER_BIN, ['hook', 'session-start'], { cwd: h, env: commandEnv(h), input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd: worktree }), encoding: 'utf8' });
    assert.equal(started.status, 0, started.stderr);
    assert.match(started.stdout, /task/);

    for (const file of ['ledgers.json', 'ledgers-git.json']) assert.equal(existsSync(path.join(h, '.claude', file)), false, `~/.claude/${file} was written`);
    if (storage === 'sqlite') assert.equal(oldTaskListRows(h), 0);
  });
}

for (const storage of ['file', 'sqlite', 'memory'] as const) {
  test(`${storage} store: list --json gives the PR a task recorded, and no pr for a task without one`, { skip: storage === 'sqlite' && noSqlite }, async (t) => {
    const { h, addRepo, run } = fakeWorld(t, storage);
    const app = addRepo(path.join(h, 'repos/app'));
    const repo = repoKeyOf(app);
    const url = 'https://github.com/owner/other/pull/42';
    const withPr = (text: string) => text.replace(/^(- branch: .*)$/m, `$1\n- pr: ${url}`);
    const store = matrixStore(h, storage);
    for (const slug of ['with-pr', 'without-pr']) {
      const worktree = worktreeOf(app, slug);
      assert.equal(addWorktree(app, worktree, `me/${slug}`, 'main'), undefined);
      mkdirSync(path.join(worktree, '.claude'));
      const text = (name: string, at: string) => ledgerText({ slug: name, worktree: at, branch: `me/${name}` });
      const mark = slug === 'with-pr' ? withPr : (x: string) => x;
      store.active.create(repo, slug, mark(text(slug, worktree)));
      store.archive.write(repo, `2026-10-01-old-${slug}`, mark(text(`old-${slug}`, worktreeOf(app, `old-${slug}`))));
    }
    store.close?.();

    const rows = (JSON.parse(ok(await run(app, 'list', '--archived', '--json'))) as { tasks: Record<string, unknown>[] }).tasks;
    const bySlug = new Map(rows.map((row) => [row.slug, row]));
    for (const listed of ['with-pr', 'old-with-pr']) assert.equal(bySlug.get(listed)?.pr, url, listed);
    for (const listed of ['without-pr', 'old-without-pr']) {
      const row = bySlug.get(listed);
      assert.ok(row, `${listed} is listed`);
      assert.equal(Object.hasOwn(row, 'pr'), false, listed);
    }
  });
}

for (const storage of ['file', 'sqlite', 'memory'] as const) {
  test(`${storage} store: list --json gives the T3 thread and environment a task recorded, and neither for a task without them`, { skip: storage === 'sqlite' && noSqlite }, async (t) => {
    const { h, addRepo, run } = fakeWorld(t, storage);
    const app = addRepo(path.join(h, 'repos/app'));
    const inThread = (text: string) => text.replace('- design refs: none\n', '- design refs: none\n- thread: mcp:launch:9f2c\n- environment: E-1\n');
    const store = matrixStore(h, storage);
    for (const slug of ['in-thread', 'no-thread']) {
      const worktree = worktreeOf(app, slug);
      assert.equal(addWorktree(app, worktree, `me/${slug}`, 'main'), undefined);
      mkdirSync(path.join(worktree, '.claude'));
      const text = ledgerText({ slug, worktree, branch: `me/${slug}` });
      store.active.create(repoKeyOf(app), slug, slug === 'in-thread' ? inThread(text) : text);
    }
    store.close?.();

    const rows = (JSON.parse(ok(await run(app, 'list', '--json'))) as { tasks: Record<string, unknown>[] }).tasks;
    const bySlug = new Map(rows.map((row) => [row.slug, row]));
    assert.equal(bySlug.get('in-thread')?.thread, 'mcp:launch:9f2c');
    assert.equal(bySlug.get('in-thread')?.environment, 'E-1');
    const without = bySlug.get('no-thread');
    assert.ok(without, 'no-thread is listed');
    for (const key of ['thread', 'environment']) assert.equal(Object.hasOwn(without, key), false, key);
  });
}

for (const storage of ['file', 'sqlite', 'memory'] as const) {
  test(`${storage} store: list --json gives the tasks a task waits for, each with its repo, and no dependsOn for a task that waits for none`, { skip: storage === 'sqlite' && noSqlite }, async (t) => {
    const { h, addRepo, run } = fakeWorld(t, storage);
    const app = addRepo(path.join(h, 'repos/app'));
    const repo = repoKeyOf(app);
    const waiting = (text: string) => text.replace(/^(- branch: .*)$/m, '$1\n- depends on: api, sdk @ github.com/owner/other');
    const store = matrixStore(h, storage);
    for (const slug of ['waits', 'free']) {
      const worktree = worktreeOf(app, slug);
      assert.equal(addWorktree(app, worktree, `me/${slug}`, 'main'), undefined);
      mkdirSync(path.join(worktree, '.claude'));
      const text = (name: string, at: string) => ledgerText({ slug: name, worktree: at, branch: `me/${name}` });
      const mark = slug === 'waits' ? waiting : (x: string) => x;
      store.active.create(repo, slug, mark(text(slug, worktree)));
      store.archive.write(repo, `2026-10-01-old-${slug}`, mark(text(`old-${slug}`, worktreeOf(app, `old-${slug}`))));
    }
    store.close?.();

    const rows = (JSON.parse(ok(await run(app, 'list', '--archived', '--json'))) as { tasks: Record<string, unknown>[] }).tasks;
    const bySlug = new Map(rows.map((row) => [row.slug, row]));
    const expected = [
      { slug: 'api', repo },
      { slug: 'sdk', repo: 'github.com/owner/other' },
    ];
    for (const listed of ['waits', 'old-waits']) assert.deepEqual(bySlug.get(listed)?.dependsOn, expected, listed);
    for (const listed of ['free', 'old-free']) {
      const row = bySlug.get(listed);
      assert.ok(row, `${listed} is listed`);
      assert.equal(Object.hasOwn(row, 'dependsOn'), false, listed);
    }
  });
}

for (const storage of ['file', 'sqlite', 'memory'] as const) {
  test(`${storage} store: list --json gives each task's design refs as its ledger names them`, { skip: storage === 'sqlite' && noSqlite }, async (t) => {
    const { h, addRepo, run } = fakeWorld(t, storage);
    const app = addRepo(path.join(h, 'repos/app'));
    const repo = repoKeyOf(app);
    const store = matrixStore(h, storage);
    for (const { slug, line } of DESIGN_REFS) {
      const worktree = worktreeOf(app, slug);
      assert.equal(addWorktree(app, worktree, `me/${slug}`, 'main'), undefined);
      mkdirSync(path.join(worktree, '.claude'));
      store.active.create(repo, slug, withDesignRefs(ledgerText({ slug, worktree, branch: `me/${slug}` }), line));
      store.archive.write(repo, `2026-10-01-old-${slug}`, withDesignRefs(ledgerText({ slug: `old-${slug}`, worktree: worktreeOf(app, `old-${slug}`), branch: `me/old-${slug}` }), line));
    }
    store.close?.();

    const rows = (JSON.parse(ok(await run(app, 'list', '--archived', '--json'))) as { tasks: Record<string, unknown>[] }).tasks;
    const bySlug = new Map(rows.map((row) => [row.slug, row]));
    for (const { slug, designRefs } of DESIGN_REFS) {
      for (const listed of [slug, `old-${slug}`]) {
        const row = bySlug.get(listed);
        assert.ok(row, `${listed} is listed`);
        assert.deepEqual(row.designRefs, designRefs, listed);
        assert.equal(Object.hasOwn(row, 'designRefs'), designRefs !== undefined, listed);
      }
    }
    const active = (JSON.parse(ok(await run(app, 'list', '--json'))) as { tasks: Record<string, unknown>[] }).tasks;
    assert.deepEqual(active.find(({ slug }) => slug === 'refs')?.designRefs, ['3', 'LLP 0004']);
  });
}

for (const storage of ['file', 'sqlite', 'memory'] as const) {
  test(`${storage} store: list marks a backlog task whose slug is archived in its repo as a leftover copy, with ledger task discard, and --json gives the newest archive entry`, { skip: storage === 'sqlite' && noSqlite }, async (t) => {
    const { h, addRepo, run } = fakeWorld(t, storage);
    const app = addRepo(path.join(h, 'repos/app'));
    const lib = addRepo(path.join(h, 'repos/lib'));
    const [repo, libRepo] = [repoKeyOf(app), repoKeyOf(lib)];
    const backlogText = (slug: string, main: string) => ledgerText({ slug, main, branch: slug });
    const archivedText = (slug: string, main: string) => ledgerText({ slug, main, worktree: worktreeOf(main, slug), branch: `me/${slug}` });
    const store = matrixStore(h, storage);
    store.backlog.write(repo, 'kid', backlogText('kid', app));
    store.archive.write(repo, '2026-10-01-kid', archivedText('kid', app));
    store.archive.write(repo, '2026-11-02-kid', archivedText('kid', app));
    store.backlog.write(repo, 'idea', backlogText('idea', app));
    store.backlog.write(repo, 'elsewhere', backlogText('elsewhere', app));
    store.archive.write(libRepo, '2026-11-02-elsewhere', archivedText('elsewhere', lib));
    store.close?.();

    for (const args of [['list'], ['list', '--archived']]) {
      const stdout = ok(await run(app, ...args));
      assert.match(stdout, /ledger task discard kid\b/, args.join(' '));
      for (const slug of ['idea', 'elsewhere']) assert.doesNotMatch(stdout, new RegExp(`ledger task discard ${slug}\\b`), `${args.join(' ')}: ${slug}`);
    }

    for (const args of [['list', '--json'], ['list', '--archived', '--json']]) {
      const rows = (JSON.parse(ok(await run(app, ...args))) as { tasks: Record<string, unknown>[] }).tasks;
      const backlog = (slug: string) => rows.find((row) => row.slug === slug && row.place === 'backlog') ?? assert.fail(`${args.join(' ')} lists no backlog ${slug}`);
      assert.equal(backlog('kid').retiredCopyOf, '2026-11-02-kid', args.join(' '));
      for (const slug of ['idea', 'elsewhere']) assert.equal(Object.hasOwn(backlog(slug), 'retiredCopyOf'), false, `${args.join(' ')}: ${slug}`);
      for (const row of rows.filter(({ place }) => place === 'archive')) assert.equal(Object.hasOwn(row, 'retiredCopyOf'), false, `${args.join(' ')}: archive ${String(row.slug)}`);
    }
  });
}

for (const storage of ['file', 'sqlite', 'memory'] as const) {
  test(`${storage} store: list does not mark a backlog task that revived the newest archive copy of its slug, and marks one that revived an older copy`, { skip: storage === 'sqlite' && noSqlite }, async (t) => {
    const { h, addRepo, run } = fakeWorld(t, storage);
    const app = addRepo(path.join(h, 'repos/app'));
    const repo = repoKeyOf(app);
    const revived = (slug: string, entry: string) => ledgerText({ slug, main: app, branch: slug }).replace('## Next step', `## Notes\n2026-11-20 revived ${entry}\n\n## Next step`);
    const archivedText = (slug: string) => ledgerText({ slug, main: app, worktree: worktreeOf(app, slug), branch: `me/${slug}` });
    const store = matrixStore(h, storage);
    store.backlog.write(repo, 'kid', revived('kid', '2026-11-02-kid'));
    store.archive.write(repo, '2026-11-02-kid', archivedText('kid'));
    store.backlog.write(repo, 'old', revived('old', '2026-10-01-old'));
    store.archive.write(repo, '2026-10-01-old', archivedText('old'));
    store.archive.write(repo, '2026-11-02-old', archivedText('old'));
    store.close?.();

    const stdout = ok(await run(app, 'list'));
    assert.doesNotMatch(stdout, /ledger task discard kid\b/);
    assert.match(stdout, /ledger task discard old\b/);
    const rows = (JSON.parse(ok(await run(app, 'list', '--json'))) as { tasks: Record<string, unknown>[] }).tasks;
    const backlog = (slug: string) => rows.find((row) => row.slug === slug && row.place === 'backlog') ?? assert.fail(`no backlog ${slug}`);
    assert.equal(Object.hasOwn(backlog('kid'), 'retiredCopyOf'), false);
    assert.equal(backlog('old').retiredCopyOf, '2026-11-02-old');
  });
}

for (const storage of ['file', 'sqlite', 'memory'] as const) {
  test(`${storage} store: list marks a leftover copy whose backlog ledger and archive copy are filed one under the repo key and one under its old alias`, { skip: storage === 'sqlite' && noSqlite }, async (t) => {
    const { h, addRepo, run } = fakeWorld(t, storage);
    const app = addRepo(path.join(h, 'repos/app'));
    const [old, key] = [repoKeyOf(app), 'github.com/me/app'];
    const backlogText = (slug: string) => ledgerText({ slug, main: app, branch: slug });
    const archivedText = (slug: string) => ledgerText({ slug, main: app, worktree: worktreeOf(app, slug), branch: `me/${slug}` });
    const store = matrixStore(h, storage);
    store.aliases.add(old, key);
    store.backlog.write(old, 'kid', backlogText('kid'));
    store.archive.write(key, '2026-11-02-kid', archivedText('kid'));
    store.backlog.write(key, 'pal', backlogText('pal'));
    store.archive.write(old, '2026-11-02-pal', archivedText('pal'));
    store.close?.();

    const stdout = ok(await run(app, 'list'));
    for (const slug of ['kid', 'pal']) assert.match(stdout, new RegExp(`ledger task discard ${slug}\\b`), slug);
    const rows = (JSON.parse(ok(await run(app, 'list', '--json'))) as { tasks: Record<string, unknown>[] }).tasks;
    const backlog = (slug: string) => rows.find((row) => row.slug === slug && row.place === 'backlog') ?? assert.fail(`no backlog ${slug}`);
    assert.equal(backlog('kid').retiredCopyOf, '2026-11-02-kid');
    assert.equal(backlog('pal').retiredCopyOf, '2026-11-02-pal');
  });
}

const shQuoted = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/**
 * A gh first on PATH that answers the GraphQL query for each PR number of github.com/me/app, its owner and name in any
 * case as GitHub reads them, with that pull request, or fails for 'fail', and the query for each bare number in `bare`,
 * in whatever folder it runs, logging that folder to the file `<calls>-folders`; it logs the first two words of every
 * call to the file it gives, and fails for any other call.
 */
function stubPrFacts(h: string, answers: Record<number, object | 'fail'>, bare: Record<number, object> = {}): string {
  const calls = path.join(h, 'gh-calls');
  writeFileSync(calls, '');
  const answer = (pullRequest: object): string => `printf '%s\\n' ${shQuoted(JSON.stringify({ data: { repository: { pullRequest } } }))}`;
  const cases = Object.entries(answers).map(([number, pullRequest]) => {
    const body = pullRequest === 'fail' ? `echo 'HTTP 502' >&2; exit 1` : answer(pullRequest);
    return `  'api graphql -f query='*' -f owner='[Mm][Ee]' -f name='[Aa][Pp][Pp]' -F number=${number}') ${body} ;;`;
  });
  const bareCases = Object.entries(bare).map(
    ([number, pullRequest]) => `  'api graphql -f query='*' -F owner={owner} -F name={repo} -F number=${number}') printf '%s %s\\n' ${number} "$(pwd -P)" >> ${shQuoted(`${calls}-folders`)}; ${answer(pullRequest)} ;;`,
  );
  const script = ['#!/bin/sh', `printf '%s\\n' "$1 $2" >> ${shQuoted(calls)}`, 'case "$*" in', ...cases, ...bareCases, '  *) echo "gh: not logged in" >&2; exit 4 ;;', 'esac', ''];
  writeFileSync(path.join(h, 'stub-bin', 'gh'), script.join('\n'));
  return calls;
}

const pullRequest = (state: string, unresolved: number, { isDraft = false } = {}) => ({
  state,
  mergedAt: null,
  isDraft,
  reviewThreads: { totalCount: unresolved + 1, nodes: [{ isResolved: true }, ...Array.from({ length: unresolved }, () => ({ isResolved: false }))] },
});

/** The tasks of the review state tests: each slug with its PR number, when it has one, and more Location lines. */
const REVIEWED: { slug: string; pr?: number; location: string[] }[] = [
  { slug: 'building', pr: 1, location: ['- stage: build'] },
  { slug: 'reviewed', pr: 2, location: ['- stage: pr'] },
  { slug: 'threads', pr: 3, location: ['- stage: pr'] },
  { slug: 'drafted', pr: 4, location: ['- stage: pr'] },
  { slug: 'unanswered', pr: 5, location: ['- stage: pr'] },
  { slug: 'closed', pr: 6, location: ['- stage: pr'] },
  { slug: 'resting', pr: 7, location: ['- stage: pr', '- status: parked 2026-11-19 — no time'] },
  { slug: 'writing', pr: 8, location: ['- kind: docs', '- stage: pr'] },
  { slug: 'no-pr', location: ['- stage: pr'] },
];

/**
 * `tasks` as active tasks of ~/repos/app; a PR number is the address of that PR of github.com/me/app, a string is written
 * as it is. With `onGitHub`, the origin of ~/repos/app is github.com/me/app, so a bare PR number names a PR of that repo.
 */
function reviewedTasks(
  t: TestContext,
  tasks: { slug: string; pr?: number | string; location: string[] }[] = REVIEWED,
  { onGitHub = false } = {},
): { h: string; app: string; calls: string } {
  const h = storageHome(t, 'file');
  const app = repository(h, path.join(h, 'repos/app'));
  if (onGitHub) git(h, app, 'remote', 'set-url', 'origin', 'https://github.com/me/app.git');
  const repo = onGitHub ? 'github.com/me/app' : repoKeyOf(app);
  const store = openStore(ledgerPaths(h), 'file', { backgroundSync: false });
  for (const { slug, pr, location } of tasks) {
    const worktree = worktreeOf(app, slug);
    git(h, app, 'worktree', 'add', '--quiet', '-b', `me/${slug}`, worktree, 'main');
    mkdirSync(path.join(worktree, '.claude'));
    const link = typeof pr === 'number' ? `https://github.com/me/app/pull/${pr}` : pr;
    const lines = [...(link === undefined ? [] : [`- pr: ${link}`]), ...location];
    store.active.create(repo, slug, ledgerText({ slug, worktree, branch: `me/${slug}` }).replace(/^(- branch: .*)$/m, `$1\n${lines.join('\n')}`));
  }
  store.close?.();
  const calls = stubPrFacts(h, {
    1: pullRequest('OPEN', 0),
    2: pullRequest('OPEN', 0),
    3: pullRequest('OPEN', 2),
    4: pullRequest('OPEN', 0, { isDraft: true }),
    5: 'fail',
    6: pullRequest('CLOSED', 0),
    7: pullRequest('OPEN', 0),
    8: pullRequest('OPEN', 0),
  }, { 2: pullRequest('OPEN', 0), 3: pullRequest('OPEN', 0) });
  return { h, app, calls };
}

/** Each listed slug with its review state, or 'none' for a row without one. */
const reviewStates = (stdout: string): Record<string, unknown> =>
  Object.fromEntries((JSON.parse(stdout) as { tasks: Record<string, unknown>[] }).tasks.map((row) => [row.slug, Object.hasOwn(row, 'reviewState') ? row.reviewState : 'none']));

test('list --json gives each task with an open PR that is not a draft its review state: in-review once review passed and no thread is unresolved, else ready', async (t) => {
  const { h, app, calls } = reviewedTasks(t);
  assert.deepEqual(reviewStates(ok(await runInProcess(h, app, 'list', '--json'))), {
    building: 'ready',
    reviewed: 'in-review',
    threads: 'ready',
    drafted: 'none',
    unanswered: 'none',
    closed: 'none',
    resting: 'in-review',
    writing: 'in-review',
    'no-pr': 'none',
  });
  assert.equal(readFileSync(calls, 'utf8').split('\n').filter((call) => call === 'api graphql').length, 8, 'one query for each PR');
});

test('list --json --no-pr-check and the text list ask GitHub nothing about review, and the JSON rows have no review state', async (t) => {
  const { h, app, calls } = reviewedTasks(t);
  assert.deepEqual(new Set(Object.values(reviewStates(ok(await runInProcess(h, app, 'list', '--json', '--no-pr-check'))))), new Set(['none']));
  ok(await runInProcess(h, app, 'list'));
  assert.equal(readFileSync(calls, 'utf8'), '');
});

test('list --json asks GitHub once about a PR that two tasks name, and gives both rows its review state', async (t) => {
  const { h, app, calls } = reviewedTasks(t, [
    { slug: 'first', pr: 2, location: ['- stage: pr'] },
    { slug: 'second', pr: 2, location: ['- stage: build'] },
  ]);
  assert.deepEqual(reviewStates(ok(await runInProcess(h, app, 'list', '--json'))), { first: 'in-review', second: 'ready' });
  assert.equal(readFileSync(calls, 'utf8'), 'api graphql\n');
});

test("list --json asks about a bare PR number only in the task's own checkout, and not at all for a task with none", async (t) => {
  const { h, app, calls } = reviewedTasks(t, [{ slug: 'numbered', pr: '2', location: ['- stage: pr'] }]);
  const store = openStore(ledgerPaths(h), 'file', { backgroundSync: false });
  const idea = ledgerText({ slug: 'idea', branch: 'idea' }).replace(/^(- branch: .*)$/m, '$1\n- pr: 3\n- stage: pr');
  store.backlog.write('github.com/owner/gone', 'idea', idea);
  store.close?.();

  const rows = reviewStates(ok(await runInProcess(h, app, 'list', '--json')));
  assert.equal(rows.numbered, 'in-review');
  assert.equal(rows.idea, 'none');
  assert.equal(readFileSync(`${calls}-folders`, 'utf8'), `2 ${app}\n`, 'only the number of the task with a checkout, asked there');
});

test('list --json gives a task elsewhere a review state by its github.com PR link, and none by a bare PR number, which this machine cannot ask about', async (t) => {
  const { h, app, calls } = reviewedTasks(t, []);
  const store = openStore(ledgerPaths(h), 'file', { backgroundSync: false });
  for (const [slug, pr] of [
    ['linked', 'https://github.com/me/app/pull/2'],
    ['numbered', '3'],
  ]) {
    const text = ledgerText({ slug, worktree: path.join(h, 'gone', slug), branch: `me/${slug}` }).replace(/^(- branch: .*)$/m, `$1\n- pr: ${pr}\n- stage: pr`);
    store.active.create(repoKeyOf(app), slug, text);
  }
  store.close?.();

  const listed = JSON.parse(ok(await runInProcess(h, app, 'list', '--json'))) as { tasks: { slug: string; elsewhere?: boolean }[] };
  assert.deepEqual(listed.tasks.map(({ slug, elsewhere }) => ({ slug, elsewhere })).sort((a, b) => a.slug.localeCompare(b.slug)), [
    { slug: 'linked', elsewhere: true },
    { slug: 'numbered', elsewhere: true },
  ]);
  assert.deepEqual(reviewStates(ok(await runInProcess(h, app, 'list', '--json'))), { linked: 'in-review', numbered: 'none' });
  assert.equal(existsSync(`${calls}-folders`), false, 'the bare number is asked nowhere');
});

test('list --json gives a review state to a github.com PR link written as a browser gives it, and asks nothing about one on GitHub Enterprise', async (t) => {
  const { h, app, calls } = reviewedTasks(t, [
    { slug: 'slashed', pr: 'https://github.com/me/app/pull/2/', location: ['- stage: pr'] },
    { slug: 'tabbed', pr: 'http://www.github.com/me/app/pull/3/files', location: ['- stage: pr'] },
    { slug: 'enterprise', pr: 'https://github.example.com/me/app/pull/2', location: ['- stage: pr'] },
  ]);
  assert.deepEqual(reviewStates(ok(await runInProcess(h, app, 'list', '--json'))), { slashed: 'in-review', tabbed: 'ready', enterprise: 'none' });
  assert.equal(readFileSync(calls, 'utf8'), 'api graphql\napi graphql\n');
});

test('list --json asks once, by its address, about a PR that a link and a bare number name, in any case, and gives every row its review state', async (t) => {
  const { h, app, calls } = reviewedTasks(
    t,
    [
      { slug: 'numbered', pr: '2', location: ['- stage: pr'] },
      { slug: 'cased', pr: 'https://github.com/Me/App/pull/2', location: ['- stage: build'] },
      { slug: 'linked', pr: 2, location: ['- stage: pr'] },
    ],
    { onGitHub: true },
  );
  assert.deepEqual(reviewStates(ok(await runInProcess(h, app, 'list', '--json'))), { numbered: 'in-review', cased: 'ready', linked: 'in-review' });
  assert.equal(readFileSync(calls, 'utf8'), 'api graphql\n', 'one query');
  assert.equal(existsSync(`${calls}-folders`), false, 'by the address, not by the number in the checkout');
});

test('list --help names the review state the JSON rows carry', async (t) => {
  const h = home(t);
  assert.match(ok(await runInProcess(h, h, 'list', '--help')), /reviewState/);
});

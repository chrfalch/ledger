import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { gitStore } from '../tools/ledger/git-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { retireTask } from '../tools/ledger/retire.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { git, ok, readLedgerFile, writeLedgerFile } from './ledger-core-fixtures.js';
import { APP, hookContextHere, ledgerOk, ledgerOkHere, machine, remote, remoteFiles, remoteHead, remoteText, runHere, type Machine } from './ledger-git-fixtures.js';
import {
  GITIGNORE_BEFORE_ACTIVE,
  type Listed,
  SLUG,
  recordOf,
  setUpAs,
  editRecord,
  headText,
  inHead,
  linesWith,
  twoMachines,
  twoMachinesInMemory,
  changeInMemory,
  writeBacklogInMemory,
  writeBacklogMarkdown,
  stubGit,
  unstubGit,
} from './ledger-other-machines-shared.js';

test('ledger tree add numbers the local siblings without an order and leaves a sibling on another machine as it is', async (t) => {
  const machines = await twoMachinesInMemory(t);
  const { b, key } = machines;
  changeInMemory(machines, (text) => text.replace('## Location\n', '## Location\n- parent: umbrella\n'));
  writeBacklogInMemory(b, key, 'umbrella', { goal: 'The parent on host B.', children: ['- sib', `- ${SLUG}`] });
  writeBacklogInMemory(b, key, 'sib', { goal: 'A sibling on host B.', parent: 'umbrella' });
  ok(await b.run(b.app, 'task', 'new', 'kid', '--goal', 'The new child on host B.'));
  const before = b.store.active.read(key, SLUG)?.text;

  ok(await b.run(b.app, 'tree', 'add', 'umbrella', 'kid'));

  assert.match(ok(await b.run(b.app, 'show', 'sib')), /^- order: 1$/m);
  assert.match(ok(await b.run(b.app, 'show', 'kid')), /^- order: 2$/m);
  assert.equal(b.store.active.read(key, SLUG)?.text, before, 'the record of the task on host A changed');
});

test('ledger task retire of a child whose parent is on another machine warns with the host, and leaves the parent as it is', async (t) => {
  const machines = await twoMachinesInMemory(t);
  const { b, key } = machines;
  changeInMemory(machines, (text) => text.replace('## Next step\n', '## Children\n- kid\n\n## Next step\n'));
  writeBacklogInMemory(b, key, 'kid', { goal: 'A child on host B.', parent: SLUG, report: ['- Done on host B.'] });
  const before = b.store.active.read(key, SLUG)?.text;
  assert.match(before ?? '', /^- kid$/m, 'the parent does not list the child');

  const retired = await b.run(b.app, 'task', 'retire', 'kid');

  const said = ok(retired) + retired.stderr;
  assert.match(said, /host-a/);
  assert.equal(b.store.active.read(key, SLUG)?.text, before, 'the record of the parent changed');
});

/** twoMachinesInMemory, with the record of host-a filed under the old key app, which the store knows as an alias of the key of app. */
async function recordUnderOldKey(t: TestContext) {
  const machines = await twoMachinesInMemory(t);
  const { a, b, key } = machines;
  assert.ok(a.store.active.move(key, SLUG, 'app'), 'the record could not move to the old key');
  b.store.aliases.add('app', key);
  assert.ok(b.store.active.has('app', SLUG), 'machine B has no record under the old key');
  return machines;
}

test('a task of another machine filed under an old repo key is shown, and refused by go, in the repo of the key it is an alias of', async (t) => {
  const { b, shown: text } = await recordUnderOldKey(t);

  const tasks = (JSON.parse(ok(await b.run(b.app, 'list', '--json'))) as { tasks: Listed[] }).tasks.filter(({ slug }) => slug === SLUG);
  const shown = ok(await b.run(b.app, 'show', SLUG));
  const went = await b.run(b.app, 'go', SLUG);

  assert.deepEqual(tasks.map(({ place, host }) => ({ place, host })), [{ place: 'active', host: 'host-a' }]);
  assert.match(shown.split('\n')[0], /host-a.*read-only/);
  assert.ok(shown.endsWith(text), shown);
  assert.notEqual(went.status, 0, went.stdout);
  assert.match(went.stderr, /host-a/);
});

test('ledger list --json gives a task of another machine filed under an old repo key the key it is an alias of as currentRepo', async (t) => {
  const { b, key } = await recordUnderOldKey(t);

  const tasks = (JSON.parse(ok(await b.run(b.app, 'list', '--json'))) as { tasks: (Listed & { repo: string; currentRepo?: string })[] }).tasks;

  assert.deepEqual(
    tasks.filter(({ slug }) => slug === SLUG).map(({ repo, currentRepo }) => ({ repo, currentRepo })),
    [{ repo: 'app', currentRepo: key }],
  );
});

// ------------------------------------------------------------------------------------------------------ store sync

test('ledger store sync restores an edited or added record of another machine instead of committing it, and warns once for each', async (t) => {
  const { bare, b } = await twoMachines(t);
  const theirs = path.join(b.clone, recordOf());
  const added = recordOf('made-on-b');
  const committed = headText(b, recordOf());
  editRecord(theirs, (text) => text.replace('## Next step\n', '## Next step\nEdited on host B.\n'));
  writeLedgerFile(path.join(b.clone, added), readLedgerFile(theirs).replace(`# Task ledger — ${SLUG}`, '# Task ledger — made-on-b'));

  const synced = await runHere(b, ['store', 'sync']);

  assert.equal(synced.status, 0, synced.stderr);
  const warnings = linesWith(synced.stderr, 'warning:');
  assert.equal(warnings.length, 2, synced.stderr);
  assert.ok(warnings.some((line) => line.includes(recordOf())), synced.stderr);
  assert.ok(warnings.some((line) => line.includes(added)), synced.stderr);
  assert.equal(readFileSync(theirs, 'utf8'), committed);
  assert.equal(existsSync(path.join(b.clone, added)), false);
  assert.equal(remoteText(bare, recordOf()), committed.trimEnd());
  assert.ok(!remoteFiles(bare).includes(added));
  assert.equal(git(b.h, b.clone, 'status', '--porcelain'), '');
});

test('ledger store sync puts back a record of another machine that was staged and then edited, and pushes none of it', async (t) => {
  const { bare, b } = await twoMachines(t);
  const added = recordOf('made-on-b');
  const file = path.join(b.clone, added);
  writeLedgerFile(file, readLedgerFile(path.join(b.clone, recordOf())).replace(`# Task ledger — ${SLUG}`, '# Task ledger — made-on-b'));
  git(b.h, b.clone, 'add', '-f', '--', added);
  editRecord(file, (text) => text.replace('## Next step\n', '## Next step\nEdited after it was staged.\n'));

  const synced = await runHere(b, ['store', 'sync']);

  assert.equal(synced.status, 0, synced.stderr);
  assert.equal(existsSync(file), false);
  assert.ok(!remoteFiles(bare).includes(added));
  assert.equal(git(b.h, b.clone, 'status', '--porcelain'), '');
});

test('ledger store sync warns once for a record of another machine whose removal was staged while it stayed on disk', async (t) => {
  const { b } = await twoMachines(t);
  git(b.h, b.clone, 'rm', '--quiet', '--cached', '--', recordOf());

  const synced = await runHere(b, ['store', 'sync']);

  assert.equal(synced.status, 0, synced.stderr);
  assert.equal(linesWith(synced.stderr, 'warning:').length, 1, synced.stderr);
  assert.ok(inHead(b, recordOf()));
  assert.equal(git(b.h, b.clone, 'status', '--porcelain'), '');
});

test('ledger store sync --quiet puts back a record of another machine without a warning', async (t) => {
  const { b } = await twoMachines(t);
  const committed = headText(b, recordOf());
  editRecord(path.join(b.clone, recordOf()), (text) => text.replace('## Next step\n', '## Next step\nEdited on host B.\n'));

  const synced = await runHere(b, ['store', 'sync', '--quiet']);

  assert.equal(synced.status, 0, synced.stderr);
  assert.equal(synced.stderr, '');
  assert.equal(readFileSync(path.join(b.clone, recordOf()), 'utf8'), committed);
});

test('ledger store sync commits nothing when git cannot look up HEAD while it puts back a record of another machine', async (t) => {
  const { bare, b } = await twoMachines(t);
  const committed = headText(b, recordOf());
  editRecord(path.join(b.clone, recordOf()), (text) => text.replace('## Next step\n', '## Next step\nEdited on host B.\n'));
  // A ledger of B's own to commit, so the commit takes whatever else the put back left staged.
  writeBacklogMarkdown(b, 'note-on-b', { main: b.app });
  stubGit(b, '*"rev-parse --verify --quiet HEAD"', 'echo "fatal: cannot read HEAD" >&2; exit 128');
  const [head, pushed] = [git(b.h, b.clone, 'rev-parse', 'HEAD'), remoteHead(bare)];

  const synced = await runHere(b, ['store', 'sync']);
  unstubGit(b);

  assert.notEqual(synced.status, 0, 'the sync went through without HEAD');
  assert.equal(git(b.h, b.clone, 'rev-parse', 'HEAD'), head, `the sync committed ${git(b.h, b.clone, 'diff', '--name-only', head, 'HEAD')}`);
  assert.equal(remoteHead(bare), pushed, 'the sync pushed');
  assert.equal(headText(b, recordOf()), committed, `the record of host-a changed in HEAD:\n${synced.stderr}`);
  assert.equal(git(b.h, b.clone, 'show', `:${recordOf()}`), committed.trimEnd(), 'the record of host-a changed in the index');
  assert.equal(remoteText(bare, recordOf()), committed.trimEnd(), 'the record of host-a changed on the remote');
});

test('ledger store sync puts back a record of another machine that an edit left without its host, or as no JSON, and pushes neither', async (t) => {
  const { bare, b } = await twoMachines(t);
  const file = path.join(b.clone, recordOf());
  const committed = headText(b, recordOf());
  const edits: [string, () => void][] = [
    ['no host', () => editRecord(file, (markdown) => markdown.replace(/^- host: host-a\n/m, ''))],
    ['no JSON', () => writeFileSync(file, 'not a record\n')],
  ];

  for (const [edit, change] of edits) {
    change();
    await ledgerOkHere(b, 'store', 'sync');
    assert.equal(headText(b, recordOf()), committed, `${edit}: the edit is committed`);
    assert.equal(remoteText(bare, recordOf()), committed.trimEnd(), `${edit}: the edit is pushed`);
    assert.equal(readFileSync(file, 'utf8'), committed, `${edit}: the edit is left on disk`);
  }
});

test('a forced retire of a task of another machine stays done when a sync runs between its removal of the record and its commit', async (t) => {
  const { b } = await twoMachines(t);
  const paths = ledgerPaths(b.h);
  const store = gitStore(paths, { backgroundSync: false });
  const syncedBetween: LedgerStore = {
    ...store,
    active: {
      ...store.active,
      remove: (repo, name, text) => {
        const removed = store.active.remove(repo, name, text);
        ledgerOk(b, 'store', 'sync');
        return removed;
      },
    },
  };

  retireTask({ paths, cwd: b.app, store: syncedBetween }, SLUG, { dryRun: false, force: true }, { line: () => {}, warn: () => {} });
  store.close?.();

  assert.equal(existsSync(path.join(b.clone, recordOf())), false, 'the record is back on disk');
  assert.equal(inHead(b, recordOf()), false, 'the record is back in HEAD');
  assert.equal(git(b.h, b.clone, 'ls-files', '--', `archive/${APP}/*.json`).split('\n').filter(Boolean).length, 1);
});

test('in a worktree folder of another machine on a shared disk, bare ledger show prints the read-only line and ledger session names no own task', async (t) => {
  const { a, b } = await twoMachinesInMemory(t);
  const named = ok(await b.run(b.app, 'show', SLUG));
  assert.match(named, /host-a/);
  const worktree = path.join(a.app, '.claude/worktrees', SLUG);

  assert.equal(ok(await b.run(worktree, 'show')), named);
  const session = JSON.parse(ok(await b.run(b.app, 'session', worktree, '--json'))) as { own: boolean; title?: string };
  assert.equal(session.own, false);
  assert.equal(session.title, undefined);
});

/** Notes in a file when git looks for unfinished work in the clone of `m` while nothing holds the clone lock. */
function noteLooksOutsideLock(m: Machine): string {
  const outside = path.join(m.h, 'looked-outside-the-lock');
  stubGit(m, '*"--diff-filter=U"*', `[ -e ${JSON.stringify(path.join(m.h, '.claude/ledger-data.lock'))} ] || touch ${JSON.stringify(outside)}`);
  return outside;
}

test('ledger store sync looks for unfinished work in the clone only while it holds the clone lock', async (t) => {
  const a = machine(t, remote(t));
  await setUpAs(a, 'host-a');
  await ledgerOkHere(a, 'store', 'sync');
  writeFileSync(path.join(a.clone, '.gitignore'), GITIGNORE_BEFORE_ACTIVE);
  const outside = noteLooksOutsideLock(a);

  await ledgerOkHere(a, 'store', 'sync');
  unstubGit(a);

  assert.equal(existsSync(outside), false, 'the sync looked for unfinished work without the clone lock, so it may write the .gitignore into it');
});

test('the session start looks for unfinished work in the clone only while it holds the clone lock', async (t) => {
  const a = machine(t, remote(t));
  await setUpAs(a, 'host-a');
  await ledgerOkHere(a, 'store', 'sync');
  writeFileSync(path.join(a.clone, '.gitignore'), GITIGNORE_BEFORE_ACTIVE);
  const outside = noteLooksOutsideLock(a);

  await hookContextHere(a, a.app);
  unstubGit(a);

  assert.equal(existsSync(outside), false, 'the session start looked for unfinished work without the clone lock, so it may write the .gitignore into it');
});

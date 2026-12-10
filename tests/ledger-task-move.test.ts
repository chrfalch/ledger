import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setLocationBullet } from '../tools/ledger/edit.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { parseLedger, parseMoved, type Location } from '../tools/ledger/format.js';
import { openStore } from '../tools/ledger/open-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { git, ok } from './ledger-core-fixtures.js';
import { answerGh, APP_KEY, failed, hookContextHere, ledgerOkHere, machine, needsOperator, quietEnv, remote, runHere, setUpHere, type Machine } from './ledger-git-fixtures.js';

// Every test pushes its task branch to the one app origin of this file, so each uses a slug of its own.

const worktreeOf = (m: Machine, slug: string): string => path.join(m.app, '.claude/worktrees', slug);

const settingsOf = (m: Machine, settings: Record<string, string>): void => writeFileSync(path.join(m.h, '.claude/ledger-settings.json'), JSON.stringify(settings));

const shown = async (m: Machine, slug: string): Promise<string> => ledgerOkHere(m, 'show', slug);

const locationOf = async (m: Machine, slug: string): Promise<Location> => parseLedger(await shown(m, slug)).location;

/** The commit the app origin has for `branch`; '' when it has no such branch. */
const remoteCommit = (m: Machine, branch: string): string => git(m.h, m.app, 'ls-remote', 'origin', `refs/heads/${branch}`).split('\t')[0] ?? '';

/** A T3 Code home whose environment id is `environment`, and the variables of a command that runs in thread `thread` there. */
function inT3(m: Machine, thread: string, environment: string): NodeJS.ProcessEnv {
  const t3 = path.join(m.h, 't3');
  mkdirSync(path.join(t3, 'userdata'), { recursive: true });
  writeFileSync(path.join(t3, 'userdata/environment-id'), `${environment}\n`);
  return { ...quietEnv(m), T3CODE_HOME: t3, T3CODE_THREAD_ID: thread };
}

/** Commits `file` in the worktree of `slug` on `m`; gives the commit. */
function commitWork(m: Machine, slug: string, file = 'fix.txt'): string {
  const worktree = worktreeOf(m, slug);
  writeFileSync(path.join(worktree, file), 'fixed\n');
  git(m.h, worktree, 'add', file);
  git(m.h, worktree, 'commit', '--quiet', '-m', `Add ${file}`);
  return git(m.h, worktree, 'rev-parse', 'HEAD');
}

/** Machine A, on file storage, which knows machine B by its host record, with `slug` started for session a-session and one commit on its branch. */
async function startedOnA(t: TestContext, slug: string): Promise<{ a: Machine; commit: string }> {
  const a = machine(t, remote(t));
  settingsOf(a, { host: 'machine-a' });
  fileStore(ledgerPaths(a.h)).hosts.write({ host: 'machine-b', claims: [], repos: {}, writtenAt: new Date().toISOString() });
  await ledgerOkHere(a, 'task', 'new', slug, '--goal', 'Users cannot log in.');
  await ledgerOkHere(a, 'go', slug, '--session', 'a-session');
  return { a, commit: commitWork(a, slug) };
}

type MovePick = { ok: boolean; pick: { host: string } | null; reason?: string; task?: { slug: string; key: string }; movedTo?: string };

const movePick = async (m: Machine, slug: string): Promise<MovePick> => JSON.parse(await ledgerOkHere(m, 'dispatch', 'pick', slug, '--move', '--json')) as MovePick;

/** Fails unless the record of `slug` on `m` is as a start on machine-a left it. */
async function unmoved(m: Machine, slug: string): Promise<void> {
  const text = await shown(m, slug);
  const { location } = parseLedger(text);
  assert.equal(location.host, 'machine-a', text);
  assert.equal(location.moved, undefined, text);
  assert.doesNotMatch(text, /Moved from/);
}

// ---------------------------------------------------------------------------------------------------------- on machine A

test('ledger task move pushes the branch, names the new host, marks the move, keeps the claim and leaves a note', async (t) => {
  const slug = 'move-pushes';
  const { a, commit } = await startedOnA(t, slug);

  const ran = await runHere(a, ['task', 'move', slug, '--to', 'machine-b', '--json']);

  assert.equal(ran.status, 0, ran.stderr);
  const result = JSON.parse(ran.stdout) as { ok: boolean; slug: string; from: string; to: string; branch: string; commit: string };
  assert.deepEqual({ ok: result.ok, slug: result.slug, from: result.from, to: result.to, branch: result.branch, commit: result.commit }, { ok: true, slug, from: 'machine-a', to: 'machine-b', branch: slug, commit });
  assert.equal(remoteCommit(a, slug), commit, 'the origin does not have the branch at the commit');
  const text = await shown(a, slug);
  const { location } = parseLedger(text);
  assert.equal(location.host, 'machine-b');
  assert.equal(location.moved?.from, 'machine-a');
  assert.equal(location.moved?.commit, commit);
  assert.ok(location.moved !== undefined && !Number.isNaN(Date.parse(location.moved.at)), text);
  assert.equal(location.claim?.session, 'a-session');
  assert.equal(location.worktree, worktreeOf(a, slug), 'the worktree changes only when go runs on the new host');
  assert.match(text, new RegExp(`Moved from machine-a to machine-b at \\S+; branch ${slug} pushed at ${commit}\\. On machine-b, run ledger go ${slug}\\.`));
});

test('ledger task move takes the host in any case and tells the operator to run ledger go there', async (t) => {
  const slug = 'move-any-case';
  const { a } = await startedOnA(t, slug);

  const ran = await runHere(a, ['task', 'move', slug, '--to', 'Machine-B']);

  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /machine-b/);
  assert.match(ran.stdout, new RegExp(`ledger go ${slug}\\b`));
  assert.equal((await locationOf(a, slug)).host, 'machine-b');
});

test('ledger task move refuses a worktree with uncommitted or untracked files, lists them, and changes nothing', async (t) => {
  const slug = 'move-dirty';
  const { a } = await startedOnA(t, slug);
  writeFileSync(path.join(worktreeOf(a, slug), 'fix.txt'), 'changed\n');
  writeFileSync(path.join(worktreeOf(a, slug), 'notes.txt'), 'new\n');

  const message = failed(await runHere(a, ['task', 'move', slug, '--to', 'machine-b']));

  assert.match(message, /fix\.txt/);
  assert.match(message, /notes\.txt/);
  assert.equal(remoteCommit(a, slug), '', 'the branch was pushed');
  await unmoved(a, slug);
});

test('ledger task move refuses a host with no host record and names the known hosts', async (t) => {
  const slug = 'move-unknown-host';
  const { a } = await startedOnA(t, slug);

  const message = failed(await runHere(a, ['task', 'move', slug, '--to', 'nowhere']));

  assert.match(message, /nowhere/);
  assert.match(message, /machine-b/);
  assert.equal(remoteCommit(a, slug), '', 'the branch was pushed');
  await unmoved(a, slug);
});

test('ledger task move refuses this machine as the new host', async (t) => {
  const slug = 'move-same-host';
  const { a } = await startedOnA(t, slug);

  const message = failed(await runHere(a, ['task', 'move', slug, '--to', 'machine-a']));

  assert.match(message, /machine-a/);
  assert.match(message, /this machine/);
  await unmoved(a, slug);
});

test('ledger task move refuses a backlog task and a parked task', async (t) => {
  const { a } = await startedOnA(t, 'move-parked');
  await ledgerOkHere(a, 'task', 'new', 'move-backlog', '--goal', 'Not started.');
  await ledgerOkHere(a, 'task', 'park', 'move-parked', '--reason', 'Waits for design.');

  assert.match(failed(await runHere(a, ['task', 'move', 'move-backlog', '--to', 'machine-b'])), /backlog/);
  assert.match(failed(await runHere(a, ['task', 'move', 'move-parked', '--to', 'machine-b'])), /parked/);
  assert.equal(remoteCommit(a, 'move-parked'), '', 'the branch was pushed');
});

test('ledger task move refuses a task that is on another machine, as after its move', async (t) => {
  const slug = 'move-twice';
  const { a } = await startedOnA(t, slug);
  await ledgerOkHere(a, 'task', 'move', slug, '--to', 'machine-b');

  const message = failed(await runHere(a, ['task', 'move', slug, '--to', 'machine-b']));

  assert.match(message, /not on this machine/);
});

test('ledger task move gives git\'s error when the push fails, and changes nothing', async (t) => {
  const slug = 'move-push-fails';
  const { a } = await startedOnA(t, slug);
  const nowhere = path.join(a.h, 'no-such-remote.git');
  git(a.h, a.app, 'remote', 'set-url', '--push', 'origin', nowhere);

  const message = failed(await runHere(a, ['task', 'move', slug, '--to', 'machine-b']));

  assert.ok(message.includes(nowhere), `git's error is missing:\n${message}`);
  await unmoved(a, slug);
});

test('ledger task move refuses a worktree on another branch than its record names, names both, and pushes nothing', async (t) => {
  const slug = 'move-other-branch';
  const { a } = await startedOnA(t, slug);
  git(a.h, worktreeOf(a, slug), 'checkout', '--quiet', '-b', 'move-other-branch-side');

  const message = failed(await runHere(a, ['task', 'move', slug, '--to', 'machine-b']));

  assert.match(message, new RegExp(`on the branch move-other-branch-side, not on ${slug},`));
  assert.equal(remoteCommit(a, 'move-other-branch-side'), '', 'the other branch was pushed');
  assert.equal(remoteCommit(a, slug), '', 'the branch was pushed');
  await unmoved(a, slug);
});

test('ledger task move refuses a detached HEAD, and pushes nothing', async (t) => {
  const slug = 'move-detached';
  const { a } = await startedOnA(t, slug);
  git(a.h, worktreeOf(a, slug), 'checkout', '--quiet', '--detach');

  const message = failed(await runHere(a, ['task', 'move', slug, '--to', 'machine-b']));

  assert.match(message, /detached/);
  assert.equal(remoteCommit(a, slug), '', 'the branch was pushed');
  await unmoved(a, slug);
});

test('ledger task move refuses a task whose record names no branch, and pushes nothing', async (t) => {
  const slug = 'move-no-branch';
  const { a } = await startedOnA(t, slug);
  assert.ok(fileStore(ledgerPaths(a.h)).active.update(APP_KEY, slug, (text) => setLocationBullet(text, 'branch', undefined)));

  const message = failed(await runHere(a, ['task', 'move', slug, '--to', 'machine-b']));

  assert.match(message, /names no branch/);
  assert.equal(remoteCommit(a, slug), '', 'the branch was pushed');
  await unmoved(a, slug);
});

/** Writes the host record of machine-b on `m`, with `xcode` as its Xcode list, or with none when undefined. */
const machineBWith = (m: Machine, xcode: string[] | undefined): void =>
  fileStore(ledgerPaths(m.h)).hosts.write({ host: 'machine-b', claims: [], repos: {}, writtenAt: new Date().toISOString(), ...(xcode === undefined ? {} : { xcode }) });

test('ledger task move refuses a host whose record fails what the task requires, exits 6, and pushes nothing', async (t) => {
  const slug = 'move-requires-unmet';
  const { a } = await startedOnA(t, slug);
  machineBWith(a, ['27.2']);
  await ledgerOkHere(a, 'task', 'requires', slug, 'xcode>=27.3');

  const message = needsOperator(await runHere(a, ['task', 'move', slug, '--to', 'machine-b']));

  assert.match(message, /machine-b/);
  assert.match(message, /needs xcode>=27\.3, has 27\.2/);
  assert.equal(remoteCommit(a, slug), '', 'the branch was pushed');
  await unmoved(a, slug);
});

test('ledger task move refuses a task whose - requires: line does not read, exits 6, and pushes nothing', async (t) => {
  const slug = 'move-requires-bad';
  const { a } = await startedOnA(t, slug);
  machineBWith(a, ['27.3']);
  assert.ok(fileStore(ledgerPaths(a.h)).active.update(APP_KEY, slug, (text) => setLocationBullet(text, 'requires', 'Xcode>=27.3')));

  const message = needsOperator(await runHere(a, ['task', 'move', slug, '--to', 'machine-b']));

  assert.match(message, /- requires: Xcode>=27\.3/);
  assert.match(message, /ledger task requires/);
  assert.equal(remoteCommit(a, slug), '', 'the branch was pushed');
  await unmoved(a, slug);
});

for (const [kind, xcode] of [['meets what the task requires', ['27.3']], ['has no Xcode list', undefined]] as const) {
  test(`ledger task move moves a task to a host whose record ${kind}`, async (t) => {
    const slug = `move-requires-${xcode === undefined ? 'unknown' : 'met'}`;
    const { a, commit } = await startedOnA(t, slug);
    machineBWith(a, xcode === undefined ? undefined : [...xcode]);
    await ledgerOkHere(a, 'task', 'requires', slug, 'xcode>=27.3');

    const ran = await runHere(a, ['task', 'move', slug, '--to', 'machine-b']);

    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(remoteCommit(a, slug), commit);
    assert.equal((await locationOf(a, slug)).host, 'machine-b');
    if (xcode === undefined) assert.match(ran.stderr, /warning: .*machine-b.*xcode>=27\.3/);
    else assert.doesNotMatch(ran.stderr, /warning/);
  });
}

test('ledger task move and dispatch pick --move refuse a parent task, active or in the backlog, and say to move its child instead', async (t) => {
  const { a } = await startedOnA(t, 'move-parent');
  await ledgerOkHere(a, 'task', 'new', 'move-parent-plan', '--goal', 'Plan the login rework.');
  for (const [parent, child] of [['move-parent', 'move-parent-child'], ['move-parent-plan', 'move-parent-plan-child']]) {
    await ledgerOkHere(a, 'task', 'new', child, '--goal', 'One part of it.');
    await ledgerOkHere(a, 'tree', 'add', parent, child);
  }

  for (const parent of ['move-parent', 'move-parent-plan']) {
    const message = failed(await runHere(a, ['task', 'move', parent, '--to', 'machine-b']));
    assert.match(message, new RegExp(`${parent} is a parent task`), message);
    assert.match(message, /ledger task move <child> --to machine-b/, message);
    const { pick, reason } = await movePick(a, parent);
    assert.equal(pick, null, parent);
    assert.match(reason ?? '', new RegExp(`${parent} is a parent task`));
    assert.match(reason ?? '', /ledger task move <child> --to <host>/);
  }
  assert.equal(remoteCommit(a, 'move-parent'), '', 'the branch was pushed');
  await unmoved(a, 'move-parent');
});

test('on a machine with no host label, a moved task is on the machine its record names, never moved here, as ledger go there refuses it', async (t) => {
  const slug = 'move-no-label';
  const { a } = await startedOnA(t, slug);
  await ledgerOkHere(a, 'task', 'move', slug, '--to', 'machine-b');
  settingsOf(a, { host: 'not a host label' });

  for (const args of [['task', 'claim', slug, '--session', 'a-session'], ['go', slug, '--session', 'a-session']]) {
    const message = failed(await runHere(a, args));

    assert.doesNotMatch(message, /moved here/, message);
    assert.match(message, /on machine-b, which is not on this machine/, message);
  }
});

// ---------------------------------------------------------------------------------------------------- from A to B

/** Writes the host record of `m`, as a session start there does. */
const hostRecordOf = async (m: Machine): Promise<string> => hookContextHere(m, m.app, { ...quietEnv(m), LEDGER_TEST_NO_HOST_RECORD: '' });

/**
 * Machines A and B on git storage, each knowing the other by its host record; A started `slug` in T3 thread thread-a for
 * session a-session and committed on its branch; both synced since.
 */
async function onAAndB(t: TestContext, slug: string): Promise<{ a: Machine; b: Machine; commit: string }> {
  const a = machine(t, remote(t));
  await setUpHere(a);
  settingsOf(a, { storage: 'git', host: 'machine-a' });
  await hostRecordOf(a);
  await ledgerOkHere(a, 'task', 'new', slug, '--goal', 'Users cannot log in.');
  assert.equal((await runHere(a, ['go', slug, '--session', 'a-session'], { env: inT3(a, 'thread-a', 'env-a') })).status, 0);
  const commit = commitWork(a, slug);
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, a.bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  settingsOf(b, { storage: 'git', host: 'machine-b' });
  await hostRecordOf(b);
  await ledgerOkHere(b, 'store', 'sync');
  await ledgerOkHere(a, 'store', 'sync');
  return { a, b, commit };
}

/** As onAAndB, and then A moved `slug` to B; both synced since. */
async function movedToB(t: TestContext, slug: string): Promise<{ a: Machine; b: Machine; commit: string }> {
  const machines = await onAAndB(t, slug);
  const { a, b } = machines;
  await ledgerOkHere(a, 'task', 'move', slug, '--to', 'machine-b');
  await ledgerOkHere(a, 'store', 'sync');
  await ledgerOkHere(b, 'store', 'sync');
  return machines;
}

test('after A moves a task to B, ledger go on B makes its worktree at the pushed commit and B\'s session holds it', async (t) => {
  const slug = 'move-to-b';
  const { b, commit } = await movedToB(t, slug);

  const ran = await runHere(b, ['go', slug, '--session', 'b-session'], { env: inT3(b, 'thread-b', 'env-b') });

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.match(ran.stdout, /moved +from machine-a/);
  assert.match(ran.stdout, /took over from session a-session/);
  const worktree = worktreeOf(b, slug);
  assert.ok(existsSync(worktree), `no worktree on B:\n${ran.stdout}`);
  assert.equal(git(b.h, worktree, 'rev-parse', 'HEAD'), commit);
  assert.equal(git(b.h, worktree, 'branch', '--show-current'), slug);
  const text = await shown(b, slug);
  const { location } = parseLedger(text);
  assert.equal(location.host, 'machine-b', text);
  assert.equal(location.worktree, worktree, text);
  assert.equal(location.thread, 'thread-b', text);
  assert.equal(location.environment, 'env-b', text);
  assert.equal(location.moved, undefined, text);
  assert.equal(location.claim?.session, 'b-session', text);
});

test('ledger go on B fast-forwards a branch of the moved task that B has behind the pushed commit', async (t) => {
  const slug = 'move-behind';
  const { b, commit } = await movedToB(t, slug);
  git(b.h, b.app, 'branch', slug, 'origin/main');

  const ran = await runHere(b, ['go', slug, '--session', 'b-session']);

  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(git(b.h, worktreeOf(b, slug), 'rev-parse', 'HEAD'), commit);
});

test('ledger go on B refuses a branch of the moved task that B has with commits the pushed branch lacks, and changes nothing', async (t) => {
  const slug = 'move-diverged';
  const { b } = await movedToB(t, slug);
  git(b.h, b.app, 'commit', '--quiet', '--allow-empty', '-m', 'Only on B');
  git(b.h, b.app, 'branch', slug, 'HEAD');

  const message = failed(await runHere(b, ['go', slug, '--session', 'b-session']));

  assert.match(message, new RegExp(`branch ${slug} .* has commits that origin/${slug} lacks`));
  assert.equal(existsSync(worktreeOf(b, slug)), false, 'a worktree was made');
  const { location } = parseLedger(await shown(b, slug));
  assert.equal(location.moved?.from, 'machine-a');
  assert.equal(location.claim?.session, 'a-session');
});

test('before ledger go on B, ledger task claim and park on B say the task was moved here from A, and to run ledger go', async (t) => {
  const slug = 'move-hint';
  const { b } = await movedToB(t, slug);

  for (const args of [['task', 'claim', slug, '--session', 'b-session'], ['task', 'park', slug, '--reason', 'Waits for design.']]) {
    const message = failed(await runHere(b, args));

    assert.match(message, new RegExp(`${slug} was moved here from machine-a`), message);
    assert.match(message, new RegExp(`ledger go ${slug}\\b`), message);
    assert.doesNotMatch(message, /Work on it there/);
  }
});

test('ledger go on B refuses a moved task whose pushed branch lacks the commit the move names, and changes nothing', async (t) => {
  const slug = 'move-branch-rewound';
  const { a, b } = await movedToB(t, slug);
  git(a.h, a.app, 'push', '--quiet', '--force', 'origin', `origin/main:refs/heads/${slug}`);

  const message = failed(await runHere(b, ['go', slug, '--session', 'b-session']));

  assert.match(message, new RegExp(`origin/${slug} does not have the commit`), message);
  assert.equal(existsSync(worktreeOf(b, slug)), false, 'a worktree was made');
  const { location } = parseLedger(await shown(b, slug));
  assert.equal(location.moved?.from, 'machine-a');
  assert.equal(location.claim?.session, 'a-session');
});

test('ledger go on B refuses a moved task whose branch origin no longer has, makes no worktree, and changes nothing', async (t) => {
  const slug = 'move-branch-gone';
  const { a, b } = await movedToB(t, slug);
  git(a.h, a.app, 'push', '--quiet', 'origin', '--delete', slug);

  const message = failed(await runHere(b, ['go', slug, '--session', 'b-session']));

  assert.match(message, new RegExp(`Could not fetch the branch ${slug}`), message);
  assert.equal(existsSync(worktreeOf(b, slug)), false, 'a worktree was made');
  const { location } = parseLedger(await shown(b, slug));
  assert.equal(location.moved?.from, 'machine-a');
  assert.equal(location.claim?.session, 'a-session');
});

/** A store of `m` that notes each text it writes to the active record of `slug`, in order, in `written`. */
function notingWrites(t: TestContext, m: Machine, slug: string): { store: LedgerStore; written: string[] } {
  const real = openStore(ledgerPaths(m.h), 'git', { backgroundSync: false });
  t.after(() => real.close?.());
  const written: string[] = [];
  const update: LedgerStore['active']['update'] = (repo, name, change) =>
    real.active.update(repo, name, (text) => {
      const changed = change(text);
      if (name === slug && changed !== undefined) written.push(changed);
      return changed;
    });
  return { store: { ...real, active: { ...real.active, update } }, written };
}

test('ledger go on B ends the move in the same record write that gives B\'s session the claim, so no record is left moved in and held by A\'s session', async (t) => {
  const slug = 'move-one-write';
  const { b } = await movedToB(t, slug);
  const { store, written } = notingWrites(t, b, slug);

  const ran = await runHere(b, ['go', slug, '--session', 'b-session'], { store });

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.ok(written.length > 0, 'go wrote no record');
  for (const text of written) {
    const { moved, claim } = parseLedger(text).location;
    assert.ok(moved !== undefined || claim?.session === 'b-session', `a write ended the move while ${claim?.session ?? 'no session'} held the claim:\n${text}`);
  }
});

test('ledger go on B refuses a moved task when B fails what it requires, exits 6, makes no worktree, and changes nothing', async (t) => {
  const slug = 'move-arrive-unmet';
  const { a, b } = await onAAndB(t, slug);
  await ledgerOkHere(a, 'task', 'requires', slug, 'xcode>=27.3');
  await ledgerOkHere(a, 'task', 'move', slug, '--to', 'machine-b');
  await ledgerOkHere(a, 'store', 'sync');
  await ledgerOkHere(b, 'store', 'sync');

  const message = needsOperator(await runHere(b, ['go', slug, '--session', 'b-session'], { env: { ...quietEnv(b), LEDGER_TEST_XCODE: '27.2' } }));

  assert.match(message, /needs xcode>=27\.3, has 27\.2/);
  assert.equal(existsSync(worktreeOf(b, slug)), false, 'a worktree was made');
  const { location } = parseLedger(await shown(b, slug));
  assert.equal(location.moved?.from, 'machine-a');
  assert.equal(location.claim?.session, 'a-session');

  const ran = await runHere(b, ['go', slug, '--session', 'b-session'], { env: { ...quietEnv(b), LEDGER_TEST_XCODE: '27.3' } });
  assert.equal(ran.status, 0, ran.stderr);
  assert.ok(existsSync(worktreeOf(b, slug)), 'no worktree on B');
});

test('ledger go on B with no session known ends the move and makes the worktree, and the claim of A\'s session stays', async (t) => {
  const slug = 'move-no-session';
  const { b, commit } = await movedToB(t, slug);

  const ran = await runHere(b, ['go', slug]);

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(b.h, worktreeOf(b, slug), 'rev-parse', 'HEAD'), commit);
  const { location } = parseLedger(await shown(b, slug));
  assert.equal(location.moved, undefined);
  assert.equal(location.worktree, worktreeOf(b, slug));
  assert.equal(location.claim?.session, 'a-session');
});

for (const [kind, slug, before] of [
  ['a branch B did not have', 'move-hook-new-branch', (): void => {}],
  ['a branch B had', 'move-hook-old-branch', (b: Machine, branch: string): void => void git(b.h, b.app, 'branch', branch, 'origin/main')],
] as const) {
  test(`ledger go on B removes the worktree it made on ${kind} when git fails after making it, and changes nothing`, async (t) => {
    const { b } = await movedToB(t, slug);
    before(b, slug);
    const branchBefore = git(b.h, b.app, 'branch', '--list', slug);
    const hook = path.join(b.app, '.git/hooks/post-checkout');
    mkdirSync(path.dirname(hook), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\necho "post-checkout refused" >&2\nexit 1\n');
    chmodSync(hook, 0o755);

    const message = failed(await runHere(b, ['go', slug, '--session', 'b-session']));

    assert.match(message, /post-checkout refused/, message);
    assert.equal(existsSync(worktreeOf(b, slug)), false, 'the worktree is left');
    assert.equal(git(b.h, b.app, 'branch', '--list', slug), branchBefore, 'the branch changed');
    const { location } = parseLedger(await shown(b, slug));
    assert.equal(location.moved?.from, 'machine-a');
    assert.equal(location.claim?.session, 'a-session');
  });
}

test('ledger go on B deletes the branch it made when git fails before it makes the worktree folder, and changes nothing', async (t) => {
  const slug = 'move-no-folder';
  const { b } = await movedToB(t, slug);
  // git lists a worktree at the task's path whose folder is gone, so git worktree add fails after it made the branch.
  git(b.h, b.app, 'worktree', 'add', '--quiet', '-b', `${slug}-other`, worktreeOf(b, slug));
  rmSync(worktreeOf(b, slug), { recursive: true, force: true });

  const message = failed(await runHere(b, ['go', slug, '--session', 'b-session']));

  assert.match(message, /already registered worktree/, message);
  assert.equal(git(b.h, b.app, 'branch', '--list', slug), '', 'the branch git made is left');
  const { location } = parseLedger(await shown(b, slug));
  assert.equal(location.moved?.from, 'machine-a');
  assert.equal(location.claim?.session, 'a-session');
});

test('ledger go on B takes up the worktree B has of the task branch at a path of its own, fast-forwarded, and names that path', async (t) => {
  const slug = 'move-own-path';
  const { b, commit } = await movedToB(t, slug);
  const own = path.join(b.h, 'elsewhere', slug);
  git(b.h, b.app, 'branch', slug, 'origin/main');
  git(b.h, b.app, 'worktree', 'add', '--quiet', own, slug);

  const ran = await runHere(b, ['go', slug, '--session', 'b-session']);

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(b.h, own, 'rev-parse', 'HEAD'), commit);
  assert.equal(existsSync(worktreeOf(b, slug)), false, 'a second worktree was made');
  const { location } = parseLedger(await shown(b, slug));
  assert.equal(location.worktree, own);
  assert.equal(location.moved, undefined);
  assert.equal(location.claim?.session, 'b-session');
});

test('ledger go on B refuses the worktree B has of the task branch when another task on B names it, and changes nothing', async (t) => {
  const slug = 'move-held-path';
  const { b } = await movedToB(t, slug);
  const held = path.join(b.h, 'elsewhere', slug);
  git(b.h, b.app, 'branch', slug, 'origin/main');
  git(b.h, b.app, 'worktree', 'add', '--quiet', held, slug);
  ok(await runHere(b, ['task', 'new', '--here', 'move-holder'], { cwd: held }));

  const ran = await runHere(b, ['go', slug, '--session', 'b-session']);

  assert.notEqual(ran.status, 0, ran.stdout);
  assert.match(ran.stderr, /move-holder/);
  assert.equal(existsSync(worktreeOf(b, slug)), false, 'a worktree was made');
  const location = await locationOf(b, slug);
  assert.notEqual(location.moved, undefined);
  assert.equal(location.claim?.session, 'a-session');
  assert.equal((await locationOf(b, 'move-holder')).worktree, held);
});

// ------------------------------------------------------------------------------------------------- store timing

/** Moves the store's remote away, so that every sync of `m` fails. */
const storeUnreachable = (m: Machine): void => renameSync(m.bare, `${m.bare}.away`);

test('ledger task move pushes the store before it returns, so B sees the move on its next pull', async (t) => {
  const slug = 'move-store-pushed';
  const { a, b } = await onAAndB(t, slug);

  await ledgerOkHere(a, 'task', 'move', slug, '--to', 'machine-b');
  await ledgerOkHere(b, 'store', 'pull');

  const { location } = parseLedger(await shown(b, slug));
  assert.equal(location.host, 'machine-b');
  assert.equal(location.moved?.from, 'machine-a');
});

test('ledger task move whose store push fails still moves the task, and says B must wait for the store sync, and why', async (t) => {
  const slug = 'move-store-unpushed';
  const { a } = await onAAndB(t, slug);
  storeUnreachable(a);

  const ran = await runHere(a, ['task', 'move', slug, '--to', 'machine-b', '--json']);

  assert.equal(ran.status, 0, ran.stderr);
  const result = JSON.parse(ran.stdout) as { ok: boolean; to: string; unsynced?: string };
  assert.equal(result.to, 'machine-b');
  assert.ok(result.unsynced !== undefined && result.unsynced !== '', ran.stdout);
  assert.equal((await locationOf(a, slug)).host, 'machine-b');
});

test('ledger task move without --json says when the store did not sync, and that B must wait for it', async (t) => {
  const slug = 'move-store-unpushed-text';
  const { a } = await onAAndB(t, slug);
  storeUnreachable(a);

  const ran = await runHere(a, ['task', 'move', slug, '--to', 'machine-b']);

  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /store/);
  assert.match(ran.stdout, /machine-b cannot see the move until/);
  assert.match(ran.stdout, /ledger store sync/);
});

test('ledger task move on a store with no remote moves the task, and says B sees the move only if it shares this store', async (t) => {
  const slug = 'move-local-store';
  const { a } = await startedOnA(t, slug);

  const ran = await runHere(a, ['task', 'move', slug, '--to', 'machine-b', '--json']);

  assert.equal(ran.status, 0, ran.stderr);
  const result = JSON.parse(ran.stdout) as { unsynced?: string; localStore?: string };
  assert.equal(result.unsynced, undefined, ran.stdout);
  assert.match(result.localStore ?? '', /no remote/, ran.stdout);
  assert.match(result.localStore ?? '', /machine-b sees the move only if it shares this store/, ran.stdout);
  assert.equal((await locationOf(a, slug)).host, 'machine-b');
});

test('ledger task move without --json on a store with no remote says B sees the move only if it shares this store', async (t) => {
  const slug = 'move-local-store-text';
  const { a } = await startedOnA(t, slug);

  const ran = await runHere(a, ['task', 'move', slug, '--to', 'machine-b']);

  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /machine-b sees the move only if it shares this store/);
  assert.match(ran.stdout, new RegExp(`On machine-b, run: ledger go ${slug}`));
});

test('ledger go on B pulls the store once when the task names another machine, and so takes a move B has not pulled yet', async (t) => {
  const slug = 'move-go-pulls';
  const { a, b, commit } = await onAAndB(t, slug);
  await ledgerOkHere(a, 'task', 'move', slug, '--to', 'machine-b');
  await ledgerOkHere(a, 'store', 'sync');

  const ran = await runHere(b, ['go', slug, '--session', 'b-session']);

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(b.h, worktreeOf(b, slug), 'rev-parse', 'HEAD'), commit);
  assert.equal((await locationOf(b, slug)).claim?.session, 'b-session');
});

/** The commit the store clone of `m` is at. */
const storeHead = (m: Machine): string => git(m.h, m.clone, 'rev-parse', 'HEAD');

test('ledger go on B of a task active on A and never moved pulls the store once, and still refuses it', async (t) => {
  const slug = 'move-pull-other';
  const { a, b } = await onAAndB(t, slug);
  await ledgerOkHere(a, 'task', 'new', `${slug}-later`, '--goal', 'Written on A since B last pulled.');
  await ledgerOkHere(a, 'store', 'sync');

  const message = failed(await runHere(b, ['go', slug, '--session', 'b-session']));

  assert.match(message, /on machine-a, which is not on this machine/, message);
  assert.equal(storeHead(b), storeHead(a), 'go did not pull the store');
});

for (const [kind, slug, spoil] of [
  [
    'that is lost',
    'move-no-pull-lost',
    async (a: Machine, lost: string): Promise<void> => {
      git(a.h, a.app, 'worktree', 'remove', '--force', worktreeOf(a, lost));
      await ledgerOkHere(a, 'store', 'repair', lost, '--lost');
    },
  ],
  ['whose worktree is gone', 'move-no-pull-gone', async (a: Machine, gone: string): Promise<void> => void git(a.h, a.app, 'worktree', 'remove', '--force', worktreeOf(a, gone))],
  [
    'whose worktree is gone and whose record names no host',
    'move-no-pull-hostless',
    async (a: Machine, hostless: string): Promise<void> => {
      git(a.h, a.app, 'worktree', 'remove', '--force', worktreeOf(a, hostless));
      const store = openStore(ledgerPaths(a.h), 'git', { backgroundSync: false });
      assert.ok(store.active.update(APP_KEY, hostless, (text) => setLocationBullet(text, 'host', undefined)));
      store.close?.();
      await ledgerOkHere(a, 'store', 'sync');
    },
  ],
] as const) {
  test(`ledger go on A of its task ${kind} refuses it with no pull of the store, as the record names no other machine`, async (t) => {
    const { a, b } = await onAAndB(t, slug);
    await spoil(a, slug);
    await ledgerOkHere(b, 'task', 'new', `${slug}-on-b`, '--goal', 'Written on B since A last pulled.');
    await ledgerOkHere(b, 'store', 'sync');
    const before = storeHead(a);

    const ran = await runHere(a, ['go', slug, '--session', 'a2-session']);

    assert.notEqual(ran.status, 0, `go started the task:\n${ran.stdout}`);
    assert.equal(storeHead(a), before, 'go pulled the store');
  });
}

// ------------------------------------------------------------------------------------------- back from B to A

/** As movedToB, then go on B, a commit there, and a move back to A; both synced since. Gives B's commit. */
async function backOnA(t: TestContext, slug: string): Promise<{ a: Machine; b: Machine; commit: string }> {
  const { a, b } = await movedToB(t, slug);
  await ledgerOkHere(b, 'go', slug, '--session', 'b-session');
  const commit = commitWork(b, slug, 'more.txt');
  await ledgerOkHere(b, 'task', 'move', slug, '--to', 'machine-a');
  await ledgerOkHere(b, 'store', 'sync');
  await ledgerOkHere(a, 'store', 'sync');
  return { a, b, commit };
}

test('a task moved from A to B and back to A takes up its old worktree on A, fast-forwarded to the commit B pushed', async (t) => {
  const slug = 'move-round-trip';
  const { a, commit } = await backOnA(t, slug);

  const ran = await runHere(a, ['go', slug, '--session', 'a2-session'], { env: inT3(a, 'thread-a2', 'env-a') });

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  const worktree = worktreeOf(a, slug);
  assert.equal(git(a.h, worktree, 'rev-parse', 'HEAD'), commit);
  assert.equal(git(a.h, worktree, 'branch', '--show-current'), slug);
  const { location } = parseLedger(await shown(a, slug));
  assert.equal(location.host, 'machine-a');
  assert.equal(location.worktree, worktree);
  assert.equal(location.thread, 'thread-a2');
  assert.equal(location.moved, undefined);
  assert.equal(location.claim?.session, 'a2-session');
});

for (const [kind, spoil, pattern] of [
  ['uncommitted files', (a: Machine, slug: string) => writeFileSync(path.join(worktreeOf(a, slug), 'fix.txt'), 'changed\n'), /worktree \S+ has uncommitted or untracked files/],
  ['commits B never had', (a: Machine, slug: string) => void commitWork(a, slug, 'only-a.txt'), /branch \S+ in \S+ has commits that origin\/\S+ lacks/],
] as const) {
  test(`a task moved back to A refuses its old worktree on A with ${kind}, and changes nothing`, async (t) => {
    const slug = `move-back-${kind.split(' ')[0]}`;
    const { a } = await backOnA(t, slug);
    spoil(a, slug);
    const head = git(a.h, worktreeOf(a, slug), 'rev-parse', 'HEAD');

    const message = failed(await runHere(a, ['go', slug, '--session', 'a2-session']));

    assert.match(message, pattern);
    assert.equal(git(a.h, worktreeOf(a, slug), 'rev-parse', 'HEAD'), head, 'the worktree moved');
    const { location } = parseLedger(await shown(a, slug));
    assert.equal(location.moved?.from, 'machine-b');
    assert.equal(location.claim?.session, 'b-session');
  });
}

test('before ledger go on A, a task moved back to A refuses claim and park there and says to run ledger go, though its old worktree on A is there', async (t) => {
  const slug = 'move-back-hint';
  const { a } = await backOnA(t, slug);
  assert.ok(existsSync(worktreeOf(a, slug)), 'the old worktree on A is gone');

  for (const args of [['task', 'claim', slug, '--session', 'a2-session'], ['task', 'park', slug, '--reason', 'Waits for design.']]) {
    const message = failed(await runHere(a, args));

    assert.match(message, new RegExp(`${slug} was moved here from machine-b`), message);
    assert.match(message, new RegExp(`ledger go ${slug}\\b`), message);
  }
  assert.equal((await locationOf(a, slug)).claim?.session, 'b-session');
});

// ------------------------------------------------------------------------------------------ undo a stuck move

test('ledger task move on B, before ledger go there, hands a task moved to B on to a third machine, and pushes nothing', async (t) => {
  const slug = 'move-on-again';
  const { b, commit } = await movedToB(t, slug);
  const store = openStore(ledgerPaths(b.h), 'git', { backgroundSync: false });
  store.hosts.write({ host: 'machine-c', claims: [], repos: {}, writtenAt: new Date().toISOString() });
  store.close?.();

  const ran = await runHere(b, ['task', 'move', slug, '--to', 'machine-c', '--json']);

  assert.equal(ran.status, 0, ran.stderr);
  const text = await shown(b, slug);
  const { location } = parseLedger(text);
  assert.equal(location.host, 'machine-c', text);
  assert.equal(location.moved?.from, 'machine-b', text);
  assert.equal(location.moved?.commit, commit, text);
  assert.equal(location.branch, slug, text);
  assert.equal(existsSync(worktreeOf(b, slug)), false, 'a worktree was made on B');
  assert.equal(remoteCommit(b, slug), commit, 'the branch on origin changed');
});

test('ledger task move on B, before ledger go there, hands a task moved to B back to A, where ledger go takes up its old worktree', async (t) => {
  const slug = 'move-undo';
  const { a, b, commit } = await movedToB(t, slug);

  await ledgerOkHere(b, 'task', 'move', slug, '--to', 'machine-a');
  const ran = await runHere(a, ['go', slug, '--session', 'a2-session']);

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(a.h, worktreeOf(a, slug), 'rev-parse', 'HEAD'), commit);
  const { location } = parseLedger(await shown(a, slug));
  assert.equal(location.host, 'machine-a');
  assert.equal(location.moved, undefined);
  assert.equal(location.claim?.session, 'a2-session');
});

test('on B, before ledger go there, dispatch pick --move gives a task moved to B as one to move on, which ledger task move then hands back to A', async (t) => {
  const slug = 'move-pick-here';
  const { b, commit } = await movedToB(t, slug);

  const picked = await movePick(b, slug);

  assert.notEqual(picked.pick, null, JSON.stringify(picked));
  assert.equal(picked.task?.slug, slug);
  assert.equal(picked.movedTo, undefined, 'the pick names B, this machine, as the machine a move handed the task to');
  const ran = await runHere(b, ['task', 'move', slug, '--to', 'machine-a', '--json']);
  assert.equal(ran.status, 0, ran.stderr);
  const result = JSON.parse(ran.stdout) as { unsynced?: string; localStore?: string };
  assert.deepEqual({ unsynced: result.unsynced, localStore: result.localStore }, { unsynced: undefined, localStore: undefined }, ran.stdout);
  assert.equal((await locationOf(b, slug)).host, 'machine-a');
  assert.equal(remoteCommit(b, slug), commit, 'the branch on origin changed');
});

// ------------------------------------------------------------------------------------------- dispatch pick --move

test('ledger dispatch pick --move picks a machine for an active task here, and names the host a move already handed it to', async (t) => {
  const slug = 'move-pick';
  const { a } = await startedOnA(t, slug);
  await ledgerOkHere(a, 'task', 'new', 'move-pick-backlog', '--goal', 'Not started.');

  const before = await movePick(a, slug);
  assert.notEqual(before.pick, null, JSON.stringify(before));
  assert.equal(before.task?.slug, slug);
  assert.equal(before.movedTo, undefined);
  assert.equal((JSON.parse(await ledgerOkHere(a, 'dispatch', 'pick', slug, '--json')) as MovePick).pick, null, 'a pick without --move picks for the backlog only');

  await ledgerOkHere(a, 'task', 'move', slug, '--to', 'machine-b');
  const after = await movePick(a, slug);
  assert.notEqual(after.pick, null, JSON.stringify(after));
  assert.equal(after.task?.slug, slug);
  assert.equal(after.movedTo, 'machine-b');

  const backlog = await movePick(a, 'move-pick-backlog');
  assert.equal(backlog.pick, null);
  assert.match(backlog.reason ?? '', /backlog/);
});

test('ledger go <slug>@<key> on B, as the T3 thread a move starts runs it, makes the worktree of the moved task', async (t) => {
  const slug = 'move-by-key';
  const { a, b, commit } = await movedToB(t, slug);
  const { task } = await movePick(a, slug);
  assert.ok(task !== undefined);
  // The record's main is A's checkout, which B on a disk of its own cannot see.
  rmSync(a.app, { recursive: true, force: true });

  const ran = await runHere(b, ['go', `${slug}@${task.key}`, '--session', 'b-session']);

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(b.h, worktreeOf(b, slug), 'rev-parse', 'HEAD'), commit);
  assert.equal((await locationOf(b, slug)).claim?.session, 'b-session');
});

test('ledger go <slug>@<key> on B uses B\'s own checkout for a moved task, not A\'s checkout that its record names', async (t) => {
  const slug = 'move-own-checkout';
  const { a, b, commit } = await movedToB(t, slug);
  const { task } = await movePick(a, slug);
  assert.ok(task !== undefined);

  // A's checkout, and the worktree the task left there, are on this disk too, as on a disk that both machines share.
  const ran = await runHere(b, ['go', `${slug}@${task.key}`, '--session', 'b-session'], { cwd: b.h });

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(b.h, worktreeOf(b, slug), 'rev-parse', 'HEAD'), commit);
  assert.equal((await locationOf(b, slug)).worktree, worktreeOf(b, slug));
});

test('ledger go <slug>@<key> on B with no checkout of the repo clones it, then makes the worktree of the moved task in the clone', async (t) => {
  const slug = 'move-clone';
  const { a, b, commit } = await movedToB(t, slug);
  const { task } = await movePick(a, slug);
  assert.ok(task !== undefined);
  settingsOf(b, { storage: 'git', host: 'machine-b', reposFolder: '~/src' });
  // B on a disk of its own cannot see A's checkout, and B has none of its own.
  rmSync(a.app, { recursive: true, force: true });
  rmSync(b.app, { recursive: true, force: true });
  const clone = path.join(b.h, 'src', 'app');

  const ran = await runHere(b, ['go', `${slug}@${task.key}`, '--session', 'b-session'], { cwd: b.h });

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.match(ran.stdout, new RegExp(`cloned .* ${clone}`));
  const worktree = path.join(clone, '.claude/worktrees', slug);
  assert.equal(git(b.h, worktree, 'rev-parse', 'HEAD'), commit);
  const { location } = parseLedger(ok(await runHere(b, ['show', slug], { cwd: clone })));
  assert.equal(location.worktree, worktree);
  assert.equal(location.moved, undefined);
  // A go that runs outside the repo claims nothing, as with no session known, so the claim A kept stays.
  assert.equal(location.claim?.session, 'a-session');
});

test('for a task active on A that was never moved, dispatch pick on B fails as ledger go would, and dispatch pick --move gives the same reason', async (t) => {
  const slug = 'move-pick-elsewhere';
  const { b } = await onAAndB(t, slug);

  const plain = await runHere(b, ['dispatch', 'pick', slug, '--json']);
  const moving = await movePick(b, slug);

  assert.equal(plain.status, 1, plain.stdout);
  const { ok: picked, error } = JSON.parse(plain.stdout) as { ok: boolean; error: string };
  assert.equal(picked, false);
  assert.match(error, /on machine-a, which is not on this machine/);
  assert.equal(moving.pick, null);
  assert.equal(moving.reason, error);
});

// ------------------------------------------------------------------------------------------------- store repair

test('ledger store repair on B passes by a task moved to B that ledger go there has not taken up, and offers no --lost for it', async (t) => {
  const slug = 'move-repair';
  const { a, b } = await movedToB(t, slug);
  // B on a disk of its own cannot see the worktree the task left on A.
  rmSync(a.app, { recursive: true, force: true });

  const ran = await runHere(b, ['store', 'repair']);

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.doesNotMatch(ran.stdout, new RegExp(slug));
  assert.doesNotMatch(ran.stdout, /--lost/);
});

// ------------------------------------------------------------------------------------------------- the moved mark

test('a moved mark names a commit of 7 to 64 hex digits, as git gives in a SHA-1 or a SHA-256 repo', () => {
  const at = '2026-12-10T10:00:00.000Z';
  const mark = (commit: string) => parseMoved(`from machine-a at ${at}, branch ${commit}`);

  for (const commit of ['abc1234', 'a'.repeat(40), 'a'.repeat(64)]) assert.deepEqual(mark(commit), { from: 'machine-a', at, commit });
  for (const commit of ['abc123', 'a'.repeat(65)]) assert.equal(mark(commit), undefined, commit);
});

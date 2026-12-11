import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setLocationBullet } from '../tools/ledger/edit.js';
import { parseLedger } from '../tools/ledger/format.js';
import { git, ok } from './ledger-core-fixtures.js';
import { failed, ledgerOkHere, needsOperator, runHere } from './ledger-git-fixtures.js';
import {
  worktreeOf,
  settingsOf,
  shown,
  locationOf,
  remoteCommit,
  remoteCommitWithGit,
  inT3,
  hostRecord,
  repoOf,
  originOf,
  addCommit,
  startedOnA,
  startedOnAWithGit,
  movePick,
  movedToB,
  movedToBWithGit,
} from './ledger-task-move-shared.js';
import type { MemoryMachine } from './memory-fixtures.js';

/** Fails unless the record of `slug` on `m` is as a start on machine-a left it. */
async function unmoved(m: MemoryMachine, slug: string): Promise<void> {
  const text = await shown(m, slug);
  const { location } = parseLedger(text);
  assert.equal(location.host, 'machine-a', text);
  assert.equal(location.moved, undefined, text);
  assert.doesNotMatch(text, /Moved from/);
}

// ---------------------------------------------------------------------------------------------------------- on machine A

test('ledger task move pushes the branch, names the new host, marks the move, keeps the claim and leaves a note', async (t) => {
  const slug = 'move-pushes';
  const { a, commit } = await startedOnAWithGit(t, slug);

  const ran = await runHere(a, ['task', 'move', slug, '--to', 'machine-b', '--json']);

  assert.equal(ran.status, 0, ran.stderr);
  const result = JSON.parse(ran.stdout) as { ok: boolean; slug: string; from: string; to: string; branch: string; commit: string };
  assert.deepEqual({ ok: result.ok, slug: result.slug, from: result.from, to: result.to, branch: result.branch, commit: result.commit }, { ok: true, slug, from: 'machine-a', to: 'machine-b', branch: slug, commit });
  assert.equal(remoteCommitWithGit(a, slug), commit, 'the origin does not have the branch at the commit');
  const text = await ledgerOkHere(a, 'show', slug);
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

  const ran = await a.run(a.app, 'task', 'move', slug, '--to', 'Machine-B');

  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /machine-b/);
  assert.match(ran.stdout, new RegExp(`ledger go ${slug}\\b`));
  assert.equal((await locationOf(a, slug)).host, 'machine-b');
});

test('ledger task move refuses a worktree with uncommitted or untracked files, lists them, and changes nothing', async (t) => {
  const slug = 'move-dirty';
  const { a } = await startedOnA(t, slug);
  const worktree = repoOf(a).worktrees?.find(({ path: at }) => at === worktreeOf(a, slug)) ?? assert.fail('no worktree');
  worktree.status = [' M fix.txt', '?? notes.txt'];

  const message = failed(await a.run(a.app, 'task', 'move', slug, '--to', 'machine-b'));

  assert.match(message, /fix\.txt/);
  assert.match(message, /notes\.txt/);
  assert.equal(remoteCommit(a, slug), '', 'the branch was pushed');
  await unmoved(a, slug);
});

test('ledger task move refuses a host with no host record and names the known hosts', async (t) => {
  const slug = 'move-unknown-host';
  const { a } = await startedOnA(t, slug);

  const message = failed(await a.run(a.app, 'task', 'move', slug, '--to', 'nowhere'));

  assert.match(message, /nowhere/);
  assert.match(message, /machine-b/);
  assert.equal(remoteCommit(a, slug), '', 'the branch was pushed');
  await unmoved(a, slug);
});

test('ledger task move refuses this machine as the new host', async (t) => {
  const slug = 'move-same-host';
  const { a } = await startedOnA(t, slug);

  const message = failed(await a.run(a.app, 'task', 'move', slug, '--to', 'machine-a'));

  assert.match(message, /machine-a/);
  assert.match(message, /this machine/);
  await unmoved(a, slug);
});

test('ledger task move refuses a backlog task and a parked task', async (t) => {
  const { a } = await startedOnA(t, 'move-parked');
  ok(await a.run(a.app, 'task', 'new', 'move-backlog', '--goal', 'Not started.'));
  ok(await a.run(a.app, 'task', 'park', 'move-parked', '--reason', 'Waits for design.'));

  assert.match(failed(await a.run(a.app, 'task', 'move', 'move-backlog', '--to', 'machine-b')), /backlog/);
  assert.match(failed(await a.run(a.app, 'task', 'move', 'move-parked', '--to', 'machine-b')), /parked/);
  assert.equal(remoteCommit(a, 'move-parked'), '', 'the branch was pushed');
});

test('ledger task move refuses a task that is on another machine, as after its move', async (t) => {
  const slug = 'move-twice';
  const { a } = await startedOnA(t, slug);
  ok(await a.run(a.app, 'task', 'move', slug, '--to', 'machine-b'));

  const message = failed(await a.run(a.app, 'task', 'move', slug, '--to', 'machine-b'));

  assert.match(message, /not on this machine/);
});

test('ledger task move gives git\'s error when the push fails, and changes nothing', async (t) => {
  const slug = 'move-push-fails';
  const { a } = await startedOnAWithGit(t, slug);
  const nowhere = path.join(a.h, 'no-such-remote.git');
  git(a.h, a.app, 'remote', 'set-url', '--push', 'origin', nowhere);

  const message = failed(await runHere(a, ['task', 'move', slug, '--to', 'machine-b']));

  assert.ok(message.includes(nowhere), `git's error is missing:\n${message}`);
  const text = await ledgerOkHere(a, 'show', slug);
  const { location } = parseLedger(text);
  assert.equal(location.host, 'machine-a', text);
  assert.equal(location.moved, undefined, text);
  assert.doesNotMatch(text, /Moved from/);
});

test('ledger task move refuses a worktree on another branch than its record names, names both, and pushes nothing', async (t) => {
  const slug = 'move-other-branch';
  const { a } = await startedOnA(t, slug);
  const repo = repoOf(a);
  const worktree = repo.worktrees?.find(({ path: at }) => at === worktreeOf(a, slug)) ?? assert.fail('no worktree');
  repo.refs = { ...repo.refs, 'refs/heads/move-other-branch-side': repo.refs?.[`refs/heads/${slug}`] ?? assert.fail(`no branch ${slug}`) };
  worktree.branch = 'move-other-branch-side';

  const message = failed(await a.run(a.app, 'task', 'move', slug, '--to', 'machine-b'));

  assert.match(message, new RegExp(`on the branch move-other-branch-side, not on ${slug},`));
  assert.equal(remoteCommit(a, 'move-other-branch-side'), '', 'the other branch was pushed');
  assert.equal(remoteCommit(a, slug), '', 'the branch was pushed');
  await unmoved(a, slug);
});

test('ledger task move refuses a detached HEAD, and pushes nothing', async (t) => {
  const slug = 'move-detached';
  const { a, commit } = await startedOnA(t, slug);
  const worktree = repoOf(a).worktrees?.find(({ path: at }) => at === worktreeOf(a, slug)) ?? assert.fail('no worktree');
  delete worktree.branch;
  worktree.head = commit;

  const message = failed(await a.run(a.app, 'task', 'move', slug, '--to', 'machine-b'));

  assert.match(message, /detached/);
  assert.equal(remoteCommit(a, slug), '', 'the branch was pushed');
  await unmoved(a, slug);
});

test('ledger task move refuses a task whose record names no branch, and pushes nothing', async (t) => {
  const slug = 'move-no-branch';
  const { a, key } = await startedOnA(t, slug);
  assert.ok(a.store.active.update(key, slug, (text) => setLocationBullet(text, 'branch', undefined)));

  const message = failed(await a.run(a.app, 'task', 'move', slug, '--to', 'machine-b'));

  assert.match(message, /names no branch/);
  assert.equal(remoteCommit(a, slug), '', 'the branch was pushed');
  await unmoved(a, slug);
});

/** Writes the host record of machine-b on `m`, with `xcode` as its Xcode list, or with none when undefined. */
const machineBWith = (m: MemoryMachine, xcode: string[] | undefined): void => m.store.hosts.write(hostRecord('machine-b', xcode));

test('ledger task move refuses a host whose record fails what the task requires, exits 6, and pushes nothing', async (t) => {
  const slug = 'move-requires-unmet';
  const { a } = await startedOnA(t, slug);
  machineBWith(a, ['27.2']);
  ok(await a.run(a.app, 'task', 'requires', slug, 'xcode>=27.3'));

  const message = needsOperator(await a.run(a.app, 'task', 'move', slug, '--to', 'machine-b'));

  assert.match(message, /machine-b/);
  assert.match(message, /needs xcode>=27\.3, has 27\.2/);
  assert.equal(remoteCommit(a, slug), '', 'the branch was pushed');
  await unmoved(a, slug);
});

test('ledger task move refuses a task whose - requires: line does not read, exits 6, and pushes nothing', async (t) => {
  const slug = 'move-requires-bad';
  const { a, key } = await startedOnA(t, slug);
  machineBWith(a, ['27.3']);
  assert.ok(a.store.active.update(key, slug, (text) => setLocationBullet(text, 'requires', 'Xcode>=27.3')));

  const message = needsOperator(await a.run(a.app, 'task', 'move', slug, '--to', 'machine-b'));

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
    ok(await a.run(a.app, 'task', 'requires', slug, 'xcode>=27.3'));

    const ran = await a.run(a.app, 'task', 'move', slug, '--to', 'machine-b');

    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(remoteCommit(a, slug), commit);
    assert.equal((await locationOf(a, slug)).host, 'machine-b');
    if (xcode === undefined) assert.match(ran.stderr, /warning: .*machine-b.*xcode>=27\.3/);
    else assert.doesNotMatch(ran.stderr, /warning/);
  });
}

test('ledger task move and dispatch pick --move refuse a parent task, active or in the backlog, and say to move its child instead', async (t) => {
  const { a } = await startedOnA(t, 'move-parent');
  ok(await a.run(a.app, 'task', 'new', 'move-parent-plan', '--goal', 'Plan the login rework.'));
  for (const [parent, child] of [['move-parent', 'move-parent-child'], ['move-parent-plan', 'move-parent-plan-child']]) {
    ok(await a.run(a.app, 'task', 'new', child, '--goal', 'One part of it.'));
    ok(await a.run(a.app, 'tree', 'add', parent, child));
  }

  for (const parent of ['move-parent', 'move-parent-plan']) {
    const message = failed(await a.run(a.app, 'task', 'move', parent, '--to', 'machine-b'));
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
  ok(await a.run(a.app, 'task', 'move', slug, '--to', 'machine-b'));
  settingsOf(a, { host: 'not a host label' });

  for (const args of [['task', 'claim', slug, '--session', 'a-session'], ['go', slug, '--session', 'a-session']]) {
    const message = failed(await a.run(a.app, ...args));

    assert.doesNotMatch(message, /moved here/, message);
    assert.match(message, /on machine-b, which is not on this machine/, message);
  }
});

test('after A moves a task to B, ledger go on B makes its worktree at the pushed commit and B\'s session holds it', async (t) => {
  const slug = 'move-to-b';
  const { b, commit } = await movedToBWithGit(t, slug);

  const ran = await b.run(['go', slug, '--session', 'b-session'], inT3(b, 'thread-b', 'env-b'));

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.match(ran.stdout, /moved +from machine-a/);
  assert.match(ran.stdout, /took over from session a-session/);
  const worktree = worktreeOf(b, slug);
  assert.ok(existsSync(worktree), `no worktree on B:\n${ran.stdout}`);
  assert.equal(git(b.h, worktree, 'rev-parse', 'HEAD'), commit);
  assert.equal(git(b.h, worktree, 'branch', '--show-current'), slug);
  const text = ok(await b.run(['show', slug]));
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
  const { b, commit } = await movedToBWithGit(t, slug);
  git(b.h, b.app, 'branch', slug, 'origin/main');

  const ran = await b.run(['go', slug, '--session', 'b-session']);

  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(git(b.h, worktreeOf(b, slug), 'rev-parse', 'HEAD'), commit);
});

test('ledger go on B refuses a branch of the moved task that B has with commits the pushed branch lacks, and changes nothing', async (t) => {
  const slug = 'move-diverged';
  const { b } = await movedToB(t, slug);
  const repo = repoOf(b);
  const onlyOnB = addCommit(repo, repo.refs?.['refs/heads/main'] ?? assert.fail('no main'), 'only-on-b.txt');
  repo.refs = { ...repo.refs, 'refs/heads/main': onlyOnB, [`refs/heads/${slug}`]: onlyOnB };

  const message = failed(await b.run(b.app, 'go', slug, '--session', 'b-session'));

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
    const message = failed(await b.run(b.app, ...args));

    assert.match(message, new RegExp(`${slug} was moved here from machine-a`), message);
    assert.match(message, new RegExp(`ledger go ${slug}\\b`), message);
    assert.doesNotMatch(message, /Work on it there/);
  }
});

test('ledger go on B refuses a moved task whose pushed branch lacks the commit the move names, and changes nothing', async (t) => {
  const slug = 'move-branch-rewound';
  const { b } = await movedToB(t, slug);
  const origin = originOf(b);
  // As a forced push of origin/main to the task branch.
  origin.branches[slug] = origin.branches.main;

  const message = failed(await b.run(b.app, 'go', slug, '--session', 'b-session'));

  assert.match(message, new RegExp(`origin/${slug} does not have the commit`), message);
  assert.equal(existsSync(worktreeOf(b, slug)), false, 'a worktree was made');
  const { location } = parseLedger(await shown(b, slug));
  assert.equal(location.moved?.from, 'machine-a');
  assert.equal(location.claim?.session, 'a-session');
});

test('ledger go on B refuses a moved task whose branch origin no longer has, makes no worktree, and changes nothing', async (t) => {
  const slug = 'move-branch-gone';
  const { b } = await movedToB(t, slug);
  delete originOf(b).branches[slug];

  const message = failed(await b.run(b.app, 'go', slug, '--session', 'b-session'));

  assert.match(message, new RegExp(`Could not fetch the branch ${slug}`), message);
  assert.equal(existsSync(worktreeOf(b, slug)), false, 'a worktree was made');
  const { location } = parseLedger(await shown(b, slug));
  assert.equal(location.moved?.from, 'machine-a');
  assert.equal(location.claim?.session, 'a-session');
});


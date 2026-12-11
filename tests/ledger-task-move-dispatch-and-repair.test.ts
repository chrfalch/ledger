import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { parseLedger, parseMoved } from '../tools/ledger/format.js';
import { ok } from './ledger-core-fixtures.js';
import { gone } from './ledger-cross-machine-go-shared.js';
import { worktreeOf, settingsOf, locationOf, headOf, startedOnA, type MovePick, movePick, onAAndB, movedToB } from './ledger-task-move-shared.js';

// ------------------------------------------------------------------------------------------- dispatch pick --move

test('ledger dispatch pick --move picks a machine for an active task here, and names the host a move already handed it to', async (t) => {
  const slug = 'move-pick';
  const { a } = await startedOnA(t, slug);
  ok(await a.run(a.app, 'task', 'new', 'move-pick-backlog', '--goal', 'Not started.'));

  const before = await movePick(a, slug);
  assert.notEqual(before.pick, null, JSON.stringify(before));
  assert.equal(before.task?.slug, slug);
  assert.equal(before.movedTo, undefined);
  assert.equal((JSON.parse(ok(await a.run(a.app, 'dispatch', 'pick', slug, '--json'))) as MovePick).pick, null, 'a pick without --move picks for the backlog only');

  ok(await a.run(a.app, 'task', 'move', slug, '--to', 'machine-b'));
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
  const { a, b, fake, commit } = await movedToB(t, slug);
  const { task } = await movePick(a, slug);
  assert.ok(task !== undefined);
  // The record's main is A's checkout, which B on a disk of its own cannot see.
  gone(fake, a.app);

  const ran = await b.run(b.app, 'go', `${slug}@${task.key}`, '--session', 'b-session');

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(headOf(worktreeOf(b, slug)), commit);
  assert.equal((await locationOf(b, slug)).claim?.session, 'b-session');
});

test('ledger go <slug>@<key> on B uses B\'s own checkout for a moved task, not A\'s checkout that its record names', async (t) => {
  const slug = 'move-own-checkout';
  const { a, b, commit } = await movedToB(t, slug);
  const { task } = await movePick(a, slug);
  assert.ok(task !== undefined);

  // A's checkout, and the worktree the task left there, are on this disk too, as on a disk that both machines share.
  const ran = await b.run(b.h, 'go', `${slug}@${task.key}`, '--session', 'b-session');

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(headOf(worktreeOf(b, slug)), commit);
  assert.equal((await locationOf(b, slug)).worktree, worktreeOf(b, slug));
});

test('ledger go <slug>@<key> on B with no checkout of the repo clones it, then makes the worktree of the moved task in the clone', async (t) => {
  const slug = 'move-clone';
  const { a, b, fake, commit } = await movedToB(t, slug);
  const { task } = await movePick(a, slug);
  assert.ok(task !== undefined);
  settingsOf(b, { host: 'machine-b', reposFolder: '~/src' });
  // B on a disk of its own cannot see A's checkout, and B has none of its own.
  gone(fake, a.app);
  gone(fake, b.app);
  const clone = path.join(b.h, 'src', 'app');

  const ran = await b.run(b.h, 'go', `${slug}@${task.key}`, '--session', 'b-session');

  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.match(ran.stdout, new RegExp(`cloned .* ${clone}`));
  const worktree = path.join(clone, '.claude/worktrees', slug);
  assert.equal(headOf(worktree), commit);
  const { location } = parseLedger(ok(await b.run(clone, 'show', slug)));
  assert.equal(location.worktree, worktree);
  assert.equal(location.moved, undefined);
  // A go that runs outside the repo claims nothing, as with no session known, so the claim A kept stays.
  assert.equal(location.claim?.session, 'a-session');
});

test('for a task active on A that was never moved, dispatch pick on B fails as ledger go would, and dispatch pick --move gives the same reason', async (t) => {
  const slug = 'move-pick-elsewhere';
  const { b } = await onAAndB(t, slug);

  const plain = await b.run(b.app, 'dispatch', 'pick', slug, '--json');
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
  const { a, b, fake } = await movedToB(t, slug);
  // B on a disk of its own cannot see the worktree the task left on A.
  gone(fake, a.app);

  const ran = await b.run(b.app, 'store', 'repair');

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

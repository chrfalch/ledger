import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { ok } from './ledger-core-fixtures.js';
import { hookContextHere, ledgerOkHere, quietEnv, runHere, type Machine } from './ledger-git-fixtures.js';
import { worktreeOf, output, settingsOf, machineB, machineA, backlogOnA, crossRepoTreeOnA, childLine } from './ledger-cross-machine-go-shared.js';

/** A with a backlog parent `epic` and its backlog child `kid`, both of app, and B synced after it. */
async function treeOnA(t: TestContext): Promise<{ a: Machine; b: Machine }> {
  const a = await machineA(t);
  await ledgerOkHere(a, 'task', 'new', 'epic', '--goal', 'The parent.');
  await ledgerOkHere(a, 'task', 'new', 'kid', '--goal', 'The child.');
  await ledgerOkHere(a, 'tree', 'add', 'epic', 'kid');
  const b = await machineB(t, a);
  return { a, b };
}

// ------------------------------------------------------------------------------------------ (a) a repo keyed by its remote

test('ledger task park and unpark from B find a backlog task A wrote, by its slug', async (t) => {
  const { b } = await backlogOnA(t);

  const parked = await runHere(b, ['task', 'park', 'fix-login', '--reason', 'Waits for design.']);
  assert.equal(parked.status, 0, output(parked));
  assert.match(await ledgerOkHere(b, 'show', 'fix-login'), /parked .* Waits for design\./);

  const unparked = await runHere(b, ['task', 'unpark', 'fix-login']);
  assert.equal(unparked.status, 0, output(unparked));
  assert.doesNotMatch(await ledgerOkHere(b, 'show', 'fix-login'), /Waits for design\./);
});

test('ledger show from B prints a backlog task A wrote', async (t) => {
  const { b } = await backlogOnA(t);

  const shown = await runHere(b, ['show', 'fix-login']);

  assert.equal(shown.status, 0, output(shown));
  assert.match(shown.stdout, /Users cannot log in\./);
});

test('ledger tree show from B shows a parent A wrote with its child, which B finds', async (t) => {
  const { b } = await treeOnA(t);

  const ran = await runHere(b, ['tree', 'show', 'epic', '--json']);

  assert.equal(ran.status, 0, output(ran));
  const { children } = JSON.parse(ran.stdout) as { children: { slug: string; status: string }[] };
  assert.deepEqual(
    children.map(({ slug, status }) => ({ slug, status })),
    [{ slug: 'kid', status: 'backlog' }],
  );
});

// B finds the task, but its worktree is on A, so B refuses the claim.
test('ledger task claim from B finds a task A started, by its slug', async (t) => {
  const a = await machineA(t);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  await ledgerOkHere(a, 'go', 'fix-login');
  const b = await machineB(t, a);

  const ran = await runHere(b, ['task', 'claim', 'fix-login', '--session', 's1', '--json']);

  assert.doesNotMatch(`${ran.stdout}${ran.stderr}`, /No task ledger has the slug|No task fix-login/, output(ran));
  assert.match(`${ran.stdout}${ran.stderr}`, /fix-login/);
  assert.equal(ran.status, 1, output(ran));
  assert.match(`${ran.stdout}${ran.stderr}`, /not on this machine/);
});

test('ledger task retire --dry-run from B finds a backlog task A wrote, by its slug', async (t) => {
  const { b } = await backlogOnA(t);

  const ran = await runHere(b, ['task', 'retire', 'fix-login', '--dry-run']);

  assert.equal(ran.status, 0, output(ran));
  assert.match(ran.stdout, /fix-login/);
});

test('ledger go of a child A wrote in the repo of its parent starts it under B, and the child and its line name B, not A', async (t) => {
  const { a, b } = await treeOnA(t);

  const ran = await runHere(b, ['go', 'kid']);

  assert.equal(ran.status, 0, output(ran));
  assert.doesNotMatch(ran.stderr, /is not marked started/);
  assert.ok(existsSync(worktreeOf(b, 'kid')), 'no worktree for kid under B');
  const child = await ledgerOkHere(b, 'show', 'kid');
  const line = childLine(await ledgerOkHere(b, 'show', 'epic'), 'kid');
  assert.ok(!child.includes(a.h), `the child still names A:\n${child}`);
  assert.ok(!line.includes(a.h), `the parent's line still names A: ${line}`);
});

test('ledger go of a child A wrote under a parent of another repo starts it under B, and both links then hold B\'s paths', async (t) => {
  const { a, b, hubB } = await crossRepoTreeOnA(t);
  // B has worked in its checkout of hub before, so its host record names it.
  const env = { ...quietEnv(b), LEDGER_TEST_NO_HOST_RECORD: '' };
  await hookContextHere(b, hubB, env);

  const ran = await runHere(b, ['go', 'kid'], { env });

  assert.equal(ran.status, 0, output(ran));
  assert.doesNotMatch(ran.stderr, /is not marked started/);
  assert.ok(existsSync(worktreeOf(b, 'kid')), 'no worktree for kid under B');
  const child = await ledgerOkHere(b, 'show', 'kid');
  const line = childLine(ok(await runHere(b, ['show', 'epic'], { cwd: hubB })), 'kid');
  assert.match(child, new RegExp(`parent: epic @ ${hubB}`));
  assert.ok(!child.includes(a.h), `the child still names A:\n${child}`);
  assert.match(line, new RegExp(`kid @ ${b.app}`));
});

/** The environment of B once its host record names its checkout of app, as after B worked there. */
async function appRecordedOn(b: Machine): Promise<NodeJS.ProcessEnv> {
  const env = { ...quietEnv(b), LEDGER_TEST_NO_HOST_RECORD: '' };
  await hookContextHere(b, b.app, env);
  return env;
}

test('ledger go of a parent A wrote in hub, from B\'s hub, starts its child in app under B', async (t) => {
  const { a, b, hubB } = await crossRepoTreeOnA(t);
  const env = await appRecordedOn(b);

  const ran = await runHere(b, ['go', 'epic', '--json'], { cwd: hubB, env });

  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(worktreeOf(b, 'kid')), 'no worktree for kid under B');
  const { children } = JSON.parse(ran.stdout) as { children: { slug: string; main: string; status: string }[] };
  assert.ok(children.every(({ main }) => !main.startsWith(a.h)), `go lists a child by A's path:\n${ran.stdout}`);
  assert.ok(children.every(({ status }) => status !== 'missing'), `go lists a child as missing:\n${ran.stdout}`);
});

test('ledger tree order from B\'s hub orders the child in app that A wrote', async (t) => {
  const { b, hubB } = await crossRepoTreeOnA(t);
  const env = await appRecordedOn(b);

  const ran = await runHere(b, ['tree', 'order', 'epic', `kid@${b.app}`], { cwd: hubB, env });

  assert.equal(ran.status, 0, output(ran));
});

test('ledger tree show from B\'s hub lists the child in app that A wrote, by B\'s checkout and not as missing', async (t) => {
  const { a, b, hubB } = await crossRepoTreeOnA(t);
  const env = await appRecordedOn(b);

  const ran = await runHere(b, ['tree', 'show', 'epic', '--json'], { cwd: hubB, env });

  assert.equal(ran.status, 0, output(ran));
  assert.ok(!ran.stdout.includes(a.h), `the listing names A's home ${a.h}:\n${ran.stdout}`);
  const { children } = JSON.parse(ran.stdout) as { children: { slug: string; main: string; status: string }[] };
  assert.deepEqual(
    children.map(({ slug, status }) => ({ slug, status })),
    [{ slug: 'kid', status: 'backlog' }],
  );
});

test('ledger tree next from B\'s hub names the child in app that A wrote', async (t) => {
  const { a, b, hubB } = await crossRepoTreeOnA(t);
  const env = await appRecordedOn(b);

  const ran = await runHere(b, ['tree', 'next', 'epic'], { cwd: hubB, env });

  assert.equal(ran.status, 0, output(ran));
  assert.match(ran.stdout, /\bkid\b/);
  assert.ok(!ran.stdout.includes(a.h), `the answer names A's home ${a.h}:\n${ran.stdout}`);
});

test('when B knows no checkout of the repo of a child line, ledger tree show still lists that child, as missing', async (t) => {
  const { b, hubB } = await crossRepoTreeOnA(t);

  const ran = await runHere(b, ['tree', 'show', 'epic', '--json'], { cwd: hubB });

  assert.equal(ran.status, 0, output(ran));
  const { children } = JSON.parse(ran.stdout) as { children: { slug: string; status: string }[] };
  assert.deepEqual(
    children.map(({ slug, status }) => ({ slug, status })),
    [{ slug: 'kid', status: 'missing' }],
  );
});

// ---------------------------------------------------------------------------------------------------------- (c) --repo

test('ledger go --repo <label> from outside any checkout on B starts the task in B\'s checkout', async (t) => {
  const { b } = await backlogOnA(t);
  // B has worked in its checkout before, so its host record names it.
  const env = { ...quietEnv(b), LEDGER_TEST_NO_HOST_RECORD: '' };
  await hookContextHere(b, b.app, env);

  const ran = await runHere(b, ['go', 'fix-login', '--repo', 'app'], { cwd: b.h, env });

  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(worktreeOf(b, 'fix-login')), 'no worktree for fix-login under B');
});

test('ledger go --repo <label> clones a repo whose remote is a path into the repos folder when this machine knows no checkout of it', async (t) => {
  const { b } = await backlogOnA(t);
  settingsOf(b, { reposFolder: '~/src' });
  const clone = path.join(b.h, 'src', 'app');

  const ran = await runHere(b, ['go', 'fix-login', '--repo', 'app'], { cwd: b.h });

  assert.equal(ran.status, 0, output(ran));
  assert.match(ran.stdout, new RegExp(`cloned .* ${clone}`));
  assert.ok(existsSync(path.join(clone, '.claude/worktrees/fix-login')), `not started in the clone:\n${output(ran)}`);
  assert.equal(existsSync(worktreeOf(b, 'fix-login')), false, 'started in the checkout the repos folder does not hold');
});

test('ledger go --repo <path> from outside any checkout on B still starts the task in B\'s checkout', async (t) => {
  const { b } = await backlogOnA(t);

  const ran = await runHere(b, ['go', 'fix-login', '--repo', b.app], { cwd: b.h });

  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(worktreeOf(b, 'fix-login')), 'no worktree for fix-login under B');
});

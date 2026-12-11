import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { git, ok } from './ledger-core-fixtures.js';
import { APP_ORIGIN, hookContextHere, ledgerOkHere, needsOperator, quietEnv, runHere, type Machine } from './ledger-git-fixtures.js';
import { worktreeOf, output, withoutRemote, localRepo, machineB, machineA, backlogOnA, hubOf, crossRepoTreeOnA, childLine, checkoutAt, LIB_URL } from './ledger-cross-machine-go-shared.js';

test('ledger go of a child whose parent\'s repo B has no checkout of warns with --repo, and not the path of A\'s home', async (t) => {
  const { a, b } = await crossRepoTreeOnA(t, { hubOnB: false });

  const ran = await runHere(b, ['go', 'kid']);

  assert.equal(ran.status, 0, output(ran));
  assert.match(ran.stderr, /kid is not marked started in epic/);
  assert.match(ran.stderr, /--repo/);
  assert.ok(!ran.stderr.includes(a.h), `the warning names A's home ${a.h}:\n${ran.stderr}`);
});

const childLines = (parent: string, slug: string): string[] => parent.split('\n').filter((line) => line.startsWith(`- ${slug}`));

test('a checkout with no remote on B does not take a task whose repo has a path as its remote, though the folder names match', async (t) => {
  // The origin of app is a folder, so its key is a path, as a file:// remote gives.
  const a = await machineA(t);
  await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
  const b = await machineB(t, a, withoutRemote);

  const ran = await runHere(b, ['go', 'fix-login']);

  assert.equal(ran.status, 3, output(ran));
  assert.ok(!output(ran).includes(a.h), output(ran));
  assert.equal(existsSync(worktreeOf(b, 'fix-login')), false, 'a worktree was made');
});

test(
  'a checkout with no remote on B does not take a task whose repo had two remotes and no origin, though the folder names match',
  { todo: 'no stored field tells a repo with no remote from one whose key is its path for another reason; the fix waits for a decision' },
  async (t) => {
    // With two remotes and neither named origin, the key of app is the path of its checkout, as with no remote (D10).
    const a = await machineA(t, (m) => {
      git(m.h, m.app, 'remote', 'rename', 'origin', 'upstream');
      git(m.h, m.app, 'remote', 'add', 'fork', 'https://github.com/me/fork.git');
    });
    await ledgerOkHere(a, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.');
    const b = await machineB(t, a, withoutRemote);

    const ran = await runHere(b, ['go', 'fix-login']);

    assert.ok(ran.status === 3 || ran.status === 6, output(ran));
    assert.match(output(ran), /--repo/);
    assert.ok(!output(ran).includes(a.h), output(ran));
    assert.equal(existsSync(worktreeOf(b, 'fix-login')), false, 'a worktree was made');
  },
);

test('ledger go from an unrelated repo that B keeps at the path A\'s ledger names starts the task in the checkout of its repo in ~/repos, not there', async (t) => {
  const { a, b } = await backlogOnA(t);
  const unrelated = checkoutAt(b, a.app, 'https://github.com/other/app.git');

  const ran = await runHere(b, ['go', 'fix-login'], { cwd: unrelated });

  assert.equal(ran.status, 0, output(ran));
  assert.doesNotMatch(ran.stdout, /cloned/);
  assert.equal(existsSync(path.join(unrelated, '.claude/worktrees/fix-login')), false, 'started in the unrelated repo');
  assert.ok(existsSync(worktreeOf(b, 'fix-login')), `not started in B's checkout at ~/repos/app:\n${output(ran)}`);
});

test('ledger go of A\'s parent does not start the task of that slug that an unrelated repo at the path of A\'s child line has on B', async (t) => {
  const a = await machineA(t);
  const hubA = hubOf(a);
  const libA = checkoutAt(a, path.join(a.h, 'repos', 'lib'), LIB_URL);
  ok(await runHere(a, ['task', 'new', 'epic', '--goal', 'The parent.'], { cwd: hubA }));
  ok(await runHere(a, ['task', 'new', 'kid', '--goal', 'The child.'], { cwd: libA }));
  ok(await runHere(a, ['tree', 'add', 'epic', `kid@${libA}`], { cwd: hubA }));
  let hubB = '';
  const b = await machineB(t, a, (m) => {
    hubB = hubOf(m);
  });
  rmSync(hubA, { recursive: true, force: true });
  rmSync(libA, { recursive: true, force: true });
  checkoutAt(b, libA, 'https://github.com/other/lib.git');
  ok(await runHere(b, ['task', 'new', 'kid', '--goal', 'Unrelated.'], { cwd: libA }));

  const ran = await runHere(b, ['go', 'epic'], { cwd: hubB });

  assert.equal(existsSync(path.join(libA, '.claude/worktrees/kid')), false, `the unrelated kid was started:\n${output(ran)}`);
  assert.match(needsOperator(ran), /--repo/);
});

test('ledger go of one of two children with one slug in two repos rewrites only its own line in the parent', async (t) => {
  const a = await machineA(t);
  const hubA = hubOf(a);
  const libA = checkoutAt(a, path.join(a.h, 'repos', 'lib'), LIB_URL);
  ok(await runHere(a, ['task', 'new', 'epic', '--goal', 'The parent.'], { cwd: hubA }));
  await ledgerOkHere(a, 'task', 'new', 'kid', '--goal', 'The child in app.');
  ok(await runHere(a, ['task', 'new', 'kid', '--goal', 'The child in lib.'], { cwd: libA }));
  await ledgerOkHere(a, 'tree', 'add', `epic@${hubA}`, 'kid');
  ok(await runHere(a, ['tree', 'add', `epic@${hubA}`, 'kid'], { cwd: libA }));
  let hubB = '';
  let libB = '';
  const b = await machineB(t, a, (m) => {
    hubB = hubOf(m);
    libB = checkoutAt(m, path.join(m.h, 'repos', 'lib'), LIB_URL);
  });
  rmSync(hubA, { recursive: true, force: true });
  rmSync(libA, { recursive: true, force: true });
  const env = { ...quietEnv(b), LEDGER_TEST_NO_HOST_RECORD: '' };
  await hookContextHere(b, hubB, env);

  const ran = await runHere(b, ['go', 'kid'], { cwd: libB, env });

  assert.equal(ran.status, 0, output(ran));
  const lines = childLines(ok(await runHere(b, ['show', 'epic'], { cwd: hubB })), 'kid');
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.ok(lines.some((line) => line.includes(a.app)), `the line of the child in app was rewritten:\n${lines.join('\n')}`);
  assert.ok(lines.some((line) => line.includes(libB)), `no line names B's lib:\n${lines.join('\n')}`);
  assert.ok(!lines.some((line) => line.includes(libA)), `the line of the child in lib still names A's lib:\n${lines.join('\n')}`);
});

test('ledger tree add from B refuses to make A\'s parent in another repo a child of its own child', async (t) => {
  const { b, hubB } = await crossRepoTreeOnA(t);

  const ran = await runHere(b, ['tree', 'add', 'kid', `epic@${hubB}`]);

  assert.equal(ran.status, 1, output(ran));
  assert.match(ran.stderr, /cycle/);
});

test('ledger tree remove from B unlinks A\'s child from its parent in another repo, whose links hold A\'s paths', async (t) => {
  const { b, hubB } = await crossRepoTreeOnA(t);

  const ran = await runHere(b, ['tree', 'remove', `epic@${hubB}`, 'kid']);

  assert.equal(ran.status, 0, output(ran));
  assert.doesNotMatch(await ledgerOkHere(b, 'show', 'kid'), /parent:/);
  assert.deepEqual(childLines(ok(await runHere(b, ['show', 'epic'], { cwd: hubB })), 'kid'), []);
});

test('a <slug>@<path> of A\'s that maps to no checkout on B exits 6', async (t) => {
  const { b, hubA } = await crossRepoTreeOnA(t, { hubOnB: false });

  const ran = await runHere(b, ['tree', 'show', `epic@${hubA}`]);

  assert.match(needsOperator(ran), /--repo/);
});

test('ledger go from B\'s checkout starts A\'s task in the checkout B\'s host record names, as A\'s path is no checkout on B', async (t) => {
  const { b } = await backlogOnA(t);
  const recorded = path.join(b.h, 'work', 'app');
  git(b.h, b.h, 'clone', '--quiet', APP_ORIGIN, recorded);
  writeFileSync(path.join(recorded, '.git/info/exclude'), '.claude/\n');
  await hookContextHere(b, recorded, { ...quietEnv(b), LEDGER_TEST_NO_HOST_RECORD: '' });

  const ran = await runHere(b, ['go', 'fix-login']);

  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(path.join(recorded, '.claude/worktrees/fix-login')), `not started in the recorded checkout:\n${output(ran)}`);
  assert.equal(existsSync(worktreeOf(b, 'fix-login')), false, 'started in the checkout the command ran in');
});

test('with no remote on either machine, ledger show from B\'s checkout of app prints the task A wrote in its own app', async (t) => {
  const a = await machineA(t, withoutRemote);
  await ledgerOkHere(a, 'task', 'new', 'solo', '--goal', 'No remote.');
  const b = await machineB(t, a, withoutRemote);

  const ran = await runHere(b, ['show', 'solo']);

  assert.equal(ran.status, 0, output(ran));
  assert.match(ran.stdout, /No remote\./);
});

test('with no remote on either machine, ledger go of A\'s parent from B\'s app starts its child in the same repo', async (t) => {
  const a = await machineA(t, withoutRemote);
  await ledgerOkHere(a, 'task', 'new', 'epic', '--goal', 'The parent.');
  await ledgerOkHere(a, 'task', 'new', 'kid', '--goal', 'The child.');
  await ledgerOkHere(a, 'tree', 'add', 'epic', 'kid');
  const b = await machineB(t, a, withoutRemote);

  const ran = await runHere(b, ['go', 'epic']);

  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(worktreeOf(b, 'kid')), 'no worktree for kid under B');
});

/** A, with no remote, has twin active in app and in the backlog of a second app; B, with no remote, synced after it. */
async function twinsOnA(t: TestContext): Promise<{ a: Machine; b: Machine }> {
  const a = await machineA(t, withoutRemote);
  await ledgerOkHere(a, 'task', 'new', 'twin', '--goal', 'In the first app.');
  await ledgerOkHere(a, 'go', 'twin');
  const other = localRepo(a, path.join(a.h, 'work', 'app'));
  ok(await runHere(a, ['task', 'new', 'twin', '--goal', 'In the second app.'], { cwd: other }));
  const b = await machineB(t, a, withoutRemote);
  rmSync(other, { recursive: true, force: true });
  return { a, b };
}

test('ledger task claim from B exits 6 and names --repo when two repos with no remote and the folder name app have the slug, one active', async (t) => {
  const { a, b } = await twinsOnA(t);

  const text = needsOperator(await runHere(b, ['task', 'claim', 'twin', '--session', 's1']));

  assert.match(text, /--repo/);
  assert.ok(!text.includes(a.h), text);
});

test('ledger task retire --force from B exits 6 and retires nothing when two repos with no remote and the folder name app have the slug', async (t) => {
  const { b } = await twinsOnA(t);

  const ran = await runHere(b, ['task', 'retire', 'twin', '--force']);

  assert.match(needsOperator(ran), /--repo/);
  assert.doesNotMatch(ran.stdout, /archived/);
});

test('ledger task retire from B of A\'s child in another repo marks the parent\'s line, and names no path of A\'s', async (t) => {
  const { a, b, hubB } = await crossRepoTreeOnA(t);
  const env = { ...quietEnv(b), LEDGER_TEST_NO_HOST_RECORD: '' };
  await hookContextHere(b, hubB, env);

  const ran = await runHere(b, ['task', 'retire', 'kid'], { env });

  assert.equal(ran.status, 0, output(ran));
  assert.ok(!output(ran).includes(a.h), `the retire names A's home ${a.h}:\n${output(ran)}`);
  assert.match(childLine(ok(await runHere(b, ['show', 'epic'], { cwd: hubB })), 'kid'), /\(retired /);
  const archived = await ledgerOkHere(b, 'show', 'kid');
  assert.ok(!archived.includes(a.h), `the archive copy names A's home ${a.h}:\n${archived}`);
});

test('ledger task retire of a child whose parent is in a repo with no remote, whose checkout is gone, marks the parent\'s line and copies the report', async (t) => {
  const a = await machineA(t);
  const hub = localRepo(a, path.join(a.h, 'repos', 'hub'));
  ok(await runHere(a, ['task', 'new', 'epic', '--goal', 'The parent.'], { cwd: hub }));
  await ledgerOkHere(a, 'task', 'new', 'kid', '--goal', 'The child.');
  await ledgerOkHere(a, 'tree', 'add', `epic@${hub}`, 'kid');
  await ledgerOkHere(a, 'notes', 'report', '--parent', 'The child is done.', '--task', 'kid');
  rmSync(hub, { recursive: true, force: true });

  await ledgerOkHere(a, 'task', 'retire', 'kid');

  const parent = await ledgerOkHere(a, 'show', 'epic', '--repo', hub);
  assert.match(childLine(parent, 'kid'), /\(retired /);
  assert.match(parent, /The child is done\./);
});

test('ledger go --repo <key> settles which of two repos with no remote and the folder name app that share the slug is meant', async (t) => {
  const a = await machineA(t, withoutRemote);
  await ledgerOkHere(a, 'task', 'new', 'twin', '--goal', 'In the first app.');
  const other = localRepo(a, path.join(a.h, 'work', 'app'));
  ok(await runHere(a, ['task', 'new', 'twin', '--goal', 'In the second app.'], { cwd: other }));
  const b = await machineB(t, a, withoutRemote);
  rmSync(other, { recursive: true, force: true });

  const ran = await runHere(b, ['go', 'twin', '--repo', other]);

  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(worktreeOf(b, 'twin')), 'no worktree for twin under B');
  assert.match(await ledgerOkHere(b, 'show', 'twin'), /In the second app\./);
});

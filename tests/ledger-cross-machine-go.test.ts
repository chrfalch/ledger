import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Failure } from '../tools/ledger/failure.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { checkoutForGo } from '../tools/ledger/repo-clone.js';
import { git, home, ok, repository } from './ledger-core-fixtures.js';
import { answerGh, APP_ORIGIN, hookContextHere, ledgerOkHere, machine, needsOperator, quietEnv, remote, runHere, setUpHere, type Machine } from './ledger-git-fixtures.js';

// Machine A writes the tasks and pushes them; machine B, whose checkout of the same repo sits at another path, works on them.

const worktreeOf = (m: Machine, slug: string): string => path.join(m.app, '.claude/worktrees', slug);

const output = ({ stdout, stderr }: { stdout: string; stderr: string }): string => `stdout:\n${stdout}\nstderr:\n${stderr}`;

/** The repo app of `m` with no remote, so its store key is the path of its checkout. */
const withoutRemote = (m: Machine): void => {
  git(m.h, m.app, 'remote', 'remove', 'origin');
};

/** Writes the settings of `m`, which keep git storage. */
const settingsOf = (m: Machine, settings: Record<string, string>): void =>
  writeFileSync(path.join(m.h, '.claude/ledger-settings.json'), JSON.stringify({ storage: 'git', ...settings }));

/** A repo of `m` at `main` with no remote. */
function localRepo(m: Machine, main: string): string {
  repository(m.h, main);
  git(m.h, main, 'remote', 'remove', 'origin');
  return main;
}

/** Machine B, set up after A pushed; A's checkout is then removed, as B's disk does not hold it. */
async function machineB(t: TestContext, a: Machine, prepare: (b: Machine) => void = () => {}): Promise<Machine> {
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, a.bare);
  prepare(b);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  rmSync(a.app, { recursive: true, force: true });
  return b;
}

async function machineA(t: TestContext, prepare: (a: Machine) => void = () => {}): Promise<Machine> {
  const a = machine(t, remote(t));
  prepare(a);
  await setUpHere(a);
  return a;
}

/** A with a backlog task `slug` of app, and B synced after it. */
async function backlogOnA(t: TestContext, slug = 'fix-login'): Promise<{ a: Machine; b: Machine }> {
  const a = await machineA(t);
  await ledgerOkHere(a, 'task', 'new', slug, '--goal', 'Users cannot log in.');
  const b = await machineB(t, a);
  return { a, b };
}

/** A with a backlog parent `epic` and its backlog child `kid`, both of app, and B synced after it. */
async function treeOnA(t: TestContext): Promise<{ a: Machine; b: Machine }> {
  const a = await machineA(t);
  await ledgerOkHere(a, 'task', 'new', 'epic', '--goal', 'The parent.');
  await ledgerOkHere(a, 'task', 'new', 'kid', '--goal', 'The child.');
  await ledgerOkHere(a, 'tree', 'add', 'epic', 'kid');
  const b = await machineB(t, a);
  return { a, b };
}

/** The checkout hub of `m`, whose origin is one address on every machine, so its key is the same on each. */
function hubOf(m: Machine): string {
  const hub = repository(m.h, path.join(m.h, 'repos', 'hub'));
  git(m.h, hub, 'remote', 'set-url', 'origin', 'https://github.com/me/hub.git');
  return hub;
}

/**
 * A with a backlog parent `epic` of hub and its backlog child `kid` of app, so the child's parent line and the parent's
 * child line hold A's paths; B, with checkouts of both, synced after it.
 */
async function crossRepoTreeOnA(t: TestContext, { hubOnB = true } = {}): Promise<{ a: Machine; b: Machine; hubA: string; hubB: string }> {
  const a = await machineA(t);
  const hubA = hubOf(a);
  ok(await runHere(a, ['task', 'new', 'epic', '--goal', 'The parent.'], { cwd: hubA }));
  await ledgerOkHere(a, 'task', 'new', 'kid', '--goal', 'The child.');
  await ledgerOkHere(a, 'tree', 'add', `epic@${hubA}`, 'kid');
  assert.match(await ledgerOkHere(a, 'show', 'kid'), new RegExp(`parent: epic @ ${hubA}`), 'the fixture expects A to store its path in the parent line');
  let hubB = '';
  const b = await machineB(t, a, (m) => {
    if (hubOnB) hubB = hubOf(m);
  });
  rmSync(hubA, { recursive: true, force: true });
  return { a, b, hubA, hubB };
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

// ------------------------------------------------------------------------------------ (b) a parent and child written on A

const childLine = (parent: string, slug: string): string => parent.split('\n').find((line) => line.startsWith(`- ${slug}`)) ?? assert.fail(`no line for ${slug}:\n${parent}`);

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

const HUB_KEY = 'github.com/me/hub';
const OLD_HUB_KEY = 'github.com/me/old-hub';

for (const { form, repo } of [
  { form: 'key', repo: HUB_KEY },
  { form: 'alias', repo: OLD_HUB_KEY },
  { form: 'label', repo: 'me/hub' },
]) {
  test(`ledger go --repo <${form}> from outside any checkout starts the task in the checkout its ledger names, which no host record names`, async (t) => {
    const a = await machineA(t);
    const hub = hubOf(a);
    ok(await runHere(a, ['task', 'new', 'hub-task', '--goal', 'In hub.'], { cwd: hub }));
    writeFileSync(path.join(a.h, '.claude/ledger-aliases-git.json'), JSON.stringify({ [OLD_HUB_KEY]: HUB_KEY }));

    const ran = await runHere(a, ['go', 'hub-task', '--repo', repo], { cwd: a.h });

    assert.equal(ran.status, 0, output(ran));
    assert.ok(existsSync(path.join(hub, '.claude/worktrees/hub-task')), `not started in hub:\n${output(ran)}`);
  });
}

test('ledger go <slug>@<key> starts the task of the repo with that key, not of a checkout in a folder of that name here', async (t) => {
  const a = await machineA(t);
  const hub = hubOf(a);
  ok(await runHere(a, ['task', 'new', 'hub-task', '--goal', 'In hub.'], { cwd: hub }));
  ok(await runHere(a, ['task', 'new', 'hub-task', '--goal', 'In app.'], { cwd: a.app }));
  mkdirSync(path.join(a.h, path.dirname(HUB_KEY)), { recursive: true });
  symlinkSync(a.app, path.join(a.h, HUB_KEY));

  const ran = await runHere(a, ['go', `hub-task@${HUB_KEY}`], { cwd: a.h });

  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(path.join(hub, '.claude/worktrees/hub-task')), `not started in hub:\n${output(ran)}`);
  assert.equal(existsSync(worktreeOf(a, 'hub-task')), false, 'started in the checkout the folder of that name holds');
});

test('ledger go <slug>@<key> never starts the task of another repo whose label is that key', async (t) => {
  const a = await machineA(t);
  const mirror = hubOf(a);
  git(a.h, mirror, 'remote', 'set-url', 'origin', `https://mirror.example/${HUB_KEY}.git`);
  ok(await runHere(a, ['task', 'new', 'hub-task', '--goal', 'In the mirror.'], { cwd: mirror }));

  const ran = await runHere(a, ['go', `hub-task@${HUB_KEY}`], { cwd: a.h });

  assert.notEqual(ran.status, 0, output(ran));
  assert.equal(existsSync(path.join(mirror, '.claude/worktrees/hub-task')), false, `started in the repo labelled ${HUB_KEY}:\n${output(ran)}`);
});

test('ledger go --repo <label> that two repos with no remote of A have exits 6 and names neither by the path of its checkout on A', async (t) => {
  const a = await machineA(t, withoutRemote);
  await ledgerOkHere(a, 'task', 'new', 'twin', '--goal', 'In the first app.');
  const other = localRepo(a, path.join(a.h, 'work', 'app'));
  ok(await runHere(a, ['task', 'new', 'twin', '--goal', 'In the second app.'], { cwd: other }));
  const b = await machineB(t, a, withoutRemote);
  rmSync(other, { recursive: true, force: true });

  const text = needsOperator(await runHere(b, ['go', 'twin', '--repo', 'app'], { cwd: b.h }));

  assert.match(text, /--repo/);
  assert.ok(!text.includes(a.h), `the message names A's home ${a.h}:\n${text}`);
});

// ------------------------------------------------------------------------------------------------ (d) a repo with no remote

test('with no remote on either machine, ledger go from B\'s checkout of app starts the task A wrote in its own app', async (t) => {
  const a = await machineA(t, withoutRemote);
  await ledgerOkHere(a, 'task', 'new', 'solo', '--goal', 'No remote.');
  const b = await machineB(t, a, withoutRemote);

  const ran = await runHere(b, ['go', 'solo']);

  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(worktreeOf(b, 'solo')), 'no worktree for solo under B');
  assert.match(await ledgerOkHere(b, 'show', 'solo'), /No remote\./);
});

test('a checkout with a remote does not take the task of a checkout with no remote, even with the same folder name', async (t) => {
  const a = await machineA(t, withoutRemote);
  await ledgerOkHere(a, 'task', 'new', 'solo', '--goal', 'No remote.');
  const b = await machineB(t, a);

  const ran = await runHere(b, ['go', 'solo']);

  assert.equal(ran.status, 3, output(ran));
  assert.match(output(ran), /--repo/);
  assert.ok(!output(ran).includes(a.h), output(ran));
  assert.equal(existsSync(worktreeOf(b, 'solo')), false, 'a worktree was made');
});

test('when two repos with no remote and the folder name app both have the slug, ledger go from B exits 6 and names --repo', async (t) => {
  const a = await machineA(t, withoutRemote);
  await ledgerOkHere(a, 'task', 'new', 'twin', '--goal', 'In the first app.');
  const other = localRepo(a, path.join(a.h, 'work', 'app'));
  ok(await runHere(a, ['task', 'new', 'twin', '--goal', 'In the second app.'], { cwd: other }));
  const b = await machineB(t, a, withoutRemote);
  rmSync(other, { recursive: true, force: true });

  const text = needsOperator(await runHere(b, ['go', 'twin']));

  assert.match(text, /--repo/);
  assert.equal(existsSync(worktreeOf(b, 'twin')), false, 'a worktree was made');
});

// -------------------------------------------------------------------------------------------- (e) no checkout of the repo

/**
 * A with a backlog task lib-task of lib, whose origin is on GitHub, and B synced after it; A's checkout of lib is gone, its
 * bare origin `origin` stays. B's git sends https://github.com/me/lib.git to that origin, so no test reaches GitHub.
 */
async function libOnA(t: TestContext, taskOptions: string[] = [], more: (a: Machine, lib: string) => Promise<void> = async () => {}): Promise<{ a: Machine; b: Machine; origin: string }> {
  const a = await machineA(t);
  const lib = repository(a.h, path.join(a.h, 'repos', 'lib'));
  const origin = path.join(a.h, 'remotes', 'lib.git');
  git(a.h, lib, 'remote', 'set-url', 'origin', 'https://github.com/me/lib.git');
  ok(await runHere(a, ['task', 'new', 'lib-task', '--goal', 'In lib.', ...taskOptions], { cwd: lib }));
  await more(a, lib);
  const b = await machineB(t, a);
  rmSync(lib, { recursive: true, force: true });
  appendFileSync(path.join(b.h, '.gitconfig'), `[url "${origin}"]\n\tinsteadOf = https://github.com/me/lib.git\n`);
  return { a, b, origin };
}

const LIB_KEY = 'github.com/me/lib';

test('when B has no checkout of the repo of A\'s task, ledger go clones it from its remote into ~/repos/<owner>/<name> and starts the task there', async (t) => {
  const { b } = await libOnA(t);
  const clone = path.join(b.h, 'repos', 'me', 'lib');

  const ran = await runHere(b, ['go', 'lib-task']);

  assert.equal(ran.status, 0, output(ran));
  assert.match(ran.stdout, new RegExp(`cloned +https://github\\.com/me/lib\\.git to ${clone}`));
  assert.ok(existsSync(path.join(clone, '.claude/worktrees/lib-task')), `not started in the clone:\n${output(ran)}`);
  assert.equal(git(b.h, clone, 'config', '--get', 'remote.origin.url'), 'https://github.com/me/lib.git');
});

test('ledger go exits 6 before it clones the repo of a task whose requirement B fails, and clones it once B meets it', async (t) => {
  const { b } = await libOnA(t, ['--requires', 'xcode>=27.3']);
  const clone = path.join(b.h, 'repos', 'me', 'lib');

  const text = needsOperator(await runHere(b, ['go', 'lib-task'], { env: { ...quietEnv(b), LEDGER_TEST_XCODE: '27.2' } }));

  assert.match(text, /needs xcode>=27\.3, has 27\.2/);
  assert.equal(existsSync(clone), false, 'the repo was cloned');

  const ran = await runHere(b, ['go', 'lib-task'], { env: { ...quietEnv(b), LEDGER_TEST_XCODE: '27.3' } });
  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(path.join(clone, '.claude/worktrees/lib-task')), `not started in the clone:\n${output(ran)}`);
});

/** Whether any host record names a checkout of lib. */
async function libInHostRecords(b: Machine): Promise<boolean> {
  const { hosts } = JSON.parse(await ledgerOkHere(b, 'hosts', '--json')) as { hosts: { repos: Record<string, string> }[] };
  return hosts.some(({ repos }) => repos[LIB_KEY] !== undefined);
}

test('ledger go <slug>@<key> and --repo <key> exit 6 before they clone the repo of a task whose requirement B fails, and record no clone', async (t) => {
  const { b } = await libOnA(t, ['--requires', 'xcode>=27.3']);
  const clone = path.join(b.h, 'repos', 'me', 'lib');
  const env = { ...quietEnv(b), LEDGER_TEST_XCODE: '27.2' };

  for (const args of [['go', `lib-task@${LIB_KEY}`], ['go', 'lib-task', '--repo', LIB_KEY]]) {
    const text = needsOperator(await runHere(b, args, { cwd: b.h, env }));
    assert.match(text, /needs xcode>=27\.3, has 27\.2/, args.join(' '));
    assert.equal(existsSync(clone), false, `${args.join(' ')} cloned the repo`);
    assert.equal(await libInHostRecords(b), false, `${args.join(' ')} recorded a clone`);
  }
});

test('ledger go of a parent in a repo B has no checkout of exits 6 and starts no child, when the child it would start has a requirement B fails', async (t) => {
  // A machine each, as the first go clones the repo before it refuses.
  for (const [args, cwd] of [[['go', 'lib-epic'], 'app'], [['go', `lib-epic@${LIB_KEY}`], 'h']] as const) {
    const { b } = await libOnA(t, ['--requires', 'xcode>=27.3'], async (a, lib) => {
      ok(await runHere(a, ['task', 'new', 'lib-epic', '--goal', 'A tree in lib.'], { cwd: lib }));
      ok(await runHere(a, ['tree', 'add', 'lib-epic', 'lib-task'], { cwd: lib }));
    });
    const clone = path.join(b.h, 'repos', 'me', 'lib');
    const text = needsOperator(await runHere(b, [...args], { cwd: b[cwd], env: { ...quietEnv(b), LEDGER_TEST_XCODE: '27.2' } }));
    assert.match(text, /lib-task.*needs xcode>=27\.3, has 27\.2/, args.join(' '));
    assert.equal(existsSync(path.join(clone, '.claude/worktrees/lib-task')), false, `${args.join(' ')} started lib-task`);
    assert.ok(text.includes(`The clone ${clone} stays, and no worktree was made.`), text);
    assert.doesNotMatch(text, /Nothing changed/, args.join(' '));
  }
});

test('ledger go of a parent whose ledger names no main still checks the requirement of the child it starts in the clone', async (t) => {
  const { b } = await libOnA(t, ['--requires', 'xcode>=27.3'], async (a, lib) => {
    ok(await runHere(a, ['task', 'new', 'lib-epic', '--goal', 'A tree in lib.'], { cwd: lib }));
    ok(await runHere(a, ['tree', 'add', 'lib-epic', 'lib-task'], { cwd: lib }));
  });
  const record = path.join(b.clone, 'backlog', encodeURIComponent(LIB_KEY), 'lib-epic.json');
  const { main, ...withoutMain } = JSON.parse(readFileSync(record, 'utf8')) as { main?: string };
  assert.ok(main !== undefined, 'the parent names a main');
  writeFileSync(record, JSON.stringify(withoutMain));

  const text = needsOperator(await runHere(b, ['go', 'lib-epic'], { env: { ...quietEnv(b), LEDGER_TEST_XCODE: '27.2' } }));

  assert.match(text, /lib-task.*needs xcode>=27\.3, has 27\.2/);
  assert.equal(existsSync(path.join(b.h, 'repos', 'me', 'lib', '.claude/worktrees/lib-task')), false, 'the child was started');
});

/**
 * libOnA with lib-epic, a parent in lib whose first child is kid of app and whose second is lib-task, each made with its
 * task options given. Before the clone, the store alone cannot place kid, as its line names A's checkout of app, so the
 * next child it gives is lib-task; the clone shows kid, the child go starts. B, with Xcode 27.2, has worked in its app.
 */
async function treeAcrossRepos(t: TestContext, { kid = [], libTask = [] }: { kid?: string[]; libTask?: string[] }): Promise<{ b: Machine; env: NodeJS.ProcessEnv }> {
  const { b } = await libOnA(t, libTask, async (a, lib) => {
    ok(await runHere(a, ['task', 'new', 'kid', '--goal', 'In app.', ...kid]));
    ok(await runHere(a, ['task', 'new', 'lib-epic', '--goal', 'A tree in lib.'], { cwd: lib }));
    for (const child of [`kid@${a.app}`, 'lib-task']) ok(await runHere(a, ['tree', 'add', 'lib-epic', child], { cwd: lib }));
  });
  const env = { ...quietEnv(b), LEDGER_TEST_NO_HOST_RECORD: '', LEDGER_TEST_XCODE: '27.2' };
  await hookContextHere(b, b.app, env);
  return { b, env };
}

for (const [how, args, cwd] of [
  ['by slug', ['go', 'lib-epic'], 'app'],
  ['as <slug>@<key>', ['go', `lib-epic@${LIB_KEY}`], 'h'],
] as const) {
  test(`ledger go of a parent ${how} in a repo B has no checkout of checks the child it starts after the clone, not the one the store gave before it`, async (t) => {
    const { b, env } = await treeAcrossRepos(t, { kid: ['--requires', 'xcode>=27.3'] });

    const text = needsOperator(await runHere(b, [...args], { cwd: b[cwd], env }));

    assert.match(text, /kid.*needs xcode>=27\.3, has 27\.2/);
    assert.equal(existsSync(worktreeOf(b, 'kid')), false, 'kid was started');
  });

  test(`ledger go of a parent ${how} in a repo B has no checkout of starts the child the clone shows, though the store gave a child whose requirement B fails`, async (t) => {
    const { b, env } = await treeAcrossRepos(t, { libTask: ['--requires', 'xcode>=27.3'] });

    const ran = await runHere(b, [...args], { cwd: b[cwd], env });

    assert.equal(ran.status, 0, output(ran));
    assert.ok(existsSync(worktreeOf(b, 'kid')), `kid was not started:\n${output(ran)}`);
  });
}

/** The lines of `stderr` that warn that the Xcode versions of this machine cannot be read. */
const xcodeWarnings = (stderr: string): number => stderr.split('\n').filter((line) => /^warning: .*Xcode versions/.test(line)).length;

for (const [how, args, cwd] of [
  ['by slug', ['go', 'lib-task'], 'app'],
  ['as <slug>@<key>', ['go', `lib-task@${LIB_KEY}`], 'h'],
  ['with --repo <key>', ['go', 'lib-task', '--repo', LIB_KEY], 'h'],
] as const) {
  test(`ledger go ${how} warns once that it cannot read the Xcode versions when it clones the repo of a task with a requirement`, async (t) => {
    const { b } = await libOnA(t, ['--requires', 'xcode>=27.3']);

    const ran = await runHere(b, [...args], { cwd: b[cwd], env: { ...quietEnv(b), LEDGER_TEST_XCODE: '' } });

    assert.equal(ran.status, 0, output(ran));
    assert.equal(xcodeWarnings(ran.stderr), 1, output(ran));
    assert.ok(existsSync(path.join(b.h, 'repos', 'me', 'lib', '.claude/worktrees/lib-task')), `not started in the clone:\n${output(ran)}`);
  });
}

test('ledger go --repo <key> clones the repo of that key when B has no checkout of it, and starts the task there', async (t) => {
  const { b } = await libOnA(t);
  const clone = path.join(b.h, 'repos', 'me', 'lib');

  const ran = await runHere(b, ['go', 'lib-task', '--repo', LIB_KEY], { cwd: b.h });

  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(path.join(clone, '.claude/worktrees/lib-task')), `not started in the clone:\n${output(ran)}`);
});

test('the clone ledger go makes is in this machine\'s host record, so a later go finds it', async (t) => {
  const { b } = await libOnA(t);
  const clone = path.join(b.h, 'repos', 'me', 'lib');

  ok(await runHere(b, ['go', 'lib-task']));

  const { hosts } = JSON.parse(await ledgerOkHere(b, 'hosts', '--json')) as { hosts: { repos: Record<string, string> }[] };
  assert.ok(
    hosts.some(({ repos }) => repos[LIB_KEY] === clone),
    `no host record names the clone:\n${JSON.stringify(hosts)}`,
  );
});

test('ledger go exits 3 and names the folder when the folder it would clone into holds another repo', async (t) => {
  const { b } = await libOnA(t);
  const taken = checkoutAt(b, path.join(b.h, 'repos', 'me', 'lib'), 'https://github.com/other/lib.git');

  const ran = await runHere(b, ['go', 'lib-task']);

  assert.equal(ran.status, 3, output(ran));
  assert.ok(ran.stderr.includes(taken), `the message does not name ${taken}:\n${ran.stderr}`);
  assert.equal(existsSync(path.join(taken, '.claude/worktrees/lib-task')), false, 'started in the other repo');
});

test('ledger go exits 6 with the error of git when the clone fails', async (t) => {
  const { b, origin } = await libOnA(t);
  rmSync(origin, { recursive: true, force: true });

  const text = needsOperator(await runHere(b, ['go', 'lib-task']));

  assert.match(text, /clone/);
  assert.match(text, /does not exist|not found|Could not read|repository/i);
  assert.equal(existsSync(path.join(b.h, 'repos', 'me', 'lib', '.claude')), false, 'a task was started');
});

test('a failed clone leaves no owner folder behind in the repos folder', async (t) => {
  const { b, origin } = await libOnA(t);
  rmSync(origin, { recursive: true, force: true });

  needsOperator(await runHere(b, ['go', 'lib-task']));

  assert.equal(existsSync(path.join(b.h, 'repos', 'me')), false, 'the owner folder of the failed clone is left');
});

test('when tasks of two repos B has no checkout of share the slug, ledger go exits 6, names both keys and --repo, and clones neither', async (t) => {
  const a = await machineA(t);
  const origins = ['lib', 'tool'].map((name) => {
    const main = repository(a.h, path.join(a.h, 'repos', name));
    git(a.h, main, 'remote', 'set-url', 'origin', `https://github.com/me/${name}.git`);
    return { main, origin: path.join(a.h, 'remotes', `${name}.git`), url: `https://github.com/me/${name}.git` };
  });
  for (const { main } of origins) ok(await runHere(a, ['task', 'new', 'shared', '--goal', 'In two repos.'], { cwd: main }));
  const b = await machineB(t, a);
  for (const { main, origin, url } of origins) {
    rmSync(main, { recursive: true, force: true });
    appendFileSync(path.join(b.h, '.gitconfig'), `[url "${origin}"]\n\tinsteadOf = ${url}\n`);
  }

  const text = needsOperator(await runHere(b, ['go', 'shared']));

  assert.match(text, /github\.com\/me\/lib\b/);
  assert.match(text, /github\.com\/me\/tool\b/);
  assert.match(text, /--repo/);
  assert.equal(existsSync(path.join(b.h, 'repos', 'me')), false, 'a repo was cloned');
});

test('when tasks of two other repos share the slug and B has a checkout of one, ledger go exits 3 as before and clones nothing', async (t) => {
  const a = await machineA(t);
  const origins = ['lib', 'tool'].map((name) => {
    const main = repository(a.h, path.join(a.h, 'repos', name));
    git(a.h, main, 'remote', 'set-url', 'origin', `https://github.com/me/${name}.git`);
    return { main, origin: path.join(a.h, 'remotes', `${name}.git`), url: `https://github.com/me/${name}.git` };
  });
  for (const { main } of origins) ok(await runHere(a, ['task', 'new', 'shared', '--goal', 'In two repos.'], { cwd: main }));
  const b = await machineB(t, a);
  for (const { main } of origins) rmSync(main, { recursive: true, force: true });
  const [libOrigin, toolOrigin] = origins;
  // Only tool is rewritten: git remote -v applies insteadOf, so a rewrite of lib would give B's clone another repo key.
  appendFileSync(path.join(b.h, '.gitconfig'), `[url "${toolOrigin.origin}"]\n\tinsteadOf = ${toolOrigin.url}\n`);
  const lib = path.join(b.h, 'repos', 'me', 'lib');
  git(b.h, b.h, 'clone', '--quiet', libOrigin.origin, lib);
  git(b.h, lib, 'remote', 'set-url', 'origin', libOrigin.url);
  const env = { ...quietEnv(b), LEDGER_TEST_NO_HOST_RECORD: '' };
  await hookContextHere(b, lib, env);

  const ran = await runHere(b, ['go', 'shared'], { env });

  assert.equal(ran.status, 3, output(ran));
  assert.equal(existsSync(path.join(b.h, 'repos', 'me', 'tool')), false, 'a repo was cloned');
});

for (const [why, key] of [
  ['a path key whose last folder is ..', '/x/..'],
  ['a path key with . in it', '/x/./y'],
  ['the root as a path key', '/'],
] as const) {
  test(`ledger go clones nothing and makes no folder for ${why}, which would not land inside the repos folder`, (t) => {
    const h = home(t);
    writeFileSync(path.join(h, '.claude/ledger-settings.json'), JSON.stringify({ reposFolder: '~/src/repos' }));

    assert.throws(
      () => checkoutForGo(fileStore(ledgerPaths(h)), h, 'lib-task', { keys: [key], noRemote: false }),
      (error) => error instanceof Failure && error.exitCode === 3,
    );
    assert.equal(existsSync(path.join(h, 'src')), false, 'a folder was made');
  });
}

test(
  'ledger go of a child in a repo B has no checkout of, from B\'s checkout of its parent\'s repo, clones it and marks the parent',
  {},
  async (t) => {
    const a = await machineA(t);
    const hubA = hubOf(a);
    const lib = repository(a.h, path.join(a.h, 'repos', 'lib'));
    const origin = path.join(a.h, 'remotes', 'lib.git');
    git(a.h, lib, 'remote', 'set-url', 'origin', LIB_URL);
    ok(await runHere(a, ['task', 'new', 'epic', '--goal', 'The parent.'], { cwd: hubA }));
    ok(await runHere(a, ['task', 'new', 'kid', '--goal', 'The child.'], { cwd: lib }));
    ok(await runHere(a, ['tree', 'add', 'epic', `kid@${lib}`], { cwd: hubA }));
    let hubB = '';
    const b = await machineB(t, a, (m) => {
      hubB = hubOf(m);
    });
    rmSync(hubA, { recursive: true, force: true });
    rmSync(lib, { recursive: true, force: true });
    appendFileSync(path.join(b.h, '.gitconfig'), `[url "${origin}"]\n\tinsteadOf = ${LIB_URL}\n`);
    const env = { ...quietEnv(b), LEDGER_TEST_NO_HOST_RECORD: '' };
    await hookContextHere(b, hubB, env);
    const clone = path.join(b.h, 'repos', 'me', 'lib');

    const ran = await runHere(b, ['go', 'kid', '--json'], { cwd: hubB, env });

    assert.equal(ran.status, 0, output(ran));
    assert.ok(existsSync(path.join(clone, '.claude/worktrees/kid')), `kid did not start in the clone:\n${output(ran)}`);
    const { marked } = JSON.parse(ran.stdout) as { marked?: { parent: { slug: string } } };
    assert.equal(marked?.parent.slug, 'epic', `go did not mark the parent:\n${output(ran)}`);
  },
);

test('ledger go of a task whose repo has no remote exits 3 and names the machine whose host record has a checkout of it', async (t) => {
  const a = await machineA(t, withoutRemote);
  settingsOf(a, { host: 'machine-a' });
  await ledgerOkHere(a, 'task', 'new', 'solo', '--goal', 'No remote.');
  await hookContextHere(a, a.app, { ...quietEnv(a), LEDGER_TEST_NO_HOST_RECORD: '' });
  const b = await machineB(t, a);
  settingsOf(b, { host: 'machine-b' });

  const ran = await runHere(b, ['go', 'solo']);

  assert.equal(ran.status, 3, output(ran));
  assert.match(ran.stderr, /\bmachine-a\b/);
  assert.ok(!output(ran).includes(a.h), output(ran));
  assert.equal(existsSync(worktreeOf(b, 'solo')), false, 'a worktree was made');
});

test('ledger go of a task whose repo has no remote, which no machine records, exits 3 and says no known machine has it', async (t) => {
  const a = await machineA(t, withoutRemote);
  await ledgerOkHere(a, 'task', 'new', 'solo', '--goal', 'No remote.');
  const b = await machineB(t, a);

  const ran = await runHere(b, ['go', 'solo']);

  assert.equal(ran.status, 3, output(ran));
  assert.match(ran.stderr, /no known machine/i);
});

test('a <slug>@<path> of A\'s, whose repo B has no checkout of, names the slug and --repo, and not the path of A\'s home', async (t) => {
  const { a, b, hubA } = await crossRepoTreeOnA(t, { hubOnB: false });

  const ran = await runHere(b, ['tree', 'show', `epic@${hubA}`]);

  assert.notEqual(ran.status, 0, output(ran));
  assert.match(ran.stderr, /\bepic\b/);
  assert.match(ran.stderr, /--repo/);
  assert.ok(!ran.stderr.includes(a.h), `the message names A's home ${a.h}:\n${ran.stderr}`);
});

test('ledger go of a child whose parent\'s repo B has no checkout of warns with --repo, and not the path of A\'s home', async (t) => {
  const { a, b } = await crossRepoTreeOnA(t, { hubOnB: false });

  const ran = await runHere(b, ['go', 'kid']);

  assert.equal(ran.status, 0, output(ran));
  assert.match(ran.stderr, /kid is not marked started in epic/);
  assert.match(ran.stderr, /--repo/);
  assert.ok(!ran.stderr.includes(a.h), `the warning names A's home ${a.h}:\n${ran.stderr}`);
});

// ------------------------------------------------------------------------------------- (f) which repo a stored path names

/** The checkout of `m` at `main`, whose origin is `url`, so its key is the same on each machine. */
function checkoutAt(m: Machine, main: string, url: string): string {
  repository(m.h, main);
  git(m.h, main, 'remote', 'set-url', 'origin', url);
  return main;
}

const LIB_URL = 'https://github.com/me/lib.git';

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

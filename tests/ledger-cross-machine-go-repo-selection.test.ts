import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { git, ok } from './ledger-core-fixtures.js';
import { ledgerOkHere, needsOperator, quietEnv, runHere, type Machine } from './ledger-git-fixtures.js';
import { worktreeOf, output, withoutRemote, localRepo, machineB, machineA, hubOf, libOnA, LIB_KEY } from './ledger-cross-machine-go-shared.js';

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

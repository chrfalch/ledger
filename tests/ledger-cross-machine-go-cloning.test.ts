import assert from 'node:assert/strict';
import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Failure } from '../tools/ledger/failure.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { checkoutForGo } from '../tools/ledger/repo-clone.js';
import { git, home, ok, repository } from './ledger-core-fixtures.js';
import { hookContextHere, ledgerOkHere, needsOperator, quietEnv, runHere, type Machine } from './ledger-git-fixtures.js';
import { worktreeOf, output, withoutRemote, settingsOf, machineB, machineA, hubOf, crossRepoTreeOnA, libOnA, LIB_KEY, checkoutAt, LIB_URL } from './ledger-cross-machine-go-shared.js';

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

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setLocationBullet } from '../tools/ledger/edit.js';
import { git, ok } from './ledger-core-fixtures.js';
import { needsOperator, runHere } from './ledger-git-fixtures.js';
import { memorySetup, type MemoryMachine, type MemoryWorld } from './memory-fixtures.js';
import { worktreeOf, output, withoutRemote, localRepo, machines, gone, runIn, checkoutAt, hubOf, libOnA, libOnAWithGit, LIB_KEY } from './ledger-cross-machine-go-shared.js';

const HUB_KEY = 'github.com/me/hub';

const OLD_HUB_KEY = 'github.com/me/old-hub';

/** One machine, with the fake checkout app; `hub` is the checkout hub. */
function oneMachine(t: test.TestContext): MemoryWorld & { app: string; hub: string } {
  const world = memorySetup(t);
  const app = world.repos.addRepo(path.join(world.h, 'repos', 'app'));
  return { ...world, app, hub: hubOf(world) };
}

for (const { form, repo } of [
  { form: 'key', repo: HUB_KEY },
  { form: 'alias', repo: OLD_HUB_KEY },
  { form: 'label', repo: 'me/hub' },
]) {
  test(`ledger go --repo <${form}> from outside any checkout starts the task in the checkout its ledger names, which no host record names`, async (t) => {
    const a = oneMachine(t);
    ok(await a.run(a.hub, 'task', 'new', 'hub-task', '--goal', 'In hub.'));
    a.store.aliases.add(OLD_HUB_KEY, HUB_KEY);

    const ran = await a.run(a.h, 'go', 'hub-task', '--repo', repo);

    assert.equal(ran.status, 0, output(ran));
    assert.ok(existsSync(path.join(a.hub, '.claude/worktrees/hub-task')), `not started in hub:\n${output(ran)}`);
  });
}

test('ledger go <slug>@<key> starts the task of the repo with that key, not of a checkout in a folder of that name here', async (t) => {
  const a = oneMachine(t);
  ok(await a.run(a.hub, 'task', 'new', 'hub-task', '--goal', 'In hub.'));
  ok(await a.run(a.app, 'task', 'new', 'hub-task', '--goal', 'In app.'));
  mkdirSync(path.join(a.h, path.dirname(HUB_KEY)), { recursive: true });
  symlinkSync(a.app, path.join(a.h, HUB_KEY));

  const ran = await a.run(a.h, 'go', `hub-task@${HUB_KEY}`);

  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(path.join(a.hub, '.claude/worktrees/hub-task')), `not started in hub:\n${output(ran)}`);
  assert.equal(existsSync(worktreeOf(a, 'hub-task')), false, 'started in the checkout the folder of that name holds');
});

test('ledger go <slug>@<key> never starts the task of another repo whose label is that key', async (t) => {
  const a = oneMachine(t);
  const mirror = checkoutAt(a, path.join(a.h, 'repos', 'mirror'), `https://mirror.example/${HUB_KEY}.git`);
  ok(await a.run(mirror, 'task', 'new', 'hub-task', '--goal', 'In the mirror.'));

  const ran = await a.run(a.h, 'go', `hub-task@${HUB_KEY}`);

  assert.notEqual(ran.status, 0, output(ran));
  assert.equal(existsSync(path.join(mirror, '.claude/worktrees/hub-task')), false, `started in the repo labelled ${HUB_KEY}:\n${output(ran)}`);
});

/** A, with no remote, has twin in app and in a second app; B, with no remote; A's checkouts are gone. */
async function twinsOnA(t: test.TestContext): Promise<{ a: MemoryMachine; b: MemoryMachine; other: string }> {
  let other = '';
  const all = await machines(
    t,
    async (a, fake) => {
      withoutRemote(fake, a.app);
      ok(await a.run(a.app, 'task', 'new', 'twin', '--goal', 'In the first app.'));
      other = localRepo(a, path.join(a.h, 'work', 'app'));
      ok(await a.run(other, 'task', 'new', 'twin', '--goal', 'In the second app.'));
    },
    (b) => void withoutRemote(b.fake, b.app),
  );
  gone(all.fake, other);
  return { ...all, other };
}

test('ledger go --repo <label> that two repos with no remote of A have exits 6 and names neither by the path of its checkout on A', async (t) => {
  const { a, b } = await twinsOnA(t);

  const text = needsOperator(await b.run(b.h, 'go', 'twin', '--repo', 'app'));

  assert.match(text, /--repo/);
  assert.ok(!text.includes(a.h), `the message names A's home ${a.h}:\n${text}`);
});

// ------------------------------------------------------------------------------------------------ (d) a repo with no remote

test('with no remote on either machine, ledger go from B\'s checkout of app starts the task A wrote in its own app', async (t) => {
  const { b } = await machines(
    t,
    async (a, fake) => {
      withoutRemote(fake, a.app);
      ok(await a.run(a.app, 'task', 'new', 'solo', '--goal', 'No remote.'));
    },
    (m) => void withoutRemote(m.fake, m.app),
  );

  const ran = await b.run(b.app, 'go', 'solo');

  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(worktreeOf(b, 'solo')), 'no worktree for solo under B');
  assert.match(ok(await b.run(b.app, 'show', 'solo')), /No remote\./);
});

test('a checkout with a remote does not take the task of a checkout with no remote, even with the same folder name', async (t) => {
  const { a, b } = await machines(t, async (m, fake) => {
    withoutRemote(fake, m.app);
    ok(await m.run(m.app, 'task', 'new', 'solo', '--goal', 'No remote.'));
  });

  const ran = await b.run(b.app, 'go', 'solo');

  assert.equal(ran.status, 3, output(ran));
  assert.match(output(ran), /--repo/);
  assert.ok(!output(ran).includes(a.h), output(ran));
  assert.equal(existsSync(worktreeOf(b, 'solo')), false, 'a worktree was made');
});

test('when two repos with no remote and the folder name app both have the slug, ledger go from B exits 6 and names --repo', async (t) => {
  const { b } = await twinsOnA(t);

  const text = needsOperator(await b.run(b.app, 'go', 'twin'));

  assert.match(text, /--repo/);
  assert.equal(existsSync(worktreeOf(b, 'twin')), false, 'a worktree was made');
});

test('when B has no checkout of the repo of A\'s task, ledger go clones it from its remote into ~/repos/<owner>/<name> and starts the task there', async (t) => {
  const { b } = await libOnAWithGit(t);
  const clone = path.join(b.h, 'repos', 'me', 'lib');

  const ran = await runHere(b, ['go', 'lib-task'], { store: b.store() });

  assert.equal(ran.status, 0, output(ran));
  assert.match(ran.stdout, new RegExp(`cloned +https://github\\.com/me/lib\\.git to ${clone}`));
  assert.ok(existsSync(path.join(clone, '.claude/worktrees/lib-task')), `not started in the clone:\n${output(ran)}`);
  assert.equal(git(b.h, clone, 'config', '--get', 'remote.origin.url'), 'https://github.com/me/lib.git');
});

test('ledger go exits 6 before it clones the repo of a task whose requirement B fails, and clones it once B meets it', async (t) => {
  const { b } = await libOnA(t, ['--requires', 'xcode>=27.3']);
  const clone = path.join(b.h, 'repos', 'me', 'lib');

  const text = needsOperator(await runIn(b, b.app, { LEDGER_TEST_XCODE: '27.2' }, 'go', 'lib-task'));

  assert.match(text, /needs xcode>=27\.3, has 27\.2/);
  assert.equal(existsSync(clone), false, 'the repo was cloned');

  const ran = await runIn(b, b.app, { LEDGER_TEST_XCODE: '27.3' }, 'go', 'lib-task');
  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(path.join(clone, '.claude/worktrees/lib-task')), `not started in the clone:\n${output(ran)}`);
});

/** Whether any host record names a checkout of lib. */
async function libInHostRecords(b: MemoryMachine): Promise<boolean> {
  const { hosts } = JSON.parse(ok(await b.run(b.app, 'hosts', '--json'))) as { hosts: { repos: Record<string, string> }[] };
  return hosts.some(({ repos }) => repos[LIB_KEY] !== undefined);
}

test('ledger go <slug>@<key> and --repo <key> exit 6 before they clone the repo of a task whose requirement B fails, and record no clone', async (t) => {
  const { b } = await libOnA(t, ['--requires', 'xcode>=27.3']);
  const clone = path.join(b.h, 'repos', 'me', 'lib');
  const env = { LEDGER_TEST_XCODE: '27.2' };

  for (const args of [['go', `lib-task@${LIB_KEY}`], ['go', 'lib-task', '--repo', LIB_KEY]]) {
    const text = needsOperator(await runIn(b, b.h, env, ...args));
    assert.match(text, /needs xcode>=27\.3, has 27\.2/, args.join(' '));
    assert.equal(existsSync(clone), false, `${args.join(' ')} cloned the repo`);
    assert.equal(await libInHostRecords(b), false, `${args.join(' ')} recorded a clone`);
  }
});

/** libOnA with a parent lib-epic of lib-task, which requires xcode>=27.3. */
const libTreeOnA = (t: test.TestContext) =>
  libOnA(t, ['--requires', 'xcode>=27.3'], async (a, lib) => {
    ok(await a.run(lib, 'task', 'new', 'lib-epic', '--goal', 'A tree in lib.'));
    ok(await a.run(lib, 'tree', 'add', 'lib-epic', 'lib-task'));
  });

test('ledger go of a parent in a repo B has no checkout of exits 6 and starts no child, when the child it would start has a requirement B fails', async (t) => {
  // A machine each, as the first go clones the repo before it refuses.
  for (const [args, cwd] of [[['go', 'lib-epic'], 'app'], [['go', `lib-epic@${LIB_KEY}`], 'h']] as const) {
    const { b } = await libTreeOnA(t);
    const clone = path.join(b.h, 'repos', 'me', 'lib');
    const text = needsOperator(await runIn(b, b[cwd], { LEDGER_TEST_XCODE: '27.2' }, ...args));
    assert.match(text, /lib-task.*needs xcode>=27\.3, has 27\.2/, args.join(' '));
    assert.equal(existsSync(path.join(clone, '.claude/worktrees/lib-task')), false, `${args.join(' ')} started lib-task`);
    assert.ok(text.includes(`The clone ${clone} stays, and no worktree was made.`), text);
    assert.doesNotMatch(text, /Nothing changed/, args.join(' '));
  }
});

test('ledger go of a parent in a repo B has no checkout of exits 6 and starts no child, when the parent runs on a machine with no mailbox, and says the clone stays', async (t) => {
  const { b } = await libOnA(t, [], async (a, lib) => {
    ok(await a.run(lib, 'task', 'new', 'lib-epic', '--goal', 'A tree in lib.'));
    ok(await a.run(lib, 'tree', 'add', 'lib-epic', 'lib-task'));
  });
  assert.ok(b.store.backlog.update(LIB_KEY, 'lib-epic', (text) => text.replace(/^(- main: .*)$/m, '$1\n- thread: thread-a\n- environment: env-a')));
  b.store.hosts.write({ host: 'host-a', environment: 'env-a', claims: [], repos: {}, writtenAt: new Date().toISOString() });
  const clone = path.join(b.h, 'repos', 'me', 'lib');

  const text = needsOperator(await runIn(b, b.app, {}, 'go', 'lib-epic'));

  assert.ok(text.includes('lib-task cannot start on host-b: its parent lib-epic runs on host-a, and host-a has no mailbox.'), text);
  assert.ok(text.includes(`The clone ${clone} stays, and no worktree was made.`), text);
  assert.equal(existsSync(path.join(clone, '.claude/worktrees/lib-task')), false, 'the child was started');
});

test('ledger go of a parent whose ledger names no main still checks the requirement of the child it starts in the clone', async (t) => {
  const { b } = await libTreeOnA(t);
  assert.ok(b.store.backlog.update(LIB_KEY, 'lib-epic', (text) => {
    assert.match(text, /^- main: /m, 'the parent names a main');
    return setLocationBullet(text, 'main', undefined);
  }));
  assert.doesNotMatch(b.store.backlog.read(LIB_KEY, 'lib-epic')?.text ?? '', /^- main: /m, 'the parent still names a main');

  const text = needsOperator(await runIn(b, b.app, { LEDGER_TEST_XCODE: '27.2' }, 'go', 'lib-epic'));

  assert.match(text, /lib-task.*needs xcode>=27\.3, has 27\.2/);
  assert.equal(existsSync(path.join(b.h, 'repos', 'me', 'lib', '.claude/worktrees/lib-task')), false, 'the child was started');
});


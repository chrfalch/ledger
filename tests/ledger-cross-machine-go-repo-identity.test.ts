import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fakeRepository, ok } from './ledger-core-fixtures.js';
import { needsOperator } from './ledger-git-fixtures.js';
import { memoryMachines } from './memory-fixtures.js';
import {
  worktreeOf,
  output,
  withoutRemote,
  localRepo,
  machines,
  gone,
  workedIn,
  backlogOnA,
  hubOf,
  crossRepoTreeOnA,
  childLine,
  namesHomeOf,
  checkoutAt,
  LIB_URL,
  type Machines,
} from './ledger-cross-machine-go-shared.js';

test('ledger go of a child whose parent\'s repo B has no checkout of warns with --repo, and not the path of A\'s home', async (t) => {
  const { a, b } = await crossRepoTreeOnA(t, { hubOnB: false });

  const ran = await b.run(b.app, 'go', 'kid');

  assert.equal(ran.status, 0, output(ran));
  assert.match(ran.stderr, /kid is not marked started in epic/);
  assert.match(ran.stderr, /--repo/);
  assert.ok(!ran.stderr.includes(a.h), `the warning names A's home ${a.h}:\n${ran.stderr}`);
});

const childLines = (parent: string, slug: string): string[] => parent.split('\n').filter((line) => line.startsWith(`- ${slug}`));

test('a checkout with no remote on B does not take a task whose repo has a path as its remote, though the folder names match', async (t) => {
  // The origin of app is a folder, so its key is a path, as a file:// remote gives.
  const { a, b } = await machines(
    t,
    async (m) => void ok(await m.run(m.app, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.')),
    (m) => void withoutRemote(m.fake, m.app),
  );

  const ran = await b.run(b.app, 'go', 'fix-login');

  assert.equal(ran.status, 3, output(ran));
  assert.ok(!output(ran).includes(a.h), output(ran));
  assert.equal(existsSync(worktreeOf(b, 'fix-login')), false, 'a worktree was made');
});

test(
  'a checkout with no remote on B does not take a task whose repo had two remotes and no origin, though the folder names match',
  { todo: 'no stored field tells a repo with no remote from one whose key is its path for another reason; the fix waits for a decision' },
  async (t) => {
    // With two remotes and neither named origin, the key of app is the path of its checkout, as with no remote (D10).
    const { a, b } = await machines(
      t,
      async (m, fake) => {
        const repo = fake.state.repos[m.app];
        const origin = repo.remotes?.origin;
        assert.ok(origin !== undefined);
        repo.remotes = { upstream: origin, fork: { url: 'https://github.com/me/fork.git', branches: {} } };
        delete repo.originHead;
        ok(await m.run(m.app, 'task', 'new', 'fix-login', '--goal', 'Users cannot log in.'));
      },
      (m) => void withoutRemote(m.fake, m.app),
    );

    const ran = await b.run(b.app, 'go', 'fix-login');

    assert.ok(ran.status === 3 || ran.status === 6, output(ran));
    assert.match(output(ran), /--repo/);
    assert.ok(!output(ran).includes(a.h), output(ran));
    assert.equal(existsSync(worktreeOf(b, 'fix-login')), false, 'a worktree was made');
  },
);

test('ledger go from an unrelated repo that B keeps at the path A\'s ledger names starts the task in the checkout of its repo in ~/repos, not there', async (t) => {
  const { a, b } = await backlogOnA(t);
  const unrelated = checkoutAt(b, a.app, 'https://github.com/other/app.git');

  const ran = await b.run(unrelated, 'go', 'fix-login');

  assert.equal(ran.status, 0, output(ran));
  assert.doesNotMatch(ran.stdout, /cloned/);
  assert.equal(existsSync(path.join(unrelated, '.claude/worktrees/fix-login')), false, 'started in the unrelated repo');
  assert.ok(existsSync(worktreeOf(b, 'fix-login')), `not started in B's checkout at ~/repos/app:\n${output(ran)}`);
});

test('ledger go of A\'s parent does not start the task of that slug that an unrelated repo at the path of A\'s child line has on B', async (t) => {
  let hubA = '';
  let libA = '';
  let hubB = '';
  const { b, fake } = await machines(
    t,
    async (a) => {
      hubA = hubOf(a);
      libA = checkoutAt(a, path.join(a.h, 'repos', 'lib'), LIB_URL);
      ok(await a.run(hubA, 'task', 'new', 'epic', '--goal', 'The parent.'));
      ok(await a.run(libA, 'task', 'new', 'kid', '--goal', 'The child.'));
      ok(await a.run(hubA, 'tree', 'add', 'epic', `kid@${libA}`));
    },
    (m) => {
      hubB = hubOf(m);
    },
  );
  gone(fake, hubA);
  gone(fake, libA);
  checkoutAt(b, libA, 'https://github.com/other/lib.git');
  ok(await b.run(libA, 'task', 'new', 'kid', '--goal', 'Unrelated.'));

  const ran = await b.run(hubB, 'go', 'epic');

  assert.equal(existsSync(path.join(libA, '.claude/worktrees/kid')), false, `the unrelated kid was started:\n${output(ran)}`);
  assert.match(needsOperator(ran), /--repo/);
});

test('ledger go of one of two children with one slug in two repos rewrites only its own line in the parent', async (t) => {
  let hubA = '';
  let libA = '';
  let hubB = '';
  let libB = '';
  const { a, b, fake } = await machines(
    t,
    async (m) => {
      hubA = hubOf(m);
      libA = checkoutAt(m, path.join(m.h, 'repos', 'lib'), LIB_URL);
      ok(await m.run(hubA, 'task', 'new', 'epic', '--goal', 'The parent.'));
      ok(await m.run(m.app, 'task', 'new', 'kid', '--goal', 'The child in app.'));
      ok(await m.run(libA, 'task', 'new', 'kid', '--goal', 'The child in lib.'));
      ok(await m.run(m.app, 'tree', 'add', `epic@${hubA}`, 'kid'));
      ok(await m.run(libA, 'tree', 'add', `epic@${hubA}`, 'kid'));
    },
    (m) => {
      hubB = hubOf(m);
      libB = checkoutAt(m, path.join(m.h, 'repos', 'lib'), LIB_URL);
    },
  );
  gone(fake, hubA);
  gone(fake, libA);
  await workedIn(b, hubB);

  const ran = await b.run(libB, 'go', 'kid');

  assert.equal(ran.status, 0, output(ran));
  const lines = childLines(ok(await b.run(hubB, 'show', 'epic')), 'kid');
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.ok(lines.some((line) => line.includes(a.app)), `the line of the child in app was rewritten:\n${lines.join('\n')}`);
  assert.ok(lines.some((line) => line.includes(libB)), `no line names B's lib:\n${lines.join('\n')}`);
  assert.ok(!lines.some((line) => line.includes(libA)), `the line of the child in lib still names A's lib:\n${lines.join('\n')}`);
});

test('ledger tree add from B refuses to make A\'s parent in another repo a child of its own child', async (t) => {
  const { b, hubB } = await crossRepoTreeOnA(t);

  const ran = await b.run(b.app, 'tree', 'add', 'kid', `epic@${hubB}`);

  assert.equal(ran.status, 1, output(ran));
  assert.match(ran.stderr, /cycle/);
});

test('ledger tree remove from B unlinks A\'s child from its parent in another repo, whose links hold A\'s paths', async (t) => {
  const { b, hubB } = await crossRepoTreeOnA(t);

  const ran = await b.run(b.app, 'tree', 'remove', `epic@${hubB}`, 'kid');

  assert.equal(ran.status, 0, output(ran));
  assert.doesNotMatch(ok(await b.run(b.app, 'show', 'kid')), /parent:/);
  assert.deepEqual(childLines(ok(await b.run(hubB, 'show', 'epic')), 'kid'), []);
});

test('a <slug>@<path> of A\'s that maps to no checkout on B exits 6', async (t) => {
  const { b, hubA } = await crossRepoTreeOnA(t, { hubOnB: false });

  const ran = await b.run(b.app, 'tree', 'show', `epic@${hubA}`);

  assert.match(needsOperator(ran), /--repo/);
});

test('ledger go from B\'s checkout starts A\'s task in the checkout B\'s host record names, as A\'s path is no checkout on B', async (t) => {
  const { a, b } = await backlogOnA(t);
  const recorded = fakeRepository(b.fake, b.h, path.join(b.h, 'work', 'app'), path.join(a.h, 'remotes/app.git'));
  await workedIn(b, recorded);

  const ran = await b.run(b.app, 'go', 'fix-login');

  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(path.join(recorded, '.claude/worktrees/fix-login')), `not started in the recorded checkout:\n${output(ran)}`);
  assert.equal(existsSync(worktreeOf(b, 'fix-login')), false, 'started in the checkout the command ran in');
});

/** Machines A and B whose checkouts of app have no remote, after `onA` wrote A's tasks. */
const withoutRemotes = (t: TestContext, onA: Parameters<typeof machines>[1]): Promise<Machines> =>
  machines(
    t,
    async (a, fake) => {
      withoutRemote(fake, a.app);
      await onA(a, fake);
    },
    (b) => void withoutRemote(b.fake, b.app),
  );

test('with no remote on either machine, ledger show from B\'s checkout of app prints the task A wrote in its own app', async (t) => {
  const { b } = await withoutRemotes(t, async (a) => void ok(await a.run(a.app, 'task', 'new', 'solo', '--goal', 'No remote.')));

  const ran = await b.run(b.app, 'show', 'solo');

  assert.equal(ran.status, 0, output(ran));
  assert.match(ran.stdout, /No remote\./);
});

test('with no remote on either machine, ledger go of A\'s parent from B\'s app starts its child in the same repo', async (t) => {
  const { b } = await withoutRemotes(t, async (a) => {
    ok(await a.run(a.app, 'task', 'new', 'epic', '--goal', 'The parent.'));
    ok(await a.run(a.app, 'task', 'new', 'kid', '--goal', 'The child.'));
    ok(await a.run(a.app, 'tree', 'add', 'epic', 'kid'));
  });

  const ran = await b.run(b.app, 'go', 'epic');

  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(worktreeOf(b, 'kid')), 'no worktree for kid under B');
});

/** A, with no remote, has twin active in app and in the backlog of a second app; B, with no remote. */
async function twinsOnA(t: TestContext): Promise<Machines> {
  let other = '';
  const all = await withoutRemotes(t, async (a) => {
    ok(await a.run(a.app, 'task', 'new', 'twin', '--goal', 'In the first app.'));
    ok(await a.run(a.app, 'go', 'twin'));
    other = localRepo(a, path.join(a.h, 'work', 'app'));
    ok(await a.run(other, 'task', 'new', 'twin', '--goal', 'In the second app.'));
  });
  gone(all.fake, other);
  return all;
}

test('ledger task claim from B exits 6 and names --repo when two repos with no remote and the folder name app have the slug, one active', async (t) => {
  const { a, b } = await twinsOnA(t);

  const text = needsOperator(await b.run(b.app, 'task', 'claim', 'twin', '--session', 's1'));

  assert.match(text, /--repo/);
  assert.ok(!text.includes(a.h), text);
});

test('ledger task retire --force from B exits 6 and retires nothing when two repos with no remote and the folder name app have the slug', async (t) => {
  const { b } = await twinsOnA(t);

  const ran = await b.run(b.app, 'task', 'retire', 'twin', '--force');

  assert.match(needsOperator(ran), /--repo/);
  assert.doesNotMatch(ran.stdout, /archived/);
});

test('ledger task retire from B of A\'s child in another repo marks the parent\'s line, and names no path of A\'s', async (t) => {
  const { a, b, hubB } = await crossRepoTreeOnA(t);
  await workedIn(b, hubB);

  const ran = await b.run(b.app, 'task', 'retire', 'kid');

  assert.equal(ran.status, 0, output(ran));
  assert.ok(!namesHomeOf(a, output(ran)), `the retire names A's home ${a.h}:\n${output(ran)}`);
  assert.match(childLine(ok(await b.run(hubB, 'show', 'epic')), 'kid'), /\(retired /);
  const archived = ok(await b.run(b.app, 'show', 'kid'));
  assert.ok(!namesHomeOf(a, archived), `the archive copy names A's home ${a.h}:\n${archived}`);
});

test('ledger task retire of a child whose parent is in a repo with no remote, whose checkout is gone, marks the parent\'s line and copies the report', async (t) => {
  const { a, fake } = memoryMachines(t);
  const hub = localRepo(a, path.join(a.h, 'repos', 'hub'));
  ok(await a.run(hub, 'task', 'new', 'epic', '--goal', 'The parent.'));
  ok(await a.run(a.app, 'task', 'new', 'kid', '--goal', 'The child.'));
  ok(await a.run(a.app, 'tree', 'add', `epic@${hub}`, 'kid'));
  ok(await a.run(a.app, 'notes', 'report', '--parent', 'The child is done.', '--task', 'kid'));
  gone(fake, hub);

  ok(await a.run(a.app, 'task', 'retire', 'kid'));

  const parent = ok(await a.run(a.app, 'show', 'epic', '--repo', hub));
  assert.match(childLine(parent, 'kid'), /\(retired /);
  assert.match(parent, /The child is done\./);
});

test('ledger go --repo <key> settles which of two repos with no remote and the folder name app that share the slug is meant', async (t) => {
  let other = '';
  const { b, fake } = await withoutRemotes(t, async (a) => {
    ok(await a.run(a.app, 'task', 'new', 'twin', '--goal', 'In the first app.'));
    other = localRepo(a, path.join(a.h, 'work', 'app'));
    ok(await a.run(other, 'task', 'new', 'twin', '--goal', 'In the second app.'));
  });
  gone(fake, other);

  const ran = await b.run(b.app, 'go', 'twin', '--repo', other);

  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(worktreeOf(b, 'twin')), 'no worktree for twin under B');
  assert.match(ok(await b.run(b.app, 'show', 'twin')), /In the second app\./);
});


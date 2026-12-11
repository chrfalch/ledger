import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isAllowed } from '../tools/ledger/clone.js';
import { Failure } from '../tools/ledger/failure.js';
import * as settings from '../tools/ledger/settings.js';
import { fakeRepository, git, home, ledgerText, ok, repoKeyOf } from './ledger-core-fixtures.js';
import { APP, failed, gitRan, ledgerOkHere, machine, remote, remoteFiles, remoteHead, runHere, today } from './ledger-git-fixtures.js';
import { type Listed, SLUG, recordOf, writeSettings, setUpAs, inHead, listed, linesWith, twoMachines, twoMachinesInMemory, changeInMemory, writeBacklogInMemory, everything } from './ledger-other-machines-shared.js';
import { memorySetup } from './memory-fixtures.js';

// ------------------------------------------------------------------------------------------------------------ host name

test('hostLabel is the host name up to its first dot, in lowercase, with each character outside a-z, 0-9 and - as -', () => {
  const cases: [string, string][] = [
    ['Christians-MacBook-Pro.local', 'christians-macbook-pro'],
    ['My Mac_2', 'my-mac-2'],
    ['build-01.ci.example.com', 'build-01'],
    ['plain', 'plain'],
  ];
  for (const [raw, label] of cases) assert.equal(settings.hostLabel(raw), label, raw);
});

test('hostLabel trims the hyphens at either end', () => {
  assert.equal(settings.hostLabel('_Mac_.local'), 'mac');
  assert.equal(settings.hostLabel('___'), '');
});

test('a host name that gives no label fails and says to set "host" in the settings file', (t) => {
  const h = home(t);
  t.mock.method(os, 'hostname', () => '___');

  assert.throws(
    () => settings.readHost(h),
    (error: unknown) => error instanceof Failure && /"host"/.test(error.message) && error.message.includes('~/.claude/ledger-settings.json'),
  );
});

test('a "host" setting that is no label fails and says to set "host" in the settings file', (t) => {
  const h = home(t);
  for (const host of ['Work Laptop', 'work_laptop', '', 7]) {
    writeFileSync(path.join(h, '.claude/ledger-settings.json'), JSON.stringify({ storage: 'git', host }));
    assert.throws(
      () => settings.readHost(h),
      (error: unknown) => error instanceof Failure && /"host"/.test(error.message) && error.message.includes('~/.claude/ledger-settings.json'),
      JSON.stringify(host),
    );
  }
});

test('the allowlist takes a host folder only as lowercase letters, digits and hyphens', () => {
  assert.ok(isAllowed('active/work-laptop-2/app/fix-login.md'));
  for (const host of ['Work-Laptop', 'work_laptop', 'work laptop', 'work.laptop']) assert.equal(isAllowed(`active/${host}/app/fix-login.md`), false, host);
});

test('ledger store sync and the pre-push hook of a manual git push both refuse a copy in a host folder that is no label', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpAs(a, 'host-a');
  await ledgerOkHere(a, 'store', 'sync');
  const before = remoteHead(bare);
  const file = 'active/Host_A/app/fix-login.md';
  mkdirSync(path.dirname(path.join(a.clone, file)), { recursive: true });
  writeFileSync(path.join(a.clone, file), ledgerText({ slug: SLUG, main: a.app }));
  git(a.h, a.clone, 'add', '-f', '--', file);
  git(a.h, a.clone, 'commit', '--quiet', '-m', 'by hand');

  const pushed = gitRan(a.h, a.clone, 'push', 'origin', 'HEAD:main');
  const synced = await runHere(a, ['store', 'sync']);

  for (const [who, ran] of [['git push', pushed], ['ledger store sync', synced]] as const) {
    assert.notEqual(ran.status, 0, `${who} was not blocked`);
    assert.ok(`${ran.stdout}${ran.stderr}`.includes(file), `${who} does not name ${file}:\n${ran.stdout}${ran.stderr}`);
  }
  assert.equal(remoteHead(bare), before);
});

test('with a "host" that is no label, the session start still exits 0', async (t) => {
  const { a } = await twoMachinesInMemory(t);
  writeSettings(a, { host: 'Work Laptop' });

  const started = await a.runWith(a.app, { input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: a.app }) }, 'hook', 'session-start');

  assert.equal(started.status, 0, started.stderr);
});

test('the active record of a task names the host of the machine that started it: "host", else the label of its host name', async (t) => {
  const a = memorySetup(t);
  const app = a.repos.addRepo(path.join(a.h, 'repos', 'app'));
  const record = async (slug: string): Promise<string> => {
    ok(await a.run(app, 'task', 'new', slug, '--goal', 'Users cannot log in.'));
    ok(await a.run(app, 'go', slug));
    return a.store.active.read(repoKeyOf(app), slug)?.text ?? assert.fail(`ledger go made no active record of ${slug}`);
  };
  const unset = await record(SLUG);
  writeSettings(a, { host: 'work-laptop' });
  const set = await record('second');

  assert.match(unset, new RegExp(`^- host: ${settings.hostLabel(os.hostname())}$`, 'm'));
  assert.match(set, /^- host: work-laptop$/m);
});

// ---------------------------------------------------------------------------------------------------- another machine

test('a started task is committed as its active record, and another machine lists it as on host-a', async (t) => {
  const { bare, b } = await twoMachines(t);

  assert.ok(remoteFiles(bare).includes(recordOf()), 'the record is not on the remote');
  assert.match(linesWith(await ledgerOkHere(b, 'list'), SLUG).join('\n'), /on host-a/);
  const entries = (await listed(b)).filter(({ slug }) => slug === SLUG);
  assert.equal(entries.length, 1, JSON.stringify(entries));
  assert.equal(entries[0].place, 'active');
  assert.equal(entries[0].host, 'host-a');
});

test('ledger show of a task on another machine says it is read-only and on which host, then prints the ledger unchanged', async (t) => {
  const { b, shown: text } = await twoMachinesInMemory(t);

  const shown = ok(await b.run(b.app, 'show', SLUG));

  const firstLine = shown.split('\n')[0];
  assert.match(firstLine, /read-only/);
  assert.match(firstLine, /host-a/);
  assert.ok(shown.endsWith(text), `the ledger is not printed unchanged:\n${shown}`);
  assert.equal(shown.slice(0, shown.length - text.length).trim(), firstLine.trim(), 'more than one line before the ledger');
});

test('ledger go of a task on another machine exits non-zero, names the host, says it is read-only, and creates nothing', async (t) => {
  const { b, fake } = await twoMachinesInMemory(t);
  const before = everything(b);

  const ran = await b.run(b.app, 'go', SLUG);

  assert.notEqual(ran.status, 0, ran.stdout);
  assert.match(ran.stderr, /host-a/);
  assert.match(ran.stderr, /read-only/);
  assert.equal(existsSync(path.join(b.app, '.claude/worktrees', SLUG)), false, 'a worktree was made');
  const branches = Object.keys(fake.state.repos[b.app].refs ?? {}).filter((ref) => ref.startsWith('refs/heads/') && ref.includes(SLUG));
  assert.deepEqual(branches, [], 'a branch was made');
  assert.deepEqual(everything(b), before);
});

test('ledger go of a task on another machine refuses also when it has a child in the backlog here, and starts no child', async (t) => {
  const { a, b } = await twoMachinesInMemory(t);
  ok(await a.run(a.app, 'task', 'new', 'kid', '--goal', 'A child of the task on host A.'));
  ok(await a.run(a.app, 'tree', 'add', SLUG, 'kid'));

  const ran = await b.run(b.app, 'go', SLUG);

  assert.notEqual(ran.status, 0, ran.stdout);
  assert.match(ran.stderr, /host-a/);
  assert.match(ran.stderr, /read-only/);
  assert.equal(existsSync(path.join(b.app, '.claude/worktrees', 'kid')), false, 'the child was started');
});

test('ledger task retire removes the record in the commit that archives the task, and the other machine then lists it as retired', async (t) => {
  const { a, b } = await twoMachines(t);
  assert.ok((await listed(b)).some(({ slug, host }) => slug === SLUG && host === 'host-a'), 'B does not list the task as on host-a before the retire');

  await ledgerOkHere(a, 'task', 'retire', SLUG, '--force');

  const archived = `archive/${APP}/${today()}-${SLUG}.json`;
  const archiving = git(a.h, a.clone, 'log', '--format=%H', '--diff-filter=A', '--', archived);
  assert.notEqual(archiving, '', `no commit adds ${archived}`);
  const changes = git(a.h, a.clone, 'show', '--no-renames', '--name-status', '--format=', archiving).split('\n');
  assert.ok(changes.includes(`A\t${archived}`), changes.join('\n'));
  assert.ok(changes.includes(`D\t${recordOf()}`), `the archive commit does not remove the record:\n${changes.join('\n')}`);
  assert.equal(inHead(a, recordOf()), false);

  await ledgerOkHere(a, 'store', 'sync');
  await ledgerOkHere(b, 'store', 'sync');

  assert.deepEqual((await listed(b)).filter(({ slug }) => slug === SLUG), []);
  const all = (await listed(b, '--archived')).filter(({ slug }) => slug === SLUG);
  assert.deepEqual(all.map(({ status }) => status), ['retired']);
  assert.ok(all.every(({ host }) => host === undefined));
});

test('an active task hides a backlog ledger with the same repo and slug', async (t) => {
  const { b, key } = await twoMachinesInMemory(t);
  writeBacklogInMemory(b, key, SLUG, { main: b.app, goal: 'The backlog twin.' });

  const entries = (JSON.parse(ok(await b.run(b.app, 'list', '--json'))) as { tasks: Listed[] }).tasks.filter(({ slug }) => slug === SLUG);

  assert.deepEqual(
    entries.map(({ place, host }) => ({ place, host })),
    [{ place: 'active', host: 'host-a' }],
  );
  assert.equal(linesWith(ok(await b.run(b.app, 'list')), SLUG).length, 1);
});

test('a clone of the same remote under another folder name sees the task of another machine as on host-a, by its repo key', async (t) => {
  const { a, b, fake, shown: text } = await twoMachinesInMemory(t);
  const elsewhere = fakeRepository(fake, b.h, path.join(b.h, 'repos', 'login-service'), fake.state.repos[a.app].remotes?.origin?.url);

  const tasks = (JSON.parse(ok(await b.run(elsewhere, 'list', '--json'))) as { tasks: Listed[] }).tasks;
  const shown = ok(await b.run(elsewhere, 'show', SLUG));
  const went = await b.run(elsewhere, 'go', SLUG);

  assert.deepEqual(
    tasks.filter(({ slug }) => slug === SLUG).map(({ place, host }) => ({ place, host })),
    [{ place: 'active', host: 'host-a' }],
  );
  assert.match(shown.split('\n')[0], /host-a.*read-only/);
  assert.ok(shown.endsWith(text), shown);
  assert.notEqual(went.status, 0, went.stdout);
  assert.match(went.stderr, /host-a/);
  assert.equal(existsSync(path.join(elsewhere, '.claude/worktrees', SLUG)), false, 'a worktree was made');
});

test('ledger show --repo <label> from a folder outside the repo finds a task of another machine filed only under the key with that label', async (t) => {
  const { b, shown: text } = await twoMachinesInMemory(t);

  const shown = await b.run(b.h, 'show', SLUG, '--repo', 'app');

  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout.split('\n')[0], /host-a.*read-only/);
  assert.ok(shown.stdout.endsWith(text), shown.stdout);
});

test('ledger notes of a task on another machine refuses, names the host, says it is read-only, and changes nothing', async (t) => {
  const { b } = await twoMachines(t);
  const before = readFileSync(path.join(b.clone, recordOf()), 'utf8');

  for (const args of [
    ['notes', 'check', '--task', SLUG],
    ['notes', 'note', 'A note.', '--task', SLUG],
  ]) {
    const ran = await runHere(b, args);
    assert.equal(ran.status, 1, `${args.join(' ')}: ${ran.stdout}${ran.stderr}`);
    assert.equal(ran.stdout, '', args.join(' '));
    assert.match(ran.stderr, /host-a.*read-only/, args.join(' '));
  }
  assert.equal(readFileSync(path.join(b.clone, recordOf()), 'utf8'), before);
  assert.equal(git(b.h, b.clone, 'status', '--porcelain'), '');
});

test('on one memory store, ledger notes of a task on another machine refuses, names the host, says it is read-only, and changes nothing in the store', async (t) => {
  const { b, key } = await twoMachinesInMemory(t);
  const before = everything(b);
  assert.ok(b.store.active.has(key, SLUG), `B reads no record of ${SLUG}`);

  for (const args of [
    ['notes', 'check', '--task', SLUG],
    ['notes', 'note', 'A note.', '--task', SLUG],
  ]) {
    const ran = await b.run(b.app, ...args);
    assert.equal(ran.status, 1, `${args.join(' ')}: ${ran.stdout}${ran.stderr}`);
    assert.equal(ran.stdout, '', args.join(' '));
    assert.match(ran.stderr, /host-a.*read-only/, args.join(' '));
  }
  assert.deepEqual(everything(b), before);
});

test('ledger task claim of a task on another machine names the host and says it is read-only, not that it is retired', async (t) => {
  const { b } = await twoMachinesInMemory(t);

  const claimed = failed(await b.run(b.app, 'task', 'claim', SLUG, '--session', 's1'));

  assert.match(claimed, /host-a/);
  assert.match(claimed, /read-only/);
  assert.doesNotMatch(claimed, /retired/);
});

test('ledger task park of a task on another machine refuses, names the host, says it is read-only, and changes nothing', async (t) => {
  const { b } = await twoMachinesInMemory(t);
  const before = everything(b);

  const parked = failed(await b.run(b.app, 'task', 'park', SLUG, '--reason', 'waits for review'));

  assert.match(parked, /host-a/);
  assert.match(parked, /read-only/);
  assert.deepEqual(everything(b), before);
});

test('ledger tree add of a child under a parent on another machine refuses before it changes the child', async (t) => {
  const { b, key } = await twoMachinesInMemory(t);
  ok(await b.run(b.app, 'task', 'new', 'kid', '--goal', 'A child of the task on host A.'));
  const before = b.store.backlog.read(key, 'kid')?.text;
  assert.ok(before !== undefined, 'no backlog ledger of kid');

  const added = failed(await b.run(b.app, 'tree', 'add', SLUG, 'kid'));

  assert.match(added, /host-a/);
  assert.match(added, /read-only/);
  assert.equal(b.store.backlog.read(key, 'kid')?.text, before, 'the child names a parent it is not a child of');
});

test('ledger tree remove of a child on another machine refuses before it changes the parent here', async (t) => {
  const machines = await twoMachinesInMemory(t);
  const { b, key } = machines;
  changeInMemory(machines, (text) => text.replace('## Location\n', '## Location\n- parent: umbrella\n'));
  writeBacklogInMemory(b, key, 'umbrella', { goal: 'The parent on host B.', children: [`- ${SLUG}`] });
  const before = b.store.backlog.read(key, 'umbrella')?.text;
  assert.match(before ?? '', new RegExp(`^- ${SLUG}`, 'm'), 'the parent does not list the child');

  const removed = failed(await b.run(b.app, 'tree', 'remove', 'umbrella', SLUG));

  assert.match(removed, /host-a/);
  assert.match(removed, /read-only/);
  assert.equal(b.store.backlog.read(key, 'umbrella')?.text, before, 'the parent lost its child line');
});

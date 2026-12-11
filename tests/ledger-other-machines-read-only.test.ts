import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isAllowed } from '../tools/ledger/clone.js';
import { Failure } from '../tools/ledger/failure.js';
import * as settings from '../tools/ledger/settings.js';
import { git, home, ledgerText, ok, readLedgerFile, repoKeyOf } from './ledger-core-fixtures.js';
import { APP, APP_ORIGIN, failed, gitRan, ledgerOkHere, machine, remote, remoteFiles, remoteHead, runHere, today, URL } from './ledger-git-fixtures.js';
import { type Listed, SLUG, recordOf, writeSettings, setUpAs, startTask, inHead, listed, linesWith, twoMachines, twoMachinesInMemory, changeOnA, writeBacklogMarkdown } from './ledger-other-machines-shared.js';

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
  const a = machine(t, remote(t));
  await setUpAs(a, 'host-a');
  await startTask(a);
  writeSettings(a, { storage: 'git', host: 'Work Laptop' });

  const started = await runHere(a, ['hook', 'session-start'], { cwd: a.app, input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: a.app }) });

  assert.equal(started.status, 0, started.stderr);
});

test('the active record of a task names the host of the machine that started it: "host", else the label of its host name', async (t) => {
  const a = machine(t, remote(t));
  ok(await runHere(a, ['store', 'sync', 'init', URL]));
  writeSettings(a, { storage: 'git' });
  const unset = await startTask(a);
  writeSettings(a, { storage: 'git', host: 'work-laptop' });
  const set = await startTask(a, 'second');

  assert.match(readLedgerFile(unset), new RegExp(`^- host: ${settings.hostLabel(os.hostname())}$`, 'm'));
  assert.match(readLedgerFile(set), /^- host: work-laptop$/m);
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
  const { b, shown: text } = await twoMachines(t);

  const shown = await ledgerOkHere(b, 'show', SLUG);

  const firstLine = shown.split('\n')[0];
  assert.match(firstLine, /read-only/);
  assert.match(firstLine, /host-a/);
  assert.ok(shown.endsWith(text), `the ledger is not printed unchanged:\n${shown}`);
  assert.equal(shown.slice(0, shown.length - text.length).trim(), firstLine.trim(), 'more than one line before the ledger');
});

test('ledger go of a task on another machine exits non-zero, names the host, says it is read-only, and creates nothing', async (t) => {
  const { b } = await twoMachines(t);
  const head = git(b.h, b.clone, 'rev-parse', 'HEAD');

  const ran = await runHere(b, ['go', SLUG]);

  assert.notEqual(ran.status, 0, ran.stdout);
  assert.match(ran.stderr, /host-a/);
  assert.match(ran.stderr, /read-only/);
  assert.equal(existsSync(path.join(b.app, '.claude/worktrees', SLUG)), false, 'a worktree was made');
  assert.equal(git(b.h, b.app, 'branch', '--list', `*${SLUG}*`), '', 'a branch was made');
  assert.equal(git(b.h, b.clone, 'rev-parse', 'HEAD'), head);
  assert.equal(git(b.h, b.clone, 'status', '--porcelain'), '');
});

test('ledger go of a task on another machine refuses also when it has a child in the backlog here, and starts no child', async (t) => {
  const machines = await twoMachines(t);
  const { a, b } = machines;
  await ledgerOkHere(a, 'task', 'new', 'kid', '--goal', 'A child of the task on host A.');
  await ledgerOkHere(a, 'tree', 'add', SLUG, 'kid');
  await ledgerOkHere(a, 'store', 'sync');
  await ledgerOkHere(b, 'store', 'sync');

  const ran = await runHere(b, ['go', SLUG]);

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
  const { b } = await twoMachines(t);
  const twin = path.join(b.clone, 'backlog', APP, `${SLUG}.md`);
  mkdirSync(path.dirname(twin), { recursive: true });
  writeFileSync(twin, ledgerText({ slug: SLUG, main: b.app, goal: 'The backlog twin.' }));
  git(b.h, b.clone, 'add', '-f', '--', `backlog/${APP}/${SLUG}.md`);
  git(b.h, b.clone, 'commit', '--quiet', '-m', 'a backlog twin');

  const entries = (await listed(b)).filter(({ slug }) => slug === SLUG);

  assert.deepEqual(
    entries.map(({ place, host }) => ({ place, host })),
    [{ place: 'active', host: 'host-a' }],
  );
  assert.equal(linesWith(await ledgerOkHere(b, 'list'), SLUG).length, 1);
});

test('a clone of the same remote under another folder name sees the task of another machine as on host-a, by its repo key', async (t) => {
  const { b, shown: text } = await twoMachines(t);
  const elsewhere = path.join(b.h, 'repos', 'login-service');
  git(b.h, b.h, 'clone', '--quiet', APP_ORIGIN, elsewhere);

  const tasks = (JSON.parse(ok(await runHere(b, ['list', '--json'], { cwd: elsewhere }))) as { tasks: Listed[] }).tasks;
  const shown = ok(await runHere(b, ['show', SLUG], { cwd: elsewhere }));
  const went = await runHere(b, ['go', SLUG], { cwd: elsewhere });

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
  const { b, shown: text } = await twoMachines(t);

  const shown = await runHere(b, ['show', SLUG, '--repo', 'app'], { cwd: b.h });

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
  const { b } = await twoMachinesInMemory(t);
  const key = repoKeyOf(b.app);
  const everything = (): string[] =>
    (['backlog', 'active', 'archive'] as const).flatMap((place) => b.store[place].repos().flatMap((repo) => b.store[place].list(repo).map(({ location, text }) => `${location}\n${text}`)));
  const before = everything();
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
  assert.deepEqual(everything(), before);
});

test('ledger task claim of a task on another machine names the host and says it is read-only, not that it is retired', async (t) => {
  const { b } = await twoMachinesInMemory(t);

  const claimed = failed(await b.run(b.app, 'task', 'claim', SLUG, '--session', 's1'));

  assert.match(claimed, /host-a/);
  assert.match(claimed, /read-only/);
  assert.doesNotMatch(claimed, /retired/);
});

test('ledger task park of a task on another machine refuses, names the host, says it is read-only, and changes nothing', async (t) => {
  const { b } = await twoMachines(t);
  const head = git(b.h, b.clone, 'rev-parse', 'HEAD');
  const before = readFileSync(path.join(b.clone, recordOf()), 'utf8');

  const parked = failed(await runHere(b, ['task', 'park', SLUG, '--reason', 'waits for review']));

  assert.match(parked, /host-a/);
  assert.match(parked, /read-only/);
  assert.equal(readFileSync(path.join(b.clone, recordOf()), 'utf8'), before);
  assert.equal(git(b.h, b.clone, 'rev-parse', 'HEAD'), head);
  assert.equal(git(b.h, b.clone, 'status', '--porcelain'), '');
});

test('ledger tree add of a child under a parent on another machine refuses before it changes the child', async (t) => {
  const { b } = await twoMachines(t);
  await ledgerOkHere(b, 'task', 'new', 'kid', '--goal', 'A child of the task on host A.');
  const kid = path.join(b.clone, 'backlog', APP, 'kid.json');
  const before = readFileSync(kid, 'utf8');

  const added = failed(await runHere(b, ['tree', 'add', SLUG, 'kid']));

  assert.match(added, /host-a/);
  assert.match(added, /read-only/);
  assert.equal(readFileSync(kid, 'utf8'), before, 'the child names a parent it is not a child of');
});

test('ledger tree remove of a child on another machine refuses before it changes the parent here', async (t) => {
  const machines = await twoMachines(t);
  const { b } = machines;
  await changeOnA(machines, (text) => text.replace('## Location\n', '## Location\n- parent: umbrella\n'));
  // Markdown from before task records, which the store still reads: a record cannot be appended to as text.
  const umbrella = path.join(b.clone, 'backlog', APP, 'umbrella.md');
  writeBacklogMarkdown(b, 'umbrella', { goal: 'The parent on host B.', children: [`- ${SLUG}`] });
  const before = readFileSync(umbrella, 'utf8');

  const removed = failed(await runHere(b, ['tree', 'remove', 'umbrella', SLUG]));

  assert.match(removed, /host-a/);
  assert.match(removed, /read-only/);
  assert.equal(readFileSync(umbrella, 'utf8'), before, 'the parent lost its child line');
});

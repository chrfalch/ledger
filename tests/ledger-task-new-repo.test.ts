import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseLedger } from '../tools/ledger/format.js';
import { reposNamed } from '../tools/ledger/repo-name.js';
import { fakeInit, fakeOutside, fakeRepository, ledgerText, ok, worktreeOf, type Ran } from './ledger-core-fixtures.js';
import { memorySetup, type MemoryWorld } from './memory-fixtures.js';

const LEDGER_KEY = 'github.com/chrfalch/ledger';
const HUB_KEY = 'github.com/me/hub';
const API_KEY = 'github.com/acme/api';
const TEAM_TOOLS = 'gitlab.com/team/tools';
const TOOLS_FORK = 'github.com/me/tools-fork';

const output = ({ stdout, stderr }: Ran): string => `stdout:\n${stdout}\nstderr:\n${stderr}`;

type World = MemoryWorld & { ledger: string; hub: string };

/**
 * One machine whose host record names its checkouts of ledger and hub, and no task of either yet. Commands run in the
 * HOME, which is in no git repository.
 */
function world(t: TestContext): World {
  const w = memorySetup(t);
  const ledger = fakeRepository(w.fake, w.h, path.join(w.h, 'repos/ledger'), `https://github.com/chrfalch/ledger.git`);
  const hub = fakeRepository(w.fake, w.h, path.join(w.h, 'repos/hub'), `https://github.com/me/hub.git`);
  const host = w.store.host ?? assert.fail('the memory store has no host');
  w.store.hosts.write({ host, claims: [], repos: { [LEDGER_KEY]: ledger, [HUB_KEY]: hub }, writtenAt: '2026-12-01T00:00:00.000Z' });
  return { ...w, ledger, hub };
}

const backlogText = (w: MemoryWorld, key: string, slug: string): string => w.store.backlog.read(key, slug)?.text ?? assert.fail(`no backlog task ${slug} under ${key}`);

/** Makes the store know each of `keys`, by a backlog task filed under it. */
const knownKeys = (w: MemoryWorld, ...keys: string[]): void => {
  for (const key of keys) w.store.backlog.create(key, 'old-task', ledgerText({ slug: 'old-task' }));
};

/** Backlog tasks `slugs`, with no main line, as task new --repo <name> writes them, under each of `keys`. */
const tasksUnder = (w: MemoryWorld, keys: string[], ...slugs: string[]): void => {
  for (const key of keys) for (const slug of slugs) w.store.backlog.create(key, slug, ledgerText({ slug }));
};

/**
 * The folder ~/repos, which holds a checkout `tools` of TOOLS_FORK, while the store also knows TEAM_TOOLS, whose last
 * segment is tools too.
 */
function toolsFolder(w: MemoryWorld): { repos: string; tools: string } {
  const repos = path.join(w.h, 'repos');
  const tools = fakeRepository(w.fake, w.h, path.join(repos, 'tools'), `https://${TOOLS_FORK}.git`);
  knownKeys(w, TEAM_TOOLS);
  return { repos, tools };
}

const childrenOf = (w: MemoryWorld, key: string, slug: string): string[] => parseLedger(backlogText(w, key, slug)).children.map((child) => child.slug);

function refused(ran: Ran, ...candidates: string[]): void {
  assert.notEqual(ran.status, 0, output(ran));
  for (const candidate of candidates) assert.ok(ran.stderr.includes(candidate), `the refusal does not name ${candidate}:\n${output(ran)}`);
}

test('ledger task new --repo <name> from outside any git repo writes the backlog task under the key the name matches, with no main line', async (t) => {
  const w = world(t);

  const ran = await w.run(w.h, 'task', 'new', 'fix-login', '--repo', 'Ledger', '--goal', 'Users cannot log in.');

  assert.equal(ran.status, 0, output(ran));
  const { location, goal } = parseLedger(backlogText(w, LEDGER_KEY, 'fix-login'));
  assert.equal(goal, 'Users cannot log in.');
  assert.equal(location.mainLine, undefined, 'a task written by repo key names no checkout');
  assert.equal(w.store.backlog.has(HUB_KEY, 'fix-login'), false);
});

for (const { form, name } of [
  { form: 'key', name: 'GitHub.com/ChrFalch/Ledger' },
  { form: 'last segment', name: 'LEDGER' },
  { form: 'alias', name: 'GitHub.com/ChrFalch/Old-Ledger' },
  { form: 'label', name: 'ChrFalch/LEDGER' },
]) {
  test(`ledger task new --repo <${form}> matches it ignoring case`, async (t) => {
    const w = world(t);
    w.store.aliases.add('github.com/chrfalch/old-ledger', LEDGER_KEY);

    const ran = await w.run(w.h, 'task', 'new', 'by-name', '--repo', name, '--goal', 'Named.');

    assert.equal(ran.status, 0, output(ran));
    assert.equal(w.store.backlog.has(LEDGER_KEY, 'by-name'), true, output(ran));
  });
}

test('ledger task new --repo knows a repo by its tasks too, not only by a host record', async (t) => {
  const w = memorySetup(t);
  fakeOutside(w.fake, w.h);
  w.store.backlog.create('gitlab.com/team/tools', 'old-task', ledgerText({ slug: 'old-task' }));

  const ran = await w.run(w.h, 'task', 'new', 'new-task', '--repo', 'Tools', '--goal', 'More tools.');

  assert.equal(ran.status, 0, output(ran));
  assert.equal(w.store.backlog.has('gitlab.com/team/tools', 'new-task'), true);
});

test('ledger task new --repo <name> that two repos match is refused, naming both, and writes nothing', async (t) => {
  const w = world(t);
  w.store.backlog.create('gitlab.com/you/hub', 'other', ledgerText({ slug: 'other' }));

  const ran = await w.run(w.h, 'task', 'new', 'twin', '--repo', 'Hub', '--goal', 'Which hub?');

  refused(ran, HUB_KEY, 'gitlab.com/you/hub');
  assert.equal(ran.stderr.includes(LEDGER_KEY), false, `a repo the name does not match is listed:\n${output(ran)}`);
  assert.equal(w.store.backlog.has(HUB_KEY, 'twin'), false);
  assert.equal(w.store.backlog.has('gitlab.com/you/hub', 'twin'), false);
});

test('ledger task new --repo <name> that no repo matches exactly is refused, listing every known repo', async (t) => {
  const w = world(t);

  for (const name of ['nope', 'ledg', 'chrfalch']) {
    const ran = await w.run(w.h, 'task', 'new', 'lost', '--repo', name, '--goal', 'Where?');
    refused(ran, LEDGER_KEY, HUB_KEY);
  }
  assert.equal(w.store.backlog.has(LEDGER_KEY, 'lost'), false);
});

test('ledger task new with no --repo outside any git repo is refused, listing every known repo', async (t) => {
  const w = world(t);

  refused(await w.run(w.h, 'task', 'new', 'lost', '--goal', 'Where?'), LEDGER_KEY, HUB_KEY);
});

test('ledger task new --json refuses an unknown repo with ok false and the known repos in the error', async (t) => {
  const w = world(t);

  const ran = await w.run(w.h, 'task', 'new', 'lost', '--repo', 'nope', '--goal', 'Where?', '--json');

  assert.notEqual(ran.status, 0, output(ran));
  const result = JSON.parse(ran.stdout) as { ok: boolean; error: string };
  assert.equal(result.ok, false);
  assert.ok(result.error.includes(LEDGER_KEY) && result.error.includes(HUB_KEY), result.error);
});

test('ledger task new --repo <name> records design refs as given, and none for a repo whose recorded checkout has llp/', async (t) => {
  const w = world(t);
  mkdirSync(path.join(w.ledger, 'llp'));

  ok(await w.run(w.h, 'task', 'new', 'with-refs', '--repo', 'ledger', '--design-refs', '3,12'));
  ok(await w.run(w.h, 'task', 'new', 'without-refs', '--repo', 'ledger'));
  ok(await w.run(w.h, 'task', 'new', 'no-llp', '--repo', 'hub'));

  assert.deepEqual(parseLedger(backlogText(w, LEDGER_KEY, 'with-refs')).location.designRefs, ['3', '12']);
  assert.equal(parseLedger(backlogText(w, LEDGER_KEY, 'without-refs')).location.designRefs, 'none');
  assert.equal(parseLedger(backlogText(w, HUB_KEY, 'no-llp')).location.designRefs, undefined);
});

test('ledger task new --repo <name> reads no folder the store does not name: in a recorded checkout that lost .git, the process there too, it records no design refs', async (t) => {
  const w = memorySetup(t);
  fakeOutside(w.fake, w.h);
  // No remote, so its key is its path, which the store knows by the host record alone.
  const solo = fakeInit(w.fake, path.join(w.h, 'repos/solo'));
  mkdirSync(path.join(solo, 'llp'));
  const host = w.store.host ?? assert.fail('the memory store has no host');
  w.store.hosts.write({ host, claims: [], repos: { [solo]: solo }, writtenAt: '2026-12-01T00:00:00.000Z' });
  delete w.fake.state.repos[solo];
  rmSync(path.join(solo, '.git'), { recursive: true, force: true });
  // The folder of the process, which a path read against no folder would resolve to.
  const before = process.cwd();
  process.chdir(solo);
  t.after(() => process.chdir(before));

  ok(await w.run(solo, 'task', 'new', 'lost-git', '--repo', 'solo'));

  const { location } = parseLedger(backlogText(w, solo, 'lost-git'));
  assert.equal(location.designRefs, undefined, 'a folder with no .git is no checkout, so its llp/ says nothing');
  assert.equal(location.mainLine, undefined);
});

test('ledger go <slug>@<key> promotes a task written by repo name in the checkout the host record names', async (t) => {
  const w = world(t);
  ok(await w.run(w.h, 'task', 'new', 'fix-login', '--repo', 'ledger', '--goal', 'Users cannot log in.'));

  const ran = await w.run(w.h, 'go', `fix-login@${LEDGER_KEY}`);

  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(worktreeOf(w.ledger, 'fix-login')), `not started in the recorded checkout:\n${output(ran)}`);
  assert.equal(w.store.backlog.has(LEDGER_KEY, 'fix-login'), false);
  assert.ok(w.store.active.read(LEDGER_KEY, 'fix-login') !== undefined);
});

test('ledger go <slug>@<key> promotes a backlog task with no main line in the checkout the host record names', async (t) => {
  const w = world(t);
  w.store.backlog.create(LEDGER_KEY, 'no-main', ledgerText({ slug: 'no-main', branch: 'no-main' }));

  const ran = await w.run(w.h, 'go', `no-main@${LEDGER_KEY}`);

  assert.equal(ran.status, 0, output(ran));
  assert.ok(existsSync(worktreeOf(w.ledger, 'no-main')), `not started in the recorded checkout:\n${output(ran)}`);
});

test('ledger task new --repo <name> prints a start line by repo key, and the short one in a checkout of that repo', async (t) => {
  const w = world(t);

  const outside = ok(await w.run(w.h, 'task', 'new', 'from-afar', '--repo', 'ledger'));
  const inside = ok(await w.run(w.ledger, 'task', 'new', 'from-here', '--repo', 'chrfalch/ledger'));

  assert.match(outside, new RegExp(`^start: {3}ledger go from-afar@${LEDGER_KEY}$`, 'm'));
  assert.match(inside, /^start: {3}\/ledger:go from-here$/m);
});

test('ledger task new --repo <name> is never a folder of the cwd: a subfolder name that names no repo is refused', async (t) => {
  const w = world(t);
  mkdirSync(path.join(w.ledger, 'docs'));

  refused(await w.run(w.ledger, 'task', 'new', 'in-docs', '--repo', 'docs', '--goal', 'Docs.'), LEDGER_KEY, HUB_KEY);

  assert.equal(w.store.backlog.has(LEDGER_KEY, 'in-docs'), false);
});

test('ledger task new --repo "" is refused, not read as the repo of the cwd', async (t) => {
  const w = world(t);

  const ran = await w.run(w.ledger, 'task', 'new', 'empty', '--repo', '', '--goal', 'Empty.');

  assert.notEqual(ran.status, 0, output(ran));
  assert.equal(w.store.backlog.has(LEDGER_KEY, 'empty'), false);
});

test('ledger task new --repo <dir> names the repo by name, also when a checkout folder of the cwd has that name; ./<dir> names the checkout', async (t) => {
  const w = world(t);
  const repos = path.join(w.h, 'repos');
  fakeRepository(w.fake, w.h, path.join(repos, 'tools'), 'https://github.com/me/tools-fork.git');
  w.store.backlog.create('gitlab.com/team/tools', 'old-task', ledgerText({ slug: 'old-task' }));

  ok(await w.run(repos, 'task', 'new', 'by-name', '--repo', 'tools'));
  ok(await w.run(repos, 'task', 'new', 'by-path', '--repo', './tools'));

  assert.equal(w.store.backlog.has('gitlab.com/team/tools', 'by-name'), true);
  assert.equal(w.store.backlog.has('github.com/me/tools-fork', 'by-path'), true);
  assert.equal(parseLedger(backlogText(w, 'github.com/me/tools-fork', 'by-path')).location.main, path.join(repos, 'tools'));
});

test('ledger task new --repo <name> that path keys of other machines match lists each of them', async (t) => {
  const w = world(t);
  for (const key of ['/Users/someone/one/app', '/Users/other/two/app']) w.store.backlog.create(key, 'old-task', ledgerText({ slug: 'old-task' }));

  refused(await w.run(w.h, 'task', 'new', 'which', '--repo', 'app'), '/Users/someone/one/app', '/Users/other/two/app');
});

test('a known repo key named exactly wins over a label or last segment of another repo that it also is', async (t) => {
  const w = world(t);
  w.store.backlog.create('mirror.example/github.com/me/hub', 'old-task', ledgerText({ slug: 'old-task' }));

  ok(await w.run(w.h, 'task', 'new', 'exact', '--repo', 'GitHub.com/me/HUB'));

  assert.equal(w.store.backlog.has(HUB_KEY, 'exact'), true);
});

test('a refusal that lists every known repo lists path keys of other machines too, marked so', async (t) => {
  const w = world(t);
  w.store.backlog.create('/Users/someone/one/app', 'old-task', ledgerText({ slug: 'old-task' }));

  refused(await w.run(w.h, 'task', 'new', 'lost', '--repo', 'nope'), LEDGER_KEY, HUB_KEY, '/Users/someone/one/app (not on this machine)');
});

test('ledger task new --repo ~<name> is a name; only ~ and ~/<path> are paths, under HOME', async (t) => {
  const w = world(t);
  w.store.backlog.create('gitlab.com/team/~tools', 'old-task', ledgerText({ slug: 'old-task' }));

  ok(await w.run(w.ledger, 'task', 'new', 'tilde-name', '--repo', '~tools'));
  ok(await w.run(w.hub, 'task', 'new', 'tilde-path', '--repo', '~/repos/ledger'));

  assert.equal(w.store.backlog.has('gitlab.com/team/~tools', 'tilde-name'), true);
  assert.equal(parseLedger(backlogText(w, LEDGER_KEY, 'tilde-path')).location.main, w.ledger);
});

test('reposNamed: a key named exactly, ignoring case, wins alone over the last segment or label of another repo, and every such key counts', (t) => {
  const w = memorySetup(t);
  // tools is a folder-name key from before D10; localhost/tools the key of a remote on a host with no dot.
  knownKeys(w, 'tools', TEAM_TOOLS, 'localhost/tools', 'gitlab.com/localhost/tools', 'App', 'app');

  assert.deepEqual(reposNamed(w.store, 'Tools'), ['tools']);
  assert.deepEqual(reposNamed(w.store, 'LocalHost/Tools'), ['localhost/tools']);
  assert.deepEqual(reposNamed(w.store, 'APP'), ['App', 'app']);
});

test('reposNamed: a name with a :, or a / after a first part with a dot, is shaped like an address and matches no label or last segment', (t) => {
  const w = memorySetup(t);
  knownKeys(w, 'gitlab.com/team/web:api', 'example.com/git.example/tools', 'github.com/vercel/next.js');
  w.store.aliases.add('git.example/old-tools', 'example.com/git.example/tools');

  assert.deepEqual(reposNamed(w.store, 'web:api'), []);
  assert.deepEqual(reposNamed(w.store, 'git.example/tools'), []);
  assert.deepEqual(reposNamed(w.store, 'Git.Example/Old-Tools'), ['example.com/git.example/tools'], 'an alias still names its repo');
  assert.deepEqual(reposNamed(w.store, 'Next.js'), ['github.com/vercel/next.js'], 'a name with a dot and no / is a plain name');
});

test('ledger task new --repo <key> named exactly files the task under that key, though it is also the last segment or label of another repo', async (t) => {
  const w = world(t);
  knownKeys(w, 'tools', TEAM_TOOLS, 'localhost/tools', 'gitlab.com/localhost/tools');

  ok(await w.run(w.h, 'task', 'new', 'by-segment', '--repo', 'Tools'));
  ok(await w.run(w.h, 'task', 'new', 'by-label', '--repo', 'localhost/tools'));

  assert.equal(w.store.backlog.has('tools', 'by-segment'), true);
  assert.equal(w.store.backlog.has('localhost/tools', 'by-label'), true);
});

test('ledger task new --repo <name> that two keys are, ignoring case, is refused naming both, and writes nothing', async (t) => {
  const w = world(t);
  knownKeys(w, 'App', 'app');

  refused(await w.run(w.h, 'task', 'new', 'twin', '--repo', 'APP'), 'App', 'app');

  assert.equal(w.store.backlog.has('App', 'twin') || w.store.backlog.has('app', 'twin'), false);
});

test('ledger task new --repo <path key> of another machine, as a refusal lists it, writes the task under that key with no main line', async (t) => {
  const w = world(t);
  const [one, two] = ['/Users/someone/one/app', '/Users/other/two/app'];
  knownKeys(w, one, two);
  refused(await w.run(w.h, 'task', 'new', 'which', '--repo', 'app'), `${one} (not on this machine)`, `${two} (not on this machine)`);

  const created = ok(await w.run(w.h, 'task', 'new', 'which', '--repo', one));

  assert.equal(parseLedger(backlogText(w, one, 'which')).location.mainLine, undefined);
  assert.match(created, new RegExp(`^start: {3}ledger go which@${one}$`, 'm'));
  refused(await w.run(w.h, 'task', 'new', 'lost', '--repo', '/Users/someone/one/nothing'), '--repo /Users/someone/one/nothing', LEDGER_KEY, one);
});

test('ledger task new --repo <absolute path> of a checkout writes the task for that checkout, though the path is also a known key; <path>/. too', async (t) => {
  const w = world(t);
  // Another machine's repo with no remote at that path, whose key is the path.
  const app = fakeRepository(w.fake, w.h, path.join(w.h, 'work/app'), 'https://github.com/me/other.git');
  knownKeys(w, app);

  const created = ok(await w.run(w.h, 'task', 'new', 'by-path', '--repo', app));
  ok(await w.run(w.h, 'task', 'new', 'by-dot', '--repo', `${app}/.`));

  for (const slug of ['by-path', 'by-dot']) {
    assert.equal(parseLedger(backlogText(w, 'github.com/me/other', slug)).location.main, app, slug);
    assert.equal(w.store.backlog.has(app, slug), false, slug);
  }
  assert.ok(created.includes('repo:    github.com/me/other\n'), created);
});

test('ledger task new --repo <absolute path> that holds no checkout, written as <path> or <path>/., names the repo whose key that path is', async (t) => {
  const w = world(t);
  const plain = path.join(w.h, 'work/plain');
  mkdirSync(plain, { recursive: true });
  knownKeys(w, plain);

  ok(await w.run(w.h, 'task', 'new', 'by-path', '--repo', plain));
  ok(await w.run(w.h, 'task', 'new', 'by-dot', '--repo', `${plain}/.`));

  for (const slug of ['by-path', 'by-dot']) assert.equal(parseLedger(backlogText(w, plain, slug)).location.mainLine, undefined, slug);
});

test('ledger task new --repo <path> of a checkout whose remote still has an old key files and prints the key that old key is an alias of', async (t) => {
  const w = world(t);
  const app = fakeRepository(w.fake, w.h, path.join(w.h, 'work/app'), 'https://github.com/acme/old-app.git');
  w.store.aliases.add('github.com/acme/old-app', 'github.com/acme/app');

  const created = ok(await w.run(w.h, 'task', 'new', 'renamed', '--repo', app));

  assert.equal(parseLedger(backlogText(w, 'github.com/acme/app', 'renamed')).location.main, app);
  assert.equal(w.store.backlog.has('github.com/acme/old-app', 'renamed'), false);
  assert.ok(created.includes('repo:    github.com/acme/app\n'), created);
});

test('ledger task new --repo . names the repo of the checkout the command runs in, as /ledger:task passes it when the operator named no repo', async (t) => {
  const w = world(t);

  const created = ok(await w.run(w.ledger, 'task', 'new', 'here', '--repo', '.'));

  assert.equal(parseLedger(backlogText(w, LEDGER_KEY, 'here')).location.main, w.ledger);
  assert.match(created, new RegExp(`^repo: {4}${LEDGER_KEY}\\nstart: {3}/ledger:go here$`, 'm'));
});

test('a repo key that names a member of every JavaScript object, such as constructor, is a key like any other', async (t) => {
  const w = world(t);
  tasksUnder(w, ['constructor'], 'one');

  ok(await w.run(w.h, 'task', 'new', 'another', '--repo', 'constructor'));
  const ran = await w.run(w.h, 'tree', 'show', 'one@constructor');

  assert.equal(w.store.backlog.has('constructor', 'another'), true);
  assert.equal(ran.status, 6, output(ran));
  refused(ran, 'one@constructor', 'no known checkout');
});

test('ledger task new --repo <name> looks no relative path up on disk: a relative main line of an archive copy names no main', async (t) => {
  const w = world(t);
  w.store.archive.write(LEDGER_KEY, '2026-12-01-older', ledgerText({ slug: 'older', main: '. (old checkout)' }));
  const relative: string[] = [];
  const realStat = fs.statSync as (...args: unknown[]) => fs.Stats | undefined;
  const restore = (): void => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  };
  t.mock.method(fs, 'statSync', (...args: unknown[]) => {
    const [file] = args;
    if (typeof file === 'string' && !path.isAbsolute(file)) relative.push(file);
    return realStat(...args);
  });
  syncBuiltinESMExports();
  t.after(restore);

  const ran = await w.run(w.h, 'task', 'new', 'fresh', '--repo', 'ledger');
  restore();

  assert.equal(ran.status, 0, output(ran));
  assert.deepEqual(relative, [], 'a path read against the folder of the process');
});

test('ledger task new --repo takes a known path key under a folder it may not enter as no checkout, and a refusal still lists it', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root enters a folder whatever its mode, so no folder is locked');
  const w = world(t);
  const locked = path.join(w.h, 'locked');
  const app = path.join(locked, 'app');
  mkdirSync(app, { recursive: true });
  knownKeys(w, app);

  chmodSync(locked, 0o000);
  let byKey: Ran;
  let lost: Ran;
  try {
    byKey = await w.run(w.h, 'task', 'new', 'locked-in', '--repo', app);
    lost = await w.run(w.h, 'task', 'new', 'lost', '--repo', 'nope');
  } finally {
    chmodSync(locked, 0o755);
  }

  assert.equal(byKey.status, 0, output(byKey));
  assert.equal(parseLedger(backlogText(w, app, 'locked-in')).location.mainLine, undefined);
  refused(lost, app, LEDGER_KEY, HUB_KEY);
});

test('ledger task new --repo <name> takes a checkout its host record names under a folder it may not enter as no checkout', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root enters a folder whatever its mode, so no folder is locked');
  const w = world(t);
  const locked = path.join(w.h, 'locked');
  const app = path.join(locked, 'app');
  mkdirSync(app, { recursive: true });
  const host = w.store.host ?? assert.fail('the memory store has no host');
  w.store.hosts.write({ host, claims: [], repos: { [API_KEY]: app }, writtenAt: '2026-12-02T00:00:00.000Z' });

  chmodSync(locked, 0o000);
  let ran: Ran;
  try {
    ran = await w.run(w.h, 'task', 'new', 'locked-in', '--repo', API_KEY);
  } finally {
    chmodSync(locked, 0o755);
  }

  assert.equal(ran.status, 0, output(ran));
  assert.equal(parseLedger(backlogText(w, API_KEY, 'locked-in')).location.mainLine, undefined);
});

test('ledger task new --repo <absolute path> that is the key of the checkout there, a repo with no remote, keeps its main line', async (t) => {
  const w = world(t);
  const solo = fakeInit(w.fake, path.join(w.h, 'work/solo'));
  knownKeys(w, solo);

  ok(await w.run(w.h, 'task', 'new', 'kept', '--repo', solo));

  assert.equal(parseLedger(backlogText(w, solo, 'kept')).location.main, solo);
});

test('ledger task new --repo=<absolute main>, as serve passes it, writes the main line and the short start line', async (t) => {
  const w = world(t);

  const created = ok(await w.run(w.ledger, 'task', 'new', 'served', `--repo=${w.ledger}`, '--goal=Served.'));

  assert.equal(parseLedger(backlogText(w, LEDGER_KEY, 'served')).location.main, w.ledger);
  assert.match(created, /^start: {3}\/ledger:go served$/m);
});

test('ledger task new prints the key it filed the task under, on a repo: line and as repo in --json, for a name and for a path key of another machine', async (t) => {
  const w = world(t);
  const elsewhere = '/Users/someone/one/app';
  knownKeys(w, elsewhere);

  const byName = ok(await w.run(w.h, 'task', 'new', 'by-name', '--repo', 'Ledger'));
  const byPath = JSON.parse(ok(await w.run(w.h, 'task', 'new', 'by-path', '--repo', elsewhere, '--json'))) as Record<string, unknown>;

  assert.match(byName, new RegExp(`^status: {2}backlog\\nrepo: {4}${LEDGER_KEY}\\nstart: {3}ledger go by-name@${LEDGER_KEY}$`, 'm'));
  assert.equal(byPath.repo, elsewhere);
  assert.equal(byPath.main, undefined);
});

// The tree commands by repo key: task.md names each task of a tree as <slug>@<key>, from the ledger repo.

/** world(), with the parent epic, its children part-a and part-b in that order, and solo, in no tree, under LEDGER_KEY, with no main line. */
function treeOfKey(t: TestContext): World {
  const w = world(t);
  w.store.backlog.create(LEDGER_KEY, 'epic', ledgerText({ slug: 'epic', children: ['- part-a', '- part-b'] }));
  for (const slug of ['part-a', 'part-b']) w.store.backlog.create(LEDGER_KEY, slug, ledgerText({ slug, parent: 'epic' }));
  tasksUnder(w, [LEDGER_KEY], 'solo');
  return w;
}

const byKey = (slug: string): string => `${slug}@${LEDGER_KEY}`;
const jsonOf = (stdout: string): Record<string, unknown> => JSON.parse(stdout) as Record<string, unknown>;
const slugsOf = (refs: unknown): string[] => (refs as { slug: string }[]).map(({ slug }) => slug);

const TREE_BY_KEY: { command: string; args: string[]; check: (w: World, stdout: string) => void }[] = [
  { command: 'add', args: [byKey('epic'), byKey('solo')], check: (w) => assert.deepEqual(childrenOf(w, LEDGER_KEY, 'epic'), ['part-a', 'part-b', 'solo']) },
  { command: 'remove', args: [byKey('epic'), byKey('part-b')], check: (w) => assert.deepEqual(childrenOf(w, LEDGER_KEY, 'epic'), ['part-a']) },
  { command: 'start', args: [byKey('epic'), byKey('part-a')], check: (w) => assert.equal(parseLedger(backlogText(w, LEDGER_KEY, 'epic')).children[0]?.mark?.kind, 'started') },
  { command: 'order', args: [byKey('epic'), byKey('part-b'), byKey('part-a')], check: (w) => assert.deepEqual(childrenOf(w, LEDGER_KEY, 'epic'), ['part-b', 'part-a']) },
  { command: 'depends', args: [byKey('part-a'), 'part-b'], check: (w) => assert.deepEqual(parseLedger(backlogText(w, LEDGER_KEY, 'part-a')).location.dependencies, [{ slug: 'part-b' }]) },
  {
    command: 'show',
    args: [byKey('epic'), '--json'],
    check: (w, stdout) => {
      const shown = jsonOf(stdout);
      assert.equal(shown.main, w.ledger);
      assert.deepEqual(slugsOf(shown.children), ['part-a', 'part-b']);
    },
  },
  { command: 'next', args: [byKey('epic'), '--json'], check: (_, stdout) => assert.deepEqual(slugsOf(jsonOf(stdout).chain), ['epic', 'part-a']) },
  { command: 'ready', args: [byKey('epic'), '--json'], check: (_, stdout) => assert.deepEqual((jsonOf(stdout).ready as unknown[]).map(slugsOf), [['epic', 'part-a'], ['epic', 'part-b']]) },
  { command: 'run', args: [byKey('epic'), '--json'], check: (_, stdout) => assert.deepEqual(slugsOf(jsonOf(stdout).start), ['part-a', 'part-b']) },
];

for (const { command, args, check } of TREE_BY_KEY) {
  test(`ledger tree ${command} takes <slug>@<key> from a folder outside every repo, in the checkout the host record names`, async (t) => {
    const w = treeOfKey(t);

    const ran = await w.run(w.h, 'tree', command, ...args);

    assert.equal(ran.status, 0, output(ran));
    check(w, ran.stdout);
  });
}

test('ledger tree reads the key after the @ ignoring case', async (t) => {
  const w = treeOfKey(t);

  ok(await w.run(w.h, 'tree', 'add', 'epic@GitHub.com/ChrFalch/Ledger', 'solo@github.com/chrfalch/LEDGER'));

  assert.deepEqual(childrenOf(w, LEDGER_KEY, 'epic'), ['part-a', 'part-b', 'solo']);
});

test('ledger tree reads <slug>@<key> as the checkout the host record names, else one a live ledger of the repo names', async (t) => {
  const w = treeOfKey(t);
  const clone = fakeRepository(w.fake, w.h, path.join(w.h, 'clones/ledger'), 'https://github.com/chrfalch/ledger.git');
  w.store.backlog.create(LEDGER_KEY, 'named', ledgerText({ slug: 'named', main: clone }));
  const shownMain = async (): Promise<unknown> => jsonOf(ok(await w.run(w.h, 'tree', 'show', byKey('epic'), '--json'))).main;

  assert.equal(await shownMain(), w.ledger);
  const host = w.store.host ?? assert.fail('the memory store has no host');
  w.store.hosts.write({ host, claims: [], repos: { [HUB_KEY]: w.hub }, writtenAt: '2026-12-02T00:00:00.000Z' });
  assert.equal(await shownMain(), clone);
});

test('ledger tree reads no name, label, last segment or old key after the @: it reads them as folders, as before', async (t) => {
  const w = treeOfKey(t);
  w.store.aliases.add('github.com/chrfalch/old-ledger', LEDGER_KEY);

  for (const repo of ['ledger', 'Ledger', 'chrfalch/ledger', 'github.com/chrfalch/old-ledger']) {
    const ran = await w.run(w.h, 'tree', 'add', `epic@${repo}`, `solo@${repo}`);
    assert.equal(ran.status, 6, `${repo}:\n${output(ran)}`);
    assert.match(ran.stderr, /no checkout of its repo on this machine/, repo);
  }
  assert.deepEqual(childrenOf(w, LEDGER_KEY, 'epic'), ['part-a', 'part-b']);
});

test('ledger tree refuses <slug>@<key> that two known keys are, ignoring case, naming both', async (t) => {
  const w = world(t);
  tasksUnder(w, ['App', 'app'], 'epic');

  const ran = await w.run(w.h, 'tree', 'show', 'epic@APP');

  assert.equal(ran.status, 6, output(ran));
  refused(ran, 'epic@APP', 'App, app');
});

test('ledger tree exits 6 for <slug>@<key> of a repo with no checkout here, naming it, and never reads the key as a folder of the cwd', async (t) => {
  const w = world(t);
  tasksUnder(w, [API_KEY, HUB_KEY], 'epic', 'part');

  const ran = await w.run(w.hub, 'tree', 'add', `epic@${API_KEY}`, `part@${API_KEY}`);

  assert.equal(ran.status, 6, output(ran));
  refused(ran, `epic@${API_KEY}`, API_KEY);
  assert.deepEqual(childrenOf(w, HUB_KEY, 'epic'), [], 'the task of the repo the cwd is in changed');
  assert.deepEqual(childrenOf(w, API_KEY, 'epic'), []);
});

test('ledger tree exits 6 for <slug>@<key> whose only checkout a live ledger names is under a folder it may not enter', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root enters a folder whatever its mode, so no folder is locked');
  const w = world(t);
  const locked = path.join(w.h, 'locked');
  const app = path.join(locked, 'app');
  mkdirSync(app, { recursive: true });
  w.store.backlog.create(API_KEY, 'epic', ledgerText({ slug: 'epic', main: app }));

  chmodSync(locked, 0o000);
  let ran: Ran;
  try {
    ran = await w.run(w.h, 'tree', 'show', `epic@${API_KEY}`);
  } finally {
    chmodSync(locked, 0o755);
  }

  assert.equal(ran.status, 6, output(ran));
  refused(ran, `epic@${API_KEY}`, API_KEY);
});

test('ledger tree reads <slug>@<dir> as the folder of the cwd, as before, though <dir> is also a known key and the last segment of another', async (t) => {
  const w = world(t);
  const { repos } = toolsFolder(w);
  // tools is a folder-name key from before D10.
  tasksUnder(w, [TOOLS_FORK, TEAM_TOOLS, 'tools'], 'epic', 'part');

  ok(await w.run(repos, 'tree', 'add', 'epic@tools', 'part@tools'));
  ok(await w.run(repos, 'tree', 'depends', 'part@tools', 'api@tools'));

  assert.deepEqual(childrenOf(w, TOOLS_FORK, 'epic'), ['part']);
  assert.deepEqual(childrenOf(w, TEAM_TOOLS, 'epic'), []);
  assert.deepEqual(childrenOf(w, 'tools', 'epic'), []);
  assert.deepEqual(parseLedger(backlogText(w, TOOLS_FORK, 'part')).location.dependencies, [{ slug: 'api' }]);
});

const ACME_TOOLS = 'github.com/acme/tools';

/**
 * world(), with ~/repos/tools, this machine's checkout of ACME_TOOLS by its host record: a repo with no remote, so its
 * key is its path, which an alias ties to ACME_TOOLS. ACME_TOOLS has the task epic and no kid. The repo with no remote
 * of another machine at ~/other-host/tools, no folder here, has the parent kid of sub.
 */
function keyWithoutTask(t: TestContext): World & { foreign: string } {
  const w = world(t);
  const tools = fakeInit(w.fake, path.join(w.h, 'repos/tools'));
  w.store.aliases.add(tools, ACME_TOOLS);
  const host = w.store.host ?? assert.fail('the memory store has no host');
  w.store.hosts.write({ host, claims: [], repos: { [LEDGER_KEY]: w.ledger, [HUB_KEY]: w.hub, [ACME_TOOLS]: tools }, writtenAt: '2026-12-02T00:00:00.000Z' });
  tasksUnder(w, [ACME_TOOLS], 'epic');
  const foreign = path.join(w.h, 'other-host/tools');
  w.store.backlog.create(foreign, 'kid', ledgerText({ slug: 'kid', main: foreign, children: ['- sub'] }));
  w.store.backlog.create(foreign, 'sub', ledgerText({ slug: 'sub', main: foreign, parent: 'kid' }));
  return { ...w, foreign };
}

const KEY_WITHOUT_TASK: { command: string; args: string[] }[] = [
  { command: 'add', args: [`epic@${ACME_TOOLS}`, `kid@${ACME_TOOLS}`] },
  { command: 'next', args: [`kid@${ACME_TOOLS}`] },
  { command: 'order', args: [`kid@${ACME_TOOLS}`, `sub@${ACME_TOOLS}`] },
  { command: 'depends', args: [`kid@${ACME_TOOLS}`, 'wait'] },
  { command: 'run', args: [`kid@${ACME_TOOLS}`] },
  { command: 'show', args: [`kid@${ACME_TOOLS}`] },
];

for (const { command, args } of KEY_WITHOUT_TASK) {
  test(`ledger tree ${command} refuses <slug>@<key> of a repo with no such task, naming the key, and never takes a task of a folder of that name`, async (t) => {
    const w = keyWithoutTask(t);
    const before = backlogText(w, w.foreign, 'kid');

    const ran = await w.run(w.h, 'tree', command, ...args, '--json');

    assert.equal(ran.status, 1, output(ran));
    const { error, code } = jsonOf(ran.stdout);
    assert.ok(String(error).includes(`the slug kid in the repo ${ACME_TOOLS}`), output(ran));
    assert.equal(code, 'no-such-task');
    assert.equal(backlogText(w, w.foreign, 'kid'), before, 'the task of the folder of that name changed');
  });
}

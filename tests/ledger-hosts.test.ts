import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { FORMAT, GITIGNORE, isAllowed, limitCloneGitCalls } from '../tools/ledger/clone.js';
import { Failure } from '../tools/ledger/failure.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { gitStore, onBackgroundSyncForTests } from '../tools/ledger/git-store.js';
import { replaceGitForTests } from '../tools/ledger/git.js';
import { hostRecordJson, parseHostRecord, type HostRecord, type ListedHost } from '../tools/ledger/hosts.js';
import { limitLockWaits } from '../tools/ledger/lock.js';
import { migrateStorage } from '../tools/ledger/migrate.js';
import { openStore } from '../tools/ledger/open-store.js';
import { sqliteFile } from '../tools/ledger/sqlite-store.js';
import { ledgerPaths, type LedgerPaths } from '../tools/ledger/paths.js';
import { isSecretLike, prePushHook } from '../tools/ledger/secret-scan.js';
import { readShortName, type Storage } from '../tools/ledger/settings.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { matrixStore, type MatrixStorage } from './memory-fixtures.js';
import { fakeClock, git, home, ledgerText, noSqlite, ok, putActive, repoFixtures, repoKeyOf, runInProcessWith, type FakeClock, type Ran } from './ledger-core-fixtures.js';
import { REPO } from './helpers.js';
import { answerGh, GITHUB_TOKEN, hookContextHere, ledgerOkHere, machine, quietEnv, remote, remoteFiles, setUpHere, token, type Machine } from './ledger-git-fixtures.js';

const STORAGES = ['file', 'sqlite', 'git'] as const;
const T0 = '2026-12-03T10:00:00.000Z';
const HOUR = 3_600_000;
const at = (ms: number): string => new Date(Date.parse(T0) + ms).toISOString();

const settingsFile = (h: string): string => path.join(h, '.claude/ledger-settings.json');

/** Adds `fields` to the settings file of `h`, keeping what it holds. */
function setSettings(h: string, fields: Record<string, string>): void {
  const current: object = existsSync(settingsFile(h)) ? JSON.parse(readFileSync(settingsFile(h), 'utf8')) : {};
  writeFileSync(settingsFile(h), JSON.stringify({ ...current, ...fields }));
}

/** A git storage clone in `h` with no remote, so a command that pushes only reports that the push failed. */
function makeClone(h: string): void {
  const clone = path.join(h, '.claude/ledger-data');
  git(h, h, 'init', '--quiet', clone);
  writeFileSync(path.join(clone, '.ledger-data'), `${JSON.stringify({ format: FORMAT })}\n`);
}

/** A HOME whose ledgers are kept in `storage`, on the machine "mini-m4". */
function storageHome(t: TestContext, storage: MatrixStorage): string {
  const h = home(t);
  setSettings(h, storage === 'memory' ? { host: 'mini-m4' } : { storage, host: 'mini-m4' });
  if (storage === 'git') makeClone(h);
  return h;
}

function withStore<T>(h: string, storage: MatrixStorage, use: (store: LedgerStore) => T): T {
  const store = matrixStore(h, storage);
  try {
    return use(store);
  } finally {
    store.close?.();
  }
}

const record = (host: string, fields: Partial<HostRecord> = {}): HostRecord => ({ host, claims: [], repos: {}, writtenAt: at(-HOUR), ...fields });

const full = record('mini-m4', {
  environment: '3ce6a1f0-9b1d-4c1e-8a7f-0d2b5e6c7a8b',
  freeGb: 412,
  diskWarnGb: 99.5,
  claims: ['alpha', 'zeta'],
  repos: { 'github.com/me/app': '/Users/me/repos/app', 'github.com/me/lib': '/Users/me/repos/lib' },
});

const API_KEY = token(['s', 'k-'].join(''), 'A1b2C3d4E5', 40);

/** JSON writes the tab as \t, which the push scan reads as a line break, so the key starts a line there. */
const tabbedKey = record('mini-m4', { repos: { 'github.com/me/app': `/Users/me/repos/app\t${API_KEY}` } });

const hostsFolder = (h: string, storage: Storage): string => (storage === 'git' ? path.join(h, '.claude/ledger-data/hosts') : path.join(h, '.claude/ledger-host-records'));

// The memory store takes the place of git storage, whose host records are the file store's in the clone.
for (const storage of ['file', 'sqlite', 'memory'] as const) {
  const skip = storage === 'sqlite' && noSqlite;

  test(`${storage} store: host records read back as written, list sorted by host, and a write replaces the record of its host`, { skip }, (t) => {
    const h = storageHome(t, storage);
    withStore(h, storage, (store) => {
      store.hosts.write(record('studio'));
      store.hosts.write(full);
      store.hosts.write({ ...full, freeGb: 300 });
    });
    withStore(h, storage, (store) => {
      assert.deepEqual(store.hosts.list(), [{ ...full, freeGb: 300 }, record('studio')]);
      assert.deepEqual(store.hosts.read('studio'), record('studio'));
      assert.equal(store.hosts.read('air'), undefined);
    });
  });

  test(`${storage} store: a host record with its chip, performance cores and memory reads back as written`, { skip }, (t) => {
    const h = storageHome(t, storage);
    const measured = { ...full, chip: 'Apple M4 Pro', perfCores: 10, memoryGb: 48 };
    withStore(h, storage, (store) => store.hosts.write(measured));
    withStore(h, storage, (store) => assert.deepEqual(store.hosts.read('mini-m4'), measured));
  });

  test(`${storage} store: a host record with its Xcode versions, or with none, reads back as written`, { skip }, (t) => {
    const h = storageHome(t, storage);
    const withXcode = { ...full, memoryGb: 48, xcode: ['26.4', '27.2', '27.3.0'] };
    withStore(h, storage, (store) => {
      store.hosts.write(withXcode);
      store.hosts.write(record('studio', { xcode: [] }));
    });
    withStore(h, storage, (store) => assert.deepEqual(store.hosts.list(), [withXcode, record('studio', { xcode: [] })]));
  });

  test(`${storage} store: a host record whose host is no host label is refused, and nothing is written`, { skip }, (t) => {
    const h = storageHome(t, storage);
    withStore(h, storage, (store) => {
      for (const bad of ['Mini', '../x', 'a.b', 'a/b', '', '.', '..']) assert.throws(() => store.hosts.write(record(bad)), Failure, JSON.stringify(bad));
      assert.throws(() => store.hosts.read('../x'), Failure);
    });
    withStore(h, storage, (store) => assert.deepEqual(store.hosts.list(), []));
  });

  test(`${storage} store: a host record that would read back as none is refused, and the record there stays`, { skip }, (t) => {
    const h = storageHome(t, storage);
    const unreadable: HostRecord[] = [
      { ...full, writtenAt: '2026-12-03T10:00:00Z' },
      { ...full, writtenAt: 'yesterday' },
      { ...full, repos: { '': '/Users/me/repos/app' } },
      { ...full, repos: { 'github.com/me/app': 'repos/app' } },
      { ...full, claims: ['two words'] },
      { ...full, environment: '' },
      { ...full, environment: 'an id' },
      { ...full, freeGb: -1 },
      { ...full, freeGb: 1.5 },
      { ...full, freeGb: Number.NaN },
    ];
    withStore(h, storage, (store) => {
      store.hosts.write(full);
      unreadable.forEach((bad, index) => assert.throws(() => store.hosts.write(bad), Failure, `record ${index}`));
    });
    withStore(h, storage, (store) => assert.deepEqual(store.hosts.list(), [full]));
  });

  test(`${storage} store: a host record in which the push scan would find a secret is refused, and the error names none of it`, { skip }, (t) => {
    const h = storageHome(t, storage);
    const blocked = [tabbedKey, { ...full, claims: [`alpha\u0001${API_KEY}`] }, record(API_KEY.toLowerCase())];
    withStore(h, storage, (store) => {
      store.hosts.write(full);
      blocked.forEach((bad, index) =>
        assert.throws(
          () => store.hosts.write(bad),
          (error) => error instanceof Failure && /secret/.test(error.message) && !error.message.toLowerCase().includes(API_KEY.toLowerCase()),
          `record ${index}`,
        ),
      );
    });
    withStore(h, storage, (store) => assert.deepEqual(store.hosts.list(), [full]));
  });

  if (storage === 'file') {
    test(`${storage} store: a file in the host folder that is no record of the host its name gives is left out`, (t) => {
      const h = storageHome(t, storage);
      withStore(h, storage, (store) => store.hosts.write(record('studio')));
      const folder = hostsFolder(h, storage);
      writeFileSync(path.join(folder, 'Mini.json'), hostRecordJson(record('mini')));
      writeFileSync(path.join(folder, 'air.json'), hostRecordJson(record('other')));
      writeFileSync(path.join(folder, 'broken.json'), '{"host": "broken",');
      writeFileSync(path.join(folder, 'notes.txt'), hostRecordJson(record('notes')));
      writeFileSync(path.join(folder, 'bad-time.json'), JSON.stringify({ ...record('bad-time'), writtenAt: 'yesterday' }));
      mkdirSync(path.join(folder, 'folder.json'));
      withStore(h, storage, (store) => {
        assert.deepEqual(store.hosts.list(), [record('studio')]);
        assert.equal(store.hosts.read('air'), undefined);
      });
    });

    test(`${storage} store: a host record file that is a symbolic link is neither listed nor read`, (t) => {
      const h = storageHome(t, storage);
      withStore(h, storage, (store) => store.hosts.write(record('studio')));
      const elsewhere = path.join(h, 'mini-m4.json');
      writeFileSync(elsewhere, hostRecordJson(record('mini-m4')));
      symlinkSync(elsewhere, path.join(hostsFolder(h, storage), 'mini-m4.json'));
      withStore(h, storage, (store) => {
        assert.deepEqual(store.hosts.list(), [record('studio')]);
        assert.equal(store.hosts.read('mini-m4'), undefined);
      });
    });
  }
}

test('sqlite store: a database from before host records, opened read-only, has no host record and reads none', { skip: noSqlite }, (t) => {
  const h = storageHome(t, 'sqlite');
  withStore(h, 'sqlite', (store) => store.hosts.write(full));
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(sqliteFile(h));
  db.exec('DROP TABLE hosts');
  db.close();
  const store = openStore(ledgerPaths(h), 'sqlite', { readOnly: true });
  try {
    assert.deepEqual(store.hosts.list(), []);
    assert.equal(store.hosts.read('mini-m4'), undefined);
  } finally {
    store.close?.();
  }
});

test('git store: a host record is never written through a hosts folder that is a symbolic link', (t) => {
  const h = storageHome(t, 'git');
  const elsewhere = path.join(h, 'elsewhere');
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, path.join(h, '.claude/ledger-data/hosts'));
  withStore(h, 'git', (store) => assert.throws(() => store.hosts.write(record('mini-m4')), /symbolic link/));
  assert.deepEqual(readdirSync(elsewhere), []);
});

test('a host record holds nothing a secret scan withholds', () => {
  assert.equal(isSecretLike(hostRecordJson(full)), false);
  for (const line of hostRecordJson(full).split('\n')) assert.equal(isSecretLike(line), false, line);
});

test('git storage allowlists host records, in the .gitignore, the commit check and the pre-push hook', () => {
  assert.match(GITIGNORE, /^!\/hosts\/$/m);
  assert.match(GITIGNORE, /^!\/hosts\/\*\.json$/m);
  assert.equal(isAllowed('hosts/mini-m4.json'), true);
  const refused = ['hosts/..json', 'hosts/.json', 'hosts/a/b.json', 'hosts/mini-m4.md', 'hosts/Mini.json', 'hosts.json', 'hosts/mini m4.json'];
  for (const file of refused) assert.equal(isAllowed(file), false, file);

  const script = prePushHook();
  const start = script.indexOf('ledger_path=');
  const end = script.indexOf('\n}\n', script.indexOf('is_ledger() {')) + 3;
  const isLedger = (file: string): boolean => spawnSync('bash', ['-c', `${script.slice(start, end)}\nis_ledger "$1"`, 'is_ledger', file]).status === 0;
  assert.equal(isLedger('hosts/mini-m4.json'), true);
  for (const file of refused) assert.equal(isLedger(file), false, file);
});

// --- The session start ---

const sessionInput = (cwd: string): string => JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd, session_id: 'this-session' });

const sessionStart = (h: string, cwd: string, clock: FakeClock, env: NodeJS.ProcessEnv = {}, store?: LedgerStore): Promise<Ran> =>
  runInProcessWith(h, cwd, { clock, env, input: sessionInput(cwd), ...(store === undefined ? {} : { store }) }, 'hook', 'session-start');

const storedRecord = (h: string, host = 'mini-m4'): HostRecord | undefined => withStore(h, 'file', (store) => store.hosts.read(host));

/** `markdown` with `bullets` added under ## Location. */
const withBullets = (markdown: string, bullets: string[]): string => markdown.replace('- design refs: none\n', `- design refs: none\n${bullets.map((bullet) => `${bullet}\n`).join('')}`);

/** File storage on the machine "mini-m4", with the repos app, lib and web, a T3 environment, and no task yet. */
function thisMachine(t: TestContext) {
  const h = home(t);
  setSettings(h, { host: 'mini-m4' });
  const { addRepo, addTask } = repoFixtures(t, h);
  const [app, lib, web] = ['app', 'lib', 'web'].map((name) => addRepo(path.join(h, 'repos', name)));
  const t3 = path.join(h, 't3');
  mkdirSync(path.join(t3, 'userdata'), { recursive: true });
  writeFileSync(path.join(t3, 'userdata/environment-id'), '3ce6a1f0-env\n');
  const claim = async (main: string, slug: string, session: string, clock: FakeClock): Promise<void> => {
    ok(await runInProcessWith(h, main, { clock }, 'task', 'claim', slug, '--session', session));
  };
  return { h, app, lib, web, t3, addTask, claim };
}

test('the session start writes the record of this machine: host, T3 environment, free GB, the slugs of its live claims, and its repos', async (t) => {
  const m = thisMachine(t);
  m.addTask(m.app, { slug: 'zeta' });
  m.addTask(m.app, { slug: 'alpha' });
  m.addTask(m.lib, { slug: 'idle' });
  const other = ledgerText({ slug: 'theirs', main: m.lib, worktree: '/Volumes/studio/lib/.claude/worktrees/theirs' });
  putActive(m.h, m.lib, 'theirs', withBullets(other, ['- host: studio', `- claim: session s9 since ${T0}, active ${T0}`]));
  const clock = fakeClock(at(-3 * HOUR));
  await m.claim(m.lib, 'idle', 's3', clock);
  clock.set(at(-30 * 60_000));
  await m.claim(m.app, 'zeta', 's1', clock);
  await m.claim(m.app, 'alpha', 's2', clock);
  clock.set(T0);

  ok(await sessionStart(m.h, m.web, clock, { LEDGER_TEST_FREE_BYTES: '412987654321', T3CODE_HOME: m.t3 }));

  const written = storedRecord(m.h);
  assert.deepEqual(written, {
    host: 'mini-m4',
    environment: '3ce6a1f0-env',
    freeGb: 412,
    diskWarnGb: 0,
    claims: ['alpha', 'zeta'],
    repos: { [repoKeyOf(m.app)]: m.app, [repoKeyOf(m.lib)]: m.lib, [repoKeyOf(m.web)]: m.web },
    reposFolder: path.join(m.h, 'repos'),
    writtenAt: T0,
  });
  assert.deepEqual(Object.keys(written?.repos ?? {}), Object.keys(written?.repos ?? {}).sort());
  assert.equal(storedRecord(m.h, 'studio'), undefined, 'another machine got a record');
});

test('outside T3 and outside a repo the record has no environment, and only the repos of its tasks', async (t) => {
  const m = thisMachine(t);
  m.addTask(m.app, { slug: 'zeta' });
  ok(await sessionStart(m.h, m.h, fakeClock(T0), { LEDGER_TEST_FREE_BYTES: '0' }));
  assert.deepEqual(storedRecord(m.h), { host: 'mini-m4', environmentMissing: 'no-t3', freeGb: 0, diskWarnGb: 0, claims: [], repos: { [repoKeyOf(m.app)]: m.app }, reposFolder: path.join(m.h, 'repos'), writtenAt: T0 });
});

test('the session start writes the record again only when free space moved by 5 GB or more, or the claims changed', async (t) => {
  const m = thisMachine(t);
  m.addTask(m.app, { slug: 'zeta' });
  const clock = fakeClock(T0);
  await m.claim(m.app, 'zeta', 's1', clock);
  const start = async (free: string): Promise<HostRecord | undefined> => {
    ok(await sessionStart(m.h, m.app, clock, { LEDGER_TEST_FREE_BYTES: free }));
    return storedRecord(m.h);
  };

  // Short steps, so that the claim stays live: it expires two hours after it was last active.
  const step = 20 * 60_000;

  assert.equal((await start('412000000000'))?.writtenAt, T0);
  clock.advance(step);
  assert.deepEqual(await start('416999999999'), { host: 'mini-m4', environmentMissing: 'no-t3', freeGb: 412, diskWarnGb: 0, claims: ['zeta'], repos: { [repoKeyOf(m.app)]: m.app }, reposFolder: path.join(m.h, 'repos'), writtenAt: T0 }, 'written for 4 GB more');
  clock.advance(step);
  assert.deepEqual(await start('417000000000'), { host: 'mini-m4', environmentMissing: 'no-t3', freeGb: 417, diskWarnGb: 0, claims: ['zeta'], repos: { [repoKeyOf(m.app)]: m.app }, reposFolder: path.join(m.h, 'repos'), writtenAt: at(2 * step) });
  clock.advance(step);
  assert.deepEqual(await start('412000000000'), { host: 'mini-m4', environmentMissing: 'no-t3', freeGb: 412, diskWarnGb: 0, claims: ['zeta'], repos: { [repoKeyOf(m.app)]: m.app }, reposFolder: path.join(m.h, 'repos'), writtenAt: at(3 * step) });

  clock.advance(step);
  ok(await runInProcessWith(m.h, m.app, { clock }, 'task', 'release', 'zeta', '--session', 's1'));
  assert.deepEqual(await start('412000000000'), { host: 'mini-m4', environmentMissing: 'no-t3', freeGb: 412, diskWarnGb: 0, claims: [], repos: { [repoKeyOf(m.app)]: m.app }, reposFolder: path.join(m.h, 'repos'), writtenAt: at(4 * step) });
});

test('the session start writes the record again once it is a day old, or when free space or the environment comes or goes', async (t) => {
  const m = thisMachine(t);
  const clock = fakeClock(T0);
  const free = { LEDGER_TEST_FREE_BYTES: '100000000000' };
  const start = async (env: NodeJS.ProcessEnv = free): Promise<HostRecord | undefined> => {
    ok(await sessionStart(m.h, m.app, clock, env));
    return storedRecord(m.h);
  };

  assert.equal((await start())?.writtenAt, T0);
  clock.advance(24 * HOUR - 60_000);
  assert.equal((await start())?.writtenAt, T0, 'written before a day passed');
  clock.advance(2 * 60_000);
  assert.equal((await start())?.writtenAt, at(24 * HOUR + 60_000));

  clock.advance(60_000);
  assert.equal((await start({ ...free, T3CODE_HOME: m.t3 }))?.environment, '3ce6a1f0-env');
  clock.advance(60_000);
  const withoutEnvironment = await start();
  assert.equal(withoutEnvironment?.environment, undefined);
  assert.equal(withoutEnvironment?.writtenAt, clock.now().toISOString());

  const { freeGb: _, ...withoutFree } = withoutEnvironment ?? assert.fail('no record');
  withStore(m.h, 'file', (store) => store.hosts.write(withoutFree));
  clock.advance(60_000);
  assert.deepEqual(await start(), { ...withoutFree, freeGb: 100, writtenAt: clock.now().toISOString() });
});

/** The environment-id file of ~/.t3 in the HOME `h`, the folder T3 Code uses when T3CODE_HOME is not set. */
function defaultT3Id(h: string): string {
  mkdirSync(path.join(h, '.t3/userdata'), { recursive: true });
  return path.join(h, '.t3/userdata/environment-id');
}

const environmentFields = (record: HostRecord | undefined) => ({ environment: record?.environment, environmentMissing: record?.environmentMissing });

test('with no T3CODE_HOME, or an empty one, the session start takes the T3 environment from ~/.t3; a T3CODE_HOME that is set has no fallback', async (t) => {
  const m = thisMachine(t);
  writeFileSync(defaultT3Id(m.h), '7b2e-default\n');
  const clock = fakeClock(T0);
  const start = async (env: NodeJS.ProcessEnv): Promise<HostRecord | undefined> => {
    clock.advance(60_000);
    ok(await sessionStart(m.h, m.h, clock, { LEDGER_TEST_FREE_BYTES: '0', ...env }));
    return storedRecord(m.h);
  };

  assert.deepEqual(environmentFields(await start({})), { environment: '7b2e-default', environmentMissing: undefined });
  assert.deepEqual(environmentFields(await start({ T3CODE_HOME: m.t3 })), { environment: '3ce6a1f0-env', environmentMissing: undefined });
  assert.deepEqual(environmentFields(await start({ T3CODE_HOME: '' })), { environment: '7b2e-default', environmentMissing: undefined });
  assert.deepEqual(environmentFields(await start({ T3CODE_HOME: path.join(m.h, 't3-nowhere') })), { environment: undefined, environmentMissing: 'no-t3' });
});

test('the session start records why it has no T3 environment: no-t3 with no environment-id file, unreadable for one that holds no single word or cannot be read', async (t) => {
  const m = thisMachine(t);
  const file = defaultT3Id(m.h);
  const clock = fakeClock(T0);
  const start = async (): Promise<HostRecord | undefined> => {
    clock.advance(60_000);
    ok(await sessionStart(m.h, m.h, clock, { LEDGER_TEST_FREE_BYTES: '0' }));
    return storedRecord(m.h);
  };

  assert.deepEqual(environmentFields(await start()), { environment: undefined, environmentMissing: 'no-t3' });
  writeFileSync(file, 'two words\n');
  const unreadable = await start();
  assert.deepEqual(environmentFields(unreadable), { environment: undefined, environmentMissing: 'unreadable' });
  assert.equal(unreadable?.writtenAt, clock.now().toISOString(), 'a new reason was not written');
  writeFileSync(file, ' \n');
  assert.equal((await start())?.environmentMissing, 'unreadable');
  rmSync(file);
  mkdirSync(file);
  assert.equal((await start())?.environmentMissing, 'unreadable');
});

test('a record that cannot be written is logged as a hook failure, and the session start still reports the ledgers', async (t) => {
  const m = thisMachine(t);
  m.addTask(m.app, { slug: 'zeta' });
  const store = fileStore(ledgerPaths(m.h));
  const broken: LedgerStore = {
    ...store,
    hosts: {
      ...store.hosts,
      write: () => {
        throw new Error('the disk is full');
      },
    },
  };
  const ran = ok(await sessionStart(m.h, m.app, fakeClock(T0), { LEDGER_TEST_FREE_BYTES: '1' }, broken));
  assert.match((JSON.parse(ran) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext, /zeta/);
  assert.match(readFileSync(path.join(m.h, '.claude/ledger-hook-failures.log'), 'utf8'), /session-start\t.*the disk is full/);
});

test('the pre-tool-use hook denies a hand write to the host records of file storage', async (t) => {
  const h = home(t);
  const file = path.join(h, '.claude/ledger-host-records/mini-m4.json');
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', cwd: h, session_id: 's', tool_name: 'Write', tool_input: { file_path: file, content: '{}' } });
  const ran = ok(await runInProcessWith(h, h, { input }, 'hook', 'pre-tool-use'));
  assert.equal((JSON.parse(ran) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision, 'deny');
});

// --- git storage across machines ---

const setHost = (m: Machine, host: string): void => setSettings(m.h, { host });
const commits = (m: Machine): number => Number(git(m.h, m.clone, 'rev-list', '--count', 'HEAD'));

test('git storage: the session start commits the record of this machine once, a sync pushes it, and another machine lists it', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  setHost(a, 'mini-m4');
  const env = { ...quietEnv(a), LEDGER_TEST_NO_HOST_RECORD: '', LEDGER_TEST_FREE_BYTES: '412000000000' };

  await hookContextHere(a, a.app, env);
  assert.equal(git(a.h, a.clone, 'status', '--porcelain', '--untracked-files=all'), '');
  const committed = JSON.parse(git(a.h, a.clone, 'show', 'HEAD:hosts/mini-m4.json')) as HostRecord;
  assert.equal(committed.freeGb, 412);
  assert.deepEqual(Object.values(committed.repos), [a.app]);
  const after = commits(a);
  await hookContextHere(a, a.app, env);
  assert.equal(commits(a), after, 'a session start with nothing changed made a commit');

  await ledgerOkHere(a, 'store', 'sync');
  assert.ok(remoteFiles(bare).includes('hosts/mini-m4.json'), 'the record was not pushed');

  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  setHost(b, 'studio');
  await hookContextHere(b, b.app, { ...quietEnv(b), LEDGER_TEST_NO_HOST_RECORD: '', LEDGER_TEST_FREE_BYTES: '90000000000' });
  const listed = JSON.parse(await ledgerOkHere(b, 'hosts', '--json')) as { ok: boolean; hosts: (HostRecord & { ageSeconds: number })[] };
  assert.deepEqual(
    listed.hosts.map(({ host, freeGb }) => ({ host, freeGb })),
    [
      { host: 'mini-m4', freeGb: 412 },
      { host: 'studio', freeGb: 90 },
    ],
  );
});

test('git storage: the session start writes the record after its pull, so a pull of new commits fast-forwards with no rebase', async (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  setHost(b, 'studio');
  await ledgerOkHere(a, 'task', 'new', 'later', '--goal', 'Comes later.');
  await ledgerOkHere(a, 'store', 'sync');
  const pulled = git(b.h, bare, 'rev-parse', 'refs/heads/main');
  const rebased = path.join(b.h, 'rebased');
  writeFileSync(path.join(b.clone, '.git/hooks/pre-rebase'), `#!/bin/sh\ntouch '${rebased}'\nexit 0\n`, { mode: 0o755 });

  await hookContextHere(b, b.app, { ...quietEnv(b), LEDGER_TEST_NO_HOST_RECORD: '', LEDGER_TEST_FREE_BYTES: '90000000000' });

  assert.equal(existsSync(rebased), false, 'the pull rebased the record');
  assert.equal(git(b.h, b.clone, 'rev-parse', 'HEAD^'), pulled);
  assert.equal((JSON.parse(git(b.h, b.clone, 'show', 'HEAD:hosts/studio.json')) as HostRecord).freeGb, 90);
});

// --- ledger hosts ---

test('ledger hosts lists each record sorted by host, with its age, this machine marked, and — for what a record lacks', async (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => {
    store.hosts.write(record('studio', { writtenAt: at(-30_000) }));
    store.hosts.write({ ...full, writtenAt: at(-3 * HOUR) });
    store.hosts.write(record('air', { freeGb: 0, claims: ['one'], repos: { 'github.com/me/x': '/x' }, writtenAt: at(-53 * HOUR) }));
  });
  const stdout = ok(await runInProcessWith(h, h, { clock: fakeClock(T0) }, 'hosts'));
  assert.equal(
    stdout,
    [
      'air      env —      0 GB free    1 claim   1 repo   written 2d ago',
      'mini-m4  env 3ce6…  412 GB free  2 claims  2 repos  written 3h ago    (this machine)',
      'studio   env —      — GB free    0 claims  0 repos  written just now',
      '',
    ].join('\n'),
  );
});

test('ledger hosts --json gives each record with its age in seconds, sorted by host', async (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => {
    store.hosts.write(record('studio', { writtenAt: at(-90_500) }));
    store.hosts.write({ ...full, writtenAt: at(-3 * HOUR) });
  });
  const listed: unknown = JSON.parse(ok(await runInProcessWith(h, h, { clock: fakeClock(T0) }, 'hosts', '--json')));
  assert.deepEqual(listed, {
    ok: true,
    hosts: [
      { ...full, writtenAt: at(-3 * HOUR), ageSeconds: 3 * 3600 },
      { ...record('studio'), writtenAt: at(-90_500), ageSeconds: 90 },
    ],
  });
});

test('ledger hosts says when an environment id is unreadable, shows only the missing mark when there is none, and --json gives the reason as stored', async (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => {
    store.hosts.write(record('air', { environmentMissing: 'no-t3', writtenAt: at(-30_000) }));
    store.hosts.write({ ...full, writtenAt: at(-3 * HOUR) });
    store.hosts.write(record('studio', { environmentMissing: 'unreadable', writtenAt: at(-30_000) }));
    store.hosts.write(record('zed', { writtenAt: at(-30_000) }));
  });
  const stdout = ok(await runInProcessWith(h, h, { clock: fakeClock(T0) }, 'hosts'));
  assert.equal(
    stdout,
    [
      'air      env —                  — GB free    0 claims  0 repos  written just now',
      'mini-m4  env 3ce6…              412 GB free  2 claims  2 repos  written 3h ago    (this machine)',
      'studio   env — (id unreadable)  — GB free    0 claims  0 repos  written just now',
      'zed      env —                  — GB free    0 claims  0 repos  written just now',
      '',
    ].join('\n'),
  );
  const listed = JSON.parse(ok(await runInProcessWith(h, h, { clock: fakeClock(T0) }, 'hosts', '--json'))) as { hosts: ListedHost[] };
  assert.deepEqual(
    listed.hosts.map(({ host, environmentMissing }) => ({ host, environmentMissing })),
    [
      { host: 'air', environmentMissing: 'no-t3' },
      { host: 'mini-m4', environmentMissing: undefined },
      { host: 'studio', environmentMissing: 'unreadable' },
      { host: 'zed', environmentMissing: undefined },
    ],
  );
});

test('a host record with both an environment and a reason it is missing, or with a reason of no known kind, is no record', () => {
  assert.equal(parseHostRecord(JSON.stringify({ ...full, environmentMissing: 'no-t3' })), undefined);
  for (const reason of ['gone', '', 1, null]) assert.equal(parseHostRecord(JSON.stringify({ ...record('air'), environmentMissing: reason })), undefined, JSON.stringify(reason));
  assert.deepEqual(parseHostRecord(JSON.stringify(record('air'))), record('air'), 'a record from before the reason no longer reads');
  const shuffled = { writtenAt: at(0), repos: {}, claims: [], freeGb: 1, environmentMissing: 'unreadable', host: 'air' };
  assert.deepEqual(Object.keys(parseHostRecord(JSON.stringify(shuffled)) ?? {}), ['host', 'environmentMissing', 'freeGb', 'claims', 'repos', 'writtenAt']);
});

test('ledger hosts says so when no machine has written a record yet', async (t) => {
  const h = storageHome(t, 'file');
  assert.equal(ok(await runInProcessWith(h, h, {}, 'hosts')), 'No machine has written a record yet. Each machine writes its own when a session starts.\n');
  assert.deepEqual(JSON.parse(ok(await runInProcessWith(h, h, {}, 'hosts', '--json'))), { ok: true, hosts: [] });
});

// --- The machine kind ---

test('the session start records the machine kind, writes the record again when it changes, and records none for a kind of no known value', async (t) => {
  const m = thisMachine(t);
  const clock = fakeClock(T0);
  const start = async (): Promise<HostRecord | undefined> => {
    ok(await sessionStart(m.h, m.h, clock, { LEDGER_TEST_FREE_BYTES: '0' }));
    clock.advance(60_000);
    return storedRecord(m.h);
  };
  assert.equal((await start())?.kind, undefined);
  setSettings(m.h, { machineKind: 'agent' });
  assert.deepEqual(await start(), { host: 'mini-m4', kind: 'agent', environmentMissing: 'no-t3', freeGb: 0, diskWarnGb: 0, claims: [], repos: {}, reposFolder: path.join(m.h, 'repos'), writtenAt: at(60_000) });
  setSettings(m.h, { machineKind: 'human' });
  assert.equal((await start())?.kind, 'human');
  setSettings(m.h, { machineKind: 'robot' });
  const unknown = await start();
  assert.equal(unknown?.kind, undefined);
  assert.equal(unknown?.writtenAt, at(3 * 60_000));
});

test('a host record of kind agent or human reads back, with kind after host; one of another kind is no record', () => {
  for (const kind of ['agent', 'human'] as const) assert.deepEqual(parseHostRecord(JSON.stringify({ ...record('air'), kind })), record('air', { kind }));
  for (const kind of ['robot', '', 1, null]) assert.equal(parseHostRecord(JSON.stringify({ ...record('air'), kind })), undefined, JSON.stringify(kind));
  assert.deepEqual(Object.keys(parseHostRecord(JSON.stringify({ ...record('air', { freeGb: 1 }), kind: 'agent' })) ?? {}), ['host', 'kind', 'freeGb', 'claims', 'repos', 'writtenAt']);
});

test('ledger hosts shows the machine kind after the host, and — for a record without one', async (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => {
    store.hosts.write(record('air', { kind: 'human', writtenAt: at(-30_000) }));
    store.hosts.write({ ...full, kind: 'agent', writtenAt: at(-3 * HOUR) });
    store.hosts.write(record('zed', { writtenAt: at(-30_000) }));
  });
  assert.equal(
    ok(await runInProcessWith(h, h, { clock: fakeClock(T0) }, 'hosts')),
    [
      'air      human  env —      — GB free    0 claims  0 repos  written just now',
      'mini-m4  agent  env 3ce6…  412 GB free  2 claims  2 repos  written 3h ago    (this machine)',
      'zed      —      env —      — GB free    0 claims  0 repos  written just now',
      '',
    ].join('\n'),
  );
});

test('ledger hosts marks a host the fleet settings disable, and --json gives disabled: true for it alone', async (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => {
    store.hosts.write(record('air', { writtenAt: at(-30_000) }));
    store.hosts.write({ ...full, writtenAt: at(-3 * HOUR) });
    store.fleet.write({ hosts: { air: { disabled: true }, 'mini-m4': { capacity: 2, disabled: false } } }, new Date(T0));
  });
  assert.equal(
    ok(await runInProcessWith(h, h, { clock: fakeClock(T0) }, 'hosts')),
    [
      'air      disabled  env —      — GB free    0 claims  0 repos  written just now',
      'mini-m4            env 3ce6…  412 GB free  2 claims  2 repos  written 3h ago    (this machine)',
      '',
    ].join('\n'),
  );
  const listed = JSON.parse(ok(await runInProcessWith(h, h, { clock: fakeClock(T0) }, 'hosts', '--json'))) as { hosts: ListedHost[] };
  assert.deepEqual(listed.hosts.map(({ host, disabled }) => [host, disabled]), [['air', true], ['mini-m4', undefined]]);
  assert.equal('disabled' in listed.hosts[1], false);
});

test('ledger hosts still lists the records when the dispatch settings break a rule, and marks no host disabled', async (t) => {
  const h = storageHome(t, 'file');
  writeFileSync(settingsFile(h), JSON.stringify({ storage: 'file', host: 'mini-m4', dispatch: { hosts: { air: { disabled: true }, 'mini-m4': { capacity: 0 } } } }));
  withStore(h, 'file', (store) => store.hosts.write(record('air', { writtenAt: at(-30_000) })));
  assert.equal(ok(await runInProcessWith(h, h, { clock: fakeClock(T0) }, 'hosts')), 'air  env —  — GB free  0 claims  0 repos  written just now\n');
  const listed = JSON.parse(ok(await runInProcessWith(h, h, { clock: fakeClock(T0) }, 'hosts', '--json'))) as { hosts: ListedHost[] };
  assert.deepEqual(listed.hosts, [{ ...record('air'), writtenAt: at(-30_000), ageSeconds: 30 }]);
});

// --- The hardware ---

test('a host record keeps its hardware after the disk level, and ignores a chip, core count or memory that is not valid', () => {
  const hardware = { chip: 'Apple M4', perfCores: 4, memoryGb: 16 };
  const shuffled = { memoryGb: 16, writtenAt: at(0), repos: {}, claims: [], chip: 'Apple M4', perfCores: 4, diskWarnGb: 1, host: 'air' };
  assert.deepEqual(Object.keys(parseHostRecord(JSON.stringify(shuffled)) ?? {}), ['host', 'diskWarnGb', 'chip', 'perfCores', 'memoryGb', 'claims', 'repos', 'writtenAt']);
  for (const bad of [{ chip: '' }, { chip: 4 }, { perfCores: 0 }, { perfCores: 2.5 }, { perfCores: '4' }, { memoryGb: -16 }, { memoryGb: 15.5 }, { memoryGb: null }]) {
    const [key] = Object.keys(bad);
    const { [key as keyof typeof hardware]: _, ...rest } = hardware;
    assert.deepEqual(parseHostRecord(JSON.stringify({ ...record('air'), ...hardware, ...bad })), record('air', rest), JSON.stringify(bad));
  }
});

test('a host record whose chip, core count or memory would not read back is refused, and the record there stays', (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => {
    store.hosts.write(full);
    for (const bad of [{ chip: ' ' }, { perfCores: 2.5 }, { memoryGb: 0 }]) assert.throws(() => store.hosts.write({ ...full, ...bad }), Failure, JSON.stringify(bad));
  });
  withStore(h, 'file', (store) => assert.deepEqual(store.hosts.read('mini-m4'), full));
});

test('the session start records the chip, performance cores and memory, and writes the record again when one changes', async (t) => {
  const m = thisMachine(t);
  const clock = fakeClock(T0);
  const start = async (hardware: NodeJS.ProcessEnv): Promise<HostRecord | undefined> => {
    ok(await sessionStart(m.h, m.h, clock, { LEDGER_TEST_FREE_BYTES: '0', ...hardware }));
    clock.advance(60_000);
    return storedRecord(m.h);
  };
  const m4 = { LEDGER_TEST_CHIP: 'Apple M4 Pro', LEDGER_TEST_PERF_CORES: '10', LEDGER_TEST_MEMORY_GB: '48' };
  assert.deepEqual(await start(m4), { host: 'mini-m4', environmentMissing: 'no-t3', freeGb: 0, diskWarnGb: 0, chip: 'Apple M4 Pro', perfCores: 10, memoryGb: 48, claims: [], repos: {}, reposFolder: path.join(m.h, 'repos'), writtenAt: T0 });
  assert.equal((await start(m4))?.writtenAt, T0, 'written again with nothing changed');
  assert.equal((await start({ ...m4, LEDGER_TEST_MEMORY_GB: '64' }))?.writtenAt, at(2 * 60_000));
  assert.equal((await start({ ...m4, LEDGER_TEST_MEMORY_GB: '64', LEDGER_TEST_PERF_CORES: '12' }))?.writtenAt, at(3 * 60_000));
  assert.equal((await start({ ...m4, LEDGER_TEST_MEMORY_GB: '64', LEDGER_TEST_PERF_CORES: '12', LEDGER_TEST_CHIP: 'Apple M5 Pro' }))?.chip, 'Apple M5 Pro');
  const unknown = await start({});
  assert.deepEqual([unknown?.chip, unknown?.perfCores, unknown?.memoryGb, unknown?.writtenAt], [undefined, undefined, undefined, at(5 * 60_000)]);
});

test('with no test values the session start measures the hardware of this machine', async (t) => {
  const m = thisMachine(t);
  ok(await sessionStart(m.h, m.h, fakeClock(T0), { LEDGER_TEST_FREE_BYTES: '0', LEDGER_TEST_CHIP: undefined, LEDGER_TEST_PERF_CORES: undefined, LEDGER_TEST_MEMORY_GB: undefined }));
  const written = storedRecord(m.h);
  assert.ok(typeof written?.chip === 'string' && written.chip.length > 0, JSON.stringify(written));
  assert.ok(Number.isInteger(written?.perfCores) && (written?.perfCores ?? 0) > 0, JSON.stringify(written));
  assert.ok(Number.isInteger(written?.memoryGb) && (written?.memoryGb ?? 0) > 0, JSON.stringify(written));
});

test('ledger hosts shows the chip, performance cores and memory once a record has them, and — for what a record lacks', async (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => {
    store.hosts.write(record('air', { writtenAt: at(-30_000) }));
    store.hosts.write({ ...full, chip: 'Apple M4 Pro', perfCores: 10, memoryGb: 48, writtenAt: at(-3 * HOUR) });
    store.hosts.write(record('zed', { memoryGb: 16, writtenAt: at(-30_000) }));
  });
  assert.equal(
    ok(await runInProcessWith(h, h, { clock: fakeClock(T0) }, 'hosts')),
    [
      'air      —             — perf cores   — GB memory   env —      — GB free    0 claims  0 repos  written just now',
      'mini-m4  Apple M4 Pro  10 perf cores  48 GB memory  env 3ce6…  412 GB free  2 claims  2 repos  written 3h ago    (this machine)',
      'zed      —             — perf cores   16 GB memory  env —      — GB free    0 claims  0 repos  written just now',
      '',
    ].join('\n'),
  );
});

// --- The ledger commit ---

const COMMIT = 'a1b2c3d';

test('a host record keeps a ledger commit of 7 to 40 hex digits after its hub address, and drops any other', () => {
  const hub = 'https://air.tail1234.ts.net';
  assert.deepEqual(Object.keys(parseHostRecord(JSON.stringify({ ledgerCommit: COMMIT, ...record('air'), serveHub: hub })) ?? {}), ['host', 'claims', 'repos', 'serveHub', 'ledgerCommit', 'writtenAt']);
  for (const good of [COMMIT, 'A1B2C3D', 'f'.repeat(40)]) assert.deepEqual(parseHostRecord(JSON.stringify({ ...record('air'), ledgerCommit: good })), record('air', { ledgerCommit: good }), good);
  for (const bad of [1234567, null, true, '', 'a1b2c3', 'f'.repeat(41), 'a1b2c3g', ' a1b2c3d', 'a1b2c3d\n', 'v1.2.3-4']) {
    assert.deepEqual(parseHostRecord(JSON.stringify({ ...record('air'), ledgerCommit: bad })), record('air'), JSON.stringify(bad));
  }
});

test('a host record whose ledger commit would not read back is refused, and the record there stays', (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => {
    store.hosts.write({ ...full, ledgerCommit: COMMIT });
    assert.throws(() => store.hosts.write({ ...full, ledgerCommit: 'not a commit' }), Failure);
  });
  withStore(h, 'file', (store) => assert.deepEqual(store.hosts.read('mini-m4'), { ...full, ledgerCommit: COMMIT }));
});

test('the session start records the commit of the ledger checkout, and writes the record again when it changes', async (t) => {
  const m = thisMachine(t);
  const clock = fakeClock(T0);
  const start = async (commit: string): Promise<HostRecord | undefined> => {
    ok(await sessionStart(m.h, m.h, clock, { LEDGER_TEST_FREE_BYTES: '0', LEDGER_TEST_COMMIT: commit }));
    clock.advance(60_000);
    return storedRecord(m.h);
  };
  const written = { host: 'mini-m4', environmentMissing: 'no-t3', freeGb: 0, diskWarnGb: 0, claims: [], repos: {}, reposFolder: path.join(m.h, 'repos') };
  assert.deepEqual(await start(COMMIT), { ...written, ledgerCommit: COMMIT, writtenAt: T0 });
  assert.equal((await start(COMMIT))?.writtenAt, T0, 'written again with nothing changed');
  assert.deepEqual(await start('e4f5a6b'), { ...written, ledgerCommit: 'e4f5a6b', writtenAt: at(2 * 60_000) });
  assert.deepEqual(await start(''), { ...written, writtenAt: at(3 * 60_000) }, 'a commit that cannot be read is left out');
});

// Outside thisMachine, whose repos run on a fake git that knows no ledger checkout.
test('with no test value the session start records the short commit of the checkout this ledger runs from', async (t) => {
  const h = storageHome(t, 'file');
  ok(await sessionStart(h, h, fakeClock(T0), { LEDGER_TEST_FREE_BYTES: '0', LEDGER_TEST_COMMIT: undefined }));
  const head = git(h, REPO, 'rev-parse', '--short', 'HEAD');
  assert.match(head, /^[0-9a-f]{7,40}$/);
  assert.equal(storedRecord(h)?.ledgerCommit, head);
});

test('when git cannot read the commit of the ledger checkout, the session start still writes the record, without it', async (t) => {
  const h = storageHome(t, 'file');
  const checkout = path.resolve(REPO);
  let refused = 0;
  const previous = replaceGitForTests((folder, args, env, timeout) => {
    if (path.resolve(folder) === checkout && args.join(' ') === 'rev-parse --short HEAD') {
      refused += 1;
      return { ok: false, stdout: '', stderr: `fatal: not a git repository: ${folder}` };
    }
    const ran = spawnSync('git', ['-C', folder, ...args], { encoding: 'utf8', env, timeout });
    return { ok: ran.status === 0, stdout: ran.stdout ?? '', stderr: ran.stderr ?? '' };
  });
  t.after(() => replaceGitForTests(previous));
  ok(await sessionStart(h, h, fakeClock(T0), { LEDGER_TEST_FREE_BYTES: '0', LEDGER_TEST_COMMIT: undefined }));
  assert.equal(refused, 1, 'git was asked for the commit');
  assert.deepEqual(storedRecord(h), { host: 'mini-m4', environmentMissing: 'no-t3', freeGb: 0, diskWarnGb: 0, claims: [], repos: {}, reposFolder: path.join(h, 'repos'), writtenAt: T0 });
});

test('ledger hosts --json gives the ledger commit of a record that has one', async (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => store.hosts.write({ ...full, ledgerCommit: COMMIT, writtenAt: at(-60_000) }));
  assert.deepEqual(JSON.parse(ok(await runInProcessWith(h, h, { clock: fakeClock(T0) }, 'hosts', '--json'))), {
    ok: true,
    hosts: [{ ...full, ledgerCommit: COMMIT, writtenAt: at(-60_000), ageSeconds: 60 }],
  });
});

// --- The short name ---

const GOOD_SHORT_NAMES = ['MBPM4', 'MiniM5-1', 'mini_m4.2', 'a', '7', 'x'.repeat(16)];
const BAD_SHORT_NAMES: unknown[] = [12, null, true, '', ' MBPM4', 'MBPM4 ', 'Mini M4', 'Mini\tM4', 'MBPM4\n', 'x'.repeat(17), '-mini', '.mini', 'Mac✓', 'mini/m4'];

/** Writes `shortName`, of any JSON type, into the settings file of `h`, keeping what it holds. */
function setShortNameSetting(h: string, shortName: unknown): void {
  const current: object = existsSync(settingsFile(h)) ? JSON.parse(readFileSync(settingsFile(h), 'utf8')) : {};
  writeFileSync(settingsFile(h), JSON.stringify({ ...current, shortName }));
}

const settingsOf = (h: string): Record<string, unknown> => JSON.parse(readFileSync(settingsFile(h), 'utf8'));

test('a host record keeps a short name of 1 to 16 letters, digits, dots, hyphens and underscores after its host, and drops any other', () => {
  assert.deepEqual(Object.keys(parseHostRecord(JSON.stringify({ ...record('air', { kind: 'agent' }), shortName: 'MBPM4' })) ?? {}), ['host', 'shortName', 'kind', 'claims', 'repos', 'writtenAt']);
  for (const good of GOOD_SHORT_NAMES) assert.deepEqual(parseHostRecord(JSON.stringify({ ...record('air'), shortName: good })), record('air', { shortName: good }), good);
  for (const bad of BAD_SHORT_NAMES) assert.deepEqual(parseHostRecord(JSON.stringify({ ...record('air'), shortName: bad })), record('air'), JSON.stringify(bad));
});

test('a host record whose short name would not read back is refused, and the record there stays', (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => {
    store.hosts.write({ ...full, shortName: 'MiniM4' });
    assert.throws(() => store.hosts.write({ ...full, shortName: 'Mini M4' }), Failure);
  });
  withStore(h, 'file', (store) => assert.deepEqual(store.hosts.read('mini-m4'), { ...full, shortName: 'MiniM4' }));
});

test('readShortName gives "shortName" of the settings file trimmed, and none without it or for one that breaks the rules', (t) => {
  const h = storageHome(t, 'file');
  assert.equal(readShortName(h), undefined, 'no shortName');
  for (const good of GOOD_SHORT_NAMES) {
    setShortNameSetting(h, good);
    assert.equal(readShortName(h), good, good);
  }
  setShortNameSetting(h, '  MiniM5-2\n');
  assert.equal(readShortName(h), 'MiniM5-2', 'trimmed');
  for (const bad of BAD_SHORT_NAMES.filter((value) => typeof value !== 'string' || value.trim() !== 'MBPM4')) {
    setShortNameSetting(h, bad);
    assert.equal(readShortName(h), undefined, JSON.stringify(bad));
  }
  assert.equal(readShortName(home(t)), undefined, 'no settings file');
});

test('the session start records the short name of the settings, and writes the record again when it changes or is cleared', async (t) => {
  const m = thisMachine(t);
  const clock = fakeClock(T0);
  const start = async (): Promise<HostRecord | undefined> => {
    ok(await sessionStart(m.h, m.h, clock, { LEDGER_TEST_FREE_BYTES: '0' }));
    clock.advance(60_000);
    return storedRecord(m.h);
  };
  const written = { host: 'mini-m4', environmentMissing: 'no-t3', freeGb: 0, diskWarnGb: 0, claims: [], repos: {}, reposFolder: path.join(m.h, 'repos') } as const;
  assert.deepEqual(await start(), { ...written, writtenAt: T0 });
  setShortNameSetting(m.h, 'MiniM4');
  assert.deepEqual(await start(), { ...written, shortName: 'MiniM4', writtenAt: at(60_000) });
  assert.equal((await start())?.writtenAt, at(60_000), 'written again with nothing changed');
  setShortNameSetting(m.h, 'MiniM5-1');
  assert.deepEqual(await start(), { ...written, shortName: 'MiniM5-1', writtenAt: at(3 * 60_000) });
  setShortNameSetting(m.h, 'Mini M5');
  assert.deepEqual(await start(), { ...written, writtenAt: at(4 * 60_000) }, 'a short name that breaks the rules is left out');
});

test('ledger hosts short-name sets the short name of this machine, keeps the other settings, and gives it to the record of this machine at once', async (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => store.hosts.write(full));
  const run = async (...args: string[]): Promise<unknown> => JSON.parse(ok(await runInProcessWith(h, h, { clock: fakeClock(T0) }, 'hosts', 'short-name', ...args, '--json')));
  assert.deepEqual(await run(), { ok: true });
  assert.deepEqual(await run(' MBPM4 '), { ok: true, shortName: 'MBPM4', changed: true });
  assert.deepEqual(settingsOf(h), { storage: 'file', host: 'mini-m4', shortName: 'MBPM4' });
  assert.deepEqual(storedRecord(h), { ...full, shortName: 'MBPM4', writtenAt: T0 });
  assert.deepEqual(await run(), { ok: true, shortName: 'MBPM4' });
  assert.deepEqual(await run('MBPM4'), { ok: true, shortName: 'MBPM4', changed: false });
  assert.deepEqual(await run('--clear'), { ok: true, changed: true });
  assert.deepEqual(settingsOf(h), { storage: 'file', host: 'mini-m4' });
  assert.deepEqual(storedRecord(h), { ...full, writtenAt: T0 });
  assert.deepEqual(await run('--clear'), { ok: true, changed: false });
});

test('ledger hosts short-name says what it did, in words', async (t) => {
  const h = storageHome(t, 'file');
  const run = async (...args: string[]): Promise<string> => ok(await runInProcessWith(h, h, {}, 'hosts', 'short-name', ...args));
  assert.equal(await run(), 'This machine has no short name. Set one with ledger hosts short-name <name>.\n');
  assert.equal(await run('MiniM5-1'), 'Set the short name of this machine to MiniM5-1.\n');
  assert.equal(await run(), 'The short name of this machine is MiniM5-1.\n');
  assert.equal(await run('MiniM5-1'), 'The short name of this machine is already MiniM5-1, so nothing changed.\n');
  assert.equal(await run('--clear'), 'Cleared the short name of this machine.\n');
  assert.equal(await run('--clear'), 'This machine had no short name, so nothing changed.\n');
});

test('ledger hosts short-name with no record of this machine yet sets the short name and writes no record', async (t) => {
  const h = storageHome(t, 'file');
  ok(await runInProcessWith(h, h, {}, 'hosts', 'short-name', 'MBPM4'));
  assert.equal(readShortName(h), 'MBPM4');
  assert.equal(storedRecord(h), undefined);
});

test('ledger hosts short-name refuses a name that breaks the rules, and a name with --clear, and changes nothing', async (t) => {
  const h = storageHome(t, 'file');
  setShortNameSetting(h, 'MiniM4');
  withStore(h, 'file', (store) => store.hosts.write({ ...full, shortName: 'MiniM4' }));
  for (const [args, message] of [
    [['Mini M4'], /"Mini M4" is no short name.*1 to 16/],
    [['x'.repeat(17)], /is no short name/],
    [['MBPM4', '--clear'], /a name or --clear, not both/],
  ] as const) {
    const ran = await runInProcessWith(h, h, {}, 'hosts', 'short-name', ...args, '--json');
    assert.equal(ran.status, 1, args.join(' '));
    const answer = JSON.parse(ran.stdout) as { ok: boolean; error: string };
    assert.equal(answer.ok, false);
    assert.match(answer.error, message);
  }
  assert.equal(readShortName(h), 'MiniM4');
  assert.deepEqual(storedRecord(h), { ...full, shortName: 'MiniM4' });
});

// --- The Xcode inventory ---

test('a host record keeps its Xcode versions after the hardware, sorted by version with no repeat, and ignores a list that is not valid', () => {
  const shuffled = { xcode: ['27.3', '26.4', '27.10', '27.3'], memoryGb: 16, writtenAt: at(0), repos: {}, claims: [], host: 'air' };
  const parsed = parseHostRecord(JSON.stringify(shuffled));
  assert.deepEqual(Object.keys(parsed ?? {}), ['host', 'memoryGb', 'xcode', 'claims', 'repos', 'writtenAt']);
  assert.deepEqual(parsed?.xcode, ['26.4', '27.3', '27.10']);
  assert.deepEqual(parseHostRecord(JSON.stringify({ ...record('air'), xcode: [] })), record('air', { xcode: [] }));
  for (const xcode of ['27.3', [27.3], ['27.a'], ['27.3', ''], null]) {
    assert.deepEqual(parseHostRecord(JSON.stringify({ ...record('air'), xcode })), record('air'), JSON.stringify(xcode));
  }
});

test('a host record whose Xcode list would not read back is refused, and the record there stays', (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => {
    store.hosts.write(full);
    for (const xcode of [['27.a'], [' 27.3']]) assert.throws(() => store.hosts.write({ ...full, xcode }), Failure, JSON.stringify(xcode));
  });
  withStore(h, 'file', (store) => assert.deepEqual(store.hosts.read('mini-m4'), full));
});

test('the session start records the Xcode versions LEDGER_TEST_XCODE names, writes the record again when they change, and records none when it is empty', async (t) => {
  const m = thisMachine(t);
  const clock = fakeClock(T0);
  const start = async (xcode: string): Promise<HostRecord | undefined> => {
    ok(await sessionStart(m.h, m.h, clock, { LEDGER_TEST_FREE_BYTES: '0', LEDGER_TEST_XCODE: xcode }));
    clock.advance(60_000);
    return storedRecord(m.h);
  };
  assert.deepEqual(await start('27.3, 27.2.0'), { host: 'mini-m4', environmentMissing: 'no-t3', freeGb: 0, diskWarnGb: 0, xcode: ['27.2.0', '27.3'], claims: [], repos: {}, reposFolder: path.join(m.h, 'repos'), writtenAt: T0 });
  assert.equal((await start('27.2.0,27.3'))?.writtenAt, T0, 'written again with nothing changed');
  assert.deepEqual(await start('27.3'), { host: 'mini-m4', environmentMissing: 'no-t3', freeGb: 0, diskWarnGb: 0, xcode: ['27.3'], claims: [], repos: {}, reposFolder: path.join(m.h, 'repos'), writtenAt: at(2 * 60_000) });
  const unknown = await start('');
  assert.deepEqual([unknown?.xcode, unknown?.writtenAt], [undefined, at(3 * 60_000)]);
});

test('with no test value the session start records the Xcode versions of this machine, a list on any platform', async (t) => {
  const m = thisMachine(t);
  ok(await sessionStart(m.h, m.h, fakeClock(T0), { LEDGER_TEST_FREE_BYTES: '0', LEDGER_TEST_XCODE: undefined }));
  const written = storedRecord(m.h);
  assert.ok(Array.isArray(written?.xcode), JSON.stringify(written));
});

test('the Xcode versions of a folder of apps are those of each Xcode*.app with a version.plist, Xcodes.app left out', async (t) => {
  const { installedXcodes } = await import('../tools/ledger/this-host.js');
  const apps = home(t);
  const app = (name: string, version?: string): void => {
    mkdirSync(path.join(apps, name, 'Contents'), { recursive: true });
    if (version === undefined) return;
    const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>BuildVersion</key>\n\t<string>2</string>\n\t<key>CFBundleShortVersionString</key>\n\t<string>${version}</string>\n</dict>\n</plist>\n`;
    writeFileSync(path.join(apps, name, 'Contents/version.plist'), plist);
  };
  app('Xcode-27.3.0-release.candidate.app', '27.3');
  app('Xcode.app', '26.4');
  app('Xcode-27.2.0.app', '27.2');
  app('Xcodes.app', '2.0');
  app('Xcode-broken.app');
  app('Simulator.app', '27.2');
  assert.deepEqual(installedXcodes(apps), ['26.4', '27.2', '27.3']);
  assert.deepEqual(installedXcodes(path.join(apps, 'Xcode-broken.app')), []);
});

test('on macOS, an Xcode whose version.plist is binary counts by the version plutil reads from it', { skip: process.platform !== 'darwin' }, async (t) => {
  const { installedXcodes } = await import('../tools/ledger/this-host.js');
  const apps = home(t);
  const plist = path.join(apps, 'Xcode-27.3.app/Contents/version.plist');
  mkdirSync(path.dirname(plist), { recursive: true });
  writeFileSync(plist, '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>CFBundleShortVersionString</key>\n\t<string>27.3</string>\n</dict>\n</plist>\n');
  assert.equal(spawnSync('/usr/bin/plutil', ['-convert', 'binary1', plist]).status, 0);
  assert.doesNotMatch(readFileSync(plist, 'latin1'), /<string>/);
  assert.deepEqual(installedXcodes(apps), ['27.3']);
});

test('ledger hosts shows the Xcode versions once a record has them, none for an empty list, and — for a record without', async (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => {
    store.hosts.write(record('air', { xcode: [], writtenAt: at(-30_000) }));
    store.hosts.write({ ...full, xcode: ['27.2', '27.3'], writtenAt: at(-3 * HOUR) });
    store.hosts.write(record('zed', { writtenAt: at(-30_000) }));
  });
  assert.equal(
    ok(await runInProcessWith(h, h, { clock: fakeClock(T0) }, 'hosts')),
    [
      'air      no Xcode          env —      — GB free    0 claims  0 repos  written just now',
      'mini-m4  Xcode 27.2, 27.3  env 3ce6…  412 GB free  2 claims  2 repos  written 3h ago    (this machine)',
      'zed      Xcode —           env —      — GB free    0 claims  0 repos  written just now',
      '',
    ].join('\n'),
  );
});

test('ledger hosts remove removes the record of another machine, and --json names it', async (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => {
    store.hosts.write(full);
    store.hosts.write(record('old-mini'));
    store.hosts.write(record('studio'));
  });
  assert.match(ok(await runInProcessWith(h, h, {}, 'hosts', 'remove', 'old-mini')), /old-mini/);
  assert.deepEqual(JSON.parse(ok(await runInProcessWith(h, h, {}, 'hosts', 'remove', 'studio', '--json'))), { ok: true, removed: 'studio' });
  withStore(h, 'file', (store) => assert.deepEqual(store.hosts.list(), [full]));
  assert.match(ok(await runInProcessWith(h, h, { clock: fakeClock(T0) }, 'hosts')), /^mini-m4 .*\(this machine\)\n$/);
});

test('ledger hosts remove with git storage removes the record of another machine from the clone and commits the removal', async (t) => {
  const h = storageHome(t, 'git');
  withStore(h, 'git', (store) => {
    store.hosts.write(full);
    store.hosts.write(record('old-mini'));
  });
  const clone = path.join(h, '.claude/ledger-data');
  assert.equal(existsSync(path.join(clone, 'hosts/old-mini.json')), true, 'the record is not in the clone');

  assert.deepEqual(JSON.parse(ok(await runInProcessWith(h, h, { env: { LEDGER_TEST_NO_BACKGROUND_SYNC: '1' } }, 'hosts', 'remove', 'old-mini', '--json'))), { ok: true, removed: 'old-mini' });

  withStore(h, 'git', (store) => assert.deepEqual(store.hosts.list(), [full]));
  assert.equal(existsSync(path.join(clone, 'hosts/old-mini.json')), false, 'the record is still in the clone');
  assert.equal(git(h, clone, 'status', '--porcelain'), '', 'the removal is not committed');
});

test('ledger hosts remove refuses a host label of this machine and a name no record has, and removes nothing', async (t) => {
  const h = storageHome(t, 'file');
  writeFileSync(path.join(h, '.claude/ledger-hosts.json'), JSON.stringify(['old-label']));
  withStore(h, 'file', (store) => {
    store.hosts.write(full);
    store.hosts.write(record('old-label'));
  });
  for (const [host, message] of [['mini-m4', /this machine/], ['old-label', /this machine/], ['nowhere', /no record.*nowhere|nowhere.*no record/i]] as const) {
    const ran = await runInProcessWith(h, h, {}, 'hosts', 'remove', host, '--json');
    assert.equal(ran.status, 1, host);
    const answer = JSON.parse(ran.stdout) as { ok: boolean; error: string };
    assert.equal(answer.ok, false);
    assert.match(answer.error, message);
  }
  withStore(h, 'file', (store) => assert.deepEqual(store.hosts.list().map(({ host }) => host), ['mini-m4', 'old-label']));
});

// --- storage migration ---

for (const from of STORAGES) {
  for (const to of STORAGES.filter((storage) => storage !== from)) {
    test(`store migrate from ${from} to ${to} copies the host records the target lacks, and the target keeps its own`, { skip: (from === 'sqlite' || to === 'sqlite') && noSqlite }, async (t) => {
      const h = storageHome(t, from);
      withStore(h, from, (store) => {
        store.hosts.write(full);
        store.hosts.write(record('studio', { freeGb: 1 }));
      });
      if (to === 'git') makeClone(h);
      withStore(h, to, (store) => store.hosts.write(record('studio', { freeGb: 2 })));

      ok(await runInProcessWith(h, h, { env: { LEDGER_TEST_NO_BACKGROUND_SYNC: '1' } }, 'store', 'migrate', '--to', to));

      withStore(h, to, (store) => assert.deepEqual(store.hosts.list(), [full, record('studio', { freeGb: 2 })]));
      if (to === 'git') assert.equal(git(h, path.join(h, '.claude/ledger-data'), 'status', '--porcelain'), '', 'the copied record is not committed');
    });
  }
}

test('migrate stops, keeps the setting, and names the host, when a host record reads back different from the target', { skip: noSqlite }, (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => store.hosts.write(full));
  const open = (paths: LedgerPaths, storage: Storage): LedgerStore => {
    const store = openStore(paths, storage, { backgroundSync: false });
    if (storage === 'file') return store;
    const shifted = (host: string): HostRecord | undefined => {
      const kept = store.hosts.read(host);
      return kept && { ...kept, freeGb: (kept.freeGb ?? 0) + 1 };
    };
    return { ...store, hosts: { ...store.hosts, read: shifted } };
  };
  assert.throws(
    () => migrateStorage(ledgerPaths(h), 'sqlite', { removeSource: false, dryRun: false }, () => {}, open),
    (error) => error instanceof Failure && /read back different/.test(error.message) && /host mini-m4/.test(error.message),
  );
  assert.equal(JSON.parse(readFileSync(settingsFile(h), 'utf8')).storage, 'file', 'the setting changed');
});

for (const from of STORAGES) {
  for (const to of STORAGES.filter((storage) => storage !== from)) {
    test(`store migrate from ${from} to ${to} --remove-source removes the host records it copied from the source, and keeps the one the target had`, { skip: (from === 'sqlite' || to === 'sqlite') && noSqlite }, async (t) => {
      const h = storageHome(t, from);
      withStore(h, from, (store) => {
        store.hosts.write(full);
        store.hosts.write(record('studio', { freeGb: 1 }));
      });
      if (to === 'git') makeClone(h);
      withStore(h, to, (store) => store.hosts.write(record('studio', { freeGb: 2 })));

      ok(await runInProcessWith(h, h, { env: { LEDGER_TEST_NO_BACKGROUND_SYNC: '1' } }, 'store', 'migrate', '--to', to, '--remove-source'));

      withStore(h, from, (store) => assert.deepEqual(store.hosts.list(), [record('studio', { freeGb: 1 })]));
      withStore(h, to, (store) => assert.deepEqual(store.hosts.list(), [full, record('studio', { freeGb: 2 })]));
      if (from === 'git') assert.equal(git(h, path.join(h, '.claude/ledger-data'), 'status', '--porcelain'), '', 'the removal is not committed');
    });
  }
}

test('migrate into git storage stops at a host record in which the push scan would find a secret, and commits none of the copy', async (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => store.labels.register(['ios'], T0));
  mkdirSync(hostsFolder(h, 'file'), { recursive: true });
  writeFileSync(path.join(hostsFolder(h, 'file'), 'mini-m4.json'), hostRecordJson(tabbedKey));
  makeClone(h);

  const ran = await runInProcessWith(h, h, { env: { LEDGER_TEST_NO_BACKGROUND_SYNC: '1' } }, 'store', 'migrate', '--to', 'git');

  assert.equal(ran.status, 1, ran.stderr);
  assert.match(ran.stderr, /migrate stopped: .*secret/);
  assert.equal(ran.stderr.includes(API_KEY), false, 'the message holds the key');
  assert.equal(JSON.parse(readFileSync(settingsFile(h), 'utf8')).storage, 'file', 'the setting changed');
  const clone = path.join(h, '.claude/ledger-data');
  assert.equal(existsSync(path.join(clone, 'hosts/mini-m4.json')), false, 'the record is in the clone');
  assert.equal(git(h, clone, 'log', '--all', '-p', '--format=%B').includes(API_KEY), false, 'a commit holds the key');
  assert.doesNotMatch(git(h, clone, 'log', '--all', '--format=', '--name-only'), /^(hosts|labels)\//m, 'a copy is committed');
});

test('migrate --dry-run stops at a host record in which the push scan would find a secret, as the real run does, and writes nothing', async (t) => {
  const h = storageHome(t, 'file');
  mkdirSync(hostsFolder(h, 'file'), { recursive: true });
  writeFileSync(path.join(hostsFolder(h, 'file'), 'mini-m4.json'), hostRecordJson(tabbedKey));
  makeClone(h);
  const clone = path.join(h, '.claude/ledger-data');

  const ran = await runInProcessWith(h, h, { env: { LEDGER_TEST_NO_BACKGROUND_SYNC: '1' } }, 'store', 'migrate', '--to', 'git', '--dry-run');

  assert.equal(ran.status, 1, ran.stderr);
  assert.match(ran.stderr, /migrate stopped: .*secret/);
  assert.equal(ran.stderr.includes(API_KEY), false, 'the message holds the key');
  assert.equal(JSON.parse(readFileSync(settingsFile(h), 'utf8')).storage, 'file', 'the setting changed');
  assert.equal(existsSync(path.join(clone, 'hosts')), false, 'the dry run wrote to the clone');
  assert.equal(git(h, clone, 'log', '--all', '--oneline'), '', 'the dry run committed');
});

test('migrate --dry-run names the host records it would copy and, with --remove-source, remove, leaving out the one the target has', async (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => {
    store.hosts.write(full);
    store.hosts.write(record('studio', { freeGb: 1 }));
    store.hosts.write(record('laptop'));
  });
  makeClone(h);
  withStore(h, 'git', (store) => store.hosts.write(record('studio', { freeGb: 2 })));

  const dry = ok(await runInProcessWith(h, h, { env: { LEDGER_TEST_NO_BACKGROUND_SYNC: '1' } }, 'store', 'migrate', '--to', 'git', '--dry-run', '--remove-source'));

  assert.match(dry, /would copy 2 host records/);
  assert.match(dry, /Would copy [^\n]*2 host records and 0 meter logs; would remove [^\n]*2 host records and 0 meter logs\./);
  withStore(h, 'file', (store) => assert.equal(store.hosts.list().length, 3, 'the dry run removed a record'));
  withStore(h, 'git', (store) => assert.deepEqual(store.hosts.list(), [record('studio', { freeGb: 2 })], 'the dry run copied a record'));
});

// --- Review round 3 ---

for (const storage of ['file', 'git'] as const) {
  test(`${storage} store: a host record folder that is a symbolic link is refused for list, read and write`, (t) => {
    const h = storageHome(t, storage);
    const elsewhere = path.join(h, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(path.join(elsewhere, 'studio.json'), hostRecordJson(record('studio')));
    mkdirSync(path.dirname(hostsFolder(h, storage)), { recursive: true });
    symlinkSync(elsewhere, hostsFolder(h, storage));
    withStore(h, storage, (store) => {
      assert.throws(() => store.hosts.list(), /symbolic link/);
      assert.throws(() => store.hosts.read('studio'), /symbolic link/);
      assert.throws(() => store.hosts.write(record('mini-m4')), /symbolic link/);
    });
    assert.deepEqual(readdirSync(elsewhere), ['studio.json']);
  });
}

test('the session start reads the active records once: the record of this machine reuses the tasks it loaded', async (t) => {
  const m = thisMachine(t);
  m.addTask(m.app, { slug: 'zeta' });
  m.addTask(m.lib, { slug: 'idle' });
  const lists = async (env: NodeJS.ProcessEnv): Promise<number> => {
    const store = fileStore(ledgerPaths(m.h));
    let count = 0;
    const counting: LedgerStore = { ...store, active: { ...store.active, list: (repo) => (count++, store.active.list(repo)) } };
    ok(await sessionStart(m.h, m.app, fakeClock(T0), { LEDGER_TEST_FREE_BYTES: '1', ...env }, counting));
    return count;
  };
  const without = await lists({ LEDGER_TEST_NO_HOST_RECORD: '1' });
  assert.equal(await lists({}), without);
  assert.deepEqual(storedRecord(m.h)?.repos, { [repoKeyOf(m.app)]: m.app, [repoKeyOf(m.lib)]: m.lib });
});

test('migrate that stops after copying host records removes them again, so a retry copies them', { skip: noSqlite }, (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => store.hosts.write(full));
  const shifted = (paths: LedgerPaths, storage: Storage): LedgerStore => {
    const store = openStore(paths, storage, { backgroundSync: false });
    if (storage === 'file') return store;
    return { ...store, hosts: { ...store.hosts, read: (host) => store.hosts.read(host) && { ...full, freeGb: 1 } } };
  };
  assert.throws(() => migrateStorage(ledgerPaths(h), 'sqlite', { removeSource: false, dryRun: false }, () => {}, shifted), /Every copy it made in the .* was removed again/);
  withStore(h, 'sqlite', (store) => assert.deepEqual(store.hosts.list(), []));

  migrateStorage(ledgerPaths(h), 'sqlite', { removeSource: false, dryRun: false }, () => {});
  withStore(h, 'sqlite', (store) => assert.deepEqual(store.hosts.list(), [full]));
});

test('a record that looks like it holds a secret is not written: the earlier record stays, and a redacted failure is logged', async (t) => {
  const m = thisMachine(t);
  const clock = fakeClock(T0);
  ok(await sessionStart(m.h, m.app, clock, { LEDGER_TEST_FREE_BYTES: '1' }));
  const before = storedRecord(m.h);
  writeFileSync(path.join(m.t3, 'userdata/environment-id'), `${GITHUB_TOKEN}\n`);
  clock.advance(60_000);

  ok(await sessionStart(m.h, m.app, clock, { LEDGER_TEST_FREE_BYTES: '1', T3CODE_HOME: m.t3 }));

  assert.deepEqual(storedRecord(m.h), before);
  const log = readFileSync(path.join(m.h, '.claude/ledger-hook-failures.log'), 'utf8');
  assert.match(log, /session-start\t.*secret/);
  assert.equal(log.includes(GITHUB_TOKEN), false, 'the log holds the secret');
});

test('the session start writes no record whose repo path holds a key after a tab, which the push scan reads as a line break', async (t) => {
  const h = home(t);
  setSettings(h, { host: 'mini-m4' });
  const { addRepo } = repoFixtures(t, h);
  const app = addRepo(path.join(h, 'repos/app'));
  const tabbed = addRepo(path.join(h, 'repos', `app\t${API_KEY}`));
  const clock = fakeClock(T0);
  ok(await sessionStart(h, app, clock, { LEDGER_TEST_FREE_BYTES: '1' }));
  const before = storedRecord(h);
  assert.deepEqual(Object.values(before?.repos ?? {}), [app]);
  clock.advance(60_000);

  ok(await sessionStart(h, tabbed, clock, { LEDGER_TEST_FREE_BYTES: '1' }));

  assert.deepEqual(storedRecord(h), before);
  const log = readFileSync(path.join(h, '.claude/ledger-hook-failures.log'), 'utf8');
  assert.match(log, /session-start\t.*secret/);
  assert.equal(log.includes(API_KEY), false, 'the log holds the key');
});

test('ledger hosts opens the store read-only: with no SQLite database it lists nothing and makes none', { skip: noSqlite }, async (t) => {
  const h = storageHome(t, 'sqlite');
  assert.equal(ok(await runInProcessWith(h, h, {}, 'hosts')), 'No machine has written a record yet. Each machine writes its own when a session starts.\n');
  assert.equal(existsSync(sqliteFile(h)), false, 'listing made a database');
});

test('ledger hosts in git storage starts no sync', async (t) => {
  const h = storageHome(t, 'git');
  withStore(h, 'git', (store) => store.hosts.write(full));
  const started: number[] = [];
  onBackgroundSyncForTests((pid) => started.push(pid));
  t.after(() => {
    for (const pid of started) spawnSync('kill', [String(pid)]);
  });
  // Sync on, as in use: with commandEnv's default of off, this check would pass trivially.
  assert.match(ok(await runInProcessWith(h, h, { env: { LEDGER_TEST_NO_BACKGROUND_SYNC: '' } }, 'hosts')), /^mini-m4 /);
  assert.deepEqual(started, [], 'listing started a sync');
});

test('a host record keeps an absolute repos folder after its repos, ignores any other, and reads fine without one', () => {
  const withFolder = { ...full, reposFolder: '/Users/me/src' };
  assert.deepEqual(parseHostRecord(hostRecordJson(withFolder)), withFolder);
  assert.deepEqual(Object.keys(parseHostRecord(hostRecordJson(withFolder)) ?? {}).slice(-3), ['repos', 'reposFolder', 'writtenAt']);
  assert.deepEqual(parseHostRecord(hostRecordJson(full)), full);
  for (const reposFolder of ['src', '~/src', '', 7, null]) {
    assert.deepEqual(parseHostRecord(JSON.stringify({ ...full, reposFolder })), full, JSON.stringify(reposFolder));
  }
});

test('a host record whose repos folder would not read back is refused', (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => assert.throws(() => store.hosts.write({ ...full, reposFolder: 'src' }), Failure));
});

test('the session start records the repos folder of this machine, and writes the record again when it changes', async (t) => {
  const m = thisMachine(t);
  const clock = fakeClock(T0);
  const start = async (): Promise<HostRecord | undefined> => {
    ok(await sessionStart(m.h, m.h, clock, { LEDGER_TEST_FREE_BYTES: '0' }));
    clock.advance(60_000);
    return storedRecord(m.h);
  };
  assert.deepEqual([(await start())?.reposFolder, storedRecord(m.h)?.writtenAt], [path.join(m.h, 'repos'), T0]);
  setSettings(m.h, { reposFolder: '~/src' });
  assert.deepEqual([(await start())?.reposFolder, storedRecord(m.h)?.writtenAt], [path.join(m.h, 'src'), at(60_000)]);
});

test('a host record whose repo key is empty or whose main checkout is no absolute path is no record', () => {
  assert.notEqual(parseHostRecord(hostRecordJson(full)), undefined);
  for (const repos of <Record<string, string>[]>[{ '': '/Users/me/repos/app' }, { 'github.com/me/app': 'repos/app' }, { 'github.com/me/app': '~/repos/app' }, { 'github.com/me/app': '' }]) {
    assert.equal(parseHostRecord(hostRecordJson({ ...full, repos })), undefined, JSON.stringify(repos));
  }
});

const syncStatus = (h: string): string | undefined => {
  const file = path.join(h, '.claude/ledger-data.status.json');
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
};

test('closing git storage records no sync problem when its commit runs out of time or waits too long for the clone lock', (t) => {
  const h = storageHome(t, 'git');
  const timedOut = gitStore(ledgerPaths(h), { backgroundSync: false });
  timedOut.hosts.write(full);
  limitCloneGitCalls(Date.now() - 1);
  try {
    timedOut.close?.();
  } finally {
    limitCloneGitCalls(Infinity);
  }
  assert.equal(syncStatus(h), undefined, 'a commit out of time was recorded');

  const waiting = gitStore(ledgerPaths(h), { backgroundSync: false });
  waiting.hosts.write(record('studio'));
  const lock = path.join(h, '.claude/ledger-data.lock');
  writeFileSync(lock, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }));
  limitLockWaits(Date.now());
  try {
    waiting.close?.();
  } finally {
    limitLockWaits(Infinity);
    rmSync(lock, { force: true });
  }
  assert.equal(syncStatus(h), undefined, 'a lock wait was recorded');
});

test('closing git storage still records a commit that fails for another reason', (t) => {
  const h = storageHome(t, 'git');
  const clone = path.join(h, '.claude/ledger-data');
  writeFileSync(path.join(clone, 'notes.txt'), 'not a ledger\n');
  git(h, clone, 'add', '-f', 'notes.txt');
  const store = gitStore(ledgerPaths(h), { backgroundSync: false });
  store.hosts.write(full);
  store.close?.();
  assert.match(syncStatus(h) ?? '', /allowlist/);
});

test('a host record keeps a nonnegative disk warning level and ignores an invalid level', () => {
  const base = record('studio');
  for (const diskWarnGb of [0, 99.5]) {
    const valid = { ...base, diskWarnGb };
    assert.deepEqual(parseHostRecord(hostRecordJson(valid)), valid);
  }
  for (const diskWarnGb of [-1, '99.5', null]) {
    assert.deepEqual(parseHostRecord(JSON.stringify({ ...base, diskWarnGb })), base);
  }
});

test('session start rounds the local disk warning level and rewrites a changed level', async (t) => {
  const m = thisMachine(t);
  const clock = fakeClock(T0);
  const start = async (level: string) => {
    ok(await sessionStart(m.h, m.app, clock, { LEDGER_TEST_TOTAL_BYTES: '995400000000', LEDGER_TEST_FREE_BYTES: '200000000000', LEDGER_DISK_WARN_GB: level }));
    return storedRecord(m.h);
  };
  assert.equal((await start(''))?.diskWarnGb, 99.5);
  clock.advance(1000);
  const changed = await start('10.67');
  assert.equal(changed?.diskWarnGb, 10.7);
  assert.equal(changed?.writtenAt, at(1000));
});

test('session start rewrites the record when free space crosses the disk warning level, though it moved less than 5 GB', async (t) => {
  const m = thisMachine(t);
  const clock = fakeClock(T0);
  const start = async (freeGb: number) => {
    clock.advance(1000);
    ok(await sessionStart(m.h, m.app, clock, { LEDGER_TEST_TOTAL_BYTES: '1000000000000', LEDGER_TEST_FREE_BYTES: String(freeGb * 1e9), LEDGER_DISK_WARN_GB: '100' }));
    const record = storedRecord(m.h);
    return [record?.freeGb, record?.writtenAt];
  };
  assert.deepEqual(await start(102), [102, at(1000)]);
  assert.deepEqual(await start(99), [99, at(2000)], 'written when it drops below the level');
  assert.deepEqual(await start(102), [102, at(3000)], 'written when it rises above the level');
  assert.deepEqual(await start(101), [102, at(3000)], 'not written for a move that stays above the level');
  assert.deepEqual(await start(100), [100, at(5000)], 'written at the level, which the picker counts as low disk');
});

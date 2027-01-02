import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { FORMAT, GITIGNORE, isAllowed } from '../tools/ledger/clone.js';
import { Failure } from '../tools/ledger/failure.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { limitLockWaitForTests, LockWait } from '../tools/ledger/lock.js';
import { migrateStorage } from '../tools/ledger/migrate.js';
import { ledgerPaths, type LedgerPaths } from '../tools/ledger/paths.js';
import { switchRootOn } from '../tools/ledger/root.js';
import { prePushHook } from '../tools/ledger/secret-scan.js';
import type { Storage } from '../tools/ledger/settings.js';
import { sqliteStore } from '../tools/ledger/sqlite-store.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { fakeClock, git, home, ledgerText, noSqlite, ok, runInProcessWith, type Ran } from './ledger-core-fixtures.js';
import { matrixStore, runStore, type MatrixStorage } from './memory-fixtures.js';
import { memoryStore } from './memory-store.js';
import { answerGh, gitRan, ledgerOkHere, machine, needsOperator, remote, remoteFiles, remoteText, runHere, setUpHere, token, type Machine } from './ledger-git-fixtures.js';

const STORAGES = ['file', 'sqlite', 'git'] as const;
const T0 = '2026-12-03T10:00:00.000Z';
const T1 = '2026-12-03T11:00:00.000Z';
const API_KEY = token(['s', 'k-'].join(''), 'A1b2C3d4E5', 40);
const ROOT_NEEDED = 'Changing fleet settings needs root mode. Ask the operator to run `ledger root on` in a terminal, then run this again.';

const settingsFile = (h: string): string => path.join(h, '.claude/ledger-settings.json');
const fleetFile = (h: string, storage: Storage): string =>
  storage === 'git' ? path.join(h, '.claude/ledger-data/fleet/settings.json') : path.join(h, '.claude/ledger-fleet-settings.json');

function makeClone(h: string): void {
  const clone = path.join(h, '.claude/ledger-data');
  git(h, h, 'init', '--quiet', clone);
  writeFileSync(path.join(clone, '.ledger-data'), `${JSON.stringify({ format: FORMAT })}\n`);
}

/** A HOME whose ledgers are kept in `storage`, with `local` as its own settings beside it. */
function storageHome(t: TestContext, storage: MatrixStorage, local: Record<string, unknown> = {}): string {
  const h = home(t);
  writeFileSync(settingsFile(h), JSON.stringify({ ...(storage === 'memory' ? {} : { storage }), host: 'desk', ...local }));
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

const fleet = (h: string, storage: MatrixStorage) => withStore(h, storage, (store) => store.fleet.read());

// --- the store ---

// The memory store takes the place of git storage, whose fleet settings are the file store's in the clone, but in the
// test that git storage removes them, as no other test does.
for (const storage of ['file', 'sqlite', 'memory', 'git'] as const) {
  const skip = storage === 'sqlite' && noSqlite;

  test(`${storage} store: the fleet settings read back as written, a write replaces them, and remove removes them`, { skip }, (t) => {
    const h = storageHome(t, storage);
    assert.equal(fleet(h, storage), undefined);
    withStore(h, storage, (store) => store.fleet.write({ auto: true }, new Date(T0)));
    assert.deepEqual(fleet(h, storage), { writtenAt: T0, dispatch: { auto: true } });
    const away = { mini: { away: [{ days: ['mon'], from: '07:00', to: '17:00' }] } };
    withStore(h, storage, (store) => store.fleet.write({ hosts: away }, new Date(T1)));
    assert.deepEqual(fleet(h, storage), { writtenAt: T1, dispatch: { hosts: away } });
    withStore(h, storage, (store) => store.fleet.remove());
    assert.equal(fleet(h, storage), undefined);
  });

  if (storage !== 'git') test(`${storage} store: fleet settings in which the push scan would find a secret, or that are no JSON object, are refused, and the settings there stay`, { skip }, (t) => {
    const h = storageHome(t, storage);
    withStore(h, storage, (store) => {
      store.fleet.write({ auto: true }, new Date(T0));
      assert.throws(
        () => store.fleet.write({ model: API_KEY }, new Date(T1)),
        (error) => error instanceof Failure && /secret/.test(error.message) && !error.message.includes(API_KEY),
      );
      for (const bad of [null, [], 'auto', 4]) assert.throws(() => store.fleet.write(bad, new Date(T1)), Failure, JSON.stringify(bad));
    });
    assert.deepEqual(fleet(h, storage), { writtenAt: T0, dispatch: { auto: true } });
  });

  if (storage !== 'git') test(`${storage} store: a write or update of fleet settings that break the dispatch rules as read back is refused, and the settings there stay`, { skip }, (t) => {
    const h = storageHome(t, storage);
    withStore(h, storage, (store) => {
      store.fleet.write({ auto: true }, new Date(T0));
      for (const [bad, rule] of [
        [{ auto: 'yes' }, /"dispatch\.auto" in the fleet settings must be true or false/],
        [{ hosts: { mini: { capacity: 0 } } }, /"dispatch\.hosts\.mini\.capacity" in the fleet settings/],
        // JSON writes a Date as a string.
        [new Date(T1), /"dispatch" in the fleet settings must be a JSON object/],
      ] as const) {
        const refused = (error: unknown): boolean => error instanceof Failure && rule.test(error.message);
        assert.throws(() => store.fleet.write(bad, new Date(T1)), refused, `write ${JSON.stringify(bad)}`);
        assert.throws(() => store.fleet.update(() => bad, new Date(T1)), refused, `update ${JSON.stringify(bad)}`);
      }
    });
    assert.deepEqual(fleet(h, storage), { writtenAt: T0, dispatch: { auto: true } });
  });
}

test('file store: a fleet settings file that is no fleet settings fails to read, and names its file', (t) => {
  const h = storageHome(t, 'file');
  writeFileSync(fleetFile(h, 'file'), '{"writtenAt": "yesterday", "dispatch": {}}');
  assert.throws(() => fleet(h, 'file'), (error) => error instanceof Failure && error.message.includes(fleetFile(h, 'file')));
});

test('git store: the fleet settings are never written through a fleet folder that is a symbolic link', (t) => {
  const h = storageHome(t, 'git');
  const elsewhere = path.join(h, 'elsewhere');
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, path.join(h, '.claude/ledger-data/fleet'));
  withStore(h, 'git', (store) => assert.throws(() => store.fleet.write({ auto: true }, new Date(T0)), /symbolic link/));
  assert.deepEqual(readdirSync(elsewhere), []);
});

test('git store: the fleet settings are never read through a fleet folder that is a symbolic link', (t) => {
  const h = storageHome(t, 'git');
  const elsewhere = path.join(h, 'elsewhere');
  mkdirSync(elsewhere);
  writeFileSync(path.join(elsewhere, 'settings.json'), `${JSON.stringify({ writtenAt: T0, dispatch: { auto: true } })}\n`);
  symlinkSync(elsewhere, path.join(h, '.claude/ledger-data/fleet'));
  assert.throws(() => fleet(h, 'git'), (error) => error instanceof Failure && /symbolic link/.test(error.message));
});

test('git store: a commit fails while a flag of the index keeps the fleet settings it wrote out of HEAD, and commits them once the flag is gone', (t) => {
  const h = storageHome(t, 'git');
  const clone = path.join(h, '.claude/ledger-data');
  withStore(h, 'git', (store) => store.fleet.write({ auto: true }, new Date(T0)));
  git(h, clone, 'update-index', '--assume-unchanged', 'fleet/settings.json');
  withStore(h, 'git', (store) => {
    store.fleet.write({ auto: false }, new Date(T1));
    assert.throws(() => store.commit?.(), /fleet\/settings\.json in .* is not committed as it was written/);
    git(h, clone, 'update-index', '--no-assume-unchanged', 'fleet/settings.json');
  });
  assert.deepEqual(JSON.parse(git(h, clone, 'show', 'HEAD:fleet/settings.json')), { writtenAt: T1, dispatch: { auto: false } });
  assert.equal(git(h, clone, 'status', '--porcelain'), '');
});

test('file store: the fleet settings are never read through a settings file that is a symbolic link, so no update starts from them', (t) => {
  const h = storageHome(t, 'file');
  const elsewhere = path.join(h, 'elsewhere.json');
  writeFileSync(elsewhere, `${JSON.stringify({ writtenAt: T0, dispatch: { auto: true } })}\n`);
  symlinkSync(elsewhere, fleetFile(h, 'file'));
  const refused = (error: unknown): boolean => error instanceof Failure && /no plain file/.test(error.message) && error.message.includes(fleetFile(h, 'file'));
  assert.throws(() => fleet(h, 'file'), refused);
  withStore(h, 'file', (store) => assert.throws(() => store.fleet.update(() => ({ auto: false }), new Date(T1)), refused));
  assert.ok(lstatSync(fleetFile(h, 'file')).isSymbolicLink(), 'the update replaced the link');
});

test('file store: each write of the fleet settings waits for the lock of their file, so none comes between the read and the write of an update', (t) => {
  const lockWaitMs = limitLockWaitForTests(100);
  t.after(() => limitLockWaitForTests(lockWaitMs));
  const h = storageHome(t, 'file');
  const kept = { writtenAt: T0, dispatch: { auto: true } };
  withStore(h, 'file', (store) => {
    store.fleet.write(kept.dispatch, new Date(T0));
    // A folder there is a lock that no command can take.
    mkdirSync(`${fleetFile(h, 'file')}.lock`);
    let read = false;
    const writes = {
      update: () =>
        store.fleet.update(() => {
          read = true;
          return { auto: false };
        }, new Date(T1)),
      write: () => store.fleet.write({ auto: false }, new Date(T1)),
      remove: () => store.fleet.remove(kept),
    };
    for (const [name, write] of Object.entries(writes)) assert.throws(write, LockWait, name);
    assert.equal(read, false, 'update read the settings before it held the lock');
  });
  assert.deepEqual(fleet(h, 'file'), kept);
});

test('git storage allowlists fleet/settings.json alone, in the .gitignore, the commit check and the pre-push hook', () => {
  assert.match(GITIGNORE, /^!\/fleet\/$/m);
  assert.match(GITIGNORE, /^!\/fleet\/settings\.json$/m);
  assert.equal(isAllowed('fleet/settings.json'), true);
  const refused = ['fleet/other.json', 'fleet/settings.md', 'fleet/a/settings.json', 'fleet.json', 'fleet/settings.json.bak', 'fleet/.settings.json'];
  for (const file of refused) assert.equal(isAllowed(file), false, file);

  const script = prePushHook();
  const start = script.indexOf('ledger_path=');
  const end = script.indexOf('\n}\n', script.indexOf('is_ledger() {')) + 3;
  const isLedger = (file: string): boolean => spawnSync('bash', ['-c', `${script.slice(start, end)}\nis_ledger "$1"`, 'is_ledger', file]).status === 0;
  assert.equal(isLedger('fleet/settings.json'), true);
  for (const file of refused) assert.equal(isLedger(file), false, file);
});

for (const storage of ['file', 'git'] as const) {
  test(`the pre-tool-use hook denies a hand write to the fleet settings of ${storage} storage`, async (t) => {
    const h = home(t);
    const input = JSON.stringify({ hook_event_name: 'PreToolUse', cwd: h, session_id: 's', tool_name: 'Write', tool_input: { file_path: fleetFile(h, storage), content: '{}' } });
    const ran = ok(await runInProcessWith(h, h, { input }, 'hook', 'pre-tool-use'));
    assert.equal((JSON.parse(ran) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision, 'deny');
  });
}

// --- ledger fleet ---

/** ledger fleet on `store`, or without one on the store the settings of `h` name. */
const fleetOn = (h: string, store: LedgerStore | undefined, ...args: string[]): Promise<Ran> =>
  runInProcessWith(h, h, { clock: fakeClock(T0), store, env: { LEDGER_TEST_NO_BACKGROUND_SYNC: '1' } }, 'fleet', ...args);
const fleetCommand = (h: string, ...args: string[]): Promise<Ran> => fleetOn(h, undefined, ...args);
const rootOn = (h: string): void => void switchRootOn(h, new Date(T0), 30);
const json = <T>(ran: Ran): T => JSON.parse(ok(ran)) as T;
type Shown = { ok: true; source: 'store' | 'local file' | 'defaults'; dispatch: Record<string, unknown> };

// The memory store takes the place of git storage, but in the test that checks what git storage commits.
for (const storage of ['file', 'sqlite', 'memory', 'git'] as const) {
  const skip = storage === 'sqlite' && noSqlite;

  if (storage !== 'git') test(`ledger fleet set and unset with ${storage} storage refuse without root mode, exit 6, and write nothing`, { skip }, async (t) => {
    const h = storageHome(t, storage, { dispatch: { auto: true } });
    const before = readFileSync(settingsFile(h), 'utf8');
    for (const args of [['set', 'auto', 'false'], ['unset', 'auto']]) {
      const ran = await fleetOn(h, runStore(h, storage), ...args);
      assert.equal(ran.status, 6, ran.stderr);
      assert.equal(ran.stderr.trim(), ROOT_NEEDED);
      const answer = JSON.parse((await fleetOn(h, runStore(h, storage), ...args, '--json')).stdout) as { ok: boolean; error: string; needsOperator: boolean };
      assert.deepEqual([answer.ok, answer.error, answer.needsOperator], [false, ROOT_NEEDED, true]);
    }
    assert.equal(fleet(h, storage), undefined);
    assert.equal(readFileSync(settingsFile(h), 'utf8'), before);
  });

  if (storage !== 'memory') test(`ledger fleet set with ${storage} storage in root mode writes the store, starting from the local dispatch key, and show names the store`, { skip }, async (t) => {
    const h = storageHome(t, storage, { dispatch: { auto: true, model: 'local-model' } });
    rootOn(h);
    const away = [{ days: ['mon'], from: '07:00', to: '17:00' }];
    ok(await fleetCommand(h, 'set', 'hosts.mini.away', JSON.stringify(away)));
    ok(await fleetCommand(h, 'set', 'model', '"claude-opus-5-5"'));

    assert.deepEqual(fleet(h, storage), { writtenAt: T0, dispatch: { auto: true, model: 'claude-opus-5-5', hosts: { mini: { away } } } });
    const shown = json<Shown>(await fleetCommand(h, 'show', '--json'));
    assert.equal(shown.source, 'store');
    assert.equal(shown.dispatch.model, 'claude-opus-5-5');
    assert.deepEqual(shown.dispatch.hosts, { mini: { away } });
    assert.equal(shown.dispatch.heavyMinMemoryGb, 32, 'show gives the effective settings, defaults included');
    assert.match(ok(await fleetCommand(h, 'show')), /ledger store/);
    if (storage === 'git') assert.equal(git(h, path.join(h, '.claude/ledger-data'), 'status', '--porcelain'), '', 'fleet set left the fleet settings uncommitted');
  });
}

test('ledger fleet set refuses a value that is no JSON, one that breaks the dispatch rules, and an unknown key, and writes nothing', async (t) => {
  const h = storageHome(t, 'file');
  rootOn(h);
  ok(await fleetCommand(h, 'set', 'auto', 'true'));
  for (const [args, message] of [
    [['set', 'model', 'claude-opus-5-5'], /JSON/],
    [['set', 'auto', '"yes"'], /dispatch\.auto.*true or false/],
    [['set', 'hosts.mini.capacity', '0'], /dispatch\.hosts\.mini\.capacity.*whole number/],
    [['set', 'hosts.mini.away', '[{"days":["mon"],"from":"17:00","to":"07:00"}]'], /dispatch\.hosts\.mini\.away\[0\]\.to/],
    [['set', 'aut', 'true'], /aut/],
    [['set', 'hosts.mini.speed', '2'], /speed/],
  ] as const) {
    const ran = await fleetCommand(h, ...args);
    assert.equal(ran.status, 1, `${args.join(' ')}: ${ran.stderr}`);
    assert.match(ran.stderr, message, args.join(' '));
  }
  assert.deepEqual(fleet(h, 'file'), { writtenAt: T0, dispatch: { auto: true } });
});

test('ledger fleet unset removes a key, refuses one that is not set, and refuses a result that breaks the dispatch rules', async (t) => {
  const h = storageHome(t, 'file');
  rootOn(h);
  ok(await fleetCommand(h, 'set', 'hosts.mini', '{"runtimeMode":"auto","capacity":2}'));
  ok(await fleetCommand(h, 'set', 'auto', 'true'));

  ok(await fleetCommand(h, 'unset', 'hosts.mini.capacity'));
  assert.deepEqual(fleet(h, 'file')?.dispatch, { hosts: { mini: { runtimeMode: 'auto' } }, auto: true });

  const missing = await fleetCommand(h, 'unset', 'model');
  assert.equal(missing.status, 1, missing.stderr);
  const empty = await fleetCommand(h, 'unset', 'hosts.mini.runtimeMode');
  assert.equal(empty.status, 1, empty.stderr);
  assert.match(empty.stderr, /dispatch\.hosts\.mini/);
  assert.deepEqual(fleet(h, 'file')?.dispatch, { hosts: { mini: { runtimeMode: 'auto' } }, auto: true });

  ok(await fleetCommand(h, 'unset', 'auto'));
  assert.deepEqual(fleet(h, 'file')?.dispatch, { hosts: { mini: { runtimeMode: 'auto' } } });
});

test('ledger fleet set and unset take a key with the dispatch. its messages print', async (t) => {
  const h = storageHome(t, 'file');
  rootOn(h);
  assert.match(ok(await fleetCommand(h, 'set', 'dispatch.auto', 'true')), /^Set dispatch\.auto /);
  ok(await fleetCommand(h, 'set', 'dispatch.hosts.mini.capacity', '2'));
  assert.deepEqual(fleet(h, 'file')?.dispatch, { auto: true, hosts: { mini: { capacity: 2 } } });
  assert.match(ok(await fleetCommand(h, 'unset', 'dispatch.auto')), /^Removed dispatch\.auto /);
  assert.deepEqual(fleet(h, 'file')?.dispatch, { hosts: { mini: { capacity: 2 } } });
});

test('ledger fleet set writes the dispatch settings as the dispatch rules read them, without fields they ignore', async (t) => {
  const h = storageHome(t, 'file', { dispatch: { auto: true, stray: 1, hosts: { mini: { capacity: 2, stray: 'x' } } } });
  rootOn(h);
  const away = [{ days: ['mon'], from: '07:00', to: '17:00' }];
  ok(await fleetCommand(h, 'set', 'hosts.desk', JSON.stringify({ away: [{ ...away[0], stray: true }], stray: 'y' })));
  const kept = { auto: true, hosts: { mini: { capacity: 2 }, desk: { away } } };
  assert.deepEqual(fleet(h, 'file')?.dispatch, kept);
  assert.deepEqual(json<{ dispatch: unknown }>(await fleetCommand(h, 'set', 'heavyRepos', '["github.com/Me/App"]', '--json')).dispatch, { ...kept, heavyRepos: ['github.com/me/app'] });
});

test('ledger fleet set keeps dispatch.accounts as written, without its defaults, across later sets', async (t) => {
  const h = storageHome(t, 'file');
  rootOn(h);
  const accounts = { pool: ['claude-work', 'claude-home'], block5h: 90 };
  ok(await fleetCommand(h, 'set', 'accounts', JSON.stringify(accounts)));
  ok(await fleetCommand(h, 'set', 'auto', 'true'));
  assert.deepEqual(fleet(h, 'file')?.dispatch, { accounts, auto: true });
  const refused = await fleetCommand(h, 'set', 'accounts', '{"block5h":101}');
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /dispatch\.accounts\.block5h/);
  assert.deepEqual(fleet(h, 'file')?.dispatch, { accounts, auto: true });
});

test('ledger fleet show reads the store the run was given', async (t) => {
  const h = storageHome(t, 'file');
  const store = memoryStore({ home: h });
  store.fleet.write({ model: 'from-the-given-store' }, new Date(T0));
  const shown = json<Shown>(await runInProcessWith(h, h, { store }, 'fleet', 'show', '--json'));
  assert.equal(shown.source, 'store');
  assert.equal(shown.dispatch.model, 'from-the-given-store');
});

test('ledger fleet set with git storage reads the settings it changes under the clone lock, so a write it waited for stays', async (t) => {
  const h = storageHome(t, 'git');
  rootOn(h);
  ok(await fleetCommand(h, 'set', 'auto', 'true'));
  const meanwhile = `${JSON.stringify({ writtenAt: T0, dispatch: { auto: true, model: 'written-meanwhile' } }, null, 2)}\n`;
  const holder = String.raw`
    const { rmSync, writeFileSync } = require('node:fs');
    const [lock, file, text] = process.argv.slice(1);
    writeFileSync(lock, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }), { flag: 'wx' });
    console.log('locked');
    setTimeout(() => { writeFileSync(file, text); rmSync(lock); }, 500);
  `;
  const other = spawn(process.execPath, ['-e', holder, `${path.join(h, '.claude/ledger-data')}.lock`, fleetFile(h, 'git'), meanwhile]);
  const exited = once(other, 'exit');
  await once(other.stdout, 'data');
  ok(await fleetCommand(h, 'set', 'heavyMinMemoryGb', '16'));
  await exited;
  assert.deepEqual(fleet(h, 'git')?.dispatch, { auto: true, model: 'written-meanwhile', heavyMinMemoryGb: 16 });
});

test('ledger fleet show names the local settings file without a store copy, and the defaults without either; it needs no root mode', async (t) => {
  const h = storageHome(t, 'file');
  const shownDefaults = json<Shown>(await fleetCommand(h, 'show', '--json'));
  assert.equal(shownDefaults.source, 'defaults');
  assert.deepEqual(shownDefaults.dispatch, { auto: false, model: 'claude-opus-5-5', provider: 'claudeAgent', hosts: {}, heavyRepos: [], heavyLabels: [], heavyMinMemoryGb: 32 });
  assert.match(ok(await fleetCommand(h, 'show')), /default/i);

  writeFileSync(settingsFile(h), JSON.stringify({ host: 'desk', dispatch: { auto: true } }));
  const shownLocal = json<Shown>(await fleetCommand(h, 'show', '--json'));
  assert.equal(shownLocal.source, 'local file');
  assert.equal(shownLocal.dispatch.auto, true);
  assert.match(ok(await fleetCommand(h, 'show')), /ledger-settings\.json/);
});

// --- ledger hosts disable and enable ---

const hostsCommand = (h: string, ...args: string[]): Promise<Ran> => runInProcessWith(h, h, { clock: fakeClock(T0), env: { LEDGER_TEST_NO_BACKGROUND_SYNC: '1' } }, 'hosts', ...args);
const writeHostRecord = (h: string, host: string): void => withStore(h, 'file', (store) => store.hosts.write({ host, claims: [], repos: {}, writtenAt: T0 }));

test('ledger fleet set takes hosts.<host>.disabled, and its help names it', async (t) => {
  const h = storageHome(t, 'file');
  rootOn(h);
  ok(await fleetCommand(h, 'set', 'dispatch.hosts.mini.disabled', 'true'));
  assert.deepEqual(fleet(h, 'file')?.dispatch, { hosts: { mini: { disabled: true } } });
  assert.match(ok(await fleetCommand(h, 'set', '--help')), /hosts\.<host>\.<[^>]*\|disabled>/);
});

test('ledger hosts disable and enable refuse without root mode, exit 6, and write nothing', async (t) => {
  const h = storageHome(t, 'file');
  writeHostRecord(h, 'mini');
  for (const command of ['disable', 'enable']) {
    const ran = await hostsCommand(h, command, 'mini');
    assert.equal(ran.status, 6, ran.stderr);
    assert.equal(ran.stderr.trim(), ROOT_NEEDED);
    const answer = JSON.parse((await hostsCommand(h, command, 'mini', '--json')).stdout) as { ok: boolean; error: string; needsOperator: boolean };
    assert.deepEqual([answer.ok, answer.error, answer.needsOperator], [false, ROOT_NEEDED, true]);
  }
  assert.equal(fleet(h, 'file'), undefined);
});

test('ledger hosts disable and enable refuse a host with no record and no dispatch.hosts entry, name ledger hosts, and write nothing', async (t) => {
  const h = storageHome(t, 'file');
  rootOn(h);
  for (const command of ['disable', 'enable']) {
    const ran = await hostsCommand(h, command, 'nowhere', '--json');
    assert.equal(ran.status, 1, ran.stderr);
    const answer = JSON.parse(ran.stdout) as { ok: boolean; error: string };
    assert.equal(answer.ok, false);
    assert.match(answer.error, /nowhere/);
    assert.match(answer.error, /ledger hosts/);
  }
  assert.equal(fleet(h, 'file'), undefined);
});

test('ledger hosts disable sets disabled, adding the host entry when it is missing, for this machine too', async (t) => {
  const h = storageHome(t, 'file', { dispatch: { hosts: { lab: { runtimeMode: 'auto', capacity: 2 } } } });
  rootOn(h);
  writeHostRecord(h, 'mini');
  writeHostRecord(h, 'desk');
  assert.match(ok(await hostsCommand(h, 'disable', 'mini')), /mini/);
  assert.deepEqual(json<unknown>(await hostsCommand(h, 'disable', 'lab', '--json')), { ok: true, disabled: 'lab', changed: true });
  ok(await hostsCommand(h, 'disable', 'desk'));
  const dispatch = { hosts: { lab: { runtimeMode: 'auto', capacity: 2, disabled: true }, mini: { disabled: true }, desk: { disabled: true } } };
  assert.deepEqual(fleet(h, 'file')?.dispatch, dispatch);

  withStore(h, 'file', (store) => store.fleet.write(dispatch, new Date(T1)));
  assert.deepEqual(json<unknown>(await hostsCommand(h, 'disable', 'lab', '--json')), { ok: true, disabled: 'lab', changed: false });
  assert.match(ok(await hostsCommand(h, 'disable', 'mini')), /mini is already disabled/);
  assert.deepEqual(fleet(h, 'file'), { writtenAt: T1, dispatch }, 'disable wrote the fleet settings with nothing to change');
});

test('ledger hosts enable removes disabled, also when false, removes a host entry it leaves empty, and writes nothing for a host that is not disabled', async (t) => {
  const h = storageHome(t, 'file');
  rootOn(h);
  writeHostRecord(h, 'studio');
  assert.match(ok(await hostsCommand(h, 'enable', 'studio')), /studio was not disabled/);
  assert.deepEqual(json<unknown>(await hostsCommand(h, 'enable', 'studio', '--json')), { ok: true, enabled: 'studio', changed: false });
  assert.equal(fleet(h, 'file'), undefined, 'enable wrote the fleet settings with nothing to change');

  const hosts = { lab: { runtimeMode: 'auto', disabled: true }, mini: { disabled: true }, off: { capacity: 2, disabled: false }, gone: { disabled: false }, open: { capacity: 1 } };
  ok(await fleetCommand(h, 'set', 'hosts', JSON.stringify(hosts)));
  assert.deepEqual(json<unknown>(await hostsCommand(h, 'enable', 'lab', '--json')), { ok: true, enabled: 'lab', changed: true });
  assert.match(ok(await hostsCommand(h, 'enable', 'mini')), /mini/);
  assert.deepEqual(json<unknown>(await hostsCommand(h, 'enable', 'off', '--json')), { ok: true, enabled: 'off', changed: true });
  assert.deepEqual(json<unknown>(await hostsCommand(h, 'enable', 'gone', '--json')), { ok: true, enabled: 'gone', changed: true });
  const dispatch = { hosts: { lab: { runtimeMode: 'auto' }, off: { capacity: 2 }, open: { capacity: 1 } } };
  assert.deepEqual(fleet(h, 'file')?.dispatch, dispatch);

  withStore(h, 'file', (store) => store.fleet.write(dispatch, new Date(T1)));
  assert.deepEqual(json<unknown>(await hostsCommand(h, 'enable', 'open', '--json')), { ok: true, enabled: 'open', changed: false });
  assert.deepEqual(fleet(h, 'file'), { writtenAt: T1, dispatch }, 'enable wrote the fleet settings with nothing to change');
});

test('ledger hosts enable keeps the accounts pool of a host entry', async (t) => {
  const h = storageHome(t, 'file');
  rootOn(h);
  writeHostRecord(h, 'mini');
  const accounts = { pool: ['claude-work', 'claude-home'] };
  ok(await fleetCommand(h, 'set', 'hosts.mini.accounts', JSON.stringify(accounts)));
  ok(await hostsCommand(h, 'disable', 'mini'));
  assert.deepEqual(fleet(h, 'file')?.dispatch, { hosts: { mini: { accounts, disabled: true } } });
  ok(await hostsCommand(h, 'enable', 'mini'));
  assert.deepEqual(fleet(h, 'file')?.dispatch, { hosts: { mini: { accounts } } });
});

test('a host that ledger hosts disable turned off is left out of dispatch pick as overridable', async (t) => {
  const h = storageHome(t, 'file', { dispatch: { hosts: { mini: { runtimeMode: 'auto' } } } });
  rootOn(h);
  withStore(h, 'file', (store) => store.hosts.write({ host: 'mini', environment: 'mini', claims: [], repos: { 'github.com/me/app': '/Users/me/src/app' }, freeGb: 120, diskWarnGb: 50, writtenAt: T0 }));
  ok(await hostsCommand(h, 'disable', 'mini'));
  writeFileSync(path.join(h, '.claude/ledger-live.json'), JSON.stringify({ writtenAt: T0, here: 'desk', environments: { mini: { reachable: true, busy: 0, projects: [{ id: 'project', repoKey: 'github.com/me/app' }] } } }));
  const repo = path.join(h, 'app');
  mkdirSync(repo);
  git(h, repo, 'init', '--quiet');
  git(h, repo, 'remote', 'add', 'origin', 'https://github.com/me/app.git');
  const picked = json<{ excluded: unknown; overridable: { reason: string; kind: string }[] }>(await runInProcessWith(h, repo, { clock: fakeClock(T0) }, 'dispatch', 'pick', '--quick', '--json'));
  assert.deepEqual(picked.excluded, []);
  assert.deepEqual(picked.overridable.map(({ reason, kind }) => [kind, reason]), [['advice', 'disabled by the operator']]);
});

// --- storage migration ---

const migrateTo = (h: string, to: Storage, ...args: string[]): Promise<Ran> =>
  runInProcessWith(h, h, { clock: fakeClock(T0), env: { LEDGER_TEST_NO_BACKGROUND_SYNC: '1' } }, 'store', 'migrate', '--to', to, ...args);
const COPY_IN_ROOT_MODE = /kept the fleet settings out of the copy, as copying them needs root mode\. .*`ledger root on`/;

for (const from of STORAGES) {
  for (const to of STORAGES.filter((storage) => storage !== from)) {
    test(`store migrate from ${from} to ${to} copies the fleet settings in root mode alone, when the target has none, and the target keeps its own`, { skip: (from === 'sqlite' || to === 'sqlite') && noSqlite }, async (t) => {
      const h = storageHome(t, from);
      withStore(h, from, (store) => store.fleet.write({ auto: true }, new Date(T0)));
      if (to === 'git') makeClone(h);
      const fromHere = (): void => writeFileSync(settingsFile(h), JSON.stringify({ storage: from, host: 'desk' }));

      assert.match(ok(await migrateTo(h, to)), COPY_IN_ROOT_MODE);
      assert.equal(fleet(h, to), undefined);
      assert.deepEqual(fleet(h, from), { writtenAt: T0, dispatch: { auto: true } });

      fromHere();
      rootOn(h);
      assert.doesNotMatch(ok(await migrateTo(h, to)), COPY_IN_ROOT_MODE);
      assert.deepEqual(fleet(h, to), { writtenAt: T0, dispatch: { auto: true } });
      if (to === 'git') assert.equal(git(h, path.join(h, '.claude/ledger-data'), 'status', '--porcelain'), '', 'migrate left the copied settings uncommitted');

      fromHere();
      withStore(h, from, (store) => store.fleet.write({ auto: false }, new Date(T1)));
      ok(await migrateTo(h, to));
      assert.deepEqual(fleet(h, to), { writtenAt: T0, dispatch: { auto: true } }, 'the target lost its own settings');
    });
  }
}

test('store migrate --remove-source removes the fleet settings it copied from the source, and keeps those it did not copy', { skip: noSqlite }, async (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => store.fleet.write({ auto: true }, new Date(T0)));
  ok(await migrateTo(h, 'sqlite', '--remove-source'));
  assert.deepEqual(fleet(h, 'file'), { writtenAt: T0, dispatch: { auto: true } });

  writeFileSync(settingsFile(h), JSON.stringify({ storage: 'file', host: 'desk' }));
  rootOn(h);
  ok(await migrateTo(h, 'sqlite', '--remove-source'));
  assert.equal(fleet(h, 'file'), undefined);
  assert.deepEqual(fleet(h, 'sqlite'), { writtenAt: T0, dispatch: { auto: true } });
});

/** Migrates from file storage to SQLite storage in root mode, where `meanwhile` runs right after the copy writes the fleet settings to the target. */
function migrateWithWriteBetween(h: string, removeSource: boolean, meanwhile: (stores: { source: LedgerStore; target: LedgerStore }) => void, breakCopy = false): string[] {
  void switchRootOn(h, new Date(), 30);
  const source = fileStore(ledgerPaths(h));
  const open = (paths: LedgerPaths, storage: 'file' | 'sqlite'): LedgerStore => {
    if (storage === 'file') return source;
    const target = sqliteStore(paths);
    const copied = (): never => {
      throw new Error('the disk is full');
    };
    const fleetWrite = (dispatch: unknown, now: Date): void => {
      target.fleet.write(dispatch, now);
      meanwhile({ source, target });
    };
    return { ...target, fleet: { ...target.fleet, write: fleetWrite }, labels: breakCopy ? { ...target.labels, copy: copied } : target.labels };
  };
  const lines: string[] = [];
  try {
    migrateStorage(ledgerPaths(h), 'sqlite', { removeSource, dryRun: false }, (line) => lines.push(line), open);
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error));
  }
  return lines;
}

test('store migrate --remove-source keeps the fleet settings of the source that another command changed after the copy', { skip: noSqlite }, (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => store.fleet.write({ auto: true }, new Date(T0)));
  const lines = migrateWithWriteBetween(h, true, ({ source }) => source.fleet.write({ auto: false }, new Date(T1)));
  assert.deepEqual(fleet(h, 'file'), { writtenAt: T1, dispatch: { auto: false } });
  assert.ok(lines.some((line) => /kept the fleet settings in the source/.test(line)), lines.join('\n'));
});

test('a store migrate that stops keeps the fleet settings of the target that another command changed after the copy', { skip: noSqlite }, (t) => {
  const h = storageHome(t, 'file');
  withStore(h, 'file', (store) => store.fleet.write({ auto: true }, new Date(T0)));
  const lines = migrateWithWriteBetween(h, false, ({ target }) => target.fleet.write({ auto: false }, new Date(T1)), true);
  assert.match(lines.join('\n'), /except the fleet settings, which another command changed after the copy/);
  assert.deepEqual(fleet(h, 'sqlite'), { writtenAt: T1, dispatch: { auto: false } });
});

const SEEDED_FLEET = { writtenAt: T0, dispatch: { auto: true } };
const FLEET_ONLY_NEEDS_ROOT = 'Copying the fleet settings needs root mode. Ask the operator to run `ledger root on` in a terminal, then run this again.';

/** A HOME whose `storage` holds SEEDED_FLEET and the backlog ledger fix-login. */
function seededHome(t: TestContext, storage: Storage): string {
  const h = storageHome(t, storage);
  withStore(h, storage, (store) => {
    store.fleet.write(SEEDED_FLEET.dispatch, new Date(T0));
    store.backlog.write('github.com/me/app', 'fix-login', ledgerText({ slug: 'fix-login', goal: 'Users cannot log in.' }));
  });
  return h;
}

const backlogNames = (h: string, storage: Storage): string[] => withStore(h, storage, (store) => store.backlog.repos().flatMap((repo) => store.backlog.list(repo).map(({ name }) => name)));

/** The arguments of the command a migrate without root mode names for copying the fleet settings later. */
const fleetOnlyAdvice = (printed: string): string[] =>
  /then run ledger (store migrate --fleet-only [^\n]*)\.$/m.exec(printed)?.[1].split(' ') ?? assert.fail(`no --fleet-only run is named in:\n${printed}`);

const runLedger = (h: string, args: string[]): Promise<Ran> => runInProcessWith(h, h, { clock: fakeClock(T0), env: { LEDGER_TEST_NO_BACKGROUND_SYNC: '1' } }, ...args);

for (const from of STORAGES) {
  for (const to of STORAGES.filter((storage) => storage !== from)) {
    test(`store migrate from ${from} to ${to} without root mode names a --fleet-only run, which in root mode copies the fleet settings alone, past the ledgers copied already`, { skip: (from === 'sqlite' || to === 'sqlite') && noSqlite }, async (t) => {
      const h = seededHome(t, from);
      if (to === 'git') makeClone(h);
      const advice = fleetOnlyAdvice(ok(await migrateTo(h, to)));
      assert.deepEqual(advice, ['store', 'migrate', '--fleet-only', '--from', from, '--to', to]);
      assert.deepEqual(backlogNames(h, to), ['fix-login']);

      const refused = await runLedger(h, advice);
      assert.equal(refused.status, 6, refused.stderr);
      assert.equal(refused.stderr.trim(), FLEET_ONLY_NEEDS_ROOT);
      assert.equal(fleet(h, to), undefined);

      rootOn(h);
      assert.match(ok(await runLedger(h, advice)), /^copied the fleet settings/m);
      assert.deepEqual(fleet(h, to), SEEDED_FLEET);
      assert.deepEqual(fleet(h, from), SEEDED_FLEET, 'the source lost its settings without --remove-source');
      if (to === 'git') assert.equal(git(h, path.join(h, '.claude/ledger-data'), 'status', '--porcelain'), '', 'the copied settings were left uncommitted');
      assert.match(ok(await runLedger(h, advice)), /^nothing to copy: .* has fleet settings of its own/m);
    });
  }
}

test('the --fleet-only run that a migrate with --remove-source names removes the settings it copies from the source, leaves the ledgers and the storage setting alone, and changes nothing in a dry run', { skip: noSqlite }, async (t) => {
  const h = seededHome(t, 'file');
  const setting = readFileSync(settingsFile(h), 'utf8');
  const advice = fleetOnlyAdvice(ok(await migrateTo(h, 'sqlite', '--remove-source', '--dry-run')));
  assert.deepEqual(advice, ['store', 'migrate', '--fleet-only', '--from', 'file', '--to', 'sqlite', '--remove-source']);
  rootOn(h);

  const dryRun = ok(await runLedger(h, [...advice, '--dry-run']));
  assert.match(dryRun, /^would copy the fleet settings/m);
  assert.match(dryRun, /^would remove the fleet settings from the file storage$/m);
  assert.equal(fleet(h, 'sqlite'), undefined);
  assert.deepEqual(fleet(h, 'file'), SEEDED_FLEET);

  ok(await runLedger(h, advice));
  assert.deepEqual(fleet(h, 'sqlite'), SEEDED_FLEET);
  assert.equal(fleet(h, 'file'), undefined);
  assert.deepEqual([backlogNames(h, 'file'), backlogNames(h, 'sqlite')], [['fix-login'], []]);
  assert.equal(readFileSync(settingsFile(h), 'utf8'), setting);
});

test('store migrate in root mode refuses to copy fleet settings that break the dispatch rules, in a dry run too, and copies nothing', async (t) => {
  const h = seededHome(t, 'file');
  writeFileSync(fleetFile(h, 'file'), JSON.stringify({ writtenAt: T0, dispatch: { auto: 'yes' } }));
  makeClone(h);
  rootOn(h);
  const dryRun = await migrateTo(h, 'git', '--dry-run');
  assert.equal(dryRun.status, 1, dryRun.stderr);
  assert.match(dryRun.stderr, /would fail: "dispatch\.auto" in the fleet settings must be true or false\. Nothing changed\./);
  const ran = await migrateTo(h, 'git');
  assert.equal(ran.status, 1, ran.stderr);
  assert.match(ran.stderr, /failed: "dispatch\.auto" in the fleet settings must be true or false\. Every copy it made/);
  assert.equal(fleet(h, 'git'), undefined);
  assert.deepEqual(backlogNames(h, 'git'), []);
});

test('store migrate without root mode copies the ledgers past a fleet settings file that holds no fleet settings, and still names the --fleet-only run', async (t) => {
  const h = seededHome(t, 'file');
  writeFileSync(fleetFile(h, 'file'), '{ broken');
  makeClone(h);
  const advice = fleetOnlyAdvice(ok(await migrateTo(h, 'git')));
  assert.deepEqual(advice, ['store', 'migrate', '--fleet-only', '--from', 'file', '--to', 'git']);
  assert.deepEqual(backlogNames(h, 'git'), ['fix-login']);
});

test('store migrate in root mode, --fleet-only too, stops before it copies anything at a fleet settings file that holds no fleet settings, and names the file', async (t) => {
  const h = seededHome(t, 'file');
  writeFileSync(fleetFile(h, 'file'), '{ broken');
  makeClone(h);
  rootOn(h);
  const setting = readFileSync(settingsFile(h), 'utf8');
  for (const args of [[], ['--fleet-only']]) {
    const ran = await migrateTo(h, 'git', ...args);
    assert.equal(ran.status, 1, ran.stderr);
    assert.match(ran.stderr, /ledger-fleet-settings\.json holds no fleet settings: .* Fix it by hand\./);
  }
  assert.deepEqual(backlogNames(h, 'git'), []);
  assert.equal(readFileSync(settingsFile(h), 'utf8'), setting);
});

/** What a dry run must leave as it is in the git clone of `h`: the pre-push hook, the local git config, HEAD and the files. */
function cloneState(h: string): string[] {
  const clone = path.join(h, '.claude/ledger-data');
  const hook = path.join(clone, '.git/hooks/pre-push');
  return [
    existsSync(hook) ? readFileSync(hook, 'utf8') : 'no pre-push hook',
    gitRan(h, clone, 'config', '--local', '--list').stdout,
    gitRan(h, clone, 'rev-parse', '--quiet', '--verify', 'HEAD').stdout,
    git(h, clone, 'status', '--porcelain', '--ignored', '--untracked-files=all'),
  ];
}

for (const [from, to] of [
  ['file', 'git'],
  ['git', 'file'],
] as const) {
  test(`a dry run of store migrate from ${from} to ${to}, --fleet-only too, changes nothing in the git clone, an outdated pre-push hook and core.hooksPath included`, async (t) => {
    const h = seededHome(t, from);
    if (to === 'git') makeClone(h);
    const clone = path.join(h, '.claude/ledger-data');
    mkdirSync(path.join(clone, '.git/hooks'), { recursive: true });
    writeFileSync(path.join(clone, '.git/hooks/pre-push'), '#!/bin/sh\n');
    gitRan(h, clone, 'config', '--local', '--unset-all', 'core.hooksPath');
    rootOn(h);
    const before = cloneState(h);
    assert.match(ok(await migrateTo(h, to, '--from', from, '--dry-run')), /^would copy the fleet settings$/m);
    assert.match(ok(await migrateTo(h, to, '--from', from, '--fleet-only', '--dry-run')), /^would copy the fleet settings/m);
    assert.deepEqual(cloneState(h), before);
  });
}

test('store migrate --fleet-only without --to says that --fleet-only needs --to too', async (t) => {
  const h = storageHome(t, 'file');
  const ran = await runLedger(h, ['store', 'migrate', '--fleet-only']);
  assert.equal(ran.status, 1, ran.stderr);
  assert.match(ran.stderr, /needs --to <storage>/);
  assert.match(ran.stderr, /--fleet-only/);
});

// --- git storage across machines ---

const settingsText = (writtenAt: string, dispatch: Record<string, unknown>): string => `${JSON.stringify({ writtenAt, dispatch }, null, 2)}\n`;

/** Commits `text` as the fleet settings of `m` by hand, as a write of another version would. */
function commitFleet(m: Machine, text: string): void {
  mkdirSync(path.join(m.clone, 'fleet'), { recursive: true });
  writeFileSync(path.join(m.clone, 'fleet/settings.json'), text);
  git(m.h, m.clone, 'add', 'fleet/settings.json');
  git(m.h, m.clone, 'commit', '--quiet', '-m', 'Change the fleet settings');
}

/** Machines A and B on one remote, where A pushed `fromA` as the fleet settings and B committed `fromB` without a pull. */
async function bothWrote(t: TestContext, fromA: string, fromB: string): Promise<{ a: Machine; b: Machine; bare: string }> {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  commitFleet(a, fromA);
  await ledgerOkHere(a, 'store', 'sync');
  commitFleet(b, fromB);
  return { a, b, bare };
}

for (const [later, fromA, fromB] of [
  ['the remote', settingsText(T1, { auto: true }), settingsText(T0, { auto: false })],
  ['this machine', settingsText(T0, { auto: true }), settingsText(T1, { auto: false })],
] as const) {
  test(`git storage: a conflict on the fleet settings keeps the side written later, here ${later}'s, with no conflict left`, async (t) => {
    const { b, bare } = await bothWrote(t, fromA, fromB);
    const synced = await runHere(b, ['store', 'sync']);
    assert.equal(synced.status, 0, synced.stderr);
    const kept = later === 'the remote' ? fromA : fromB;
    assert.deepEqual(JSON.parse(remoteText(bare, 'fleet/settings.json')), JSON.parse(kept));
    assert.deepEqual(JSON.parse(readFileSync(path.join(b.clone, 'fleet/settings.json'), 'utf8')), JSON.parse(kept));
    assert.equal(git(b.h, b.clone, 'status', '--porcelain'), '');
    assert.equal(existsSync(b.status), false, 'a sync problem was recorded');
  });
}

test('git storage: a conflict on the fleet settings where one side is no fleet settings keeps the other side', async (t) => {
  const fromA = settingsText(T0, { auto: true });
  const { b, bare } = await bothWrote(t, fromA, '{"writtenAt": "later", "dispatch": {}}\n');
  const synced = await runHere(b, ['store', 'sync']);
  assert.equal(synced.status, 0, synced.stderr);
  assert.deepEqual(JSON.parse(remoteText(bare, 'fleet/settings.json')), JSON.parse(fromA));
});

test('git storage: a conflict on the fleet settings where neither side is fleet settings stops for a hand merge', async (t) => {
  const { b } = await bothWrote(t, '{"broken": 1}\n', '{"broken": 2}\n');
  const output = needsOperator(await runHere(b, ['store', 'sync']));
  assert.match(output, /fleet\/settings\.json/);
});

test('git storage: a conflict on the fleet settings where the side written later breaks the dispatch rules keeps the other side', async (t) => {
  const fromA = settingsText(T0, { auto: true });
  const { b, bare } = await bothWrote(t, fromA, settingsText(T1, { auto: 'yes' }));
  const synced = await runHere(b, ['store', 'sync']);
  assert.equal(synced.status, 0, synced.stderr);
  assert.deepEqual(JSON.parse(remoteText(bare, 'fleet/settings.json')), JSON.parse(fromA));
});

test('git storage: a conflict on fleet settings written at the same time keeps the remote side', async (t) => {
  const fromA = settingsText(T0, { auto: true });
  const { b, bare } = await bothWrote(t, fromA, settingsText(T0, { auto: false }));
  const synced = await runHere(b, ['store', 'sync']);
  assert.equal(synced.status, 0, synced.stderr);
  assert.deepEqual(JSON.parse(remoteText(bare, 'fleet/settings.json')), JSON.parse(fromA));
  assert.deepEqual(JSON.parse(readFileSync(path.join(b.clone, 'fleet/settings.json'), 'utf8')), JSON.parse(fromA));
});

/** Machines A and B on one remote that share `base` as the fleet settings; A pushed `fromA` and B committed `fromB` without a pull, each the new text or null for a removal. */
async function bothChanged(t: TestContext, base: string, fromA: string | null, fromB: string | null): Promise<{ b: Machine; bare: string }> {
  const { a, b, bare } = await bothWrote(t, base, base);
  await ledgerOkHere(b, 'store', 'sync');
  const change = (m: Machine, text: string | null): void => {
    if (text !== null) return commitFleet(m, text);
    git(m.h, m.clone, 'rm', '--quiet', 'fleet/settings.json');
    git(m.h, m.clone, 'commit', '--quiet', '-m', 'Remove the fleet settings');
  };
  change(a, fromA);
  await ledgerOkHere(a, 'store', 'sync');
  change(b, fromB);
  return { b, bare };
}

for (const [removed, fromA, fromB] of [
  ['this machine', settingsText(T1, { auto: true }), null],
  ['the remote', null, settingsText(T1, { auto: true })],
] as const) {
  test(`git storage: a conflict on the fleet settings that ${removed} removed and the other side changed keeps the changed side`, async (t) => {
    const { b, bare } = await bothChanged(t, settingsText(T0, { auto: false }), fromA, fromB);
    const synced = await runHere(b, ['store', 'sync']);
    assert.equal(synced.status, 0, synced.stderr);
    assert.deepEqual(JSON.parse(remoteText(bare, 'fleet/settings.json')), { writtenAt: T1, dispatch: { auto: true } });
    assert.equal(git(b.h, b.clone, 'status', '--porcelain'), '');
    assert.equal(existsSync(b.status), false, 'a sync problem was recorded');
  });
}

for (const [removed, fromA, fromB, changedTo] of [
  ['this machine', settingsText(T1, { auto: 'yes' }), null, 'settings that break the dispatch rules'],
  ['the remote', null, '{"broken": 1}\n', 'text that is no fleet settings'],
] as const) {
  test(`git storage: a conflict on the fleet settings that ${removed} removed and the other side changed to ${changedTo} keeps them removed`, async (t) => {
    const { b, bare } = await bothChanged(t, settingsText(T0, { auto: false }), fromA, fromB);
    const synced = await runHere(b, ['store', 'sync']);
    assert.equal(synced.status, 0, synced.stderr);
    assert.equal(remoteFiles(bare).includes('fleet/settings.json'), false, 'the remote holds fleet settings');
    assert.equal(existsSync(path.join(b.clone, 'fleet/settings.json')), false, 'the clone holds fleet settings');
    assert.equal(git(b.h, b.clone, 'status', '--porcelain'), '');
    assert.equal(existsSync(b.status), false, 'a sync problem was recorded');
  });
}

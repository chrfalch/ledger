import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { FORMAT, SyncProblem } from '../tools/ledger/clone.js';
import { Failure } from '../tools/ledger/failure.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { limitLockWaits } from '../tools/ledger/lock.js';
import { migrateActive } from '../tools/ledger/migrate-active.js';
import { openStore } from '../tools/ledger/open-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { parseRecord, renderRecord } from '../tools/ledger/record.js';
import { sqliteFile } from '../tools/ledger/sqlite-store.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { REPO } from './helpers.js';
import { asCli, git, home, runInProcess, runInProcessWith, ledgerText, lineWith, noSqlite, ok, repoKeyOf, repository, THIS_HOST, touch, worktreeOf, type Ran } from './ledger-core-fixtures.js';
import { matrixStore, runStore, type MatrixStorage } from './memory-fixtures.js';

const ODD = '## Odd\nan odd line\n';

/** A HOME with `storage` set up and the repo ~/repos/app, whose origin is a local bare repo; for the memory store, file storage is set. */
function setup(t: TestContext, storage: MatrixStorage) {
  const h = home(t);
  if (storage === 'sqlite' || storage === 'git') writeFileSync(path.join(h, '.claude/ledger-settings.json'), JSON.stringify({ storage }));
  if (storage === 'git') {
    const clone = path.join(h, '.claude/ledger-data');
    git(h, h, 'init', '--quiet', clone);
    writeFileSync(path.join(clone, '.ledger-data'), `${JSON.stringify({ format: FORMAT })}\n`);
  }
  const paths = ledgerPaths(h);
  matrixStore(h, storage).close?.();
  const app = repository(h, path.join(h, 'repos/app'));
  /** Runs `read` on the store as it is now, opened read-only. */
  const read = <T>(work: (store: LedgerStore) => T): T => {
    const store = storage === 'memory' ? matrixStore(h, storage) : openStore(paths, storage, { backgroundSync: false, readOnly: true });
    try {
      return work(store);
    } finally {
      store.close?.();
    }
  };
  /** ledger store migrate --active, on the store of `storage`. */
  const migrateHere = (cwd: string, ...args: string[]): Promise<Ran> => runInProcessWith(h, cwd, { store: runStore(h, storage) }, 'store', 'migrate', '--active', ...args);
  return { h, app, key: repoKeyOf(app), read, migrateHere };
}

/** A linked worktree <app>/.claude/worktrees/<slug> that keeps its ledger as .claude/ledger.md, with one evidence file. */
function legacyWorktree(h: string, app: string, slug: string, markdown = `${ledgerText({ slug })}${ODD}`) {
  const folder = worktreeOf(app, slug);
  git(h, app, 'worktree', 'add', '--quiet', '-b', `me/${slug}`, folder, 'main');
  mkdirSync(path.join(folder, '.claude/evidence'), { recursive: true });
  const file = path.join(folder, '.claude/ledger.md');
  writeFileSync(file, markdown);
  const evidence = path.join(folder, '.claude/evidence/red.txt');
  writeFileSync(evidence, 'the red run\n');
  return { folder, file, markdown, evidence };
}

const migrate = (h: string, cwd: string, ...args: string[]) => runInProcess(h, cwd, 'store', 'migrate', '--active', ...args);

for (const storage of ['file', 'sqlite', 'memory'] as const) {
  const skip = storage === 'sqlite' && noSqlite;

  test(`${storage} store: migrate --active moves a worktree's .claude/ledger.md into an active record for that worktree, keeps its evidence, and a second run moves nothing`, { skip }, async (t) => {
    const { h, app, key, read, migrateHere } = setup(t, storage);
    const { folder, file, markdown, evidence } = legacyWorktree(h, app, 'task');
    touch(file, '2026-10-01T12:00:00Z');

    const out = ok(await migrateHere(app));

    assert.equal(lineWith(out, file), `moved ${file} to active app task: 1 line to general notes`);
    assert.match(out, /^Moved 1 ledger\.$/m);
    assert.equal(existsSync(file), false);
    assert.equal(readFileSync(evidence, 'utf8'), 'the red run\n');
    const stored = read((store) => ({ found: store.active.byWorktree(folder), ledger: store.active.read(key, 'task') }));
    assert.deepEqual(stored.found, { repo: key, slug: 'task' });
    const record = parseRecord(stored.ledger?.text ?? '');
    assert.equal(record.worktree, folder);
    assert.equal(record.slug, 'task');
    assert.equal(stored.ledger?.text, renderRecord({ ...parseRecord(markdown), worktree: folder, host: THIS_HOST }));
    assert.match(stored.ledger?.text ?? '', /## Decisions\n- Keep the old format/);
    assert.match(stored.ledger?.text ?? '', /## Next step\nNext step of task\./);
    assert.equal(stored.ledger?.mtimeMs, Date.parse('2026-10-01T12:00:00Z'));

    const again = ok(await migrateHere(app));
    assert.doesNotMatch(again, /moved /);
    assert.match(again, /^Moved 0 ledgers\.$/m);
    assert.equal(read((store) => store.active.read(key, 'task')?.text), stored.ledger?.text);
  });

  if (storage !== 'memory') test(`${storage} store: migrate --active --dry-run names each ledger it would move and changes nothing`, { skip }, async (t) => {
    const { h, app, key, read, migrateHere } = setup(t, storage);
    const { file, markdown } = legacyWorktree(h, app, 'task');
    const before = statSync(file).mtimeMs;

    const out = ok(await migrateHere(app, '--dry-run'));

    assert.match(out, /dry run, nothing changed/);
    assert.equal(lineWith(out, file), `would move ${file} to active app task: 1 line to general notes`);
    assert.match(out, /^Would move 1 ledger\.$/m);
    assert.equal(readFileSync(file, 'utf8'), markdown);
    assert.equal(statSync(file).mtimeMs, before);
    assert.deepEqual(read((store) => store.active.list(key)), []);
  });

  test(`${storage} store: migrate --active leaves a ledger whose slug or worktree is taken, names why, and exits 6, also in a dry run, as a person must merge the two`, { skip }, async (t) => {
    const { h, app, key, read, migrateHere } = setup(t, storage);
    const sameSlug = legacyWorktree(h, app, 'same-slug');
    const sameWorktree = legacyWorktree(h, app, 'same-worktree');
    const inBacklog = legacyWorktree(h, app, 'in-backlog');
    const clean = legacyWorktree(h, app, 'clean');
    const store = matrixStore(h, storage);
    store.active.write(key, 'same-slug', ledgerText({ slug: 'same-slug', worktree: path.join(h, 'elsewhere') }));
    store.active.write(key, 'other', ledgerText({ slug: 'other', worktree: sameWorktree.folder }));
    store.backlog.write(key, 'in-backlog', ledgerText({ slug: 'in-backlog', main: app }));
    store.close?.();

    for (const args of [['--dry-run'], []]) {
      const ran = await migrateHere(app, ...args);
      assert.equal(ran.status, 6, `${args.join(' ')}\n${ran.stdout}\n${ran.stderr}`);
      assert.match(lineWith(ran.stdout, sameSlug.file), /^left .*: the active task same-slug exists already/);
      assert.match(lineWith(ran.stdout, sameWorktree.file), /^left .*: the active task other names this worktree already/);
      assert.match(lineWith(ran.stdout, inBacklog.file), /^left .*: a backlog task in-backlog exists already/);
      assert.match(ran.stdout, /^Left 3 ledgers in \.claude\/ledger\.md; nothing of them changed\.$/m);
    }
    for (const left of [sameSlug, sameWorktree, inBacklog]) assert.equal(readFileSync(left.file, 'utf8'), left.markdown);
    assert.equal(existsSync(clean.file), false);
    assert.deepEqual(read((store) => store.active.byWorktree(clean.folder)), { repo: key, slug: 'clean' });
    assert.equal(read((store) => store.active.byWorktree(sameSlug.folder)), undefined);
  });

  if (storage !== 'memory') test(`${storage} store: migrate --active turns the parked marker under Next step into the record's status`, { skip }, async (t) => {
    const { h, app, key, read, migrateHere } = setup(t, storage);
    legacyWorktree(h, app, 'resting', ledgerText({ slug: 'resting', next: 'Parked: 2026-11-01 — waiting on review.\nResume at step 2.' }));

    ok(await migrateHere(app));

    const record = parseRecord(read((store) => store.active.read(key, 'resting')?.text) ?? '');
    assert.deepEqual(record.status, { value: 'parked', date: '2026-11-01', detail: 'waiting on review.' });
    assert.equal(record.next, 'Resume at step 2.');
  });
}

test('migrate --active finds the worktrees of every main checkout the old task list names, and a ledger an entry of it names, from outside any repo', async (t) => {
  const { h, app, key, read } = setup(t, 'file');
  const listed = legacyWorktree(h, app, 'listed');
  const lib = repository(h, path.join(h, 'repos/lib'));
  const named = legacyWorktree(h, lib, 'named');
  const entry = (fields: Record<string, string>) => ({ repo: 'x', branch: '', status: 'active', created: '2026-10-01T00:00:00.000Z', updated: '2026-10-01T00:00:00.000Z', ...fields });
  writeFileSync(path.join(h, '.claude/ledgers.json'), JSON.stringify([entry({ slug: 'gone', path: '/nowhere/x.json', main: app }), entry({ slug: 'named', path: named.file })]));

  const out = ok(await migrate(h, h));

  assert.match(lineWith(out, listed.file), /^moved /);
  assert.match(lineWith(out, named.file), /^moved .* to active lib named:/);
  assert.match(out, /^Moved 2 ledgers\.$/m);
  assert.deepEqual(read((store) => store.active.byWorktree(listed.folder)), { repo: key, slug: 'listed' });
  assert.deepEqual(read((store) => store.active.byWorktree(named.folder)), { repo: repoKeyOf(lib), slug: 'named' });
});

/** Writes `entries` where older versions kept their task list: ~/.claude/ledgers.json, or the registry table of the database. */
function writeOldTaskList(h: string, storage: 'file' | 'sqlite', entries: object[]): void {
  const text = JSON.stringify(entries);
  if (storage === 'file') return writeFileSync(path.join(h, '.claude/ledgers.json'), text);
  const db = new (createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')).DatabaseSync(sqliteFile(h));
  db.exec('CREATE TABLE IF NOT EXISTS registry (id INTEGER PRIMARY KEY CHECK (id = 1), text TEXT NOT NULL) STRICT');
  db.prepare('INSERT INTO registry VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET text = excluded.text').run(text);
  db.close();
}

for (const storage of ['file', 'sqlite'] as const) {
  test(`${storage} store: migrate --active --dry-run from HOME finds the worktrees of a repo only the old task list names, and of one only a stored task names`, { skip: storage === 'sqlite' && noSqlite }, async (t) => {
    const { h, app } = setup(t, storage);
    const listed = legacyWorktree(h, app, 'listed');
    const lib = repository(h, path.join(h, 'repos/lib'));
    const stored = legacyWorktree(h, lib, 'stored');
    writeOldTaskList(h, storage, [{ repo: 'x', slug: 'gone', path: '/nowhere/x.json', branch: '', status: 'active', main: app, created: '2026-10-01T00:00:00.000Z', updated: '2026-10-01T00:00:00.000Z' }]);
    const store = openStore(ledgerPaths(h), storage, { backgroundSync: false });
    store.backlog.write(repoKeyOf(lib), 'idea', ledgerText({ slug: 'idea', main: lib }));
    store.close?.();

    const out = ok(await migrate(h, h, '--dry-run'));

    assert.match(lineWith(out, listed.file), /^would move .* to active app listed:/);
    assert.match(lineWith(out, stored.file), /^would move .* to active lib stored:/);
    assert.match(out, /^Would move 2 ledgers\.$/m);
  });
}

test('a task list read leaves the old task list as it was, so migrate --active from another repo still moves the .claude/ledger.md it names', async (t) => {
  const { h, app, key, read } = setup(t, 'file');
  const unmoved = legacyWorktree(h, app, 'unmoved');
  const lib = repository(h, path.join(h, 'repos/lib'));
  const oldList = path.join(h, '.claude/ledgers.json');
  const text = JSON.stringify([{ repo: key, slug: 'unmoved', path: unmoved.file, branch: 'me/unmoved', status: 'active', main: app, created: '2026-10-01T00:00:00.000Z', updated: '2026-10-01T00:00:00.000Z' }]);
  writeFileSync(oldList, text);

  ok(await runInProcess(h, lib, 'list'));
  assert.equal(readFileSync(oldList, 'utf8'), text);

  assert.match(lineWith(ok(await migrate(h, lib)), unmoved.file), /^moved .* to active app unmoved:/);
  assert.deepEqual(read((store) => store.active.byWorktree(unmoved.folder)), { repo: key, slug: 'unmoved' });
  assert.equal(readFileSync(oldList, 'utf8'), text);
});

test("migrate --active never moves a main checkout's own .claude/ledger.md, though the old task list names it", async (t) => {
  const { h, app, key } = setup(t, 'file');
  const own = path.join(app, '.claude/ledger.md');
  mkdirSync(path.dirname(own), { recursive: true });
  writeFileSync(own, ledgerText({ slug: 'own' }));
  writeFileSync(path.join(h, '.claude/ledgers.json'), JSON.stringify([{ repo: key, slug: 'own', path: own, branch: 'main', status: 'active', main: app, created: '2026-10-01T00:00:00.000Z', updated: '2026-10-01T00:00:00.000Z' }]));

  const out = ok(await migrate(h, h));

  assert.match(out, /^Moved 0 ledgers\.$/m);
  assert.equal(existsSync(own), true);
});

test('migrate --active leaves a ledger whose heading names no slug, and exits 6, as a person must name its task', async (t) => {
  const { h, app } = setup(t, 'file');
  const { file } = legacyWorktree(h, app, 'nameless', '## Goal\nA goal.\n');

  const ran = await migrate(h, app);

  assert.equal(ran.status, 6, ran.stderr);
  assert.match(lineWith(ran.stdout, file), /^left .*: its heading names no task slug/);
  assert.equal(existsSync(file), true);
});

test('migrate --active takes no --to, --from, --repo-ids, --records or --remove-source', async (t) => {
  const h = home(t);
  for (const other of [['--to', 'sqlite'], ['--from', 'file'], ['--repo-ids'], ['--records'], ['--remove-source']]) {
    const ran = await migrate(h, h, ...other);
    assert.notEqual(ran.status, 0, other.join(' '));
    assert.match(ran.stderr, /cannot be used with/);
  }
});

test('ledger store migrate --help shows the --active example', async (t) => {
  assert.match(ok(await runInProcess(home(t), REPO, 'store', 'migrate', '--help')), /ledger store migrate --active --dry-run +\S/);
});

/** Runs migrateActive in this process on the file store of `h`, changed by `change`; gives its lines, how many it left, and how many of those wait for a person. */
function migrateWith(t: TestContext, h: string, cwd: string, change: (store: LedgerStore) => LedgerStore) {
  asCli(t, h);
  const lines: string[] = [];
  const { left, forOperator } = migrateActive(change(fileStore(ledgerPaths(h))), { dryRun: false, cwd, home: h }, (text) => lines.push(text));
  return { left, forOperator, out: lines.join('\n') };
}

test('migrate --active keeps a .claude/ledger.md that changed after its record was written, says so, and leaves it for a person to merge', (t) => {
  const { h, app, key, read } = setup(t, 'file');
  const { file } = legacyWorktree(h, app, 'task');
  const edited = `${readFileSync(file, 'utf8')}- An edit made while the move ran.\n`;

  const { left, forOperator, out } = migrateWith(t, h, app, (store) => ({
    ...store,
    active: {
      ...store.active,
      create: (repo, slug, text) => {
        const created = store.active.create(repo, slug, text);
        writeFileSync(file, edited);
        return created;
      },
    },
  }));

  assert.equal(left, 1, out);
  assert.equal(forOperator, 1, out);
  assert.match(lineWith(out, file), /^left /);
  assert.equal(readFileSync(file, 'utf8'), edited);
  assert.ok(read((store) => store.active.has(key, 'task')));
});

test('migrate --active stops with exit 6 when the active record does not read back as written, for a person to compare by hand', (t) => {
  const { h, app } = setup(t, 'file');
  const { file, markdown } = legacyWorktree(h, app, 'task');

  assert.throws(
    () =>
      migrateWith(t, h, app, (store) => {
        let created = false;
        return {
          ...store,
          active: {
            ...store.active,
            create: (repo, slug, text) => (created = store.active.create(repo, slug, text)),
            read: (repo, slug) => {
              const stored = store.active.read(repo, slug);
              return created && stored !== undefined ? { ...stored, text: 'another text' } : stored;
            },
          },
        };
      }),
    (error) => error instanceof Failure && error.exitCode === 6 && /Compare the two by hand\./.test(error.message),
  );
  assert.equal(readFileSync(file, 'utf8'), markdown);
});

test('migrate --active keeps a .claude/ledger.md whose lock a writer holds after its record is committed, and says so', (t) => {
  const { h, app, key, read } = setup(t, 'file');
  const { file, markdown } = legacyWorktree(h, app, 'task');
  // As an older ledger holds it from its read to its write of the file.
  const heldByWriter = (): void => writeFileSync(`${file}.lock`, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }));
  limitLockWaits(Date.now() + 2_000);
  t.after(() => limitLockWaits(Infinity));

  const { left, forOperator, out } = migrateWith(t, h, app, (store) => ({
    ...store,
    commit: () => heldByWriter(),
  }));

  assert.equal(left, 1, out);
  assert.equal(forOperator, 0, 'a lock clears by itself');
  assert.match(lineWith(out, file), /^left .*lock/);
  assert.equal(readFileSync(file, 'utf8'), markdown);
  assert.ok(read((store) => store.active.has(key, 'task')));
});

test('migrate --active keeps a .claude/ledger.md whose record the store could not commit, and says so', (t) => {
  const { h, app, key, read } = setup(t, 'file');
  const { file, markdown } = legacyWorktree(h, app, 'task');

  const { left, forOperator, out } = migrateWith(t, h, app, (store) => ({
    ...store,
    commit: () => {
      throw new Error('the commit failed in the test');
    },
  }));

  assert.equal(left, 1, out);
  assert.equal(forOperator, 0, 'a rerun may commit it');
  assert.match(lineWith(out, file), /^left .*the commit failed in the test/);
  assert.equal(readFileSync(file, 'utf8'), markdown);
  assert.ok(read((store) => store.active.has(key, 'task')));
});

test('migrate --active keeps a .claude/ledger.md whose record the store refuses to commit until a person clears the clone, and leaves it for that person', (t) => {
  const { h, app, key, read } = setup(t, 'file');
  const { file, markdown } = legacyWorktree(h, app, 'task');

  const { left, forOperator, out } = migrateWith(t, h, app, (store) => ({
    ...store,
    commit: () => {
      throw new SyncProblem('allowlist', 'notes.txt in the clone is not a ledger.');
    },
  }));

  assert.equal(left, 1, out);
  assert.equal(forOperator, 1, out);
  assert.match(lineWith(out, file), /^left .*notes\.txt in the clone is not a ledger\./);
  assert.equal(readFileSync(file, 'utf8'), markdown);
  assert.ok(read((store) => store.active.has(key, 'task')));
});

// Git storage too: the record the first store wrote is committed as it closes, and the rerun's commit expects it.
for (const storage of ['file', 'memory', 'git'] as const) {
  test(`${storage} store: a rerun of migrate --active after one that wrote the record but kept the file removes the file, and keeps the record`, async (t) => {
    const { h, app, key, read, migrateHere } = setup(t, storage);
    const { folder, file, markdown } = legacyWorktree(h, app, 'task');
    const text = renderRecord({ ...parseRecord(markdown), worktree: folder, host: THIS_HOST });
    const store = matrixStore(h, storage);
    store.active.write(key, 'task', text);
    store.close?.();

    const out = ok(await migrateHere(app));

    assert.match(lineWith(out, file), /^moved /);
    assert.equal(existsSync(file), false);
    assert.equal(read((s) => s.active.read(key, 'task')?.text), text);
  });
}

test('migrate --active --dry-run reports the second of two ledgers with one slug as left, as the real run leaves it', async (t) => {
  const { h, app } = setup(t, 'file');
  const lib = repository(h, path.join(h, 'repos/lib'));
  git(h, app, 'remote', 'set-url', 'origin', path.join(h, 'remotes/shared.git'));
  git(h, lib, 'remote', 'set-url', 'origin', path.join(h, 'remotes/shared.git'));
  const first = legacyWorktree(h, app, 'fix');
  const second = legacyWorktree(h, lib, 'fix');
  const entry = (main: string) => ({ repo: 'x', slug: 'fix', branch: '', status: 'active', main, created: '2026-10-01T00:00:00.000Z', updated: '2026-10-01T00:00:00.000Z' });
  writeFileSync(path.join(h, '.claude/ledgers.json'), JSON.stringify([{ ...entry(app), path: first.file }, { ...entry(lib), path: second.file }]));

  const dry = await migrate(h, h, '--dry-run');
  const real = await migrate(h, h);

  for (const ran of [dry, real]) {
    assert.equal(ran.status, 6, ran.stdout);
    assert.match(ran.stdout, /^Left 1 ledger in \.claude\/ledger\.md/m);
  }
});

test('migrate --active leaves, and reports, a .claude/ledger.md an old task list entry names in a folder that is no linked worktree', async (t) => {
  const { h, app, key, read } = setup(t, 'file');
  const folder = worktreeOf(app, 'pruned');
  mkdirSync(path.join(folder, '.claude'), { recursive: true });
  const file = path.join(folder, '.claude/ledger.md');
  const markdown = ledgerText({ slug: 'pruned' });
  writeFileSync(file, markdown);
  writeFileSync(path.join(h, '.claude/ledgers.json'), JSON.stringify([{ repo: key, slug: 'pruned', path: file, branch: '', status: 'active', main: app, created: '2026-10-01T00:00:00.000Z', updated: '2026-10-01T00:00:00.000Z' }]));

  const ran = await migrate(h, h);

  assert.equal(ran.status, 1, ran.stdout);
  assert.match(lineWith(ran.stdout, file), /^left .*no linked git worktree/);
  assert.equal(readFileSync(file, 'utf8'), markdown);
  assert.equal(read((store) => store.active.has(key, 'pruned')), false);
});

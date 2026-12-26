import assert from 'node:assert/strict';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { LedgerCollection, LedgerStore } from '../tools/ledger/store.js';
import { fakeRepository, fakeWorktreeTask, home, ledgerText, ok, repoKeyOf, runInProcessWith, useFakeGit, worktreeOf } from './ledger-core-fixtures.js';
import { memoryStore } from './memory-store.js';

/** Two repos, app and web, in a memory store, and `lists`, each repo a run lists the records of as <place> <repo key>. */
function twoRepos(t: TestContext) {
  const h = home(t);
  const fake = useFakeGit(t);
  const app = fakeRepository(fake, h, path.join(h, 'repos/app'));
  const web = fakeRepository(fake, h, path.join(h, 'repos/web'));
  const store = memoryStore({ home: h, hostLabels: true });
  const lists: string[] = [];
  const noted = <C extends LedgerCollection>(place: string, records: C): C => ({ ...records, list: (repo: string) => (lists.push(`${place} ${repo}`), records.list(repo)) });
  const given: LedgerStore = { ...store, active: noted('active', store.active), backlog: noted('backlog', store.backlog), archive: noted('archive', store.archive) };
  const run = (...args: string[]) => runInProcessWith(h, app, { store: given }, ...args);
  const active = (main: string, slug: string) => fakeWorktreeTask(fake, h, main, { slug }, { store });
  return { app, web, key: repoKeyOf(app), webKey: repoKeyOf(web), store, run, active, lists };
}

test('claim, touch, park and unpark of an active task read only the active records of its repo', async (t) => {
  const { app, web, key, webKey, store, run, active, lists } = twoRepos(t);
  active(app, 'fix-login');
  active(web, 'fix-login');
  store.backlog.write(webKey, 'later', ledgerText({ slug: 'later', main: web }));
  store.archive.write(key, '2026-11-01-fix-login', ledgerText({ slug: 'fix-login', main: app }));

  for (const args of [['claim', 'fix-login', '--session', 's1'], ['touch', 'fix-login', '--session', 's1'], ['park', 'fix-login', '--reason', 'waits'], ['unpark', 'fix-login']]) {
    lists.length = 0;
    ok(await run('task', ...args));
    assert.deepEqual([...new Set(lists)], [`active ${key}`], args[0]);
  }
  assert.doesNotMatch(store.active.read(webKey, 'fix-login')!.text, /^- (claim|status):/m, 'the task of the other repo stays as it is');
});

test('a backlog task is found with no read of the archive or another repo', async (t) => {
  const { app, web, key, store, run, active, lists } = twoRepos(t);
  active(web, 'later');
  store.backlog.write(key, 'later', ledgerText({ slug: 'later', main: app }));
  ok(await run('task', 'park', 'later', '--reason', 'waits'));
  assert.deepEqual([...new Set(lists)], [`backlog ${key}`]);
  assert.match(store.backlog.read(key, 'later')!.text, /^- status: parked/m);
});

test('a task is found by the slug its text names and under an old key of its repo, as among all tasks', async (t) => {
  const { app, key, store, run } = twoRepos(t);
  store.aliases.add('github.com/me/old-app', key);
  store.active.write('github.com/me/old-app', 'file-name', ledgerText({ slug: 'own-slug', main: app, worktree: worktreeOf(app, 'own-slug') }));
  const refused = await run('task', 'claim', 'own-slug', '--session', 's1');
  assert.match(refused.stderr, /own-slug is active in/, 'the task is found, and refused only as its worktree is not here');
  assert.match((await run('task', 'claim', 'file-name', '--session', 's1')).stderr, /No task ledger has the slug file-name/);
});

test('a slug its repo has only in the archive, or not at all, is refused as before, after every record is read', async (t) => {
  const { app, key, webKey, web, store, run, active, lists } = twoRepos(t);
  active(web, 'elsewhere');
  store.archive.write(key, '2026-11-01-gone', ledgerText({ slug: 'gone', main: app }));
  assert.match((await run('task', 'claim', 'gone', '--session', 's1')).stderr, /it is retired/);
  assert.match((await run('task', 'park', 'elsewhere', '--reason', 'x')).stderr, /No task ledger has the slug elsewhere/);
  assert.ok(lists.includes(`active ${webKey}`) && lists.includes(`archive ${key}`));
});

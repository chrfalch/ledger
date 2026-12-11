import assert from 'node:assert/strict';
import test from 'node:test';
import { findTasks } from '../tools/ledger/tasks.js';
import { noSqlite } from './ledger-core-fixtures.js';
import { PROCESSES, ROUNDS, setup, ledgerAsync, together, shown } from './ledger-core-concurrency-shared.js';

for (const storage of ['file', 'sqlite'] as const) {
  const skip = storage === 'sqlite' && noSqlite;

  test(`${storage} store: of ${PROCESSES} ledger task runs at once with one slug, exactly one makes the task and the others fail without writing`, { skip }, async (t) => {
    const { h, app, key, inStore } = setup(t, storage);
    for (let round = 0; round < ROUNDS; round++) {
      const slug = `same-${round}`;
      const runs = await together(PROCESSES, (index) => ledgerAsync(h, app, 'task', 'new', slug, '--goal', `Goal of run ${index}.`));
      const made = runs.flatMap((run, index) => (run.status === 0 ? [index] : []));
      assert.equal(made.length, 1, `round ${round}: one run makes the task\n${shown(runs)}`);
      for (const run of runs.filter(({ status }) => status !== 0)) {
        assert.equal(run.status, 1, run.stderr);
        assert.match(run.stderr, new RegExp(`A backlog task ${slug} already exists`));
      }
      inStore((store) => {
        assert.match(store.backlog.read(key, slug)?.text ?? '', new RegExp(`Goal of run ${made[0]}\\.`), 'the ledger is the one of the run that succeeded');
      });
    }
  });

  test(`${storage} store: ${PROCESSES} ledger task runs at once with distinct slugs leave every ledger in the backlog and in the task list`, { skip }, async (t) => {
    const { h, app, key, inStore } = setup(t, storage);
    for (let round = 0; round < ROUNDS; round++) {
      const slugs = Array.from({ length: PROCESSES }, (_, index) => `task-${round}-${index}`);
      const runs = await together(PROCESSES, (index) => ledgerAsync(h, app, 'task', 'new', slugs[index]));
      assert.deepEqual(runs.map(({ status }) => status), slugs.map(() => 0), shown(runs));
      inStore((store) => {
        const listed = new Set(store.backlog.list(key).map(({ name }) => name));
        const tasks = new Set(findTasks(store).map(({ slug }) => slug));
        for (const slug of slugs) {
          assert.ok(listed.has(slug), `round ${round}: ${slug} is in the backlog`);
          assert.ok(tasks.has(slug), `round ${round}: ${slug} is in the task list`);
        }
      });
    }
  });
}

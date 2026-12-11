import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { ledger, noSqlite, ok } from './ledger-core-fixtures.js';
import { type Storage, PROCESSES, ROUNDS, setup, ledgerAsync, together, shown } from './ledger-core-concurrency-shared.js';

/** Each line of the meter log of `slug`, or each row the database keeps of it, as written: no read dedupes them. */
function meterLines(h: string, storage: Storage, key: string, slug: string): string[] {
  if (storage === 'file') return readFileSync(path.join(h, '.claude/ledger-meter', encodeURIComponent(key), `${slug}.jsonl`), 'utf8').split('\n').filter((line) => line !== '');
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(path.join(h, '.claude/ledgers.db'), { readOnly: true });
  try {
    return db.prepare('SELECT event FROM meter_events WHERE repo = ? AND slug = ?').all(key, slug).map((row) => String((row as { event: unknown }).event));
  } finally {
    db.close();
  }
}

for (const storage of ['file', 'sqlite'] as const) {
  const skip = storage === 'sqlite' && noSqlite;

  test(`${storage} store: of ${PROCESSES} meter appends of one question at once, exactly one adds it, and the log holds it once`, { skip }, async (t) => {
    const { h, app, key } = setup(t, storage);
    ok(ledger(h, app, 'task', 'new', 'idea'));
    for (let round = 0; round < ROUNDS; round++) {
      const asked = `2030-06-15T12:0${round}:00.000Z`;
      const runs = await together(PROCESSES, () => ledgerAsync(h, app, 'task', 'meter', 'question', '--task', 'idea', '--asked', asked));
      assert.deepEqual(runs.map(({ status, stderr }) => [status, stderr]), runs.map(() => [0, '']), shown(runs));
      assert.equal(runs.filter(({ stdout }) => stdout.startsWith('Added the question')).length, 1, `round ${round}: one run adds the question\n${shown(runs)}`);
    }
    assert.equal(meterLines(h, storage, key, 'idea').length, ROUNDS, 'the log holds a question more than once');
  });

  test(`${storage} store: ledger parent add runs at once on one parent list every child`, { skip }, async (t) => {
    const { h, app, key, inStore } = setup(t, storage);
    const children = Array.from({ length: PROCESSES }, (_, index) => `part-${index}`);
    for (const slug of ['epic', ...children]) ok(ledger(h, app, 'task', 'new', slug));
    const runs = await together(PROCESSES, (index) => ledgerAsync(h, app, 'tree', 'add', 'epic', children[index]));
    assert.deepEqual(runs.map(({ status }) => status), children.map(() => 0), shown(runs));
    inStore((store) => {
      const parent = store.backlog.read(key, 'epic')?.text ?? '';
      for (const child of children) {
        assert.match(parent, new RegExp(`^- ${child}$`, 'm'), `epic lists ${child}`);
        assert.match(store.backlog.read(key, child)?.text ?? '', /^- parent: epic$/m, `${child} names its parent`);
      }
    });
  });
}

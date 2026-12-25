import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { newest, newestOf } from './activity-feed.js';

const scope = JSON.stringify(['a', 'b']);
const read = (only: string) => `SELECT rowid AS id, task, at FROM journal j WHERE task<>'c' ${only}`;
const times = 'SELECT rowid AS id, at FROM journal';

function journal(rows: [task: string, at: number | null][]) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE journal(task TEXT, at INTEGER)');
  const add = db.prepare('INSERT INTO journal VALUES (?,?)');
  for (const row of rows) add.run(...row);
  return db;
}
const both = (db: DatabaseSync, span: { before?: number; limit: number }) => [
  newestOf(db, times, 'j.rowid', read, scope, span, {}, ', id'), newest(db, read(''), scope, span, {}, ', id')];

test('the short way to the newest rows gives the same page as reading all of them', () => {
  // A fixed sequence, so a failure can be repeated.
  let seed = 7;
  const random = (n: number) => (seed = seed * 48271 % 2147483647) % n;
  // From one shared time to many, and from no entry out of scope to nearly all.
  for (const spread of [1, 5, 400, 100_000]) for (const other of [1, 2, 40]) for (const size of [0, 3, 30, 700]) {
    const db = journal(Array.from({ length: size }, () =>
      [random(other) ? ['c', 'gone'][random(2)] : 'ab'[random(2)], random(9) ? random(spread) : null]));
    for (const limit of [1, 2, 7]) for (const before of [undefined, 0, 1, Math.ceil(spread / 2)]) {
      const [short, full] = both(db, { before, limit });
      assert.deepEqual(short, full, JSON.stringify({ spread, other, size, limit, before }));
    }
    db.close();
  }
});

test('only the newest entries of a long journal are read in full', t => {
  const db = journal(Array.from({ length: 5000 }, (_, i) => ['a', i]));
  t.after(() => db.close());
  let looked = 0;
  db.function('look', task => { looked++; return task; });
  const page = newestOf(db, times, 'j.rowid', only => `SELECT look(task) AS task, at FROM journal j WHERE 1 ${only}`, scope, { limit: 50 });
  assert.equal(page.length, 51);
  assert.ok(looked < 1000, looked + ' rows read');
});

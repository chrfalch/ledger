import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { openFixture } from '../server/fixture.js';
import { handle, historyPage } from './recent.js';
import { answerNotice, postNotice, recordReceipt, see } from './work.js';

const space = 'canvas', task = 'shared-layout';
const question = { id: 'q', space, task, kind: 'question', message: 'Approve?' } as const;

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'receipt-'));
  const store = openFixture(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const s = { store, workFile: join(dir, 'work'), inboxFile: join(dir, 'pr'), handledFile: join(dir, 'handled') };
  return { s, path: s.workFile, page: () => historyPage(s, space, task, 'work').items };
}

test('question receipts require explicit reports and preserve first timestamps on retries', t => {
  const { s, path, page } = setup(t);
  let now = 1700000000000;
  t.mock.method(Date, 'now', () => now);
  postNotice(path, question);
  see(path, 1, () => true);
  assert.ok(!('receivedAt' in page()[0]));
  assert.throws(() => recordReceipt(path, space, task, 1, 'applied'), /received/);
  now++;
  recordReceipt(path, space, task, 1, 'received');
  assert.throws(() => recordReceipt(path, space, task, 1, 'applied'), /unanswered/);
  now++;
  answerNotice(path, 'q', 'private answer');
  handle(s, space, task, [{ source: 'work', cursor: 1 }]);
  assert.ok(!('appliedAt' in page()[0]));
  now++;
  recordReceipt(path, space, task, 1, 'applied');
  now++;
  postNotice(path, question);
  answerNotice(path, 'q', 'private answer');
  recordReceipt(path, space, task, 1, 'received');
  recordReceipt(path, space, task, 1, 'applied');
  const [row] = historyPage(s, 'release', task, 'conversations').items;
  assert.deepEqual([row.sentAt, row.receivedAt, row.answeredAt, row.appliedAt], [now-4, now-3, now-2, now-1]);
  assert.equal(row.wait, 'handled');
  assert.doesNotMatch(JSON.stringify(row), /private answer/);
});

test('only exact worker references can acknowledge instructions', t => {
  const { path, page } = setup(t);
  assert.throws(() => recordReceipt(path, space, task, 1, 'received'));
  assert.ok(!existsSync(path));
  postNotice(path, { ...question, kind: 'instruction' });
  postNotice(path, { ...question, id: 'ready', kind: 'ready' });
  for (const cursor of [0, 1.5, 2, 3, NaN]) assert.throws(() => recordReceipt(path, space, task, cursor, 'received'));
  assert.throws(() => recordReceipt(path, 'release', task, 1, 'received'));
  assert.throws(() => recordReceipt(path, space, 'keyboard', 1, 'received'));
  assert.throws(() => recordReceipt(path, space, task, 1, 'seen' as 'received'));
  assert.throws(() => recordReceipt(path, space, task, 1, 'applied'));
  recordReceipt(path, space, task, 1, 'received');
  recordReceipt(path, space, task, 1, 'applied');
  const [ready, instruction] = page();
  assert.ok(ready.sentAt && !('receivedAt' in ready));
  assert.ok(instruction.receivedAt && instruction.appliedAt && !('answeredAt' in instruction));
  assert.ok(!instruction.seen && !instruction.handled);
});

test('legacy reads and retries leave unknown times absent, new writes stamp only new facts', t => {
  const { path, page } = setup(t);
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE notices(cursor INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
    space TEXT NOT NULL, task TEXT NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL,
    seen INTEGER NOT NULL DEFAULT 0, answer TEXT) STRICT;
    INSERT INTO notices VALUES(1,'q','canvas','shared-layout','question','Approve?',1,'secret'),
      (2,'new','canvas','shared-layout','question','Next?',0,NULL)`);
  db.close();
  assert.equal(page()[1].answered, true);
  recordReceipt(path, space, task, 1, 'received');
  recordReceipt(path, space, task, 1, 'applied');
  postNotice(path, question);
  answerNotice(path, 'q', 'secret');
  answerNotice(path, 'new', 'secret');
  const [fresh, old] = page();
  assert.ok(old.appliedAt && !('sentAt' in old) && !('answeredAt' in old));
  assert.ok(fresh.answeredAt && !('receivedAt' in fresh));
  assert.doesNotMatch(JSON.stringify(page()), /secret/);
});

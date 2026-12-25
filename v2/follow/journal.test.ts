import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { allDiagnostics, changes, clearChanges, restoreChanges } from '../server/changes.js';
import { inbox } from '../server/inbox.js';
import { openFixture } from '../server/fixture.js';
import { readJournal } from './journal.js';
import { FollowStore, type Observation } from './store.js';

const ref = { repo: 'team/project', repoId: 'team', number: 9 };
const task = 'shared-layout';
const obs = (at: number, more: Partial<Observation> = {}): Observation =>
  ({ at, state: 'open', head: '123456789', checks: 'SUCCESS', reviews: 'a', comments: 'c' + at, ...more });

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'journal-'));
  const store = openFixture(dir);
  const file = (name: string) => join(dir, name);
  const sources = { store, inboxFile: file('pr'), workFile: file('work'), handledFile: file('handled') };
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  // Each write opens the file again, like the observer process does.
  function write(run: (follow: FollowStore, db: DatabaseSync) => void, path = sources.inboxFile) {
    const db = new DatabaseSync(path);
    try { run(new FollowStore(db), db); } finally { db.close(); }
  }
  // What a process that never read this file would answer.
  function matches(message: string) {
    const copy = file('fresh-' + Math.random());
    copyFileSync(sources.inboxFile, copy);
    const fresh = { ...sources, inboxFile: copy };
    assert.deepEqual(changes(sources), changes(fresh), message);
    assert.deepEqual(changes(sources, task, 'canvas'), changes(fresh, task, 'canvas'), message);
    assert.deepEqual(allDiagnostics(sources), allDiagnostics(fresh), message);
  }
  const last = () => changes(sources)!.spaces.find(s => s.space === 'canvas')?.items.find(i => i.task === task)?.pr;
  return { sources, file, write, matches, last };
}

// Only journal rows name their changes. The followed PR itself does not.
function parsedRows(t: TestContext, run: () => void) {
  const parse = t.mock.method(JSON, 'parse');
  run();
  const rows = parse.mock.calls.filter(call => /"changes":\[/.test(String(call.arguments[0]))).length;
  parse.mock.restore();
  return rows;
}

test('a poll parses only the journal rows that arrived after the last one', t => {
  const { sources, write } = setup(t);
  write(f => { f.follow(ref, task); for (let at = 1; at <= 40; at++) f.observe(ref, obs(at)); });
  changes(sources);
  assert.equal(parsedRows(t, () => changes(sources)), 0);
  write(f => f.observe(ref, obs(41)));
  assert.equal(parsedRows(t, () => changes(sources)), 1);
  assert.equal(parsedRows(t, () => changes(sources)), 0);
  // The log shows at most 60 rows. It reads those and no others.
  write(f => { for (let at = 42; at <= 200; at++) f.observe(ref, obs(at)); });
  changes(sources);
  const spaces = sources.store.listSpaces().length;
  assert.ok(parsedRows(t, () => allDiagnostics(sources)) <= 60 * spaces);
});

test('rows from another process appear in the next poll', t => {
  const { sources, write, matches, last } = setup(t);
  write(f => { f.follow(ref, task); f.observe(ref, obs(1)); f.observe(ref, obs(2)); });
  const before = last()!;
  const { status, stderr } = spawnSync(process.execPath, ['-e', `const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec("INSERT INTO github_changes(kind,body) SELECT kind,json_set(body,'$.observation.at',9) FROM github_changes ORDER BY cursor DESC LIMIT 1")`,
  sources.inboxFile], { encoding: 'utf8' });
  assert.equal(status, 0, stderr);
  assert.equal(last(), before + 1);
  matches('after another process');
});

test('a replaced, restored or rolled back journal is read again', t => {
  const { sources, file, write, matches, last } = setup(t);
  write(f => { f.follow(ref, task); for (let at = 1; at <= 3; at++) f.observe(ref, obs(at)); });
  copyFileSync(sources.inboxFile, file('backup'));
  write(f => { for (let at = 4; at <= 9; at++) f.observe(ref, obs(at)); });
  assert.equal(last(), 10);

  // An older copy written into the same file, then other news at the same cursors.
  copyFileSync(file('backup'), sources.inboxFile);
  assert.equal(last(), 4);
  matches('shorter');
  write(f => { for (let at = 20; at <= 29; at++) f.observe(ref, obs(at, { checks: at % 2 ? 'PENDING' : 'SUCCESS' })); });
  matches('grown again');

  // Another file under the same name, with the same number of rows.
  write(f => { f.follow(ref, 'keyboard'); for (let at = 1; at <= 13; at++) f.observe(ref, obs(at)); }, file('other'));
  renameSync(file('other'), sources.inboxFile);
  matches('replaced');
  assert.equal(last(), undefined);

  // Rows read inside a write that did not happen.
  write((f, db) => {
    db.exec('BEGIN IMMEDIATE');
    f.observe(ref, obs(50, { state: 'merged' }));
    const size = readJournal(db).facts.size;
    db.exec('ROLLBACK');
    assert.equal(readJournal(db).facts.size, size - 1);
    f.observe(ref, obs(51));
  });
  matches('rolled back');
});

test('a new event ends or repeats earlier ones that were already read', t => {
  const { sources, write, matches } = setup(t);
  const shown = () => changes(sources, task, 'canvas')!.details.map(d => d.changes);
  const same = { comments: 'same' };
  write(f => { f.follow(ref, task); f.observe(ref, obs(1, same)); f.observe(ref, obs(2, { ...same, checks: 'PENDING' })); });
  shown();
  // The rerun passes again, so it adds nothing to the result before it.
  write(f => f.observe(ref, obs(3, same)));
  assert.deepEqual(shown(), [undefined]);
  matches('rerun');
  write(f => f.observe(ref, obs(4)));
  assert.deepEqual(shown(), [undefined, ['comments']]);
  // The merge covers everything before it.
  write(f => f.observe(ref, obs(5, { comments: 'c4', state: 'merged' })));
  assert.deepEqual(shown(), [['state']]);
  matches('merged');
});

test('receipts, undo and links are read on every poll', t => {
  const { sources, write, matches, last } = setup(t);
  write(f => { f.follow(ref, task); f.observe(ref, obs(1)); f.observe(ref, obs(2)); });
  const { undo } = clearChanges(sources, { space: 'canvas', items: [{ task, work: 0, pr: last()! }] });
  assert.equal(last(), undefined);
  matches('read');
  restoreChanges(sources, undo);
  assert.equal(last(), 3);
  write(f => f.markRead('operator', 3));
  assert.equal(last(), 2);
  // A new link shows only what arrived after it.
  const other = { ...ref, number: 10 };
  write(f => { f.register(other, obs(1)); f.observe(other, obs(2)); });
  sources.store.applyPrRequirement({ action: 'link-pr', operation: 'link', spaceId: 'canvas', taskId: task, revision: 0,
    kind: 'tracking', pr: { ...other, forge: 'github.com' } }, () => 6);
  assert.equal(last(), 2);
  write(f => f.observe(other, obs(3)));
  assert.equal(last(), 7);
  matches('linked');
  assert.equal(inbox(sources).updates.find(u => u.task === task)?.lines.length, 2);
});

test('only the files used last stay in memory', t => {
  const { file, write } = setup(t);
  const read = (name: string) => { let journal; write((_, db) => { journal = readJournal(db); }, file(name)); return journal; };
  const first = read('0');
  assert.equal(read('0'), first);
  for (let i = 1; i <= 4; i++) read(String(i));
  assert.notEqual(read('0'), first);
});

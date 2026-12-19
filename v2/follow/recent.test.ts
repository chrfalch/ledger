import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { openFixture } from '../server/fixture.js';
import { answerNotice, pending, postNotice, see } from './work.js';
import { FollowStore } from './store.js';
import { handle, recent, historyPage, replayWait } from './recent.js';

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'recent-'));
  const store = openFixture(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, workFile: join(dir, 'work'), inboxFile: join(dir, 'pr'), handledFile: join(dir, 'handled') };
}

const task = 'shared-layout';
const question = { id: 'q', task, space: 'canvas', kind: 'question', message: 'Approve?' } as const;
const work = { source: 'work', cursor: 1 } as const;

test('seen questions remain available across placements, handling never answers or clears another notice', t => {
  const s = setup(t);
  assert.deepEqual(recent(s, 'canvas', task), []);
  assert.ok(!existsSync(s.handledFile) && !existsSync(s.workFile) && !existsSync(s.inboxFile));
  postNotice(s.workFile, question);
  postNotice(s.workFile, { ...question, id: 'second', kind: 'instruction' });
  postNotice(s.workFile, { ...question, id: 'hidden', space: 'unplaced' });
  see(s.workFile, 1, () => true);
  const second = { ...work, cursor: 2 };
  assert.throws(() => handle(s, 'canvas', task, [second,work]), /unanswered/);
  assert.equal(pending(s.workFile).questions, 2);
  assert.equal(existsSync(s.handledFile), false);
  assert.equal(recent(s, 'canvas', task)[1].answered, false);
  answerNotice(s.workFile, 'q', 'private answer');
  for (let i = 0; i < 2; i++) assert.deepEqual(handle(s, 'release', task, [work,work]), { handled: 1 });
  assert.equal(statSync(s.handledFile).mode & 0o777, 0o600);
  const rows = recent(s, 'canvas', task);
  assert.deepEqual(rows.map(e => [e.cursor,e.seen,e.handled]), [[2,false,false],[1,true,true]]);
  assert.equal(rows[1].answered, true);
  assert.equal(rows[1].noticeId, 'q');
  assert.doesNotMatch(JSON.stringify(rows), /private answer/);
  assert.throws(() => handle(s, 'canvas', task, [{ ...work, cursor: 3 }]), /Unknown/);
  assert.throws(() => handle(s, 'canvas', 'keyboard', [second]), /Unknown/);
  assert.throws(() => recent(s, 'release', 'keyboard'), /Unknown/);
  assert.throws(() => recent(s, 'canvas', task, 0), /limit/);
  handle(s, 'canvas', task, [second]);
  assert.equal(recent(s, 'canvas', task)[0].seen, false);
});

test('PR history uses per-task receipts, excludes standalone PRs, caps each journal separately', t => {
  const s = setup(t);
  const db = new DatabaseSync(s.inboxFile);
  const follow = new FollowStore(db);
  const ref = { repo: 'team/project', repoId: 'team', number: 9 };
  const obs = { at: 1, state: 'open', head: 'abc', checks: 'unknown', reviews: 'private', comments: 'private' } as const;
  follow.follow(ref);
  follow.observe(ref, obs);
  follow.follow(ref, task);
  follow.follow(ref, 'keyboard');
  follow.observe(ref, { ...obs, at: 2, head: 'def' });
  follow.gap(ref, 3);
  follow.markRead('operator', 5);
  db.prepare('INSERT INTO github_reads(reader,cursor) VALUES (?,?)').run('task:keyboard', 6);
  db.close();
  postNotice(s.workFile, question);
  const pr = { source: 'pr', cursor: 6 } as const;
  assert.throws(() => handle(s, 'canvas', task, [pr, { ...pr, cursor: 2 }]), /Unknown/);
  assert.throws(() => handle(s, 'canvas', task, [pr, { ...pr, cursor: 7 }]), /Unknown/);
  assert.equal(recent(s, 'canvas', task, 1).length, 2);
  handle(s, 'canvas', task, [pr]);
  const rows = recent(s, 'release', task);
  assert.deepEqual(rows.map(e => [e.cursor,e.seen,e.handled]), [[1,false,false],[6,false,true],[5,true,false]]);
  assert.equal(rows[1].url, 'https://github.com/team/project/pull/9');
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  const sister = recent(s, 'canvas', 'keyboard');
  assert.deepEqual(sister.map(e => [e.seen,e.handled]), [[true,false],[true,false]]);
  assert.throws(() => handle({ ...s, handledFile: s.workFile }, 'canvas', task, [pr]), /dedicated/);
});

test('history filters before paging and never returns private IDs or answers', t => {
  const s = setup(t);
  postNotice(s.workFile, question);
  see(s.workFile, 1, () => true);
  for (let i = 0; i < 25; i++) postNotice(s.workFile, { ...question, id: 'private-' + i, kind: 'ready' });
  const first = historyPage(s, 'canvas', task, 'work');
  assert.equal(first.items.length, 20);
  assert.equal(first.before, 7);
  const second = historyPage(s, 'canvas', task, 'work', first.before!);
  assert.deepEqual(second.items.map(i => i.cursor), [6,5,4,3,2,1]);
  assert.equal(second.before, null);
  assert.equal(historyPage(s, 'canvas', task, 'questions').items[0].seen, true);
  answerNotice(s.workFile, question.id, 'private reply');
  assert.equal(historyPage(s, 'canvas', task, 'questions').items.length, 0);
  const conversation = historyPage(s, 'canvas', task, 'conversations');
  assert.equal(conversation.items[0].answered, true);
  assert.doesNotMatch(JSON.stringify([conversation, first]), /private|noticeId|digest/);
  assert.throws(() => historyPage(s, 'canvas', task, 'work', -1));
});

test('wait replay joins exact answers and receipts without mutating a shared question', t => {
  const s = setup(t);
  const replay = () => replayWait(s, 'canvas', task, 1);
  assert.throws(replay, /Unknown question/);
  assert.ok(!existsSync(s.workFile));
  postNotice(s.workFile, question);
  postNotice(s.workFile, { ...question, id: 'again' });
  postNotice(s.workFile, { ...question, id: 'note', kind: 'instruction' });
  const page = () => historyPage(s, 'release', task, 'conversations').items;
  assert.equal(replay().wait, 'awaiting-answer');
  assert.equal(replay().answer, null);
  assert.equal(page()[0].wait, undefined);
  assert.equal(page()[2].wait, 'awaiting-answer');
  see(s.workFile, 1, () => true);
  answerNotice(s.workFile, 'again', 'other');
  assert.equal(replay().wait, 'awaiting-answer');
  answerNotice(s.workFile, 'q', 'private answer');
  assert.equal(page()[2].wait, 'answered');
  assert.ok(!existsSync(s.handledFile));
  handle(s, 'canvas', task, [work]);
  const before = pending(s.workFile);
  assert.deepEqual(replay(), { space: 'canvas', task, cursor: 1, question: 'Approve?',
    answer: 'private answer', wait: 'handled', seen: true });
  assert.deepEqual(page().map(i => i.wait), [undefined, 'answered', 'handled']);
  assert.doesNotMatch(JSON.stringify(page()), /private answer|other/);
  assert.throws(() => replayWait(s, 'release', task, 1), /Unknown question/);
  assert.throws(() => replayWait(s, 'canvas', 'keyboard', 1), /Unknown question/);
  assert.throws(() => replayWait(s, 'canvas', task, 3), /Unknown question/);
  assert.throws(() => replayWait(s, 'canvas', task, 0), /Invalid wait/);
  assert.deepEqual(pending(s.workFile), before);
});

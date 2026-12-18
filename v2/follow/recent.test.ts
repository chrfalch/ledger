import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { openFixture } from '../server/fixture.js';
import { answerNotice, pending, postNotice, see } from './work.js';
import { FollowStore } from './store.js';
import { handle, recent } from './recent.js';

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

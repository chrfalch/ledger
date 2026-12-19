import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { handle, recent } from '../follow/recent.js';
import { FollowStore, type Observation } from '../follow/store.js';
import { answerNotice, postNotice } from '../follow/work.js';
import { changes } from './changes.js';
import { openFixture } from './fixture.js';

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'changes-'));
  const store = openFixture(dir);
  const sources = { store, inboxFile: join(dir, 'pr'), workFile: join(dir, 'work'), handledFile: join(dir, 'handled') };
  const db = new DatabaseSync(sources.inboxFile);
  t.after(() => { db.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { sources, follow: new FollowStore(db) };
}
const task = 'shared-layout';
const ref = { repo: 'team/project', repoId: 'team', number: 9 };
const obs: Observation = { at: 1, state: 'open', head: '123456789', checks: 'SUCCESS', draft: true,
  reviews: 'private', comments: 'private', reviewStates: ['COMMENTED'], reviewFingerprints: ['a'.repeat(64)] };

test('agent and sheet share typed updates and task-scoped handling without exposing private content', t => {
  const { sources, follow } = setup(t);
  follow.follow(ref, task);
  follow.follow(ref, 'keyboard');
  follow.observe(ref, obs);
  follow.observe(ref, { ...obs, at: 2, draft: false, reviews: 'changed',
    reviewStates: ['COMMENTED', 'APPROVED'], reviewFingerprints: ['a'.repeat(64), 'b'.repeat(64)] });
  follow.gap(ref, 3);
  const q = { id: 'private', kind: 'question', space: 'canvas', message: 'Ship?', task } as const;
  postNotice(sources.workFile, q);
  assert.equal(changes(sources, task, 'canvas')!.details[0].answered, false);
  answerNotice(sources.workFile, q.id, 'private reply');
  handle(sources, 'canvas', task, [{ source: 'work', cursor: 1 }, { source: 'pr', cursor: 4 }]);
  const sheet = changes(sources, task, 'release')!;
  assert.equal(sheet.references, undefined);
  const [question, first, updated, gap] = sheet.details;
  assert.deepEqual(question, { label: 'question', text: 'Ship?', kind: 'question', answered: true, handled: true });
  assert.equal(first.draft, true);
  assert.deepEqual(first.reviewStates, ['COMMENTED']);
  assert.equal(updated.draft, false);
  assert.deepEqual(updated.changes, ['state', 'reviews']);
  assert.deepEqual(updated.reviewStates, ['APPROVED']);
  assert.equal(updated.handled, true);
  assert.equal(gap.kind, 'gap');
  assert.equal(gap.reviewStates, undefined);
  assert.doesNotMatch(JSON.stringify(sheet), /private|aaaaaaaa|bbbbbbbb/);
  assert.equal(changes(sources, 'keyboard', 'canvas')!.details[1].handled, false);
  const agent = recent(sources, 'canvas', task);
  assert.deepEqual(agent.map(({ source, cursor, seen, noticeId, ...detail }) => detail), [question, gap, updated, first]);
});

test('global PR references survive seen receipts and exclude standalone and unplaced follows', t => {
  const { sources, follow } = setup(t);
  follow.follow(ref, task);
  follow.observe(ref, obs);
  follow.markRead('operator', 2);
  follow.follow({ ...ref, number: 10 });
  follow.follow({ ...ref, number: 11 }, 'unplaced');
  const label = 'team/project#9';
  assert.deepEqual(changes(sources), { spaces: [], details: [], references: [{ label, state: 'open', draft: true }] });
  follow.gap(ref, 2);
  assert.deepEqual(changes(sources)!.references, [{ label }]);
  follow.observe(ref, { ...obs, at: 3, draft: false, state: 'merged' });
  assert.deepEqual(changes(sources)!.references, [{ label, state: 'merged', draft: false }]);
  follow.unfollow(ref, task);
  assert.equal(changes(sources)!.references, undefined);
});

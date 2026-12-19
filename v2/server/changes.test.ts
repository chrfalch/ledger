import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { handle, recent } from '../follow/recent.js';
import { FollowStore, type Observation } from '../follow/store.js';
import { answerNotice, postNotice } from '../follow/work.js';
import { applyPrEdit } from '../client/pr-links.js';
import { changes, clearChanges, diagnostics } from './changes.js';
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

test('explicit PR routing starts at registration, deduplicates and keeps receipts separate from evidence', t => {
  const { sources, follow } = setup(t);
  const { store, inboxFile } = sources;
  const current = { ...obs, at: Date.now() - 100, head: 'a'.repeat(40), draft: false, merged: false, base: 'main' };
  follow.follow(ref);
  follow.observe(ref, current);
  const link = { action: 'link-pr', taskId: task, revision: 0, pr: ref, kind: 'delivery', base: 'main', operation: 'register' };
  const register = () => applyPrEdit(store, 'canvas', link, inboxFile);
  const receipt = register();
  assert.deepEqual(changes(sources)!.spaces, []);
  follow.observe(ref, { ...current, at: current.at + 1, state: 'closed' });
  assert.deepEqual(register(), receipt);
  const sheet = changes(sources, task, 'release')!;
  assert.equal(sheet.details.length, 1);
  assert.match(sheet.details[0].deliveryReason!, /closed without merging/);
  assert.equal(sheet.details[0].url, 'https://github.com/team/project/pull/9');
  assert.equal(changes(sources)!.spaces.length, 2);
  assert.equal(diagnostics(sources, 'release')!.lines.at(-1)?.text, sheet.details[0].text);
  clearChanges(sources, sheet.spaces[0]);
  assert.deepEqual(changes(sources)!.spaces, []);
  const history = recent(sources, 'canvas', task);
  assert.equal(history.length, 1);
  assert.equal(history[0].seen, true);
  assert.equal(history[0].deliveryReason, sheet.details[0].deliveryReason);
  follow.follow(ref, task);
  follow.observe(ref, { ...current, at: current.at + 2 });
  const reopened = changes(sources, task, 'canvas')!.details;
  assert.equal(reopened.length, 1);
  assert.match(reopened[0].text, /Reopened/);
  assert.match(reopened[0].deliveryReason!, /Waiting for merge/);
  follow.observe(ref, { ...current, at: current.at + 3, state: 'merged', merged: true });
  assert.match(recent(sources, 'canvas', task)[0].deliveryReason!, /merged into/);
});

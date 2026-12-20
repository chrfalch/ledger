import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { openFixture } from '../server/fixture.js';
import { FollowStore } from '../follow/store.js';
import { postNotice } from '../follow/work.js';
import { issueEdit } from '../follow/issues.js';
import { inventory } from './inventory.js';

const repo = 'team/project',
  repoId = '123',
  spaceId = 'canvas',
  taskId = 'keyboard';
const ref = { repo, repoId, number: 42 };
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'inventory-'));
  const store = openFixture(dir);
  const sources = { store, inboxFile: join(dir, 'inbox'), workFile: join(dir, 'work') };
  const db = new DatabaseSync(sources.inboxFile);
  const follow = new FollowStore(db);
  t.after(() => {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const read = () => inventory(sources, spaceId, repo, repoId);
  return { store, sources, read, db, follow };
}

test('typed links survive renames, separate issue numbers, hold stale or detached matches and reject mismatched IDs', (t) => {
  const { store, db, read, follow, sources } = fixture(t);
  const pr = { ...ref, repo: 'team/old', forge: 'github.com' as const };
  const command = {
    spaceId,
    taskId,
    pr,
    action: 'link-pr',
    kind: 'tracking',
    revision: 0,
    operation: 'link',
  } as const;
  store.applyPrRequirement(command);
  store.applyPrRequirement({ ...command, taskId: 'shared-layout', operation: 'another' });
  assert.equal(read().links.filter((l) => l.stale).length, 2);
  follow.follow(ref, taskId);
  follow.observe(ref, {
    at: Date.now(),
    state: 'open',
    checks: 'SUCCESS',
    head: 'abc123',
    reviews: 'hidden',
    comments: 'hidden',
  });
  const issue = { action: 'link-issue', operation: 'issue', taskId, revision: 0, repo, number: 42 } as const;
  issueEdit(db, issue, false);
  db.prepare('UPDATE issue_sources SET repoId=?, snapshot=?').run(
    repoId,
    JSON.stringify({
      at: Date.now(),
      title: 'private',
      state: 'open',
      labels: [],
      assignees: [],
      comments: 'private',
    }),
  );
  assert.equal(issueEdit(db, issue, false).status, 'linked');
  const { links, unread, gaps } = read();
  assert.deepEqual(gaps, []);
  assert.equal(links.length, 3);
  assert.equal(links.filter((l) => l.kind === 'pr' && !l.stale && !l.passive).length, 2);
  assert.equal(links.filter((l) => l.kind === 'issue' && !l.passive).length, 1);
  assert.equal(unread.length, 2);
  const offline = inventory(sources, spaceId, repo, '');
  assert.deepEqual(offline.gaps, ['repository-identity']);
  assert.deepEqual(offline.unread, unread);
  assert.deepEqual(offline.links, []);
  assert.match(unread[0].summaries[0], /team\/project#42/);
  assert.doesNotMatch(JSON.stringify(read()), /hidden|private/);
  assert.match(inventory(sources, spaceId, repo, '987').gaps[0], /identity/);
  store.applyPrRequirement({
    action: 'unlink-pr',
    spaceId,
    taskId: 'shared-layout',
    operation: 'unlink',
    revision: 1,
    pr: { forge: 'github.com', number: 42, repoId },
  });
  assert.equal(read().links.find((l) => l.taskId === 'shared-layout')?.passive, true);
});

test('folded children prevent duplicates, unrelated spaces stay private and no unread updates are consumed', (t) => {
  const { read, store, sources, follow } = fixture(t);
  store.apply({
    action: 'create-row',
    parentId: taskId,
    rowId: 'r',
    revision: 0,
    operation: 'row',
    title: 'Child',
  });
  store.promoteAndPlace(
    {
      action: 'promote-row',
      parentId: taskId,
      rowId: 'r',
      revision: 1,
      operation: 'child',
      childId: 'child',
    },
    spaceId,
    'add',
  );
  store.apply({
    action: 'set-description',
    id: 'child',
    revision: 1,
    operation: 'desc',
    description: {
      goal: 'private',
      context: '',
      acceptanceCriteria: '',
      links: ['https://github.com/team/project/issues/7#foo'],
      pullRequest: 'https://github.com/Team/Project/pull/123',
    },
  });
  store.apply({
    action: 'update-placement',
    itemId: taskId,
    position: null,
    bookmarked: false,
    spaceId,
    revision: 2,
    operation: 'fold',
    folded: true,
  });
  store.apply({
    action: 'create-row',
    parentId: 'child',
    rowId: 'nested',
    revision: 0,
    operation: 'nested',
    title: 'Read',
    link: 'https://github.com/team/project/pull/9/files',
  });
  store.applyPrRequirement({
    action: 'link-pr',
    taskId: 'child',
    operation: 'typed',
    revision: 0,
    spaceId,
    pr: { ...ref, forge: 'github.com' },
    kind: 'tracking',
  });
  for (let i = 0; i < 22; i++)
    postNotice(sources.workFile, {
      space: spaceId,
      task: 'child',
      message: 'private',
      kind: 'instruction',
      id: 'n' + i,
    });
  postNotice(sources.workFile, {
    space: 'release',
    task: 'shared-layout',
    message: 'private',
    kind: 'instruction',
    id: 'n99',
  });
  follow.follow({ ...ref, number: 2 }, 'baseline');
  const before = read();
  assert.deepEqual(
    before.links.map((l) => [l.kind, l.number, l.passive]),
    [
      ['pr', 123, true],
      ['issue', 7, true],
      ['pr', 9, true],
      ['pr', 42, false],
    ],
  );
  assert.deepEqual(before.unread, [
    {
      task: 'child',
      title: 'Child',
      count: 22,
      pr: 0,
      work: 22,
      summaries: ['Unfold the parent to inspect updates'],
    },
  ]);
  assert.deepEqual(read(), before);
  assert.doesNotMatch(JSON.stringify(before), /private/);
  assert.throws(() => inventory(sources, 'missing', repo, repoId), /Unknown/);
  assert.match(inventory({ store }, spaceId, repo, repoId).gaps[0], /journal/);
});

test('a delivery merge stays in inventory and only its verified task unlocks the next step', (t) => {
  const { store, follow, read, sources } = fixture(t);
  const next = 'shared-layout';
  store.apply({ action: 'add-dependency', taskId: next, dependsOn: taskId, revision: 0, operation: 'edge' });
  const report = { spaceId, agent: 'Codex', itemId: taskId, note: 'test' };
  store.report({ ...report, stage: 'Waiting', revision: 0 });
  const open = { at: Date.now() - 100, state: 'open' as const, base: 'main', head: 'a'.repeat(40),
    checks: 'SUCCESS', comments: 'none', reviews: 'none', draft: false, merged: false };
  follow.follow(ref);
  follow.observe(ref, open);
  store.applyPrRequirement({
    action: 'link-pr', spaceId, taskId, kind: 'delivery', base: 'main',
    revision: 0, pr: { ...ref, forge: 'github.com' }, operation: 'link',
  }, () => follow.cursor());
  follow.observe(ref, { ...open, at: Date.now(), state: 'merged', merged: true });
  assert.equal(read().links.length, 1);
  assert.deepEqual(read().unread, []);
  store.report({ ...report, stage: 'Verified', revision: 1 });
  const [ready] = read().unread;
  assert.equal(ready.task, next);
  assert.deepEqual(ready.attention, [store.attention(spaceId)[0].id]);
  assert.match(ready.summaries[0], /^Ready/);
  assert.deepEqual(inventory(sources, 'release', repo, repoId).unread, []);
  postNotice(sources.workFile, { space: spaceId, task: next, message: 'private', kind: 'instruction', id: 'n' });
  assert.equal(read().unread[0].count, 2);
  store.report({ ...report, itemId: next, stage: 'Working', revision: 0 });
  assert.equal(read().unread[0].count, 1);
  assert.deepEqual(read().unread[0].summaries, ['Work · instruction']);
});

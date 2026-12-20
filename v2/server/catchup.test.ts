import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { applyPrEdit } from '../client/pr-links.js';
import { tick } from '../follow/observer.js';
import { issueEdit } from '../follow/issues.js';
import { observeIssues } from '../follow/issues-observer.js';
import { FollowStore } from '../follow/store.js';
import { postNotice } from '../follow/work.js';
import { changes, clearChanges } from './changes.js';
import { acknowledge, catchup } from './catchup.js';
import { openFixture } from './fixture.js';

const task = 'shared-layout',
  space = 'canvas',
  secret = 'operator';
const ref = { repo: 'team/project', repoId: 'team', number: 9 };

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'catchup-'));
  const store = openFixture(dir);
  const s = { store, inboxFile: join(dir, 'pr'), workFile: join(dir, 'work'), handledFile: join(dir, 'handled') };
  const db = new DatabaseSync(s.inboxFile);
  t.after(() => {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const follow = new FollowStore(db);
  const read = (cursor?: string) => catchup(s, space, { cursor }, secret);
  const mark = (through: string) => acknowledge(s, space, { task, through }, secret);
  const notice = (message: string, id = task) =>
    postNotice(s.workFile, { space, task: id, id: id + message, kind: 'instruction', message });
  return { s, db, follow, read, mark, notice, dir };
}

test('stable page boundaries, scoped signatures and idempotent exact acknowledgements', (t) => {
  const { s, follow, read, mark, notice } = setup(t);
  follow.follow(ref, task);
  for (let at = 1; at <= 21; at++)
    follow.observe(ref, {
      at,
      state: 'open',
      head: 'abcdef',
      checks: 'SUCCESS',
      reviews: 'private',
      comments: 'private' + at,
    });
  notice('initial');
  notice('hidden', 'baseline');
  const first = read();
  assert.equal(first.items[0].updates.length, 20);
  assert.deepEqual(read(), first);
  assert.ok(first.cursor);
  assert.throws(() => mark(first.cursor!), /Invalid cursor/);
  assert.throws(() => read(first.cursor + 'a'), /Invalid cursor/);
  const tampered = (first.cursor.startsWith('A') ? 'B' : 'A') + first.cursor.slice(1);
  assert.throws(() => read(tampered), /Invalid cursor/);
  assert.throws(() => catchup(s, 'release', { cursor: first.cursor }, secret), /Invalid cursor/);
  follow.gap(ref, 22);
  notice('later');
  const next = read(first.cursor);
  assert.equal(next.cursor, undefined);
  const { through, updates } = next.items[0];
  assert.deepEqual(
    updates.map((u) => u.source),
    ['pr', 'work'],
  );
  assert.equal(updates[0].observedAt, 21);
  assert.doesNotMatch(JSON.stringify(next), /private|hidden|later/);
  assert.throws(() => acknowledge(s, space, { task, through }, 'other'), /Invalid cursor/);
  assert.throws(() => acknowledge(s, space, { task: 'keyboard', through }, secret), /Invalid cursor/);
  assert.throws(() => acknowledge(s, 'release', { task, through }, secret), /Invalid cursor/);
  assert.throws(() => read(through), /Invalid cursor/);
  assert.deepEqual(mark(through), { seen: true });
  assert.deepEqual(mark(through), { seen: true });
  assert.deepEqual(read().items, first.items);
  assert.deepEqual(read(first.cursor).items, []);
  mark(first.items[0].through);
  const later = catchup(s, 'release', { task }, secret).items[0];
  assert.deepEqual(
    later.updates.map((u) => u.text),
    ['Observation gap · open · abcdef · Checks SUCCESS', 'later'],
  );
  assert.equal(later.updates[0].freshness, 'gap');
});

test('folding a parent revokes task drill-down, paging visibility and acknowledgement', (t) => {
  const { s, read, notice } = setup(t);
  const parentId = 'keyboard',
    childId = 'child';
  s.store.apply({ action: 'create-row', parentId, rowId: 'r', revision: 0, operation: 'row', title: 'Child' });
  s.store.promoteAndPlace(
    { action: 'promote-row', parentId, rowId: 'r', revision: 1, operation: 'child', childId },
    space,
    'add',
  );
  for (let i = 0; i < 21; i++) notice(String(i), childId);
  notice('visible');
  const first = read();
  const { through } = first.items[0];
  s.store.apply({
    action: 'update-placement',
    itemId: parentId,
    position: null,
    bookmarked: false,
    spaceId: space,
    revision: 2,
    operation: 'fold',
    folded: true,
  });
  assert.throws(() => catchup(s, space, { task: childId }, secret), /Unknown task/);
  assert.throws(() => acknowledge(s, space, { task: childId, through }, secret), /Unknown task/);
  assert.deepEqual(
    read(first.cursor).items.map((i) => i.task),
    [task],
  );
  assert.deepEqual(
    read().items.map((i) => i.task),
    [task],
  );
});

test('mixed issue and PR events share badge counts and receipts, preserving independent shared links', async (t) => {
  const { s, db, follow, read, dir } = setup(t);
  const plan = new DatabaseSync(join(dir, 'planning.sqlite'), { readOnly: true });
  t.after(() => plan.close());
  const issue = {
    repo: ref.repo,
    number: 12,
    action: 'link-issue' as const,
    revision: 0,
    operation: 'link',
    taskId: task,
  };
  assert.equal(issueEdit(db, issue, false).status, 'pending');
  const empty = { nodes: [], totalCount: 0 };
  async function observe(state: string) {
    db.exec('UPDATE issue_sources SET due=0');
    await observeIssues(db, plan, {
      available: () => true,
      run: async () =>
        JSON.stringify({
          data: {
            r0: {
              id: ref.repoId,
              nameWithOwner: ref.repo,
              issueOrPullRequest: {
                __typename: 'Issue',
                number: issue.number,
                title: 'Untrusted title',
                state,
                stateReason: state === 'OPEN' ? null : 'NOT_PLANNED',
                labels: empty,
                assignees: empty,
                comments: empty,
              },
            },
          },
        }),
    });
  }
  await observe('OPEN');
  assert.equal(issueEdit(db, issue, false).status, 'linked');
  await observe('CLOSED');
  issueEdit(db, { ...issue, operation: 'other', taskId: 'keyboard' }, false);
  await observe('OPEN');
  follow.follow(ref, task);
  follow.gap(ref, Date.now());
  const all = read();
  assert.deepEqual(
    all.items.map((i) => i.task),
    ['keyboard', task],
  );
  const drill = catchup(s, space, { task }, secret).items[0];
  assert.deepEqual(
    drill.updates.map((u) => u.source),
    ['issue', 'issue', 'pr'],
  );
  assert.match(drill.updates[0].url!, /issues\/12$/);
  assert.match(drill.updates[1].text, /reopened/);
  assert.doesNotMatch(JSON.stringify(all), /Untrusted title/);
  const sheet = changes(s, task, 'release')!;
  assert.equal(sheet.details.length, 3);
  assert.equal(sheet.details[0].issue, true);
  clearChanges(s, sheet.spaces[0]);
  assert.deepEqual(
    read().items.map((i) => i.task),
    ['keyboard'],
  );
  const { through } = all.items[0];
  issueEdit(db, { ...issue, action: 'unlink-issue', operation: 'unlink', taskId: 'keyboard', revision: 1 }, false);
  issueEdit(db, { ...issue, operation: 'again', taskId: 'keyboard', revision: 2 }, false);
  assert.throws(() => acknowledge(s, space, { task: 'keyboard', through }, secret), /Invalid cursor/);
  assert.deepEqual(read().items, []);
});

test('SDK on-call rehearsal with mixed observer batches, a second reader and space rollback', async (t) => {
  const { s, db, follow, dir } = setup(t);
  const sdk = 'sdk';
  const { store, inboxFile } = s;
  store.apply({ action: 'create-space', operation: sdk, spaceId: sdk, title: 'SDK', repositories: [ref.repo] });
  for (const id of ['ship', 'backport'])
    store.createAndPlace(
      {
        action: 'create',
        operation: id,
        id,
        kind: 'task',
        title: id,
      },
      sdk,
      'place-' + id,
    );
  const issue = {
    repo: ref.repo,
    number: 99,
    action: 'link-issue' as const,
    revision: 0,
    operation: 'track-issue',
    taskId: 'backport',
    spaceId: sdk,
  };
  issueEdit(db, issue, false);
  const head = 'a'.repeat(40);
  for (const number of [1, 2, 3]) {
    const pr = { ...ref, number };
    follow.follow(pr);
    follow.observe(pr, {
      at: Date.now() - 1000,
      state: 'open',
      head,
      draft: number === 1,
      base: 'main',
      checks: 'PENDING',
      merged: false,
      comments: 'none',
      reviews: 'none',
    });
  }
  const calls: string[] = [];
  const execute = async (args: string[]) => {
    const query = args.find((arg) => arg.startsWith('query='))!;
    const issues = query.includes('issueOrPullRequest');
    calls.push(issues ? 'issues' : 'pulls');
    assert.match(query, /^query=query LedgerBatch/);
    assert.doesNotMatch(query, /mutation/);
    const empty = { totalCount: 0, nodes: [] };
    const numbers = args.filter((a) => /^number\d+=/.test(a)).map((a) => Number(a.split('=')[1]));
    const results = numbers.map((number, i) => [
      'r' + i,
      {
        id: ref.repoId,
        nameWithOwner: ref.repo,
        ...(issues
          ? {
              issueOrPullRequest: {
                __typename: 'Issue',
                number,
                title: 'Regression',
                state: calls.length === 1 ? 'OPEN' : 'CLOSED',
                stateReason: calls.length === 1 ? null : 'COMPLETED',
                labels: empty,
                comments: empty,
                assignees: empty,
              },
            }
          : {
              pullRequest: {
                number,
                title: 'Release',
                state: 'OPEN',
                merged: false,
                isDraft: number === 1,
                headRefOid: head,
                baseRefName: 'main',
                updatedAt: new Date().toISOString(),
                reviewDecision: null,
                gateReviews: { ...empty, pageInfo: { hasNextPage: false } },
                comments: empty,
                reviewThreads: empty,
                commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { state: 'SUCCESS' } } }] },
              },
            }),
      },
    ]);
    return (
      'HTTP/2.0 200 OK\r\n\r\n' +
      JSON.stringify({
        data: {
          ...Object.fromEntries(results),
          ledgerCost: { remaining: 4000, cost: 1, resetAt: new Date(Date.now() + 3600000) },
        },
      })
    );
  };
  // Resolve the first issue snapshot without creating a historical notification.
  const plan = new DatabaseSync(join(dir, 'planning.sqlite'), { readOnly: true });
  try {
    await observeIssues(db, plan, {
      available: () => true,
      run: async (args) => (await execute(args)).split('\r\n\r\n')[1],
    });
  } finally {
    plan.close();
  }
  assert.equal(issueEdit(db, issue, false).status, 'linked');
  db.exec('UPDATE issue_sources SET due=0');
  for (const [taskId, number] of [
    ['ship', 1],
    ['ship', 2],
    ['backport', 1],
    ['backport', 3],
  ] as const) {
    const delivery = taskId === 'ship' && number === 1;
    applyPrEdit(
      store,
      sdk,
      {
        action: 'link-pr',
        taskId,
        operation: taskId + number,
        revision: 0,
        pr: { ...ref, number },
        ...(delivery ? { kind: 'delivery', base: 'main' } : { kind: 'tracking' }),
      },
      inboxFile,
    );
  }
  const before = store.view(sdk)!.entries;
  assert.deepEqual(catchup(s, sdk, {}, secret).items, []);
  const result = await tick(join(dir, 'planning.sqlite'), inboxFile, execute);
  assert.equal(result.status, 'healthy');
  assert.deepEqual(calls.slice(1).sort(), ['issues', 'pulls']);
  const second = openFixture(dir);
  try {
    const other = { ...s, store: second };
    const snapshot = catchup(other, sdk, {}, secret);
    const [backport, ship] = snapshot.items;
    assert.deepEqual(
      snapshot.items.map((i) => i.task),
      ['backport', 'ship'],
    );
    assert.deepEqual(backport.updates.map((u) => u.source).sort(), ['issue', 'pr', 'pr']);
    assert.ok(backport.updates.every((u) => !u.deliveryReason));
    assert.match(ship.updates.find((u) => u.draft)!.deliveryReason!, /Waiting to be marked ready/);
    const receipt = { task: backport.task, through: backport.through };
    store.setSpaceRemoved(sdk, 1, true);
    assert.throws(() => catchup(other, sdk, {}, secret), /Unknown space/);
    assert.throws(() => acknowledge(other, sdk, receipt, secret), /Unknown space/);
    assert.deepEqual(changes(s)!.spaces, []);
    store.setSpaceRemoved(sdk, 2, false);
    assert.deepEqual(catchup(s, sdk, {}, secret), snapshot);
    acknowledge(s, sdk, receipt, secret);
    assert.deepEqual(catchup(other, sdk, {}, secret).items, [ship]);
    assert.deepEqual(second.view(sdk)!.entries, before);
    assert.equal(calls.length, 3);
  } finally {
    second.close();
  }
});

test('a quiet merge stays in history and verification alerts only the newly ready dependent', t => {
  const { s, follow, read, db } = setup(t);
  const { store } = s;
  store.apply({ action: 'add-dependency', operation: 'dep', taskId: task, dependsOn: 'keyboard', revision: 0 });
  const observation = { at: Date.now() - 500, head: 'b'.repeat(40), base: 'main', checks: 'SUCCESS',
    reviews: 'none', comments: 'none', draft: false };
  follow.follow(ref);
  follow.observe(ref, { ...observation, state: 'open', merged: false });
  applyPrEdit(store, space, { action: 'link-pr', taskId: 'keyboard', operation: 'delivery',
    revision: 0, pr: ref, kind: 'delivery', base: 'main' }, s.inboxFile);
  follow.observe(ref, { ...observation, at: Date.now(), state: 'merged', merged: true });
  assert.deepEqual(read().items, []);
  assert.deepEqual(changes(s)!.spaces, []);
  assert.equal(db.prepare('SELECT count(*) AS n FROM github_reads').get()!.n, 0);
  assert.equal(follow.get(ref)?.observation?.state, 'merged');
  store.report({ spaceId: space, itemId: 'keyboard', revision: 0, stage: 'Verified', note: 'Checked', agent: 'Agent' });
  const snapshot = changes(s)!;
  assert.deepEqual(snapshot.spaces.map(x => x.space), [space]);
  assert.equal(changes(s, task, space)!.details[0].kind, 'ready');
  assert.deepEqual(read().items.map(i => [i.task,i.updates[0].kind]), [[task,'ready']]);
  store.report({ spaceId: space, itemId: task, revision: 0, stage: 'Working', note: 'Started', agent: 'Agent' });
  assert.deepEqual(read().items, []);
  assert.deepEqual(changes(s)!.spaces, []);
});

test('graph receipts survive paging and cannot consume a later signal or another placement', t => {
  const { s, read, notice, mark } = setup(t);
  for (let i = 0; i < 20; i++) notice('instruction' + i);
  const block = { itemId: task, stage: 'Blocked' as const, revision: 0, agent: 'Agent', note: 'Access needed' };
  s.store.report({ ...block, spaceId: space });
  const first = read();
  const next = read(first.cursor);
  assert.equal(next.items[0].updates[0].kind, 'blocked');
  const group = changes(s, task, space)!.spaces[0];
  s.store.report({ ...block, spaceId: 'release' });
  s.store.report({ ...block, spaceId: space, revision: 1, stage: 'Working' });
  s.store.report({ ...block, spaceId: space, revision: 2 });
  mark(first.items[0].through);
  mark(next.items[0].through);
  clearChanges(s, group);
  assert.equal(read().items[0].updates.length, 1);
  assert.equal(s.store.attention().length, 2);
  const current = read().items[0].through;
  mark(current);
  mark(current);
  assert.deepEqual(read().items, []);
  assert.deepEqual(s.store.attention().map(r => r.space), ['release']);
  clearChanges(s, changes(s, task, 'release')!.spaces[0]);
  assert.deepEqual(s.store.attention(), []);
});

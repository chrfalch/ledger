import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openFixture } from '../server/fixture.js';
import { minute } from './budget.js';
import { hasIssues, issueLinkKey, issueLinks, issueLinkTimes, issueEdit } from './issues.js';
import { tick } from './observer.js';
import { withObserverState } from './observer-state.js';
import { FollowStore } from './store.js';

const input = {
  actor: 'agent',
  spaceId: 'canvas',
  operation: 'link',
  taskId: 'shared-layout',
  repo: 'team/project',
  number: 7,
  revision: 0,
  action: 'link-issue',
} as const;

test('issue intents, shared baseline, close, reopen, refresh, gap, detach and replay', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'issues-'));
  openFixture(dir).close();
  const plan = join(dir, 'planning.sqlite'),
    inbox = join(dir, 'pr-inbox.sqlite');
  const db = new DatabaseSync(inbox);
  const store = new FollowStore(db);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let now = Date.now(),
    calls = 0;
  t.mock.method(Date, 'now', () => now);
  const empty = { totalCount: 0, nodes: [] };
  const item = {
    __typename: 'Issue',
    number: 7,
    state: 'OPEN',
    title: 'first',
    stateReason: null as string | null,
    labels: empty,
    assignees: empty,
    comments: empty,
  };
  let repoId = 'project',
    denied = false;
  const run = () =>
    tick(plan, inbox, async (args) => {
      calls++;
      assert.match(args[5], /LedgerBatch.*ledgerCost:/);
      assert.doesNotMatch(args[5], /body/);
      assert.equal(args.filter((arg) => arg.startsWith('number')).length, 1);
      return (
        'HTTP/2 200 OK\r\n\r\n' +
        JSON.stringify({
          errors: denied ? [{ type: 'FORBIDDEN', path: ['r0', 'issueOrPullRequest'] }] : [],
          data: {
            ledgerCost: { remaining: 4500, cost: 1, resetAt: new Date(now + 60 * minute) },
            r0: { id: repoId, nameWithOwner: 'Team/Project', issueOrPullRequest: item },
          },
        })
      );
    });
  const second = { ...input, operation: 'second', taskId: 'keyboard' };
  assert.equal(issueEdit(db, input, true).unresolved, true);
  assert.equal(hasIssues(db), false);
  for (const edit of [input, second, input]) assert.equal(issueEdit(db, edit, false).status, 'pending');
  assert.throws(() => issueEdit(db, { ...input, actor: 'other' }, false), /conflict/);
  await run();
  assert.equal(calls, 1);
  assert.deepEqual(issueLinks(db), []);
  assert.equal(issueEdit(db, input, false).status, 'linked');
  assert.equal(issueLinks(db, input.taskId)[0].fresh, true);
  const opened = now;
  assert.equal(store.cursor(), 0);
  const events = () =>
    db
      .prepare("SELECT body FROM github_changes WHERE kind='issue' ORDER BY cursor")
      .all()
      .map((row) => JSON.parse(String(row.body)));
  Object.assign(item, {
    state: 'CLOSED',
    stateReason: 'NOT_PLANNED',
    title: 'new',
    labels: { totalCount: 1, nodes: [{ name: 'bug' }] },
    assignees: { totalCount: 1, nodes: [{ login: 'alice' }] },
    comments: { totalCount: 1, nodes: [{ id: 'one', updatedAt: '2026-12-03T00:00:00Z' }] },
  });
  now += 10 * minute;
  await run();
  assert.deepEqual(events()[0].changes, ['closed', 'reason', 'title', 'labels', 'assignees', 'comments']);
  assert.equal(events()[0].reason, 'not_planned');
  assert.deepEqual(events()[0].tasks, [input.taskId]);
  assert.equal(issueEdit(db, second, false).status, 'linked');
  assert.equal(issueLinks(db, second.taskId)[0].afterCursor, 1);
  assert.deepEqual(issueLinks(db).map(l => [l.state, l.openAt]), [['closed', opened], ['closed', opened]]);
  assert.deepEqual([input, second].map(l => issueLinkTimes(db).get(issueLinkKey(l))), [opened, now]);
  assert.equal(store.unread('agent').unread, 0);
  item.state = 'OPEN';
  item.stateReason = 'REOPENED';
  now += minute;
  const refresh = { ...input, operation: 'update', action: 'refresh-issue' as const, revision: 1 };
  assert.equal(issueEdit(db, refresh, false).status, 'pending');
  await run();
  assert.equal(issueEdit(db, refresh, false).status, 'linked');
  assert.equal(events()[1].changes[0], 'reopened');
  assert.equal(events()[1].tasks.length, 2);
  repoId = 'replaced';
  now += 10 * minute;
  await run();
  assert.equal(issueLinks(db)[0].state, 'unknown');
  assert.equal(issueLinks(db)[0].fresh, false);
  assert.deepEqual(events()[2].changes, ['gap']);
  repoId = 'project';
  now += 2 * minute;
  await run();
  assert.deepEqual(events()[3].changes, ['reconnect']);
  for (const edit of [input, second]) {
    const remove = {
      ...edit,
      operation: 'remove-' + edit.operation,
      revision: 1,
      action: 'unlink-issue' as const,
    };
    assert.equal(issueEdit(db, remove, false).status, 'removed');
    assert.equal(issueEdit(db, edit, false).status, 'linked');
    assert.equal(issueLinks(db, edit.taskId)[0].removed, true);
  }
  now += 20 * minute;
  assert.equal((await run()).tracked, 0);
  assert.equal(calls, 5);
  const wrong = { ...input, operation: 'retry', revision: 2 };
  item.__typename = 'PullRequest';
  assert.equal(issueEdit(db, wrong, false).status, 'pending');
  await run();
  assert.throws(() => issueEdit(db, wrong, false), /link-pr/);
  now += 10 * minute;
  item.__typename = 'Issue';
  item.title = 'changed while detached';
  const relink = { ...wrong, operation: 'relink' };
  assert.equal(issueEdit(db, relink, false).status, 'pending');
  await run();
  assert.equal(issueEdit(db, relink, false).revision, 3);
  assert.equal(issueLinks(db, input.taskId)[0].afterCursor, 4);
  assert.equal(events().length, 4);
  assert.throws(
    () => issueEdit(db, { ...input, revision: 1, operation: 'late', action: 'unlink-issue' }, false),
    /Stale issue revision/,
  );
  assert.equal(issueLinks(db, input.taskId)[0].removed, false);
  const last = issueLinks(db, input.taskId)[0];
  now -= minute;
  item.title = 'out of order';
  const late = { ...refresh, operation: 'clock', revision: 3 };
  assert.equal(issueEdit(db, late, false).status, 'pending');
  await run();
  assert.equal(issueLinks(db, input.taskId)[0].title, last.title);
  assert.equal(issueLinks(db, input.taskId)[0].fresh, false);
  now += 2 * minute;
  denied = true;
  item.title = 'secret';
  await run();
  assert.equal(issueLinks(db, input.taskId)[0].state, 'unknown');
  assert.deepEqual(events().at(-1).changes, ['gap']);
  assert.doesNotMatch(JSON.stringify(events()), /secret/);
  assert.throws(() => issueEdit(db, late, false), /unavailable/);
  await withObserverState(inbox, async (state) => {
    assert.equal(state.budget.calls.length, calls);
    assert.ok(state.budget.calls.every((c) => !c.detail));
  });
});

test('mixed batches isolate equal numbers across repositories and share the last two reservations', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'issues-mixed-'));
  openFixture(dir).close();
  const plan = join(dir, 'planning.sqlite'),
    inbox = join(dir, 'pr-inbox.sqlite');
  const db = new DatabaseSync(inbox);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = new FollowStore(db);
  const other = { ...input, repo: 'team/private', operation: 'private' };
  issueEdit(db, input, false);
  issueEdit(db, other, false);
  for (let number = 1; number <= 30; number++) store.follow({ repo: 'team/pr', repoId: 'pr', number });
  await withObserverState(inbox, async (state, persist) => {
    for (let i = 0; i < 148; i++) state.budget.calls.push({ at: Date.now(), points: 1 });
    persist();
  });
  const sizes: number[] = [];
  const health = await tick(plan, inbox, async (args) => {
    const issues = args[5].includes('issueOrPullRequest');
    const numbers = args.filter((a) => a.startsWith('number'));
    sizes.push(numbers.length);
    const data: Record<string, unknown> = { ledgerCost: { cost: 1, remaining: 4000, resetAt: new Date() } };
    const empty = { totalCount: 0, nodes: [] };
    if (issues)
      for (const i of numbers.keys()) {
        const name = args.find((arg) => arg.startsWith('name' + i + '='))!.split('=')[1];
        data['r' + i] = {
          id: name,
          nameWithOwner: 'team/' + name,
          issueOrPullRequest: {
            __typename: 'Issue',
            number: 7,
            state: 'OPEN',
            title: name,
            stateReason: null,
            comments: empty,
            labels: empty,
            assignees: empty,
          },
        };
      }
    return 'HTTP/2 200 OK\r\n\r\n' + JSON.stringify({ data });
  });
  assert.deepEqual(sizes, [2, 25]);
  assert.equal(health.requestsHour, 150);
  for (const edit of [input, other]) assert.equal(issueEdit(db, edit, false).status, 'linked');
  assert.deepEqual(
    issueLinks(db).map((link) => link.title),
    ['private', 'project'],
  );
  await tick(plan, inbox, async () => {
    throw Error('No budget');
  });
  await withObserverState(inbox, async (state) => assert.equal(state.budget.calls.length, 150));
});

test('250 issues and 250 PRs share 60 ticks without starving either kind', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mixed-load-'));
  openFixture(dir).close();
  const plan = join(dir, 'planning.sqlite'),
    inbox = join(dir, 'pr-inbox.sqlite');
  const db = new DatabaseSync(inbox);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
  const store = new FollowStore(db);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const intents = Array.from({ length: 250 }, (_, i) => ({
    ...input,
    number: i + 1,
    operation: 'issue-' + i,
  }));
  for (const edit of intents) {
    assert.equal(issueEdit(db, edit, false).status, 'pending');
    store.follow({ repo: 'team/pulls', repoId: 'pulls', number: edit.number });
  }
  const counts = new Map<string, number>();
  let calls = 0;
  const execute = async (args: string[]) => {
    calls++;
    const issue = args[5].includes('issueOrPullRequest');
    const numbers = args.filter((a) => /^number\d+=/.test(a)).map((a) => Number(a.split('=')[1]));
    const data: Record<string, unknown> = {
      ledgerCost: { cost: 1, remaining: 4000, resetAt: new Date(now + 60 * minute) },
    };
    const empty = { totalCount: 0, nodes: [] };
    const oid = 'a'.repeat(40);
    for (const [i, number] of numbers.entries()) {
      const id = issue ? 'project' : 'pulls';
      const key = id + number;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      const common = { number, title: key, state: 'OPEN', comments: empty };
      data['r' + i] = {
        id,
        nameWithOwner: 'team/' + id,
        ...(issue
          ? {
              issueOrPullRequest: {
                ...common,
                __typename: 'Issue',
                stateReason: null,
                labels: empty,
                assignees: empty,
              },
            }
          : {
              pullRequest: {
                ...common,
                merged: false,
                isDraft: false,
                headRefOid: oid,
                baseRefName: 'main',
                updatedAt: '2026-12-01T00:00:00Z',
                reviewDecision: null,
                gateReviews: empty,
                reviewThreads: { totalCount: 0 },
                commits: { nodes: [{ commit: { oid, statusCheckRollup: { state: 'SUCCESS' } } }] },
              },
            }),
      };
    }
    return 'HTTP/2 200 OK\r\n\r\n' + JSON.stringify({ data });
  };
  for (let i = 0; i < 60; i++) {
    const health = await tick(plan, inbox, execute);
    assert.equal(health.status, 'healthy');
    assert.equal(health.requestsHour, 2 * (i + 1));
    if (i === 9) for (const edit of intents) assert.equal(issueEdit(db, edit, false).status, 'linked');
    now += minute;
  }
  assert.equal(calls, 120);
  assert.equal(counts.size, 500);
  assert.deepEqual([...new Set(counts.values())], [6]);
  assert.equal(issueLinks(db).filter((l) => l.fresh).length, 250);
});

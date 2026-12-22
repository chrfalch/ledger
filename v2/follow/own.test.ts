import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { changes } from '../server/changes.js';
import { openFixture } from '../server/fixture.js';
import { minute } from './budget.js';
import { prSnapshot } from './merge.js';
import { issueEdit } from './issues.js';
import { tick } from './observer.js';
import { recent } from './recent.js';
import { FollowStore } from './store.js';

type Node = { id: string; updatedAt: string; author?: { login: string } | null; viewerDidAuthor?: boolean };
const task = 'shared-layout';
const page = (nodes: object[]) => ({ totalCount: nodes.length, nodes, pageInfo: { hasNextPage: false } });

// Drive the real observer against one mutable PR and one mutable issue.
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'own-'));
  openFixture(dir).close();
  const plan = join(dir, 'planning.sqlite'),
    inboxFile = join(dir, 'pr-inbox.sqlite');
  const store = PlanningStore.open(plan);
  const { revision, title } = store.listSpaces().find((s) => s.id === 'canvas')!;
  store.apply({ action: 'rename-space', operation: 'people', spaceId: 'canvas', title, revision,
    logins: { own: ['Operator'] } });
  const db = new DatabaseSync(inboxFile);
  const follow = new FollowStore(db);
  t.after(() => {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let now = Date.parse('2026-12-20T12:00:00.400Z');
  t.mock.method(Date, 'now', () => now);
  const stamp = () => new Date(now).toISOString().slice(0, 19) + 'Z';
  const pr = { comments: [] as Node[], threads: [] as { id: string; isResolved: boolean; comments: Node[] }[],
    reviews: [] as (Node & { state: string })[], decision: null as string | null };
  const issue = { comments: [] as Node[] };
  const queries: string[] = [];
  const oid = 'a'.repeat(40);
  const execute = async (args: string[]) => {
    const query = args.find((a) => a.startsWith('query='))!;
    queries.push(query);
    const threads = pr.threads.map((thread) => ({ ...thread, comments: page(thread.comments) }));
    const repository = {
      id: 'team', nameWithOwner: 'team/project',
      issueOrPullRequest: { __typename: 'Issue', number: 8, title: 'Issue', state: 'OPEN', stateReason: null,
        labels: page([]), assignees: page([]), comments: page(issue.comments) },
      pullRequest: {
        number: 9, title: 'PR', state: 'OPEN', merged: false, isDraft: false, headRefOid: oid, baseRefName: 'main',
        updatedAt: stamp(), reviewDecision: pr.decision,
        gateReviews: page(pr.reviews.map((r) => ({ ...r, submittedAt: r.updatedAt, commit: { oid } }))),
        reviews: page(pr.reviews), comments: page(pr.comments), reviewThreads: page(threads),
        commits: { nodes: [{ commit: { oid, statusCheckRollup: { state: 'SUCCESS' } } }] },
      },
    };
    return 'HTTP/2 200 OK\r\n\r\n' + JSON.stringify({ data: { r0: repository, repository,
      ledgerCost: { remaining: 4000, cost: 1, resetAt: new Date(now + 60 * minute) } } });
  };
  const poll = async () => {
    now += 11 * minute;
    assert.equal((await tick(plan, inboxFile, execute)).status, 'healthy');
  };
  const sources = { store, inboxFile, workFile: join(dir, 'work'), handledFile: join(dir, 'handled') };
  const texts = (id = task) => changes(sources, id, 'canvas')!.details.map((d) => d.changes?.join() ?? 'first');
  let ids = 0;
  const by = (login: string | null, extra: Partial<Node> = {}): Node => ({ id: 'c' + ++ids, updatedAt: stamp(),
    author: login === null ? null : { login }, viewerDidAuthor: false, ...extra });
  const seen = (id = task) => {
    const max = follow.cursor();
    const mark = db.prepare('INSERT OR IGNORE INTO github_reads VALUES (?,?)');
    for (let c = 1; c <= max; c++) mark.run('task:' + id, c);
  };
  return { db, follow, pr, issue, poll, texts, by, seen, sources, queries, tickAt: (ms: number) => (now += ms) };
}

test('the first complete comment read is a baseline, not a change', async (t) => {
  const f = setup(t);
  f.pr.comments.push(f.by('stranger'));
  f.pr.threads.push({ id: 't1', isResolved: false, comments: [f.by('stranger')] });
  f.follow.follow({ repo: 'team/project', repoId: 'team', number: 9 }, task);
  // The batch cannot read inline threads. The first observation has no comment
  // digest, and a separate detail read supplies it later.
  f.follow.observe({ repoId: 'team', number: 9 }, { at: Date.now() + 1000, head: 'a'.repeat(40), state: 'open',
    checks: 'SUCCESS', reviews: 'unknown', comments: 'unknown', draft: false, merged: false, base: 'main' });
  f.seen();
  await f.poll();
  assert.notEqual(f.follow.list()[0].observation!.comments, 'unknown');
  const first = f.follow.list()[0];
  assert.equal(first.observation!.nextCheckAt, Date.now() + 10 * minute);
  assert.equal(prSnapshot(first).feedbackIncomplete, undefined);
  assert.deepEqual(prSnapshot(first).feedback!.map((item) => item.kind).sort(), ['comment', 'inline']);
  assert.deepEqual(f.texts().filter((text) => text.includes('comments')), []);
});

test('a comment made while the baseline was still unknown stays unread', async (t) => {
  const f = setup(t);
  f.pr.threads.push({ id: 't1', isResolved: false, comments: [f.by('stranger')] });
  f.follow.follow({ repo: 'team/project', repoId: 'team', number: 9 }, task);
  const first = { at: Date.now() + 1000, head: 'a'.repeat(40), state: 'open' as const, checks: 'SUCCESS',
    reviews: 'unknown', comments: 'unknown', draft: false, merged: false, base: 'main' };
  f.follow.observe({ repoId: 'team', number: 9 }, first);
  f.tickAt(5 * minute);
  f.pr.comments.push(f.by('stranger'));
  f.tickAt(5 * minute);
  // Later polls without a comment read must not move the baseline forward.
  f.follow.observe({ repoId: 'team', number: 9 }, { ...first, at: Date.now() });
  f.seen();
  await f.poll();
  assert.match(f.texts().join(), /comments/);
});

test('comments and reviews by the operator or the host account are quiet and kept in history', async (t) => {
  const f = setup(t);
  f.pr.comments.push(f.by('stranger'));
  f.follow.follow({ repo: 'team/project', repoId: 'team', number: 9 }, task);
  await f.poll();
  f.seen();

  f.pr.comments.push(f.by('operator'));
  await f.poll();
  assert.deepEqual(f.texts(), []);
  f.pr.comments.push(f.by('robot', { viewerDidAuthor: true }));
  await f.poll();
  assert.deepEqual(f.texts(), []);
  f.pr.reviews.push({ ...f.by('operator'), state: 'CHANGES_REQUESTED' });
  f.pr.decision = 'CHANGES_REQUESTED';
  await f.poll();
  assert.deepEqual(f.texts(), []);
  const history = recent(f.sources, 'canvas', task);
  assert.deepEqual(history.slice(0, 3).map((e) => [e.quiet, e.changes!.join()]),
    [[true, 'reviews'], [true, 'comments'], [true, 'comments']]);

  f.pr.comments.push(f.by('operator'), f.by('stranger'));
  await f.poll();
  assert.deepEqual(f.texts(), ['comments']);
  f.seen();
  f.pr.comments.push(f.by(null));
  await f.poll();
  assert.deepEqual(f.texts(), ['comments']);
  f.seen();
  // Someone else dismissing the operator's review is news.
  f.tickAt(minute);
  f.pr.reviews[0] = { ...f.pr.reviews[0], state: 'DISMISSED', updatedAt: f.by('x').updatedAt };
  await f.poll();
  assert.deepEqual(f.texts(), ['reviews']);
  assert.ok(f.queries.every((q) => !/body/.test(q)));
  assert.equal(f.queries.length, 7);
  const stored = JSON.stringify(f.db.prepare('SELECT body FROM github_changes').all());
  // Events name the author. The queries above never ask for the text.
  assert.match(stored, /"author\\":\\"stranger\\"/);
});

test('own inline replies are quiet, a resolved thread is not', async (t) => {
  const f = setup(t);
  f.pr.threads.push({ id: 't1', isResolved: false, comments: [f.by('stranger')] });
  f.follow.follow({ repo: 'team/project', repoId: 'team', number: 9 }, task);
  await f.poll();
  f.seen();
  f.pr.threads[0].comments.push(f.by('operator'));
  f.pr.threads.push({ id: 't2', isResolved: false, comments: [f.by('operator')] });
  await f.poll();
  assert.deepEqual(f.texts(), []);
  f.pr.threads[1].isResolved = true;
  f.tickAt(24 * 60 * minute);
  await f.poll();
  assert.deepEqual(f.texts(), ['comments']);
});

test('own issue comments are quiet, others stay unread', async (t) => {
  const f = setup(t);
  const link = { actor: 'a', spaceId: 'canvas', operation: 'link', taskId: task, repo: 'team/project', number: 8,
    revision: 0, action: 'link-issue' } as const;
  issueEdit(f.db, link, false);
  await f.poll();
  assert.equal(issueEdit(f.db, link, false).status, 'linked');
  f.issue.comments.push(f.by('operator'));
  await f.poll();
  assert.deepEqual(f.texts(), []);
  f.issue.comments.push(f.by('stranger'));
  await f.poll();
  assert.deepEqual(f.texts(), ['comments']);
});

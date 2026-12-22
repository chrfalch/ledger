import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { npmTick } from '../follow/npm-tick.js';
import { observedPrs } from '../server/pr-inbox.js';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';
import { FollowStore } from '../follow/store.js';
import { tick } from '../follow/observer.js';
import { finishRefresh, pendingRefreshes } from '../follow/queue.js';
import { runLocal } from '../client/workspace.js';

const { dispatch, githubArgs, githubRetry, schema } = await import(new URL('./client.mjs', import.meta.url).href);
test('wait only resumes the same pending operation and never guesses a base', () => {
  for (const action of ['link-pr', 'link-status']) {
    assert.match(schema([action]).usage, /--wait/);
    const input = { action, operation: 'first' };
    const result = { status: 'pending', operation: 'first', unresolved: true };
    assert.throws(() => githubRetry(input, { ...result, operation: 'different' }), /Incompatible/);
    assert.equal(githubRetry(input, { ...result, base: 'main' }), undefined);
    assert.equal(githubRetry(input, { ...result, status: 'preview' }), undefined);
  }
});
async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'signed-github-'));
  const plan = join(dir, 'planning.sqlite'),
    inbox = join(dir, 'pr-inbox.sqlite'),
    grant = join(dir, 'grants.json');
  const store = PlanningStore.create(plan);
  const db = new DatabaseSync(inbox);
  const follows = new FollowStore(db);
  const spaceId = 'test';
  store.apply({
    action: 'create-space',
    spaceId,
    operation: 'space',
    title: 'Test',
    repositories: ['team/issues'],
  });
  for (const id of ['a', 'b'])
    store.createAndPlace({ action: 'create', operation: id, id, title: id, kind: 'task' }, spaceId, 'place-' + id);
  const { server, url } = await startFixtureServer(
    store,
    dir,
    0,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    inbox,
    undefined,
    undefined,
    grant,
  );
  t.after(() => {
    server.close();
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const id = createHash('sha256')
    .update(publicKey.export({ format: 'der', type: 'spki' }))
    .digest('hex');
  const enable = () =>
    writeFileSync(
      grant,
      JSON.stringify({
        [id]: {
          access: 'all-spaces',
          expiresAt: Date.now() + 60000,
          publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
        },
      }),
    );
  enable();
  writeFileSync(join(dir, 'planning-key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), {
    mode: 0o600,
  });
  const call = (...args: string[]) =>
    dispatch(url, spaceId, ['--space', spaceId, ...args], dir, 'all-spaces-planning', {});
  const local = (...args: string[]) => runLocal([plan, '--space', spaceId, ...args]);
  return { call, local, plan, inbox, store, follows, dir, spaceId, grant, enable, db, url };
}

test('signed CLI and host share first reads, recheck grants, replay and scope receipts', async (t) => {
  const { call, local, plan, inbox, follows, dir, spaceId, grant, enable, db, url } = await fixture(t);
  const ref = 'team/issues#5',
    issue = 'https://github.com/team/issues/issues/6';
  const link = ['link-pr', 'a', ref, '--track', '--operation', 'first'];
  const waits: number[] = [];
  const waiting = (args: string[], duringWait?: () => Promise<void>) =>
    dispatch(url, spaceId, ['--space', spaceId, ...args, '--wait'], dir, 'all-spaces-planning', {},
      async (ms: number) => {
        waits.push(ms);
        await duringWait?.();
      });
  await assert.rejects(waiting([...link, '--dry-run']), /--wait/);
  await assert.rejects(waiting([...link, '--wait']), /--wait/);
  await assert.rejects(waiting(['link-issue', 'b', issue]), /Expected/);
  assert.equal((await call(...link, '--dry-run')).result.unresolved, true);
  assert.equal((await call('link-issue', 'b', issue, '--dry-run')).result.status, 'preview');
  assert.equal(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE name IN ('github_intents','issue_sources','pr_lookups')")
      .get(),
    undefined,
  );
  await assert.rejects(call('link-pr', 'a', 'other/repo#1', '--track'), /Register this repository/);
  assert.equal((await call(...link)).status, 'pending');
  assert.equal((await waiting(link)).status, 'pending');
  assert.deepEqual(waits, [65_000]);
  await assert.rejects(call('link-pr', 'b', ref, '--track', '--operation', 'first'), /Operation reused/);
  const delivery = ['link-pr', 'b', ref, '--delivery', '--operation', 'second'];
  assert.equal((await call(...delivery)).status, 'pending');
  const issueOp = (await call('link-issue', 'b', issue)).operation;
  let calls = 0;
  const execute = async (args: string[]) => {
    calls++;
    const isIssue = args[5].includes('issueOrPullRequest');
    const oid = 'a'.repeat(40);
    const empty = { totalCount: 0, nodes: [] };
    const data = {
      ledgerCost: { remaining: 4000, cost: 1, resetAt: new Date(Date.now() + 3600000) },
      r0: {
        id: 'UmVwbw==',
        databaseId: 999,
        nameWithOwner: 'Team/Issues',
        issueOrPullRequest: isIssue
          ? {
              __typename: 'Issue',
              number: 6,
              title: 'Bug',
              state: 'OPEN',
              stateReason: null,
              comments: empty,
              labels: empty,
              assignees: empty,
            }
          : null,
        pullRequest: isIssue
          ? null
          : {
              number: 5,
              title: 'Fix',
              state: 'OPEN',
              isDraft: true,
              merged: false,
              baseRefName: 'main',
              headRefOid: oid,
              updatedAt: new Date(),
              commits: { nodes: [{ commit: { oid, statusCheckRollup: { state: 'SUCCESS' } } }] },
              reviewDecision: null,
              gateReviews: { ...empty, pageInfo: { hasNextPage: false } },
              comments: empty,
              reviewThreads: { totalCount: 0 },
            },
      },
    };
    return 'HTTP/2.0 200 OK\r\n\r\n' + JSON.stringify({ data });
  };
  const resumed = await waiting(['link-status', 'first'], async () => {
    await tick(plan, inbox, execute);
    assert.equal(follows.list().length, 0);
  });
  assert.equal(resumed.status, 'linked');
  assert.equal(resumed.revision, 1);
  assert.deepEqual(waits, [65_000, 65_000]);
  assert.equal(calls, 2);
  assert.equal(follows.list().length, 1);
  writeFileSync(grant, '{}');
  await assert.rejects(call('link-status', 'first'), /403/);
  enable();
  assert.equal((await waiting(['link-status', 'second'])).base, 'main');
  assert.equal((await waiting(link)).status, 'linked');
  assert.equal(waits.length, 2);
  await assert.rejects(call(...delivery, '--base', 'wrong'), /differs/);
  assert.equal((await call(...delivery, '--base', 'main')).status, 'linked');
  assert.equal((await call('link-status', 'first')).status, 'linked');
  assert.equal((await call(...link)).revision, 1);
  assert.equal((await call('link-status', issueOp)).status, 'linked');
  assert.equal((await call('issue-links', 'b')).links[0].repoId, '999');
  assert.equal((await call('pr-links', 'b')).links[0].condition, 'merge');
  assert.equal((await call('changes')).items.length, 0);
  const original = follows.list()[0];
  assert.ok(!original.standalone && !original.tasks.length);
  follows.observe(original, { ...original.observation!, at: Date.now(), draft: false });
  const page = await call('changes', '--task', 'a');
  assert.equal(page.items.length, 1);
  local('mark-seen', 'a', '--through', page.items[0].through);
  assert.deepEqual(
    (await call('changes')).items.map((i: any) => i.task),
    ['b'],
  );
  assert.equal((await call('unlink-pr', 'a', ref, '--revision', '1')).status, 'removed');
  assert.equal((await call('unlink-pr', 'b', ref, '--revision', '1')).status, 'removed');
  assert.equal((await call('unlink-issue', 'b', issue, '--revision', '1')).status, 'removed');
  await tick(plan, inbox, execute);
  assert.equal(calls, 2);
});

test('reconcile separates a published tool from its downstream bump on host and signed client', async t => {
  const { call, local, plan, inbox, store, follows } = await fixture(t);
  const read = async (id: string) => {
    const remote = await call('reconcile', id);
    const host = local('reconcile', id);
    assert.deepEqual(remote, 'data' in host && JSON.parse(JSON.stringify(host.data)));
    return remote;
  };
  const pr = { repo: 'team/issues', repoId: '999', number: 1 };
  const observation = { at: Date.now() - 1000, head: 'a'.repeat(40), state: 'open' as const,
    draft: false, merged: false, base: 'main', title: 'Tool', checks: 'SUCCESS', reviews: 'r', comments: 'c' };
  follows.follow(pr);
  follows.observe(pr, observation);
  assert.equal((await call('link-pr', 'a', 'team/issues#1', '--delivery', '--base', 'main')).status, 'linked');
  const apply = (command: object) => call('apply', JSON.stringify(command));
  await apply({ action: 'link-npm', taskId: 'a', operation: 'package', revision: 0,
    name: 'tool', version: '1.0.0', kind: 'delivery' });
  await apply({ action: 'set-pr-handoff', taskId: 'a', operation: 'complete', revision: 0, localWorkComplete: true });
  const db = new DatabaseSync(plan);
  t.after(() => db.close());
  const order = { action: 'set-delivery-order', operation: 'order', revision: 0, fulfilment: 'agent-with-approval',
    source: { type: 'npm', taskId: 'a', name: 'tool', version: '1.0.0' },
    prerequisites: [{ type: 'pr', taskId: 'a', repoId: pr.repoId, number: pr.number }] };
  await apply(order);
  await assert.rejects(apply({ ...order, operation: 'stale' }), /Stale revision.*reconcile/);
  await npmTick(db, { fetch: async () => Response.json({ name: 'tool', versions: {} }) });
  const waiting = await read('a');
  assert.equal(waiting.deliverySteps[0].state, 'waiting');
  assert.match(waiting.deliverySteps[0].nextAction, /team\/issues#1/);
  follows.observe(pr, { ...observation, at: Date.now(), state: 'merged', merged: true });
  const ready = await read('a');
  assert.equal(ready.deliverySteps[0].state, 'ready');
  assert.match(ready.deliverySteps[0].nextAction, /approval.*tool@1.0.0/i);
  db.exec('UPDATE npm_cache SET attempted=0,due=0');
  await npmTick(db, {
    fetch: async () => Response.json({ name: 'tool', versions: { '1.0.0': { version: '1.0.0' } } }),
    settle: space => store.settleNpm(space, links => observedPrs(inbox, links)),
  });
  const release = await read('a');
  assert.equal(release.stage, 'Verified');
  assert.equal(release.npmLinks[0].status, 'published');
  assert.equal(release.deliverySteps[0].state, 'satisfied');
  assert.deepEqual(release.advisories, []);

  const link = ['link-pr', 'b', 'team/issues#2', '--delivery', '--base', 'main', '--operation', 'bump'];
  assert.throws(() => local(...link, '--wait', '--dry-run'), /--wait/);
  const wait = t.mock.method(Atomics, 'wait', () => {
    // Simulate the observer between transactions and prove a competing writer can enter.
    db.exec('BEGIN IMMEDIATE; ROLLBACK');
    const bump = { ...pr, number: 2 };
    follows.follow(bump);
    follows.observe(bump, { ...observation, title: 'Bump' });
    return 'timed-out';
  });
  const linked = local(...link, '--wait');
  assert.equal(wait.mock.callCount(), 1);
  wait.mock.restore();
  assert.equal('data' in linked && (linked.data as {status:string}).status, 'linked');
  const initial = await read('b');
  assert.equal(initial.stage, 'Planned');
  assert.equal(initial.prLinks[0].condition, 'merge');
  assert.match(initial.advisories.join(' '), /report/i);
  await call('report', JSON.stringify({ itemId: 'b', revision: initial.reportRevision,
    agent: 'Test', stage: 'Waiting', note: 'Needs merge and subsequent runtime check' }));
  const bump = await read('b');
  assert.equal(bump.stage, 'Waiting');
  assert.equal(bump.localWorkComplete, false);
  assert.match(bump.advisories.join(' '), /handoff/);
  assert.equal(bump.npmLinks.length, 0);
  assert.deepEqual(await read('a'), release);
});

const open = { head: 'a'.repeat(40), state: 'open' as const, draft: false, merged: false, base: 'main',
  title: 'Fix', checks: 'SUCCESS', reviews: 'r', comments: 'c' };

test('refresh-pr queues one bounded read for an active link and reports the last one', async t => {
  const { call, local, inbox, store, follows, dir, spaceId, grant, enable, db, url } = await fixture(t);
  const pr = { repo: 'team/issues', repoId: '999', number: 1 };
  const refresh = (task = 'a', ref = 'team/issues#1') => call('refresh-pr', task, ref);
  const health = (at = Date.now()) => writeFileSync(inbox + '.observer.json', JSON.stringify({ at, mode: 'batch',
    status: 'healthy', requestsHour: 1, budgetHour: 30, nextAt: at + 60_000 }));
  follows.follow(pr);
  follows.observe(pr, { ...open, at: Date.now() - 1000 });
  await call('link-pr', 'a', 'team/issues#1', '--delivery', '--base', 'main');
  await assert.rejects(refresh(), /observer offline/);
  health();
  await assert.rejects(refresh('b'), /No active link to this PR/);
  await assert.rejects(refresh('missing'), /404/);
  await assert.rejects(refresh('a', 'team/issues#2'), /No active link to this PR/);
  await assert.rejects(refresh('a', 'other/issues#1'), /No active link to this PR/);
  await assert.rejects(refresh('a', 'https://github.com/team/issues/issues/1'), /Invalid pull request reference/);
  await assert.rejects(call('refresh-pr', 'a', 'team/issues#1', '--dry-run'), /Unsupported --dry-run/);
  assert.throws(() => local('refresh-pr', 'a', 'team/issues#1', '--dry-run'), /Unsupported --dry-run/);
  await assert.rejects(call('refresh-pr', 'a', 'team/issues#1', '--revision', '1'), /TASK REF/);
  await assert.rejects(dispatch(url, spaceId, ['--space', spaceId, 'refresh-pr', 'a', 'team/issues#1'], dir, 'selected-planning', {}),
    /all-spaces planning/);
  const recent = await refresh();
  assert.equal(recent.status, 'cooling-down');
  assert.equal(recent.lastRead, 'less than a minute ago');
  assert.ok(Date.parse(recent.retryAt) > Date.now());
  assert.deepEqual(pendingRefreshes(db), []);

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 6 * 60_000 });
  health();
  enable();
  const cursor = follows.cursor();
  const revision = store.readPrRequirements(spaceId, 'a').links[0].revision;
  const first = await refresh('a', 'https://github.com/Team/Issues/pull/1');
  assert.deepEqual([first.status, first.pr, first.lastRead], ['queued', 'team/issues#1', '6 min ago']);
  assert.equal(first.lastReadAt, new Date(follows.get(pr)!.observation!.at).toISOString());
  const again = local('refresh-pr', 'a', 'team/issues#1');
  assert.equal('data' in again && (again.data as { status: string }).status, 'already-queued');
  const [queued] = pendingRefreshes(db);
  assert.equal(pendingRefreshes(db).length, 1);
  finishRefresh(db, pr, queued.requestedAt);
  assert.equal((await refresh()).status, 'cooling-down');
  assert.equal(follows.cursor(), cursor, 'a request is not an event');
  assert.equal(store.readPrRequirements(spaceId, 'a').links[0].revision, revision);

  writeFileSync(grant, '{}');
  await assert.rejects(refresh(), /403/);
  enable();
  await call('unlink-pr', 'a', 'team/issues#1', '--revision', '1');
  await assert.rejects(refresh(), /No active link to this PR/);
});

test('refresh-pr explains a host that does not know it', async t => {
  const { dir, spaceId } = await fixture(t);
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => String(input).endsWith('/proposals')
    ? Response.json({ error: 'Invalid GitHub command' }, { status: 400 })
    : Response.json([{ id: spaceId, title: 'Test', revision: 1 }]));
  await assert.rejects(dispatch('https://old.invalid', spaceId, ['--space', spaceId, 'refresh-pr', 'a', 'team/issues#1'],
    dir, 'all-spaces-planning', {}), /does not support refresh-pr yet/);
  assert.deepEqual(githubArgs(['refresh-pr', 'a', 'team/issues#1']), { action: 'refresh-pr', taskId: 'a', ref: 'team/issues#1' });
  assert.match(schema(['refresh-pr']).effect, /cooling-down/);
  assert.match(schema(['changes']).read, /asked to check notifications/);
});

test('reconcile dates an unmerged result and separates an unread merge from a conflict', async t => {
  const { call, local, store, follows, spaceId } = await fixture(t);
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const pr = { repo: 'team/issues', repoId: '999', number: 1 };
  const observe = (fields = {}) => follows.observe(pr, { ...open, at: Date.now(), ...fields });
  const read = () => {
    const result = local('reconcile', 'a');
    return ('data' in result && result.data) as ReturnType<typeof import('../client/pr-links.js').reconcile>;
  };
  const evidence = () => read().prLinks.map(link => 'evidence' in link && link.evidence)[0] as
    { reason?: string; lastCheck?: string };
  const report = (stage: 'Waiting' | 'Verified') => store.report({ itemId: 'a', spaceId, agent: 'Test', stage, note: 'Done',
    revision: read().reportRevision });
  const unread = /has not read a merge of team\/issues#1.*refresh-pr a REF/, conflict = /Verified conflicts/;
  follows.follow(pr);
  observe();
  await call('link-pr', 'a', 'team/issues#1', '--delivery', '--base', 'main');
  local('apply', JSON.stringify({ action: 'set-pr-handoff', taskId: 'a', operation: 'done', revision: 0, localWorkComplete: true }));
  report('Waiting');
  t.mock.timers.tick(6 * 60_000);
  const waiting = evidence();
  assert.equal(waiting.lastCheck, 'Not merged at last check, 6 min ago');
  assert.equal(waiting.reason, 'Waiting for merge into main', 'the reason itself does not age');
  assert.deepEqual(read().completion!.reasons, ['team/issues#1 · Waiting for merge into main · Not merged at last check, 6 min ago']);
  assert.deepEqual(store.handoffSnapshot(spaceId, 'a', () => follows.list()).completion!.reasons,
    ['team/issues#1 · Waiting for merge into main']);
  const links = local('pr-links', 'a');
  assert.match(JSON.stringify(links), /Not merged at last check, 6 min ago/);

  report('Verified');
  assert.match(read().advisories.join(' '), unread);
  assert.doesNotMatch(read().advisories.join(' '), conflict);
  t.mock.timers.tick(60 * 60_000);
  assert.match(read().advisories.join(' '), unread, 'stale evidence still predates the report');
  assert.equal(evidence().lastCheck, 'Not merged at last check, 1 h ago');

  observe();
  assert.match(read().advisories.join(' '), conflict, 'still open after the report');
  assert.doesNotMatch(read().advisories.join(' '), unread);
  t.mock.timers.tick(1000);
  report('Verified');
  assert.match(read().advisories.join(' '), unread);
  local('apply', JSON.stringify({ action: 'link-npm', taskId: 'a', operation: 'npm', revision: 0,
    name: 'tool', version: '1.0.0', kind: 'delivery' }));
  assert.match(read().advisories.join(' '), conflict, 'another condition is unmet');
  local('apply', JSON.stringify({ action: 'unlink-npm', taskId: 'a', operation: 'no-npm', revision: 1, name: 'tool', version: '1.0.0' }));

  for (const fields of [{ base: 'release' }, { state: 'closed' }]) {
    t.mock.timers.tick(1000);
    observe(fields);
    t.mock.timers.tick(1000);
    report('Verified');
    assert.match(read().advisories.join(' '), conflict, JSON.stringify(fields));
    assert.equal(evidence().lastCheck, undefined);
  }
  t.mock.timers.tick(1000);
  observe({ state: 'merged', merged: true, base: 'release' });
  t.mock.timers.tick(1000);
  report('Verified');
  assert.match(read().advisories.join(' '), conflict, 'merged elsewhere');
  t.mock.timers.tick(1000);
  observe({ state: 'merged', merged: true });
  assert.deepEqual(read().advisories, []);
  assert.equal(evidence().lastCheck, undefined);
});

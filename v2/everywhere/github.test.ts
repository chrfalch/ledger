import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';
import { FollowStore } from '../follow/store.js';
import { tick } from '../follow/observer.js';
import { runLocal } from '../client/workspace.js';

const { dispatch } = await import(new URL('./client.mjs', import.meta.url).href);
test('signed CLI and host share first reads, recheck grants, replay and scope receipts', async (t) => {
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
  const ref = 'team/issues#5',
    issue = 'https://github.com/team/issues/issues/6';
  const link = ['link-pr', 'a', ref, '--track', '--operation', 'first'];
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
  await tick(plan, inbox, execute);
  assert.equal(calls, 2);
  assert.equal(follows.list().length, 0);
  writeFileSync(grant, '{}');
  await assert.rejects(call('link-status', 'first'), /403/);
  enable();
  assert.equal((await call('link-status', 'second')).base, 'main');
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

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { FollowStore, type Observation } from '../follow/store.js';
import { PlanningStore } from '../core/planning.js';
import type { SearchIndex } from '../search/index.js';
import { linkKey } from '../search/index.js';
import { startFixtureServer } from './server.js';

const serve = { host: 'canvas.example.ts.net:8444', login: 'operator@example.org' };
const secret = 'https://example.org/plan?token=private-token';

async function setup(t: TestContext, options: { serve?: typeof serve; inbox?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'search-route-'));
  const store = PlanningStore.create(join(dir, 'planning.sqlite'));
  const inboxFile = join(dir, 'pr-inbox.sqlite');
  const db = new DatabaseSync(inboxFile);
  let operation = 0;
  const op = () => 'op-' + ++operation;
  for (const [spaceId, title] of [['one', 'One'], ['two', 'Two'], ['gone', 'Gone']])
    store.apply({ action: 'create-space', spaceId, title, operation: op(), logins: { own: ['private-login'] } });
  const task = (id: string, spaceId: string, links: string[] = []) => store.createAndPlace({ action: 'create', id, title: 'Task ' + id, kind: 'task', operation: op(),
    description: { goal: 'Private goal', context: 'Private context', acceptanceCriteria: 'Private criteria', links } }, spaceId, op());
  task('parent', 'one');
  task('shared', 'one', [secret]);
  task('removed', 'gone');
  store.apply({ action: 'add-placement', spaceId: 'two', itemId: 'shared', revision: 0, operation: op() });
  store.apply({ action: 'create-row', parentId: 'parent', rowId: 'row', revision: 0, title: 'Private child', operation: op() });
  store.promoteAndPlace({ action: 'promote-row', parentId: 'parent', rowId: 'row', revision: 1, childId: 'child', operation: op() }, 'one', op());
  store.apply({ action: 'create-row', parentId: 'parent', rowId: 'plain', revision: 0, title: 'Buy clips', link: secret, operation: op() });
  store.report({ spaceId: 'one', itemId: 'child', stage: 'Blocked', agent: 'Claude', note: 'Private note', revision: 0 });
  store.report({ spaceId: 'two', itemId: 'shared', stage: 'Verified', agent: 'Claude', note: 'Private note', revision: 0 });
  const pr = { repo: 'Team/App', repoId: 'R_app', number: 12 };
  const follow = new FollowStore(db);
  follow.follow(pr, 'child');
  follow.observe(pr, { at: Date.now() - 100, state: 'open', head: 'a'.repeat(40), checks: 'SUCCESS', draft: true, merged: false, title: 'Add widgets',
    base: 'main', reviews: 'x', comments: 'x', reviewStates: [], reviewFingerprints: [] } as Observation);
  store.applyPrRequirement({ action: 'link-pr', operation: op(), spaceId: 'one', taskId: 'child', revision: 0, pr: { forge: 'github.com', ...pr }, kind: 'tracking' });
  db.close();
  const place = store.getPlacement('one', 'parent')!;
  store.apply({ action: 'update-placement', operation: op(), spaceId: 'one', itemId: 'parent', revision: place.revision, folded: true, bookmarked: false, position: null });
  store.setSpaceRemoved('gone', store.listSpaces().find(space => space.id === 'gone')!.revision, true);
  const { server, url } = await startFixtureServer(store, dir, 0, options.serve, undefined, undefined, undefined, undefined, undefined,
    options.inbox === false ? undefined : inboxFile, undefined, undefined, join(dir, 'grants.json'));
  t.after(async () => {
    await new Promise(done => server.close(done));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const read = (headers: Record<string, string> = {}, method = 'GET') => new Promise<{ status?: number; text: string }>((resolve, reject) => {
    const req = request(url + '/api/search', { method, headers }, res => {
      let text = '';
      res.setEncoding('utf8').on('data', data => { text += data; }).on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end();
  });
  return { read, store };
}

test('one read lists every task of every space once, also a folded one, without its text', async t => {
  const { read } = await setup(t);
  const { status, text } = await read();
  assert.equal(status, 200);
  const { tasks, pulls, issues } = JSON.parse(text) as SearchIndex;
  assert.deepEqual(tasks, [
    { id: 'child', kind: 'task', title: 'Private child', revision: 1, places: [{ space: 'one', state: 'Blocked' }], has: ['team/app#12'] },
    { id: 'parent', kind: 'task', title: 'Task parent', revision: 1, places: [{ space: 'one', state: 'Planned' }], rows: ['Buy clips'], has: [linkKey(secret)] },
    { id: 'shared', kind: 'task', title: 'Task shared', revision: 1, places: [{ space: 'one', state: 'Planned' }, { space: 'two', state: 'Verified' }], has: [linkKey(secret)] },
  ]);
  assert.deepEqual(pulls, [{ ref: 'team/app#12', title: 'Add widgets', state: 'draft' }]);
  assert.deepEqual(issues, []);
  assert.doesNotMatch(text, /private-token|example\.org|Private (?:goal|context|criteria|note)|private-login|removed|Claude/);
});

test('tasks are still found when the pull request records are missing', async t => {
  const { read } = await setup(t, { inbox: false });
  const { status, text } = await read();
  assert.equal(status, 200);
  assert.equal(JSON.parse(text).tasks.length, 3);
});

test('only the operator of this canvas can read it', async t => {
  const { read, store } = await setup(t, { serve });
  const headers = { host: serve.host, 'tailscale-user-login': serve.login };
  const before = JSON.stringify(store.view('one'));
  assert.equal((await read(headers)).status, 200);
  const refused: Record<string, string>[] = [{}, { host: serve.host }, { ...headers, 'tailscale-user-login': 'other@example.org' }, { ...headers, host: 'other.example' },
    { ...headers, origin: 'https://other.example' }, { ...headers, 'x-ledger-key': 'key' }, { ...headers, 'x-ledger-signature': 'signature' }];
  for (const wrong of refused) {
    const { status, text } = await read(wrong);
    assert.equal(status, 403, JSON.stringify(wrong));
    assert.doesNotMatch(text, /Task/);
  }
  assert.equal((await read({ ...headers, origin: 'https://' + serve.host, 'content-type': 'application/json', 'x-ledger-fixture': '1' }, 'POST')).status, 404);
  assert.equal(JSON.stringify(store.view('one')), before);
});

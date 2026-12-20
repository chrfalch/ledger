import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { FollowStore, type Observation } from '../follow/store.js';
import { openFixture } from './fixture.js';
import { startFixtureServer } from './server.js';

const task = 'shared-layout';
const ref = { repo: 'team/project', repoId: 'team', number: 9 };
const headers = { 'X-Ledger-Fixture': '1', 'Content-Type': 'application/json' };

async function setup(t: TestContext, withInbox = true) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-links-route-'));
  const store = openFixture(dir);
  const inboxFile = join(dir, 'pr-inbox.sqlite');
  const db = withInbox ? new DatabaseSync(inboxFile) : undefined;
  const { server, url } = await startFixtureServer(store, dir, 0, undefined, undefined, undefined, undefined,
    undefined, undefined, inboxFile);
  t.after(async () => {
    await new Promise(done => server.close(done));
    db?.close(); store.close(); rmSync(dir, { recursive: true, force: true });
  });
  const base = `${url}/api/spaces/canvas/items/${task}`;
  const post = (body: unknown, path = base + '/pr-links', extra: Record<string, string> = headers) =>
    fetch(path, { method: 'POST', headers: extra, body: JSON.stringify(body) });
  return { store, url, base, post, follow: db && new FollowStore(db) };
}

function observation(): Observation {
  return { at: Date.now() - 100, state: 'open', head: 'a'.repeat(40), checks: 'SUCCESS', draft: false, merged: false,
    base: 'main', reviews: 'private', comments: 'private', reviewStates: [], reviewFingerprints: [] } as Observation;
}

test('PR routes resolve followed evidence, link, inspect and unlink a placed task', async t => {
  const { base, post, follow, url } = await setup(t);
  follow!.follow(ref);
  follow!.observe(ref, observation());

  const expected = { ...ref, base: 'main' };
  for (const reference of ['team/project#9', 'https://github.com/team/project/pull/9']) {
    const response = await fetch(base + '/pr-resolve?ref=' + encodeURIComponent(reference));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), expected);
  }
  assert.deepEqual(await (await fetch(base + '/pr-links')).json(), { taskId: task, handoffs: [], links: [] });

  const link = { action: 'link-pr', operation: 'link-1', taskId: task, revision: 0, pr: ref, kind: 'delivery', base: 'main' };
  const linked = await post(link);
  assert.equal(linked.status, 200);
  const receipt = await linked.json();
  assert.equal(receipt.revision, 1);
  assert.equal(receipt.pr.forge, 'github.com');
  assert.equal(receipt.condition, 'merge');
  // A lost acknowledgement replays the stored receipt.
  assert.deepEqual(await (await post(link)).json(), receipt);

  const inspected = await (await fetch(base + '/pr-links')).json();
  assert.equal(inspected.links.length, 1);
  assert.equal(inspected.links[0].evidence.outcome, 'waiting');
  // The requirement is global to the task, so another placement sees it.
  const other = await (await fetch(`${url}/api/spaces/release/items/${task}/pr-links`)).json();
  assert.equal(other.links[0].revision, 1);

  const stale = await post({ ...link, operation: 'link-2' });
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: 'Stale revision' });

  const handoff = await post({ action: 'set-pr-handoff', operation: 'handoff-1', taskId: task, revision: 0, localWorkComplete: true });
  assert.deepEqual(await handoff.json(), { taskId: task, revision: 1, localWorkComplete: true });

  const { repo: _, ...key } = ref;
  const unlinked = await post({ action: 'unlink-pr', operation: 'unlink-1', taskId: task, revision: 1, pr: key });
  assert.equal(unlinked.status, 200);
  assert.equal((await unlinked.json()).removed, true);
  const after = await (await fetch(base + '/pr-links')).json();
  assert.equal(after.links[0].removed, true);
  assert.equal(after.links[0].evidence, undefined);
  assert.deepEqual(after.handoffs, [{ taskId: task, revision: 1, localWorkComplete: true }]);
});

test('PR writes require evidence, the routed task and the browser write guards', async t => {
  const { base, post, follow, url, store } = await setup(t);
  const link = { action: 'link-pr', operation: 'link-1', taskId: task, revision: 0, pr: ref, kind: 'delivery', base: 'main' };
  const rejected = async (response: Response, status: number, error?: string | RegExp) => {
    assert.equal(response.status, status);
    const body = await response.json();
    if (typeof error === 'string') assert.equal(body.error, error);
    else if (error) assert.match(body.error, error);
  };

  // Unfollowed, stale and mismatched evidence all refuse the link.
  await rejected(await post(link), 400, 'Refresh the followed PR before linking');
  follow!.follow(ref);
  follow!.observe(ref, { ...observation(), at: Date.now() - 60 * 60 * 1000 });
  await rejected(await post(link), 400, 'Refresh the followed PR before linking');
  await rejected(await fetch(base + '/pr-resolve?ref=team%2Fproject%239'), 404, /^Follow or refresh/);
  follow!.observe(ref, observation());
  await rejected(await post({ ...link, base: 'release' }), 400, /differs from the latest observation/);
  await rejected(await post({ ...link, pr: { ...ref, repoId: 'other' } }), 400, /differs from the latest observation/);
  await rejected(await post({ ...link, base: undefined }), 400, 'Delivery requires base');

  // The body is the CLI command: no space, no forge, and only PR actions.
  await rejected(await post({ ...link, spaceId: 'canvas' }), 400, 'Unexpected PR command fields');
  await rejected(await post({ ...link, pr: { ...ref, forge: 'github.com' } }), 400, 'Invalid PR identity');
  await rejected(await post({ ...link, taskId: 'keyboard' }), 400, 'Command task differs from the route');
  await rejected(await post({ action: 'rename', operation: 'x', id: task, revision: 1, title: 'x' }), 400, 'Invalid PR action');
  await rejected(await post({ command: link }), 400, 'Invalid PR action');

  // Placement and space scope.
  await rejected(await post(link, `${url}/api/spaces/missing/items/${task}/pr-links`), 404);
  await rejected(await post({ ...link, taskId: 'missing' }, `${url}/api/spaces/canvas/items/missing/pr-links`), 404);
  await rejected(await fetch(`${url}/api/spaces/canvas/items/missing/pr-links`), 404);
  await rejected(await fetch(`${url}/api/spaces/canvas/items/missing/pr-resolve?ref=team%2Fproject%239`), 404);

  // Resolve input validation.
  for (const query of ['', '?ref=', '?ref=nope', '?ref=%E0%A4%A', '?ref=team%2Fproject%239&x=1', '?other=1'])
    assert.notEqual((await fetch(base + '/pr-resolve' + query)).status, 200, query);
  await rejected(await fetch(base + '/pr-resolve?ref=nope'), 400, 'Invalid pull request reference');
  await rejected(await fetch(base + '/pr-resolve?ref=team%2Fproject%2310'), 404, /^Follow or refresh/);

  // Same write guards as /api/commands.
  await rejected(await post(link, undefined, { 'Content-Type': 'application/json' }), 403, 'Expected fixture header');
  await rejected(await post(link, undefined, { 'X-Ledger-Fixture': '1', 'Content-Type': 'text/plain' }), 415);
  await rejected(await post(link, undefined, { ...headers, Origin: 'https://evil.example' }), 403, 'Invalid host or origin');
  await rejected(await post(link, undefined, { ...headers, 'X-Ledger-Key': 'k' }), 403, 'Expected signed proposal route');
  await rejected(await post({ ...link, operation: 'x'.repeat(20_000) }), 413);
  assert.equal((await fetch(base + '/pr-links', { method: 'PUT', headers, body: '{}' })).status, 404);

  // Nothing above wrote a requirement; the valid command still starts at revision 0.
  assert.deepEqual(store.readPrRequirements('canvas', task), { links: [], handoffs: [] });
  assert.equal((await post({ ...link, operation: 'ok', kind: 'tracking', base: undefined })).status, 200);
});

test('PR routes degrade without a followed PR database', async t => {
  const { base, post } = await setup(t, false);
  assert.deepEqual(await (await fetch(base + '/pr-links')).json(), { taskId: task, handoffs: [], links: [] });
  assert.equal((await fetch(base + '/pr-resolve?ref=team%2Fproject%239')).status, 404);
  const link = { action: 'link-pr', operation: 'link-1', taskId: task, revision: 0, pr: ref, kind: 'tracking' };
  assert.equal((await post(link)).status, 400);
  // Handoff needs no PR evidence.
  const handoff = await post({ action: 'set-pr-handoff', operation: 'h', taskId: task, revision: 0, localWorkComplete: false });
  assert.equal(handoff.status, 200);
});

test('delivery order route binds task, space and revision and requires a guarded write', async t => {
  const { base, post, store } = await setup(t);
  const path = base + '/delivery-order';
  const name = '@team/pkg', version = '1.0.0';
  store.applyNpmRequirement({action:'link-npm', operation:'release', spaceId:'canvas', taskId:task,
    revision:0, kind:'delivery', name, version});
  const cmd = {action:'set-delivery-order', operation:'order', spaceId:'canvas', revision:0,
    source:{type:'npm', taskId:task, name, version}, prerequisites:[], fulfilment:'operator'};
  assert.equal((await post(cmd, path, {})).status, 403);
  assert.equal((await post({...cmd, spaceId:'release'}, path)).status, 400);
  assert.equal((await post({...cmd, source:{...cmd.source, taskId:'another'}}, path)).status, 400);
  assert.equal((await post(cmd, path)).status, 200);
  assert.equal((await post(cmd, path)).status, 200);
  assert.equal((await post({...cmd, operation:'stale'}, path)).status, 409);
});

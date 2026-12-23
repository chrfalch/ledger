import { bindReports, signReport } from '../core/report-owner.js';
import { initialise, request, apply, publicKey as sessionKey } from '../ownership/signed.js';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { FollowStore } from '../follow/store.js';
import { runLocal } from '../client/workspace.js';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from './server.js';

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'signed-planning-'));
  const file = join(directory, 'grants.json');
  const database = join(directory, 'planning.sqlite');
  const store = PlanningStore.create(database);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Space' });
  store.createAndPlace({ action: 'create', operation: 'task', id: 't', kind: 'task', title: 'Initial' }, 's', 'place');
  const canvas = store.canvases.sync('a'.repeat(32), 's');
  store.canvases.sync('a'.repeat(32), 's', { revision: 0, itemIds: ['t'] });
  const { server, url } = await startFixtureServer(store, directory, 0, undefined, undefined, undefined,
    undefined, undefined, undefined, join(directory, 'pr-inbox.sqlite'), undefined, undefined, file);
  t.after(() => { server.close(); });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const id = createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  const grant = { spaceId: 's', publicKey: publicKey.export({ type: 'spki', format: 'pem' }), expiresAt: Date.now() + 60000 };
  const allow = (patch = {}) => writeFileSync(file, JSON.stringify({ [id]: { ...grant, ...patch } }));
  const command = { action: 'apply-proposal', kind: 'child', operation: randomUUID(), taskId: 't',
    canvasNumber: canvas.number, canvasIdentity: canvas.identity,
    spaceId: 's', selectionRevision: 1, placementRevision: 1, itemRevision: 1, spaceRevision: 1,
    title: 'Child', expiresAt: Date.now() + 900000 };
  const signature = (value: unknown = command, origin = url) =>
    sign(null, Buffer.from(JSON.stringify(['ledger-planning-v1', origin, value])), privateKey).toString('base64');
  async function responseFor(body: unknown = { command }, headers = {}, route = '/api/spaces/s/proposals') {
    const response = await fetch(url + route, { method: 'POST', headers: {
      'content-type': 'application/json', 'x-ledger-fixture': '1', origin: url, 'x-ledger-key': id,
      'x-ledger-signature': signature(), ...headers,
    }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  async function post(...args: Parameters<typeof responseFor>) {
    return (await responseFor(...args)).status;
  }
  return { url, command, file, allow, post, responseFor, store, signature, directory, database };
}

test('grant activation and revocation apply immediately even to retries', async t => {
  const { file, allow, post, store } = await fixture(t);
  assert.equal(await post(), 403);
  writeFileSync(file, '{');
  assert.equal(await post(), 403);
  allow({ expiresAt: Date.now() - 1 });
  assert.equal(await post(), 403);
  allow({ spaceId: 'other' });
  assert.equal(await post(), 403);
  allow({ publicKey: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }) });
  assert.equal(await post(), 403);
  assert.equal(store.view('s')?.entries.length, 1);
  allow();
  assert.equal(await post(), 200);
  assert.equal(await post(), 200);
  assert.equal(store.view('s')?.entries.length, 2);
  writeFileSync(file, '{}');
  assert.equal(await post(), 403);
});

test('signature binds exact edit, origin and space and permits only selected-task proposals', async t => {
  const { command, allow, post, store, signature } = await fixture(t);
  allow();
  const before = store.view('s');
  assert.equal(await post({ command: { ...command, title: 'Changed' } }), 403);
  assert.equal(await post({ command, extra: true }), 403);
  assert.equal(await post(undefined, { 'x-ledger-signature': signature(command, 'https://elsewhere') }), 403);
  assert.equal(await post(undefined, { 'x-ledger-key': '' }), 403);
  assert.equal(await post(undefined, { 'x-ledger-fixture': '0' }), 403);
  assert.equal(await post(undefined, { origin: 'https://elsewhere' }), 403);
  assert.equal(await post(undefined, {}, '/api/spaces/x/proposals'), 403);
  assert.equal(await post(command, {}, '/api/commands'), 403);
  const other = { ...command, action: 'launch' };
  assert.equal(await post({ command: other }, { 'x-ledger-signature': signature(other) }), 403);
  store.canvases.sync('a'.repeat(32), 's', { revision: 1, itemIds: [] });
  assert.equal(await post(), 409);
  assert.deepEqual(store.view('s'), before);
});

test('tree grants bind nested creation, descendant changes and exact retries to a selected task', async t => {
  const { command, allow, post, store, signature } = await fixture(t);
  const { kind, title, ...scope } = command;
  const submit = (value: unknown) => post({ command: value }, { 'x-ledger-signature': signature(value) });
  const create = { ...scope, action: 'create-tree', input: { children: [
    { id: 'a', title: 'First', ref: 'first', children: [{ id: 'sub', title: 'Nested' }] },
    { id: 'b', title: 'Second', dependsOn: ['first'] },
  ] } };
  allow();
  assert.equal(await submit(create), 403);
  allow({ tree: true });
  assert.equal(await submit(create), 200);
  assert.equal(await submit(create), 200);
  assert.equal(store.get('sub')?.parentId, 'a');
  assert.deepEqual(store.view('s')?.entries.find(e => e.item.id === 'b')?.dependencyIds, ['a']);
  assert.equal(await submit({ ...create, input: { rows: [{title: 'Different'}] } }), 409);
  assert.equal(await submit(command), 409);
  const change = { ...scope, action: 'update-tree', operation: randomUUID(), input: { operations: [
    { action: 'rename', id: 't', revision: 1, title: 'Renamed' },
    { action: 'set-description', id: 'sub', revision: 1,
      description: { context: '', goal: 'Check', acceptanceCriteria: '', links: [] } },
    { action: 'create-row', parentId: 'b', title: 'Check later' },
  ] } };
  assert.equal(await submit(change), 200);
  assert.equal(await submit(change), 200);
  assert.equal(store.get('t')?.title, 'Renamed');
  assert.equal(store.get('sub')?.description?.goal, 'Check');
  assert.equal(store.view('s')?.entries.find(e => e.item.id === 'b')?.rows?.length, 1);
  assert.equal(await submit({ ...change, operation: randomUUID() }), 409);
  allow({ tree: false });
  assert.equal(await submit(change), 403);
  allow({ tree: true });
  store.canvases.sync('a'.repeat(32), 's', { revision: 1, itemIds: [] });
  assert.equal(await submit(change), 409);
});

test('signed trees roll back when a later step escapes the subtree or cannot run', async t => {
  const { command, allow, post, store, signature } = await fixture(t);
  const { kind, title, ...scope } = command;
  const submit = (value: unknown) => post({ command: value }, { 'x-ledger-signature': signature(value) });
  store.createAndPlace({ action: 'create', operation: 'other', id: 'o', kind: 'task', title: 'Outside' }, 's', 'place-o');
  const before = store.view('s');
  allow({ tree: true });
  for (const step of [
    { action: 'rename', id: 'o', revision: 1, title: 'Bad' },
    { action: 'add-child', parentId: 'o', title: 'Bad' },
    { action: 'add-child', parentId: 't', title: 'Bad', children: [{ title: 'Bad', dependsOn: ['o'] }] },
    { action: 'reparent', id: 'o', revision: 1, parentId: 't' },
    { action: 'add-dependency', taskId: 't', dependsOn: 'o', revision: 0 },
    { action: 'remove-placement', itemId: 't', revision: 1 },
    { action: 'create-and-place', title: 'Root' },
    { action: 'create-row', parentId: 't', title: 'Bad', operation: 'unsafe' },
    { action: 'launch' },
  ]) {
    const input = { operations: [{ action: 'create-row', parentId: 't', title: 'Partial' }, step] };
    assert.equal(await submit({ ...scope, action: 'update-tree', input }), 400, step.action);
    assert.deepEqual(store.view('s'), before);
  }
  assert.equal(await submit({ ...scope, action: 'create-tree', input: { parentId: 'o', rows: [{ title: 'x' }] } }), 400);
  assert.equal(await submit({ ...scope, action: 'create-tree', input: { rows: [{ title: 'x' }] } }), 200);
});

test('direct planning requires an unambiguous full grant and fresh signed planning verbs', async t => {
  const { allow, post, signature, store } = await fixture(t);
  const check = { action: 'workspace', spaceId: 's', verb: 'check', expiresAt: Date.now() + 60000 };
  const send = (command: object) => post({ command }, { 'x-ledger-signature': signature(command) });
  allow({ tree: true });
  assert.equal(await send(check), 403);
  allow({ access: 'all-spaces' });
  assert.equal(await send(check), 403);
  allow({ access: 'all-spaces', spaceId: undefined });
  assert.equal(await send(check), 200);
  for (const patch of [{ verb: 'launch' }, { verb: 'select' }, { spaceId: 'other' }, { extra: true },
    { expiresAt: Date.now() - 1 }, { expiresAt: Date.now() + 180000 }])
    assert.equal(await send({ ...check, ...patch }), 403);
  const before = store.view('s');
  assert.equal(await send({ ...check, verb: 'apply', argument: '{"action":"launch"}' }), 400);
  assert.deepEqual(store.view('s'), before);
  allow({ access: 'all-spaces', spaceId: undefined, expiresAt: Date.now() - 1 });
  assert.equal(await send(check), 403);
});

test('shared installation grants cannot report as a previous coordinator after transfer', async t => {
  const { directory, database, allow, post, store, signature, url } = await fixture(t);
  const key = () => generateKeyPairSync('ed25519').privateKey;
  const old = key(), next = key(), hub = key();
  const journal = join(directory, 'owner.sqlite'), roster = join(directory, 'roster.json');
  const members = { old: sessionKey(old), next: sessionKey(next), operator: sessionKey(key()) };
  writeFileSync(roster, JSON.stringify({ members }));
  const address = initialise(journal, { root: 't', owner: 'old', members, repositories: ['test/repo'] }, hub);
  const readOwner = async () => (await fetch(url + '/api/spaces/s/items/t/coordinator')).json();
  assert.equal(await readOwner(), null);
  PlanningStore.withSnapshot(database, true, db => bindReports(db, address, journal, roster));
  assert.equal((await readOwner()).owner, 'old');
  assert.equal(store.coordinatorInSpace('other', 't'), undefined);
  assert.equal((await fetch(url + '/api/spaces/s/items/t/coordinator', { headers: {'x-ledger-key':'x'} })).status, 403);
  allow({ access: 'all-spaces', spaceId: undefined });
  const send = (data: unknown, verb = 'report') => {
    const command = { action: 'workspace', spaceId: 's', verb, argument: JSON.stringify(data), expiresAt: Date.now() + 60000 };
    return post({ command }, { 'x-ledger-signature': signature(command) });
  };
  const report = { spaceId: 's', itemId: 't', revision: 0, agent: 'Team', stage: 'Working' as const, note: 'Test' };
  const first = signReport(address, report, 1, old);
  assert.equal(await send(report), 400);
  const rival = new DatabaseSync(journal);
  try {
    rival.exec('BEGIN IMMEDIATE');
    store.writeBatch(() => {
      assert.throws(() => store.report(first), /coordinator/);
      assert.throws(() => store.report(first), /coordinator/);
    });
  } finally { rival.close(); }
  assert.throws(() => store.report({ ...first, hideRevisions: [1] }), /coordinator/);
  // A request is part of the signed report. It cannot be added or changed later.
  assert.throws(() => store.report({ ...first, needs: 'Merge it' }), /coordinator/);
  assert.equal(await send(first), 200);
  store.writeBatch(() => {
    store.report(first);
    const contender = new DatabaseSync(journal);
    try { assert.throws(() => contender.exec('BEGIN IMMEDIATE'), /locked/); } finally { contender.close(); }
  });
  const transfer = request(address, 'next', next, { revision: 1, generation: 1, action: 'transfer',
    args: ['old', 'next', 'confirmed-in-conversation'] });
  apply(journal, hub, transfer, { active: () => true, conversationalSuccessor: () => true });
  assert.equal((await readOwner()).owner, 'next');
  const fresh = { ...report, revision: 1, note: 'After transfer', needs: 'Merge it' };
  assert.equal(await send(first), 400);
  assert.equal(await send(signReport(address, fresh, 2, old)), 400);
  assert.equal(await send(signReport(address, fresh, 1, next)), 400);
  const current = signReport(address, fresh, 2, next);
  assert.equal(await send({ ...current, stage: 'Verified' }), 400);
  assert.equal(await send({ ...current, needs: 'Close it' }), 400);
  assert.equal(await send(current), 200);
  assert.equal(await send(current), 200);
  const list = { action: 'workspace', spaceId: 's', verb: 'inbox', expiresAt: Date.now() + 60000 };
  assert.equal(await post({ command: list }, { 'x-ledger-signature': signature(list) }), 200);
  assert.equal(await send({ operation: 'rename-test', operations: [
    { action: 'rename', id: 't', revision: 1, title: 'Collaborative' },
    { action: 'add-child', parentId: 't', id: 'child', title: 'Child' },
  ] }, 'update-tree'), 200);
  assert.equal(store.get('t')?.title, 'Collaborative');
  assert.throws(() => store.report({ ...report, itemId: 'child' }), /coordinator/);
  store.createAndPlace({ action: 'create', operation: 'other', id: 'o', kind: 'task', title: 'Outside' }, 's', 'place-o');
  assert.throws(() => store.apply({ action: 'reparent', operation: 'move', id: 'child',
    revision: 1, parentId: 'o', rowId: 'moved' }), /ownership/);
  assert.equal(await send({ ...report, itemId: 'o' }), 200);
  writeFileSync(roster, JSON.stringify({ members: {} }));
  assert.equal(await send(current), 400);
});

test('a preview signature cannot authorize a write and the preview does not consume the operation', async t => {
  const { allow, command, signature, post, store } = await fixture(t);
  allow({ access: 'all-spaces', spaceId: undefined });
  const before = store.view('s');
  const rename = { action: 'rename', operation: 'edit', id: 't', revision: 1, title: 'Proposed' };
  const write = { action: 'workspace', spaceId: 's', verb: 'apply', expiresAt: Date.now() + 60000,
    argument: JSON.stringify(rename) };
  const preview = { ...write, dryRun: true };
  const send = (value: object, signed = value) => post({ command: value }, { 'x-ledger-signature': signature(signed) });
  assert.equal(await send(write, preview), 403);
  assert.equal(await send(preview, write), 403);
  for (const invalid of [{ ...preview, verb: 'list' }, { ...preview, dryRun: 'true' }, { ...preview, dryRun: false },
    { ...preview, dryrun: true }, { ...command, dryRun: true }])
    assert.equal(await send(invalid), 403);
  assert.equal(await send(preview), 200);
  assert.deepEqual(store.view('s'), before);
  assert.equal(await send({ ...write, argument: JSON.stringify({ ...rename, title: 'Final' }) }), 200);
  assert.equal(store.get('t')?.title, 'Final');
  assert.equal(store.get('t')?.revision, 2);
});

test('signed previews and writes share field diagnostics and stale guards without changing history', async t => {
  const { allow, signature, responseFor, store } = await fixture(t);
  allow({ access: 'all-spaces', spaceId: undefined });
  const before = store.view('s');
  for (const mode of [{ dryRun: true }, {}]) {
    async function refused(verb: string, input: object, status: number, rule: RegExp) {
      const command = { action: 'workspace', spaceId: 's', verb, argument: JSON.stringify(input),
        expiresAt: Date.now() + 60000, ...mode };
      const response = await responseFor({ command }, { 'x-ledger-signature': signature(command) });
      assert.equal(response.status, status, JSON.stringify(response.body));
      assert.match((response.body as { error: string }).error, rule);
    }
    await refused('create-tree', { operation: 'new', spaceRevision: 2, root: { title: 'New' } }, 409, /Stale space revision/);
    await refused('update-tree', { operation: 'change', operations: [
      { action: 'rename', id: 't', revision: 2, title: 'Late' }] }, 409, /Stale revision/);
    await refused('apply', { action: 'rename', id: 't', revision: 1, operation: 'bad', title: 'New', repo: 'a/b' },
      400, /Unexpected field: repo/);
    const report = { itemId: 't', revision: 0, stage: 'Working', agent: 'Test', note: 'Ready' };
    await refused('report', { ...report, revision: 1 }, 409, /Stale progress revision/);
    await refused('report', { ...report, stage: 'Review' }, 400, /Review requires/);
    await refused('report', { ...report, note: 'x'.repeat(300) }, 400, /note must/);
    assert.deepEqual(store.view('s'), before);
  }
});

test('signed and local PR registration share evidence, projection, receipts and permission checks', async t => {
  const { url, file, allow, signature, responseFor, directory, database, store } = await fixture(t);
  const send = (input: object | string, dryRun = false) => {
    const command = { action: 'workspace', spaceId: 's', expiresAt: Date.now() + 60_000,
      verb: typeof input === 'string' ? 'pr-links' : 'apply',
      argument: typeof input === 'string' ? input : JSON.stringify(input), ...(dryRun && { dryRun }) };
    return responseFor({ command }, { 'x-ledger-signature': signature(command) });
  };
  async function graph() {
    const response = await fetch(url + '/api/spaces/s', { headers: { 'x-ledger-fixture': '1' } });
    assert.equal(response.status, 200);
    return (await response.json() as import('../core/planning.js').SpaceView).prNodes;
  }
  const pr = { repo: 'org/repo', number: 12, repoId: 'repo1' };
  const link = { action: 'link-pr', taskId: 't', revision: 0, operation: 'delivery', pr, kind: 'delivery', base: 'main' };
  allow({ tree: true });
  assert.equal((await send(link)).status, 403);
  assert.equal((await send('t')).status, 403);
  allow({ access: 'all-spaces', spaceId: undefined });
  assert.equal((await send(link)).status, 400);
  const db = new DatabaseSync(join(directory, 'pr-inbox.sqlite'));
  t.after(() => db.close());
  const inbox = new FollowStore(db);
  inbox.follow(pr);
  const at = Date.now() - 1000;
  const observation = { at, head: 'a'.repeat(40), state: 'open' as const, draft: true, merged: false,
    base: 'main', title: 'Compile Siri skills', checks: 'SUCCESS', reviews: 'r', comments: 'c' };
  inbox.observe(pr, observation);
  for (const bad of [{ condition: 'checks' }, { base: 'dev' }, { pr: { ...pr, repoId: 'other' } },
    { base: undefined }, { taskId: 'missing' }, { spaceId: 'other' }])
    assert.equal((await send({ ...link, ...bad }, true)).status, 400);
  assert.equal((await send(link, true)).status, 200);
  assert.equal(await graph(), undefined);
  assert.equal((await send(link)).status, 200);
  assert.equal((await send({ ...link, operation: 'other' })).status, 409);
  // An independently signed installation must see the first device's revision.
  const second = generateKeyPairSync('ed25519');
  const secondId = createHash('sha256').update(second.publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), [secondId]: {
    access: 'all-spaces', expiresAt: Date.now() + 60_000, publicKey: second.publicKey.export({ type: 'spki', format: 'pem' }),
  } }));
  const read = { action: 'workspace', spaceId: 's', verb: 'pr-links', argument: 't', expiresAt: Date.now() + 60_000 };
  const other = await responseFor({ command: read }, { 'x-ledger-key': secondId,
    'x-ledger-signature': sign(null, Buffer.from(JSON.stringify(['ledger-planning-v1', url, read])), second.privateKey).toString('base64') });
  assert.equal(other.status, 200);
  assert.deepEqual(other.body, (await send('t')).body);
  const local = (...args: string[]) => runLocal([database, 's', ...args]);
  const inspected = local('pr-links', 't');
  assert.deepEqual((await send('t')).body, 'data' in inspected && JSON.parse(JSON.stringify(inspected.data)));
  assert.equal((await graph())?.[0].state, 'draft');
  const snapshot = local('reconcile', 't');
  assert.ok('data' in snapshot);
  assert.match(JSON.stringify(snapshot.data), /set-pr-handoff/);
  assert.match(JSON.stringify(snapshot.data), /Use Waiting/);

  store.createAndPlace({ action: 'create', id: 'u', operation: 'u', kind: 'task', title: 'Docs' }, 's', 'place-u');
  const tracking = { ...link, taskId: 'u', kind: 'tracking', base: undefined, operation: 'track' };
  local('apply', '--dry-run', JSON.stringify(tracking));
  assert.equal((await graph())?.[0].links.length, 1);
  local('apply', JSON.stringify(tracking));
  const watcher = local('reconcile', 'u');
  assert.ok('data' in watcher);
  assert.match(JSON.stringify(watcher.data), /No active delivery requirement/);
  assert.doesNotMatch(JSON.stringify(watcher.data), /set-pr-handoff/);

  const nodes = await graph();
  assert.equal(nodes?.length, 1);
  assert.deepEqual(nodes?.[0].links, [{ taskId: 't', condition: 'merge' }, { taskId: 'u', condition: null }]);
  inbox.observe(pr, { ...observation, at: at + 1, draft: false, state: 'closed' });
  assert.match(JSON.stringify((await send('t')).body), /"outcome":"blocked"/);
  assert.doesNotMatch(JSON.stringify((await send('u')).body), /"outcome"/);
  assert.equal(store.view('s')?.entries[0].updates, undefined);
  inbox.gap(pr, at + 2);
  assert.equal((await graph())?.[0].state, 'unknown');
  assert.equal((await send(link)).status, 200);
  assert.equal((await send({ ...link, operation: 'change', revision: 1 })).status, 400);
  inbox.observe(pr, { ...observation, at: at + 3, draft: false, state: 'merged', merged: true });
  assert.match(JSON.stringify((await send('t')).body), /"outcome":"satisfied"/);
  assert.equal((await send({ action: 'unlink-pr', taskId: 't', operation: 'detach', revision: 1,
    pr: { number: 12, repoId: 'repo1' } })).status, 200);
  assert.deepEqual((await graph())?.[0].links, [{ taskId: 'u', condition: null }]);
  store.apply({ action: 'reparent', operation: 'nest', id: 'u', revision: 1, parentId: 't', rowId: 'docs' });
  store.apply({ action: 'update-placement', operation: 'fold', itemId: 't', spaceId: 's',
    revision: 1, folded: true, bookmarked: false, position: null });
  assert.equal(await graph(), undefined);
  assert.equal(store.readPrRequirements('s', 'u').links[0].removed, false);
  allow();
  assert.equal((await send(link)).status, 403);
});

test('three signed delivery gates require current evidence and a separate local handoff', async t => {
  const { url, directory, store, allow, responseFor, signature } = await fixture(t);
  allow({ access: 'all-spaces', spaceId: undefined });
  const db = new DatabaseSync(join(directory, 'pr-inbox.sqlite'));
  t.after(() => db.close());
  const inbox = new FollowStore(db);
  const at = Date.now() - 10_000;
  const head = 'a'.repeat(40);
  const pr = (number: number) => ({ repoId: 'stable', repo: 'org/app', number });
  const send = async (input: object) => {
    const command = { action: 'workspace', spaceId: 's', verb: 'apply', argument: JSON.stringify(input),
      expiresAt: Date.now() + 60000 };
    const response = await responseFor({ command }, { 'x-ledger-signature': signature(command) });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  const entry = async () => {
    const response = await fetch(url + '/api/spaces/s', { headers: { 'x-ledger-fixture': '1' } });
    return (await response.json() as import('../core/planning.js').SpaceView).entries[0];
  };
  const observation = { at, head, state: 'open' as const, draft: false, merged: false, base: 'main',
    checks: 'SUCCESS', reviews: 'r', comments: 'c' };
  const reviewEvidence = { head, base: 'main', decision: 'APPROVED' as const, submittedAt: at, approvedAt: at };
  const checksEvidence = { ...pr(3), at, head, base: 'main', required: ['passed' as const] };
  store.report({ spaceId: 's', itemId: 't', agent: 'Codex', revision: 0, stage: 'Working', note: 'Prepare the release' });
  for (const number of [1, 2, 3]) {
    inbox.follow(pr(number));
    inbox.observe(pr(number), { ...observation, ...(number === 3 ? { checksEvidence } : { reviewEvidence }) });
    const condition = ['review', 'approval', 'checks'][number - 1];
    const link = { action: 'link-pr', taskId: 't', operation: condition, pr: pr(number), revision: 0,
      base: 'main', kind: 'delivery', condition };
    const receipt = await send(link);
    assert.deepEqual(await send(link), receipt);
  }
  const { displayStage, readyForVerification } = await import('../core/parent-progress.js');
  assert.equal(displayStage(await entry()), 'Working');
  await send({ action: 'set-pr-handoff', operation: 'done', taskId: 't', revision: 0, localWorkComplete: true });
  assert.equal(displayStage(await entry()), 'Waiting');
  assert.equal(readyForVerification(await entry()), false);
  const baseline = store.readPrRequirements('s', 't').links[0].baseline!;
  assert.ok(baseline > at);
  const observed = Date.now();
  assert.ok(observed > baseline);
  inbox.observe(pr(1), { ...observation, at: observed, reviewEvidence: { ...reviewEvidence, submittedAt: observed } });
  assert.equal(displayStage(await entry()), 'Verified');
  inbox.observe(pr(3), { ...observation, at: at + 1, checksEvidence: { ...checksEvidence, at: at + 1, required: ['failed'] } });
  assert.equal(displayStage(await entry()), 'Blocked');
  inbox.gap(pr(3), at + 2);
  const uncertain = await entry();
  assert.equal(uncertain.delivery?.requirements[2].outcome, 'unknown');
  assert.equal(readyForVerification(uncertain), false);
  assert.equal(uncertain.updates?.[0].stage, 'Working');
  assert.equal(uncertain.updates?.length, 1);
});

test('signed npm links share local revisions and handoff, with no writes in preview', async t => {
  const { allow, signature, responseFor, database } = await fixture(t);
  const send = (input: object | string, dryRun = false) => {
    const command = { action: 'workspace', spaceId: 's', expiresAt: Date.now() + 60_000,
      verb: typeof input === 'string' ? 'npm-links' : 'apply',
      argument: typeof input === 'string' ? input : JSON.stringify(input), ...(dryRun && { dryRun }) };
    return responseFor({ command }, { 'x-ledger-signature': signature(command) });
  };
  const target = { taskId: 't', name: '@org/example', version: '1.0.0-beta.1' };
  const link = { ...target, action: 'link-npm', kind: 'delivery', revision: 0, operation: 'release' };
  allow({ tree: true });
  assert.equal((await send(link)).status, 403);
  assert.equal((await send('t')).status, 403);
  allow({ access: 'all-spaces', spaceId: undefined });
  for (const patch of [{ spaceId: 'other' }, { version: 'latest' }, { registry: 'https://other.invalid' }])
    assert.equal((await send({ ...link, ...patch }, true)).status, 400);
  const local = (...args: string[]) => runLocal([database, 's', ...args]);
  local('apply', '--dry-run', JSON.stringify(link));
  assert.equal((await send(link, true)).status, 200);
  assert.deepEqual((await send('t')).body, { taskId: 't', links: [], handoffs: [] });
  const first = await send(link);
  assert.equal(first.status, 200);
  assert.deepEqual(await send(link), first);
  assert.equal((await send({ ...link, operation: 'stale' })).status, 409);
  local('apply', JSON.stringify({ action: 'set-pr-handoff', taskId: 't', operation: 'done', revision: 0, localWorkComplete: true }));
  const inspected = local('npm-links', 't');
  assert.deepEqual((await send('t')).body, 'data' in inspected && JSON.parse(JSON.stringify(inspected.data)));
  const refresh = { ...target, action: 'refresh-npm', operation: 'check', revision: 1 };
  assert.equal((await send(refresh, true)).status, 200);
  assert.equal((await send(refresh)).status, 200);
  local('apply', JSON.stringify({ ...target, action: 'unlink-npm', operation: 'remove', revision: 2 }));
  const result = (await send('t')).body as { links: { removed: boolean; revision: number }[]; handoffs: { localWorkComplete: boolean }[] };
  assert.equal(result.links[0].removed, true);
  assert.equal(result.links[0].revision, 3);
  assert.equal(result.handoffs[0].localWorkComplete, true);
});

test('reconcile reads the placed report and parent, checks delivery and never reports or hands off', async t => {
  const { store, database, allow, responseFor, signature } = await fixture(t);
  const read = (argument: string, extra = {}) => {
    const command = { action: 'workspace', spaceId: 's', verb: 'reconcile', argument, expiresAt: Date.now() + 60_000, ...extra };
    return responseFor({ command }, { 'x-ledger-signature': signature(command) });
  };
  const local = (...args: string[]) => runLocal([database, 's', ...args]);
  allow({ tree: true });
  assert.equal((await read('t')).status, 403);
  allow({ access: 'all-spaces', spaceId: undefined });
  assert.equal((await read('t', { dryRun: true })).status, 403);
  assert.equal((await read('Initial')).status, 400);
  assert.equal((await read('')).status, 400);
  assert.throws(() => local('reconcile', 't', 'extra'), /one argument/);
  local('update-tree', JSON.stringify({ operation: 'setup', spaceRevision: 1, operations: [
    { action: 'add-child', id: 'child', parentId: 't', title: 'Release' },
  ] }));
  store.report({ spaceId: 's', itemId: 't', agent: 'Codex', revision: 0, stage: 'Working', note: 'Prepare' });
  const release = { taskId: 'child', name: '@org/tool', version: '1.2.3' };
  local('apply', JSON.stringify({ ...release, kind: 'delivery', action: 'link-npm', operation: 'npm', revision: 0 }));
  const before = store.view('s');
  const result = await read('child');
  assert.equal(result.status, 200);
  const snapshot = local('reconcile', 'child');
  assert.ok('data' in snapshot);
  assert.deepEqual(result.body, JSON.parse(JSON.stringify(snapshot.data)));
  const first = result.body as ReturnType<typeof import('../client/pr-links.js').reconcile>;
  assert.deepEqual(first.parent, { taskId: 't', title: 'Initial', stage: 'Working', reportRevision: 1 });
  assert.equal(first.stage, 'Planned');
  assert.equal(first.reportRevision, 0);
  assert.equal(first.localWorkComplete, false);
  assert.equal(first.handoffRevision, 0);
  assert.equal(first.npmLinks[0].kind, 'delivery');
  assert.match(first.advisories.join(' '), /No progress report.*set-pr-handoff/);
  assert.deepEqual(store.view('s'), before);
  local('apply', JSON.stringify({ taskId: 'child', action: 'set-pr-handoff', localWorkComplete: true, operation: 'done', revision: 0 }));
  store.report({ spaceId: 's', itemId: 'child', agent: 'Codex', revision: 0, stage: 'Waiting', note: 'Publication' });
  const next = (await read('child')).body as typeof first;
  assert.equal(next.stage, 'Waiting');
  assert.equal(next.report?.note, 'Publication');
  assert.deepEqual(((await read('t')).body as typeof first).advisories, []);
  assert.equal(next.reportRevision, 1);
  assert.equal(next.localWorkComplete, true);
  assert.equal(next.handoffRevision, 1);
  assert.doesNotMatch(next.advisories.join(' '), /set-pr-handoff/);
});

test('signed tree, reconciliation and canvas agree on inherited LLP sections and missing citations', async t => {
  const { allow, signature, responseFor, url, database, store } = await fixture(t);
  allow({ access: 'all-spaces', spaceId: undefined });
  const call = async (verb: string, argument: string) => {
    const command = { action: 'workspace', spaceId: 's', verb, argument, expiresAt: Date.now() + 60_000 };
    const result = await responseFor({ command }, { 'x-ledger-signature': signature(command) });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  const link = 'https://github.com/chrfalch/ledger/blob/main/llp/0012-agent-owned-execution.decision.md#one-handoff';
  const description = { context: '', goal: '', acceptanceCriteria: '', links: [] };
  await call('update-tree', JSON.stringify({ operation: 'llp-plan', spaceRevision: 1, operations: [
    { action: 'set-description', id: 't', revision: 1, description: { ...description, links: [link] } },
    { action: 'add-child', id: 'sub', parentId: 't', title: 'Deliver',
      description: { ...description, context: 'LLP 0011 and 0012' } },
  ] }));
  const snapshot = await call('reconcile', 'sub') as ReturnType<typeof import('../client/pr-links.js').reconcile>;
  assert.deepEqual(snapshot.llps?.map(r => [r.number, r.sourceId, r.section, r.url]), [['0012', 't', 'one-handoff', link]]);
  assert.deepEqual(snapshot.missingLlps, ['0011']);
  assert.match(snapshot.advisories.join(' '), /0011/);
  store.apply({ action: 'update-placement', itemId: 't', spaceId: 's', revision: 1, operation: 'fold',
    folded: true, bookmarked: false, position: null });
  const tree = await call('tree', 'sub') as { root: { llps: unknown; description: unknown } };
  assert.deepEqual(tree.root.description, { ...description, context: 'LLP 0011 and 0012' });
  assert.deepEqual(tree.root.llps, snapshot.llps);
  const response = await fetch(url + '/api/spaces/s', { headers: { 'x-ledger-fixture': '1' } });
  const view = await response.json() as import('../core/planning.js').SpaceView;
  assert.deepEqual(view.entries.find(e => e.item.id === 'sub')?.llps, snapshot.llps);
  const local = runLocal([database, 's', 'reconcile', 'sub']);
  assert.deepEqual('data' in local && JSON.parse(JSON.stringify(local.data)), snapshot);
});

test('delivery ordering needs all-spaces planning and shares preview, revisions and readback with local edits', async t => {
  const { allow, signature, responseFor, database, store } = await fixture(t);
  const source = { type: 'npm', taskId: 't', name: '@team/example', version: '1.2.3' };
  const prerequisites = [{ type: 'task', taskId: 'before' }];
  const rule = { action: 'set-delivery-order', operation: 'order', source, prerequisites, revision: 0,
    fulfilment: 'agent-with-approval' };
  const send = (input: object | string, dryRun = false) => {
    const command = { action: 'workspace', spaceId: 's', expiresAt: Date.now() + 60_000,
      verb: typeof input === 'string' ? 'reconcile' : 'apply',
      argument: typeof input === 'string' ? input : JSON.stringify(input), ...(dryRun && { dryRun }) };
    return responseFor({ command }, { 'x-ledger-signature': signature(command) });
  };
  const local = (...args: string[]) => {
    const result = runLocal([database, 's', ...args]);
    if (!('data' in result)) throw Error('Missing response');
    return JSON.parse(JSON.stringify(result.data));
  };
  store.createAndPlace({ action: 'create', operation: 'add-before', id: 'before', kind: 'task', title: 'Prepare' }, 's', 'place-before');
  local('apply', JSON.stringify({ action: 'link-npm', taskId: 't', name: source.name, version: source.version,
    kind: 'delivery', revision: 0, operation: 'link-release' }));
  allow({ tree: true });
  assert.equal((await send(rule)).status, 403);
  allow({ access: 'all-spaces', spaceId: undefined });
  assert.equal((await send({ ...rule, spaceId: 'other' })).status, 400);
  const initial = local('reconcile', 't').deliverySteps;
  const preview = local('apply', '--dry-run', JSON.stringify(rule));
  assert.equal(preview.dryRun, true);
  assert.deepEqual((await send(rule, true)).body, preview);
  assert.deepEqual(local('reconcile', 't').deliverySteps, initial);
  const saved = await send(rule);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body, preview.result);
  assert.deepEqual(await send(rule), saved);
  assert.equal((await send({ ...rule, operation: 'stale-rule' })).status, 409);
  const steps = local('reconcile', 't').deliverySteps;
  assert.equal(steps[0].revision, 1);
  assert.equal(steps[0].fulfilment, rule.fulfilment);
  assert.deepEqual(steps[0].prerequisites, prerequisites);
  assert.deepEqual(local('tree', 't').root.deliverySteps, steps);
  const signed = await send('t');
  assert.equal(signed.status, 200);
  assert.deepEqual((signed.body as { deliverySteps: unknown }).deliverySteps, steps);
  local('apply', JSON.stringify({ ...rule, revision: 1, operation: 'clear', prerequisites: [], fulfilment: undefined }));
  const cleared = local('reconcile', 't').deliverySteps[0];
  assert.equal(cleared.revision, 2);
  assert.deepEqual(cleared.prerequisites, []);
  assert.equal(cleared.fulfilment, undefined);
});

test('signed tree previews advise on new paths without saving or changing the write receipt', async t => {
  const { allow, signature, responseFor, store } = await fixture(t);
  allow({ access: 'all-spaces', spaceId: undefined });
  const before = store.view('s');
  async function send(verb: string, input: object, dryRun = true) {
    const command = { action: 'workspace', spaceId: 's', verb, argument: JSON.stringify(input),
      expiresAt: Date.now() + 60000, ...(dryRun && { dryRun: true }) };
    const response = await responseFor({ command }, { 'x-ledger-signature': signature(command) });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body as { quality?: { findings: {code: string; taskId: string; relatedId: string}[] } };
  }
  const tree = { operation: 'create-pipeline', parentId: 't', children: [
    { id: 'base', title: 'Define API' },
    { id: 'mid', title: 'Implement API', dependsOn: ['base'] },
    { id: 'end', title: 'Integrate', dependsOn: ['mid', 'base'] },
  ] };
  const preview = await send('create-tree', tree);
  assert.deepEqual(preview.quality?.findings.map(f => [f.code, f.taskId, f.relatedId]),
    [['redundant-dependency', 'end', 'base']]);
  assert.deepEqual(store.view('s'), before);
  tree.children[2].dependsOn = ['mid'];
  assert.equal((await send('create-tree', tree, false)).quality, undefined);
  store.apply({ action: 'update-placement', operation: 'fold-parent', spaceId: 's', itemId: 't',
    revision: 1, folded: true, bookmarked: false, position: null });
  const saved = store.view('s');
  assert.equal(saved!.entries.find(e => e.item.id === 'end')!.dependencyIds, undefined);
  const edit = { operation: 'extra-edge', operations: [
    { action: 'add-dependency', taskId: 'end', dependsOn: 'base', revision: 0 },
  ] };
  assert.deepEqual((await send('update-tree', edit)).quality, preview.quality);
  assert.deepEqual(store.view('s'), saved);
  assert.equal((await send('update-tree', edit, false)).quality, undefined);
  assert.ok(store.getDependency('end', 'base'));
});

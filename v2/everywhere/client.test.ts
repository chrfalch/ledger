import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';

const { run, dispatch } = await import(new URL('./client.mjs', import.meta.url).href);

test('portable reads work against the canvas and leave activity and selections intact', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'everywhere-'));
  const store = PlanningStore.create(join(dir, 'store.db'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  const spaceId = 'pilot';
  store.apply({ action: 'create-space', operation: 'start', spaceId, title: 'Pilot' });
  for (const id of ['a','b']) {
    store.createAndPlace({ action: 'create', operation: id, id, kind: 'task', title: 'Goal ' + id }, spaceId, 'place-' + id);
  }
  store.report({ itemId: 'a', spaceId, revision: 0, stage: 'Working', agent: 'Tester', note: 'Started' });
  const { server, url } = await startFixtureServer(store, '.');
  t.after(() => { server.close(); });
  const canvas = store.canvases.sync('a'.repeat(32), spaceId);
  const read = (...args: string[]) => run(url, spaceId, ['--canvas', String(canvas.number), ...args]);
  const before = store.activity(spaceId);
  assert.equal((await read('doctor','--online')).items, 2);
  const recap = await read('recap');
  assert.match(recap.context, /Partial/);
  assert.equal(recap.recent.length, 1);
  assert.equal(recap.recent[0].latest.note, 'Started');
  assert.match(recap.recent[0].latest.at, /^\d{4}-.*Z$/);
  assert.equal((await read('show','a')).url, url + '/#pilot?task=a');
  await assert.rejects(read('show','missing'), /unavailable/);
  assert.equal((await read('find','GOAL')).total, 2);
  assert.equal((await read('activity')).entries.length, 2);
  assert.deepEqual((await read('selected')).selected, []);
  store.canvases.sync('a'.repeat(32), spaceId, { revision: 0, itemIds: ['a'] });
  assert.equal((await read('selected')).selected[0].id, 'a');
  const selection = store.canvases.sync('a'.repeat(32), spaceId, { revision: 1, itemIds: ['b','a'] });
  assert.deepEqual((await read('selected')).selected.map((s: {id: string}) => s.id), ['b','a']);
  assert.deepEqual(store.canvases.read(canvas.number), selection);
  assert.deepEqual(store.activity(spaceId), before);
  await assert.rejects(run(url, 'other', ['recap']), /404/);
});

test('invalid commands stay offline, denials, redirects and incompatible responses fail closed', async t => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers['tailscale-user-login'], req.headers.authorization].join(' '));
    if (req.url === '/api/spaces/denied') res.writeHead(403).end('private');
    else if (req.url === '/api/spaces/bounce') res.writeHead(302, { Location: '/elsewhere' }).end();
    else res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"space":{"id":"wrong"},"entries":[]}');
  });
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1', resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port;
  for (const args of [['edit'],['usage','../id'],['recap','2026-02-30'],['find',' '],['show','../task'],['recap','extra']]) {
    await assert.rejects(run(url, 'pilot', args), /Expected/);
  }
  await assert.rejects(run(url, 'denied', ['recap']), /HTTP 403/);
  await assert.rejects(run(url, 'bounce', ['recap']), /Redirects/);
  await assert.rejects(run(url, 'pilot', ['recap']), /Incompatible/);
  assert.deepEqual(requests, ['denied','bounce','pilot'].map(id => 'GET /api/spaces/' + id + '  '));
});

test('dated recaps filter before picking the latest report per task and flag incomplete history', async t => {
  const entries = [{ item: { id: 'test', kind: 'task', title: 'Test' }, updates: [
    { at: new Date(2026, 11, 18, 0, 1).getTime(), note: 'Today' },
    { at: new Date(2026, 11, 17, 23, 59).getTime(), note: 'Yesterday' },
  ] }];
  const server = createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'application/json' })
    .end(JSON.stringify({ space: { id: 'pilot', title: 'Pilot' }, entries })));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const recap = (day: string) => run('http://127.0.0.1:' + address.port, 'pilot', ['recap', day]);
  const day = await recap('2026-12-17');
  assert.equal(day.recent[0].latest.note, 'Yesterday');
  assert.equal(day.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.match(day.recent[0].url, /#pilot\?task=test$/);
  const missing = await recap('2026-12-16');
  assert.equal(missing.reportedItems, 0);
  assert.match(missing.scope, /Missing reports/);
  assert.match((await recap('yesterday')).day, /^\d{4}-\d\d-\d\d$/);
});

test('trusted planning installation prepares locally, signs one selected change and safely retries', async t => {
  const { planning } = await import(new URL('./client.mjs', import.meta.url).href);
  const { createHash, generateKeyPairSync } = await import('node:crypto');
  const { writeFileSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'planning-install-'));
  const store = PlanningStore.memory();
  t.after(() => { store.close(); rmSync(root, { recursive: true }); });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const id = createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  const grantFile = join(root, 'grants.json');
  writeFileSync(join(root, 'planning-key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync(grantFile, JSON.stringify({ [id]: { spaceId: 's', tree: true, expiresAt: Date.now() + 60000,
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }) } }));
  store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Space' });
  store.createAndPlace({ action: 'create', operation: 'task', id: 't', kind: 'task', title: 'Task' }, 's', 'place');
  const { server, url } = await startFixtureServer(store, '.', 0, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, grantFile);
  t.after(() => { server.close(); });
  const canvas = store.canvases.sync('a'.repeat(32), 's');
  const call = (...args: string[]) => planning(url, 's', args, root, store.canvases.read(canvas.number));
  await assert.rejects(call('prepare', 'child', 't', 'Child'), /selected/);
  store.canvases.sync('a'.repeat(32), 's', { itemIds: ['t'], revision: 0 });
  const draft = await call('prepare', 'child', 't', 'Child');
  assert.equal(store.view('s')?.entries.length, 1);
  const receipt = await call('submit', draft.draft);
  assert.equal(receipt.url, url + '/#s?task=child-' + draft.operation);
  assert.deepEqual(await call('submit', draft.draft), receipt);
  assert.equal(store.view('s')?.entries.length, 2);
  const tree = await call('prepare', 'create-tree', 't', JSON.stringify({
    children: [{ title: 'First', ref: 'first' }, { title: 'Next', dependsOn: ['first'] }],
  }));
  await assert.rejects(planning(url, 'other', ['submit', tree.draft], root, canvas), /mismatched/);
  const other = store.canvases.sync('b'.repeat(32), 's');
  await assert.rejects(planning(url, 's', ['submit', tree.draft], root, other), /mismatched/);
  const added = await call('submit', tree.draft);
  assert.equal(added.created.length, 2);
  assert.deepEqual(await call('submit', tree.draft), added);
  const target = added.created[0].id;
  const edit = await call('prepare', 'update-tree', 't', JSON.stringify({
    operations: [{ action: 'rename', id: target, title: 'Revised', revision: store.get(target)!.revision }],
  }));
  await call('submit', edit.draft);
  assert.equal(store.get(target)?.title, 'Revised');
  const inspected = await run(url, 's', ['tree', 't']);
  assert.equal(inspected.tasks.length, 4);
  assert.equal(inspected.tasks.find((e: {item: {id: string}}) => e.item.id === target).url, added.created[0].url);
  await assert.rejects(call('prepare', 'update-tree', 't', '{"operations":[]}'), /non-empty/);
  await assert.rejects(call('prepare', 'create-tree', 't', JSON.stringify({
    children: [{ title: 'x'.repeat(16384) }],
  })), /16 KiB/);
  const rename = await call('prepare', 'rename', 't', 'Changed');
  store.canvases.sync('a'.repeat(32), 's', { itemIds: [], revision: 1 });
  await assert.rejects(call('submit', rename.draft), /Stale/);
  assert.equal(store.get('t')?.title, 'Task');
  const direct = (...args: string[]) => dispatch(url, 's', args, root, 'all-spaces-planning', {});
  await assert.rejects(direct('planning-check'), /403/);
  writeFileSync(grantFile, JSON.stringify({ [id]: { access: 'all-spaces', expiresAt: Date.now() + 60000,
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }) } }));
  assert.equal((await direct('planning-check')).access, 'all-spaces');
  const nested = JSON.stringify({ action: 'create-space', operation: 'newspace', spaceId: 'another', title: 'Another', parentSpaceId: 's' });
  assert.equal((await direct('apply', '--dry-run', nested)).result.parentSpaceId, 's');
  assert.equal((await direct('spaces')).spaces.length, 1);
  await direct('apply', nested);
  const directory = (await direct('spaces')).spaces;
  assert.equal(directory[0].parentSpaceId, 's');
  assert.equal(directory[0].url, url + '/#another');
  assert.equal(directory[1].parentSpaceId, undefined);
  await assert.rejects(direct('apply', '--dry-run', JSON.stringify({ action: 'rename-space', spaceId: 's',
    title: 'Space', operation: 'cycle', revision: 1, parentSpaceId: 'another' })), /400.*descendant/);
  const otherSpace = (...args: string[]) => direct('--space', 'another', ...args);
  const input = JSON.stringify({ operation: 'root-op', root: { title: 'Fresh', children: [{ title: 'Nested' }] } });
  const preview = await otherSpace('create-tree', '--dry-run', input);
  assert.equal(preview.dryRun, true);
  assert.deepEqual(await otherSpace('list'), []);
  const created = await otherSpace('create-tree', input);
  assert.equal(created.tree.id, preview.result.tree.id);
  await otherSpace('create-tree', input);
  assert.equal((await otherSpace('list')).length, 2);
  const itemId = created.tree.id;
  const promoted = store.view('another')!.entries.find(e => e.item.id === itemId)!.rows![0];
  for (const action of ['edit-row', 'delete-row']) {
    const op = { action, parentId: itemId, rowId: promoted.rowId, revision: promoted.revision,
      ...(action === 'edit-row' ? { completed: true } : {}) };
    for (const verb of ['apply', 'update-tree']) {
      const input = verb === 'apply' ? { ...op, operation: 'trial' } : { operation: 'trial', operations: [op] };
      await assert.rejects(otherSpace(verb, '--dry-run', JSON.stringify(input)),
        new RegExp('400.*' + action + '.*rowId.*child task'));
    }
  }
  const operations = [{ action: 'rename', id: itemId, revision: store.get(itemId)!.revision, title: 'Renamed' }];
  const editInput = JSON.stringify({ operation: 'edit-op', operations });
  assert.equal((await otherSpace('update-tree', '--dry-run', editInput)).dryRun, true);
  assert.equal(store.get(itemId)?.title, 'Fresh');
  await otherSpace('update-tree', editInput);
  assert.equal(store.get(itemId)?.title, 'Renamed');
  await assert.rejects(otherSpace('update-tree', JSON.stringify({ operation: 'stale-op', operations })), /409/);
  assert.equal(await otherSpace('report', JSON.stringify({ itemId, revision: 0, stage: 'Review', review: { reviewer: 'orchestrator', check: 'Compare layout with the fixture', evidence: 'Layout smoke results' }, agent: 'Test', note: 'Ready' })), 1);
  assert.equal((await otherSpace('reviews', itemId))[0].review.reviewer, 'orchestrator');
  const description = { context: '', goal: 'Review', acceptanceCriteria: '', links: [],
    repository: 'owner/repo', branch: 'feature/work', pullRequest: 'https://github.com/owner/repo/pull/12' };
  const editDescription = (value: unknown) => otherSpace('apply', '--dry-run', JSON.stringify({
    operation: 'description', action: 'set-description', id: itemId, revision: store.get(itemId)!.revision, description: value,
  }));
  await assert.rejects(editDescription({ ...description, goal: [] }), /400.*description.goal.*string/);
  assert.deepEqual((await editDescription(description)).result.description, description);
  assert.equal(store.get(itemId)?.description, undefined);
  const correction = { itemId, agent: 'Worker', revision: 1, stage: 'Waiting', note: 'Await external PR', hideRevisions: [1] };
  await assert.rejects(otherSpace('report', '--dry-run', JSON.stringify({ ...correction, note: '' })), /400.*note/);
  assert.deepEqual(await otherSpace('report', '--dry-run', JSON.stringify(correction)), { dryRun: true, result: 2 });
  assert.equal((await otherSpace('reviews', itemId)).length, 1);
  assert.equal(await otherSpace('report', JSON.stringify(correction)), 2);
  assert.deepEqual(await otherSpace('reviews', itemId), []);
  assert.deepEqual(await direct('reviews'), []);
  assert.equal((await otherSpace('show', itemId)).parentSpaceId, 's');
  const inspectedChild = await otherSpace('plan-tree', itemId);
  assert.equal(inspectedChild.root.title, 'Renamed');
  assert.equal(inspectedChild.space.parentSpaceId, 's');
  const detach = JSON.stringify({ action: 'rename-space', operation: 'detach', spaceId: 'another', title: 'Another',
    revision: inspectedChild.space.revision, parentSpaceId: null });
  assert.equal((await otherSpace('apply', '--dry-run', detach)).result.parentSpaceId, undefined);
  assert.equal((await direct('spaces')).spaces[0].parentSpaceId, 's');
  await otherSpace('apply', detach);
  assert.equal((await direct('spaces')).spaces[0].parentSpaceId, undefined);
  assert.equal(store.get('t')?.title, 'Task');
  writeFileSync(grantFile, '{}');
  await assert.rejects(direct('planning-check'), /403/);
  await assert.rejects(call('submit', draft.draft), /403/);
});

test('selected changes preserve unread state, include seen updates and reject selection drift', async t => {
  const { postNotice, see, pending } = await import('../follow/work.js');
  const dir = mkdtempSync(join(tmpdir(), 'everywhere-history-'));
  const work = join(dir, 'work.db');
  const store = PlanningStore.memory();
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Space' });
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  for (const id of ids) store.createAndPlace({ action: 'create', operation: id, id, kind: 'task', title: id }, 's', 'place-' + id);
  const { server, url } = await startFixtureServer(store, '.', 0, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, work);
  t.after(() => { server.close(); });
  const canvas = store.canvases.sync('a'.repeat(32), 's');
  const read = (...args: string[]) => run(url, 's', ['--canvas', String(canvas.number), 'selected-changes', ...args]);
  assert.deepEqual((await read()).tasks, []);
  store.canvases.sync('a'.repeat(32), 's', { revision: 0, itemIds: ids });
  for (let i = 0; i < 4; i++) postNotice(work, { id: 'n' + i, task: 'a', space: 's', kind: 'ready', message: 'Message ' + i });
  store.report({ spaceId: 's', itemId: 'a', revision: 0, stage: 'Blocked', note: 'Access needed', agent: 'Agent' });
  see(work, 4, () => true);
  const before = pending(work);
  const result = await read();
  assert.deepEqual(result.remaining, ['f']);
  assert.equal(result.tasks[0].attention[0].kind, 'blocked');
  assert.deepEqual(result.tasks[1].attention, []);
  assert.equal(store.attention().length, 1);
  assert.equal(result.tasks.length, 5);
  assert.equal(result.tasks[0].work.events.length, 3);
  assert.equal(result.tasks[0].work.more, true);
  assert.equal(result.tasks[0].work.events[0].seen, true);
  assert.equal(result.tasks[0].work.events[0].text, 'Message 3');
  assert.deepEqual(result.tasks[0].pr.events, []);
  assert.equal((await read('a')).tasks[0].work.events.length, 4);
  await assert.rejects(read('other'), /not selected/);
  assert.deepEqual(pending(work), before);
  server.on('request', req => {
    if (req.url?.endsWith('/updates/pr')) store.canvases.sync('a'.repeat(32), 's', { revision: 1, itemIds: ['a'] });
  });
  await assert.rejects(read('a'), /Selection changed/);
});

test('conversation defaults route only addressed commands, fence reuse and never grant write access', async t => {
  const root = mkdtempSync(join(tmpdir(), 'canvas-cli-'));
  const store = PlanningStore.memory();
  t.after(() => { store.close(); rmSync(root, { recursive: true }); });
  for (const spaceId of ['first', 'second'])
    store.apply({ action: 'create-space', operation: spaceId, spaceId, title: 'Choice ' + spaceId });
  store.createAndPlace({ action: 'create', operation: 't', id: 't', kind: 'task', title: 'Task' }, 'first', 'place');
  const a = store.canvases.sync('a'.repeat(32), 'first');
  const b = store.canvases.sync('b'.repeat(32), 'first');
  const { server, url } = await startFixtureServer(store, '.', 0);
  t.after(() => { server.close(); });
  const env = { T3CODE_THREAD_ID: 'one', CODEX_THREAD_ID: 'two' };
  const call = (args: string[], context: Record<string, string> = env, profile = 'read-only') =>
    dispatch(url, 'second', args, root, profile, context);
  for (const command of ['selected', 'selected-changes', 'propose', 'prepare', 'submit', 'open', 'focus', 'highlight', 'select', 'deselect'])
    await assert.rejects(call([command], env, 'selected-planning'), /--canvas/);
  await assert.rejects(call(['use-canvas', '001'], {}), /conversation/);
  const status = await call(['use-canvas', '001']);
  assert.equal(status.reference, '1@' + a.identity);
  assert.deepEqual(await call(['status']), status);
  assert.equal((await call(['recap'])).space, 'second');
  assert.equal((await call(['--canvas', '002', 'status'])).identity, b.identity);
  await assert.rejects(call(['status'], { CODEX_THREAD_ID: 'two' }), /--canvas/);
  await call(['use-canvas', '2'], { CODEX_THREAD_ID: 'two' });
  assert.equal((await call(['status'], { CODEX_THREAD_ID: 'two' })).identity, b.identity);
  await assert.rejects(call(['status'], { ...env, LEDGER_CANVAS: '1' }), /--canvas/);
  await assert.rejects(call(['status'], { ...env, LEDGER_CANVAS: '1@' + b.identity }), /reassigned/);
  assert.equal((await call(['status'], { ...env, LEDGER_CANVAS: '2@' + b.identity })).number, 2);
  for (const cmd of ['focus', 'highlight', 'open', 'select', 'deselect'])
    await assert.rejects(call([cmd, 't']), /Read-only/);
  for (const action of ['prepare', 'submit'])
    await assert.rejects(call([action], env, 'canvas-control'), /does not grant planning edits/);
  for (const profile of ['canvas-control', 'selected-planning']) {
    await call(['select', 't'], env, profile);
    assert.equal((await call(['selected'])).selected[0].id, 't');
    assert.deepEqual((await call(['--canvas', '2', 'selected'])).selected, []);
    for (const action of ['focus', 'highlight', 'open']) {
      const result = await call([action, action === 'open' ? 'Choice second' : 't'], env, profile);
      const cue = JSON.parse(result.cue);
      assert.equal(cue.action, action);
      assert.equal(cue.space, action === 'open' ? 'second' : 'first');
    }
    assert.deepEqual(store.canvases.read(b.number), b);
    await call(['deselect'], env, profile);
    assert.deepEqual((await call(['selected'])).selected, []);
  }
  await call(['forget-canvas']);
  await assert.rejects(call(['status']), /--canvas/);
  assert.deepEqual(await call(['--canvas', status.reference, 'status']), {
    ...store.canvases.read(a.number), reference: status.reference,
  });
});

test('HTTP refusals disclose only recognised validation details', async t => {
  let body = '';
  let status = 400;
  const server = createServer((_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  });
  server.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const call = () => run('http://127.0.0.1:' + address.port, 's', ['recap']);
  for (const [error, expected] of [
    ['Invalid description.goal (expected a string)', /description.goal.*string/],
    ['Invalid ID: parentId', /parentId/],
    ['Delivery requires base', /Delivery requires base/],
    ['Refresh the followed PR before linking', /Refresh the followed PR/],
    ['PR identity or base differs from the latest observation', /PR identity or base differs/],
    ['Expected an exact npm version', /exact npm version/],
    ['Expected a public npm package name', /public npm package name/],
    ['Expected an active npm link', /active npm link/],
    ['Invalid npm revision SECRET', /HTTP 400\.$/],
    ['Invalid PR repository SECRET', /HTTP 400\.$/],
    ['Row already promoted: SECRET', /rowId.*child task/],
    ['Invalid task requirement', /tool.xcode=27.3.*tool.xcode>=27.3/],
    ['operations[3]: Invalid description.goal (expected a string)', /operations.*3.*description.goal.*string/],
    ['Unexpected field "repo" in operations[2]. Allowed fields are SECRET', /operations.*2.*repo/],
    ['Stale space revision for SECRET', /Stale revision/],
    ['Unexpected field: repo', /field: repo/],
    ['Review requires reviewer, check and evidence. review.check must be one line', /review.check/],
    ['stage must be one of SECRET', /stage.*Waiting/],
    ['Unexpected field: SECRET', /Unexpected field/],
    ['Invalid description.repository: SECRET', /repository.*owner/],
    ['Invalid title\nSECRET', /HTTP 400\.$/],
    ['SECRET', /HTTP 400\.$/],
  ] as const) {
    body = JSON.stringify({ error, extra: 'SECRET' });
    await assert.rejects(call(), (err: Error) => {
      assert.match(err.message, expected);
      assert.doesNotMatch(err.message, /SECRET/);
      return true;
    });
  }
  body = 'SECRET';
  await assert.rejects(call(), /HTTP 400\.$/);
  status = 409;
  body = JSON.stringify({ error: 'Stale progress revision' });
  await assert.rejects(call(), /409.*Stale progress revision/);
  status = 403;
  await assert.rejects(call(), /403.*Tailscale login\.$/);
});

test('dry-run signs the preview flag for each write and rejects invalid flags before posting', async t => {
  const { generateKeyPairSync, verify } = await import('node:crypto');
  const { writeFileSync } = await import('node:fs');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const root = mkdtempSync(join(tmpdir(), 'planning-preview-'));
  t.after(() => rmSync(root, { recursive: true }));
  writeFileSync(join(root, 'planning-key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const posted: string[] = [];
  const origin = 'https://test.invalid';
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const { command } = JSON.parse(String(options.body));
    const signature = new Headers(options.headers).get('x-ledger-signature')!;
    assert.ok(verify(null, Buffer.from(JSON.stringify(['ledger-planning-v1', origin, command])),
      publicKey, Buffer.from(signature, 'base64')));
    if (command.verb === 'apply' && command.argument.includes('refresh-npm'))
      return Response.json({ error: 'Stale revision' }, { status: 409 });
    if (command.verb === 'pr-links' || command.verb === 'npm-links' || command.verb === 'reconcile') {
      assert.equal(command.spaceId, 's');
      assert.equal(command.argument, 'task-1');
      assert.ok(!('dryRun' in command));
      posted.push(command.verb);
      return Response.json({ links: [], handoffs: [] });
    }
    assert.equal(command.dryRun, true);
    assert.equal(command.argument, '{}');
    posted.push(command.verb);
    return Response.json({ dryRun: true, result: 1 });
  });
  const call = (...args: string[]) => dispatch(origin, 's', args, root, 'all-spaces-planning', {});
  const verbs = ['apply', 'update-tree', 'create-tree', 'report'];
  for (const verb of verbs) assert.deepEqual(await call(verb, '--dry-run', '{}'), { dryRun: true, result: 1 });
  await call('apply', '{}', '--dry-run');
  for (const args of [['apply', '--dry-run'], ['apply', '--dry-run=false'], ['report', '--dry-run', '{}', '--dry-run'],
    ['list', '--dry-run'], ['apply', '--dry-rnu', '{}']]) await assert.rejects(call(...args), /Expected/);
  for (const verb of ['pr-links', 'npm-links', 'reconcile']) {
    for (const args of [[], ['task-1', 'task-2'], ['task-1', '--dry-run'], ['not/an/id']])
      await assert.rejects(call(verb, ...args), /Expected/);
    await assert.rejects(dispatch(origin, 's', [verb, 'task-1'], root, 'selected-planning', {}), /Requires all-spaces/);
    assert.deepEqual(await call(verb, 'task-1'), { links: [], handoffs: [] });
  }
  await assert.rejects(call('apply', '{"action":"refresh-npm"}'), /409.*refresh-npm.*Read npm-links TASK_ID again/);
  assert.deepEqual(posted, [...verbs, 'apply', 'pr-links', 'npm-links', 'reconcile']);
});

test('local and portable task reads agree on inherited LLP sections and missing links', async t => {
  const { workspace, updateTree } = await import('../client/workspace.js');
  const store = PlanningStore.memory();
  const spaceId = 'plans';
  store.apply({ action: 'create-space', operation: 'space', spaceId, title: 'Plans' });
  const section = 'https://github.com/chrfalch/ledger/blob/main/llp/0012-agent-owned-execution.decision.md#one-handoff';
  updateTree(store, spaceId, { operation: 'tree', operations: [
    { action: 'create-and-place', id: 'parent', title: 'Plan',
      description: { context: '', goal: '', acceptanceCriteria: '', links: [section] } },
    { action: 'add-child', parentId: 'parent', id: 'child', title: 'Apply LLP 0012 and 0015' },
  ] });
  const { server, url } = await startFixtureServer(store, '.');
  t.after(() => { server.close(); store.close(); });
  store.canvases.sync('b'.repeat(32), spaceId);
  const canvas = store.canvases.sync('b'.repeat(32), spaceId, { revision: 0, itemIds: ['child'] });
  const local = (action: string, id?: string) => {
    const result = workspace(store, spaceId, action, id, { canvas });
    assert.ok(result && typeof result === 'object');
    return result;
  };
  const remote = (...args: string[]) => run(url, spaceId, ['--canvas', String(canvas.number), ...args]);
  const check = local('reconcile', 'child');
  assert.ok('advisories' in check && Array.isArray(check.advisories));
  assert.match(check.advisories.join(' '), /Missing document links for LLP 0015/);
  const selected = local('selected');
  assert.ok('task' in selected);
  const tree = local('tree', 'child');
  assert.ok('root' in tree);
  for (const entry of [check, selected.task, tree.root, local('show', 'child'),
    await remote('show', 'child'), (await remote('selected')).selected[0], (await remote('tree', 'child')).tasks[0]]) {
    assert.equal(entry.llps[0].sourceId, 'parent');
    assert.equal(entry.llps[0].url, section);
    assert.deepEqual(entry.missingLlps, ['0015']);
  }
});

test('reconcile, show, selection and tree distinguish a complete group from a reported task', async t => {
  const { workspace, updateTree } = await import('../client/workspace.js');
  const store = PlanningStore.memory();
  const spaceId = 'plans';
  store.apply({ action: 'create-space', operation: 'space', spaceId, title: 'Plans' });
  updateTree(store, spaceId, { operation: 'tree', operations: [
    { action: 'create-and-place', id: 'parent', title: 'Plan' },
    { action: 'add-child', parentId: 'parent', id: 'child', title: 'Ship' },
  ] });
  store.report({ spaceId, itemId: 'child', revision: 0, stage: 'Working', agent: 'Tester', note: 'Started' });
  store.report({ spaceId, itemId: 'child', revision: 1, stage: 'Verified', agent: 'Tester', note: 'Shipped' });
  const { server, url } = await startFixtureServer(store, '.');
  t.after(() => { server.close(); store.close(); });
  store.canvases.sync('b'.repeat(32), spaceId);
  const canvas = store.canvases.sync('b'.repeat(32), spaceId, { revision: 0, itemIds: ['parent'] });
  const remote = (...args: string[]) => run(url, spaceId, ['--canvas', String(canvas.number), ...args]);
  const local = (action: string, id?: string) => {
    const result = workspace(store, spaceId, action, id, { canvas });
    assert.ok(result && typeof result === 'object');
    return result;
  };
  const check = local('reconcile', 'parent');
  assert.ok('advisories' in check);
  assert.equal(check.stage, 'Verified');
  assert.equal(check.reportedStage, null);
  assert.equal(check.reportRevision, 0);
  assert.deepEqual(check.advisories, []);
  const child = local('reconcile', 'child');
  assert.ok('advisories' in child);
  assert.equal(child.parent?.stage, 'Verified');
  assert.equal(child.reportedStage, 'Verified');
  assert.equal(child.reportRevision, 2);
  const selected = local('selected');
  assert.ok('task' in selected);
  const tree = local('tree', 'parent');
  assert.ok('root' in tree);
  for (const entry of [selected.task, tree.root, local('show', 'parent'),
    await remote('show', 'parent'), (await remote('selected')).selected[0], (await remote('tree', 'parent')).tasks[0]]) {
    assert.equal(entry.completion.stage, 'Verified');
    assert.equal(entry.completion.eligible, true);
    assert.deepEqual(entry.completion.reasons, []);
  }
  assert.equal(store.handoffSnapshot(spaceId, 'parent').reportRevision, 0);

  store.report({ spaceId, itemId: 'parent', revision: 0, stage: 'Working', agent: 'Tester', note: 'Additional verification' });
  const active = local('reconcile', 'parent');
  assert.ok('advisories' in active);
  assert.equal(active.completion?.needsLocalWork, true);
  assert.match(active.advisories.join(' '), /set-pr-handoff/);
  const { applyPrEdit } = await import('../client/pr-links.js');
  applyPrEdit(store, spaceId, { action: 'set-pr-handoff', taskId: 'parent', operation: 'done',
    revision: 0, localWorkComplete: true });
  const complete = local('reconcile', 'parent');
  assert.ok('advisories' in complete);
  assert.equal(complete.stage, 'Verified');
  assert.equal(complete.reportedStage, 'Working');
  assert.equal(complete.reportRevision, 1);
  assert.deepEqual(complete.advisories, []);
});

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { createTree } from '../client/tree.js';
import { PlanningStore } from '../core/planning.js';
import { FollowStore, type Observation } from '../follow/store.js';
import { repeat } from '../procedures/repeat.js';
import { partRoute } from './part.js';
import { startFixtureServer } from './server.js';

const { run, dispatch } = await import(new URL('../everywhere/client.mjs', import.meta.url).href);
const session = 'a'.repeat(32);
const isPart = (url: string) => /\?(tasks|tree|find)=/.test(url);

// Answers a part as a host before 0.53 did, so the client uses its full read.
async function asOlder<T>(work: () => Promise<T>) {
  const real = globalThis.fetch;
  globalThis.fetch = async (input, options) => isPart(String(input))
    ? Response.json({ error: 'Not found' }, { status: 404 }) : real(input, options);
  try { return await work(); } finally { globalThis.fetch = real; }
}
async function counted<T>(work: () => Promise<T>) {
  const real = globalThis.fetch, urls: string[] = [];
  globalThis.fetch = async (input, options) => { urls.push(String(input)); return real(input, options); };
  try { return { result: await work(), urls }; } finally { globalThis.fetch = real; }
}
const outcome = (work: () => Promise<unknown>) => work().then(value => JSON.stringify(value), error => 'Error: ' + error.message);

function random(seed: number) {
  return () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}

// One space with every kind of field that depends on another task, and a
// second space that holds only some of the same tasks.
async function generated(t: TestContext, seed: number) {
  const dir = mkdtempSync(join(tmpdir(), 'part-'));
  const store = PlanningStore.create(join(dir, 'planning.sqlite'));
  const inboxFile = join(dir, 'pr-inbox.sqlite');
  const db = new DatabaseSync(inboxFile);
  const follow = new FollowStore(db);
  const { server, url } = await startFixtureServer(store, dir, 0, undefined, undefined, undefined, undefined,
    undefined, undefined, inboxFile, undefined, undefined, join(dir, 'grants.json'));
  t.after(async () => {
    await new Promise(done => server.close(done));
    db.close(); store.close(); rmSync(dir, { recursive: true, force: true });
  });
  const rnd = random(seed), pick = <T>(list: T[]) => list[Math.floor(rnd() * list.length)];
  store.apply({ action: 'create-space', operation: 'parent', spaceId: 'top', title: 'Top' });
  store.apply({ action: 'create-space', operation: 'main', spaceId: 'main', title: 'Main', parentSpaceId: 'top', repositories: ['team/project'] });
  store.apply({ action: 'create-space', operation: 'side', spaceId: 'side', title: 'Side' });
  const ids: string[] = [];
  const llp = (file: string) => 'https://github.com/chrfalch/ledger/blob/main/llp/' + file;
  const node = (depth: number): Record<string, unknown> => {
    const id = 'n' + ids.length;
    ids.push(id);
    return { id, title: pick(['Plan', 'Build', 'Check LLP 0015', 'Ship %&# x']) + ' ' + id,
      ...(rnd() < 0.5 && { description: { context: 'Context ' + id, goal: '', acceptanceCriteria: 'Apply LLP 0012', links: rnd() < 0.6 ? [llp(pick(['0012-agent-owned-execution.decision.md', '0009-ledger-v2.rfc.md', '0010-ledger-v2-vision.explainer.md']))] : [] } }),
      ...(rnd() < 0.3 && { folded: true }), ...(rnd() < 0.3 && { requirements: ['runtime.node22'] }),
      ...(rnd() < 0.3 && { rows: [{ title: 'Open' }, { title: 'Done', completed: true }] }),
      ...(depth && { children: Array.from({ length: Math.floor(rnd() * 4) }, () => node(depth - 1)) }) };
  };
  for (let i = 0; i < 5; i++) createTree(store, 'main', { operation: 'tree-' + i, root: node(3) });
  ids.push('idea');
  store.createAndPlace({ action: 'create', operation: 'idea', id: 'idea', kind: 'idea', title: 'An idea' }, 'main', 'place-idea');
  for (let i = 0; i < 12; i++) try {
    store.apply({ action: 'add-dependency', operation: 'dep-' + i, taskId: pick(ids), dependsOn: pick(ids), revision: 0 });
  } catch { /* A random edge can close a cycle. */ }
  for (const id of ids) if (id !== 'idea') for (let revision = 0; revision < 3 && rnd() < 0.5; revision++)
    store.report({ itemId: id, spaceId: 'main', revision, agent: 'Tester', note: 'Report ' + revision,
      stage: pick(['Working', 'Waiting', 'Blocked', 'Verified', 'Deferred']) });
  for (let number = 1; number < 5; number++) {
    const pr = { repo: 'team/project', repoId: 'team', number }, taskId = pick(ids.filter(id => id !== 'idea'));
    follow.follow(pr);
    follow.observe(pr, { at: Date.now() - 100, state: number % 2 ? 'open' : 'merged', head: 'a'.repeat(40), checks: 'SUCCESS',
      draft: false, merged: !(number % 2), base: 'main', reviews: 'x', comments: 'x', reviewStates: [], reviewFingerprints: [] } as Observation);
    store.applyPrRequirement({ action: 'link-pr', operation: 'pr-' + number, spaceId: 'main', taskId, revision: 0,
      pr: { forge: 'github.com', ...pr }, kind: number === 4 ? 'tracking' : 'delivery', ...(number !== 4 && { condition: 'merge', base: 'main' }) } as never);
    store.applyPrRequirement({ action: 'set-pr-handoff', operation: 'handoff-' + number, spaceId: 'main', taskId, localWorkComplete: true,
      revision: store.readPrRequirements('main', taskId).handoffs[0]?.revision ?? 0 } as never);
  }
  // A workflow source, shown as a template, and a run of it.
  createTree(store, 'main', { operation: 'source', root: { id: 'source', title: 'Clean {{machine}}',
    children: [{ id: 'source-1', title: 'Measure' }, { id: 'source-2', title: 'Remove', step: { when: 'Old files exist', decider: 'agent' } }] } });
  const flow = (input: object) => {
    const { digest } = repeat(store, 'operator', 'main', input, 'agent') as { digest: string };
    return repeat(store, 'operator', 'main', { ...input, confirm: digest }, 'agent') as { definition: { id: string } };
  };
  const { definition } = flow({ action: 'save', taskId: 'source', fields: ['machine'] });
  flow({ action: 'start', id: definition.id, inputs: { machine: 'mini' } });
  // Some tasks also stand in the other space, without their parents or children.
  for (const id of ids) if (rnd() < 0.4) store.apply({ action: 'add-placement', operation: 'side-' + id, spaceId: 'side', itemId: id, revision: 0 });
  const removed = ids.filter(id => id !== 'idea' && !store.view('main')!.entries.find(e => e.item.id === id)!.rows?.some(row => row.childId)).slice(0, 2);
  for (const id of removed) store.apply({ action: 'remove-placement', operation: 'gone-' + id, spaceId: 'main', itemId: id,
    revision: store.getPlacement('main', id)!.revision });
  return { store, url, ids, removed };
}

test('every task of generated spaces reads the same as from the whole space', async t => {
  const seen = new Set<string>();
  for (const seed of [1, 7, 42]) {
    const { store, url, removed } = await generated(t, seed);
    for (const space of ['main', 'side', 'top']) {
      const entries = (await (await fetch(url + '/api/spaces/' + space)).json()).entries as { item: { id: string } }[];
      for (const entry of entries) for (const key of Object.keys(entry)) seen.add(key);
      const reads = [...entries.map(e => e.item.id), ...removed, 'missing'].flatMap(id => [['show', id], ['tree', id]]);
      for (const text of ['plan', ' BUILD ', 'n1', '%&#', 'no such task', 'é']) reads.push(['find', text]);
      for (const args of reads) {
        const now = await outcome(() => run(url, space, args));
        assert.equal(now, await outcome(() => asOlder(() => run(url, space, args))), [seed, space, ...args].join(' '));
      }
      for (const id of removed) if (!entries.some(e => e.item.id === id))
        assert.match(await outcome(() => run(url, space, ['show', id])), /^Error: Item unavailable/);
    }
    // The selection commands read several tasks at once.
    const tasks = store.view('main')!.entries.filter(e => e.item.kind === 'task').map(e => e.item.id);
    let canvas = store.canvases.sync(session, 'main');
    for (const itemIds of [[], tasks.slice(0, 1), tasks.slice(3, 11), tasks.slice(-50).reverse()]) {
      canvas = store.canvases.sync(session, 'main', { revision: canvas.revision, itemIds });
      for (const args of [['selected'], ['selected-changes'], ...itemIds.slice(-1).map(id => ['selected-changes', id])]) {
        const read = () => outcome(() => run(url, 'main', args, canvas));
        const now = await read();
        assert.doesNotMatch(now, /^Error/);
        assert.equal(now, await asOlder(read), [seed, ...args].join(' '));
      }
    }
  }
  // The generator must reach what a cut could get wrong.
  for (const key of ['rows', 'updates', 'dependencyIds', 'completion', 'childrenProgress', 'foldedState', 'delivery',
    'llps', 'missingLlps', 'template', 'run', 'stepState', 'repeatableId']) assert.ok(seen.has(key), 'no entry has ' + key);
});

test('a read asks once, for its own tasks, and reads the whole space only from an older host', async t => {
  const { store, url } = await generated(t, 7);
  const base = url + '/api/spaces/main';
  for (const [args, query] of [[['show', 'n0'], '?tasks=n0'], [['tree', 'n0'], '?tree=n0'], [['find', 'a&b=c'], '?find=a%26b%3Dc'], [['recap'], '']] as const)
    assert.deepEqual((await counted(() => run(url, 'main', args))).urls, [base + query]);
  // Longer than any address Node accepts.
  assert.deepEqual((await counted(() => run(url, 'main', ['find', 'é'.repeat(5000)]))).urls, [base]);
  const canvas = store.canvases.sync(session, 'main');
  assert.equal((await counted(() => run(url, 'main', ['selected'], canvas))).urls[0], base + '?tasks=');
  // An unknown space gets the old message, after the older-host check.
  const { urls, result } = await counted(() => outcome(() => run(url, 'nowhere', ['show', 'n0'])));
  assert.equal(urls.length, 2);
  assert.equal(result, 'Error: Canvas HTTP 404. Check the configured space and canvas version.');
  const profile = await dispatch(url, 'main', ['show', 'n0'], '/nonexistent', 'read-only', {});
  assert.equal(profile.item.id, 'n0');
});

test('a part sends no more than the whole space holds and hides what it hides', async t => {
  const { store, url } = await generated(t, 42);
  const read = async (path: string) => (await fetch(url + '/api/spaces/' + path)).json();
  const full = await read('main');
  // Not a workflow run: those stay open on the board.
  const parent = full.entries.find((e: { item: { id: string }; rows?: { childId?: string }[] }) =>
    e.item.id.startsWith('n') && e.rows?.some(row => row.childId));
  const child = parent.rows.find((row: { childId?: string }) => row.childId).childId;
  store.apply({ action: 'set-description', operation: 'secret', id: child, revision: store.get(child)!.revision,
    description: { context: 'Hidden words', goal: '', acceptanceCriteria: '', links: [] } });
  store.apply({ action: 'update-placement', operation: 'fold', spaceId: 'main', itemId: parent.item.id,
    revision: store.getPlacement('main', parent.item.id)!.revision, position: null, folded: true, bookmarked: false });
  assert.doesNotMatch(JSON.stringify(await read('main')), /Hidden words/);
  for (const part of ['tasks=' + child, 'tree=' + parent.item.id, 'find=' + child])
    assert.doesNotMatch(JSON.stringify(await read('main?' + part)), /Hidden words/);
  assert.deepEqual(Object.keys(await read('main?tasks=' + child)), ['space', 'entries']);
  store.setSpaceRemoved('side', store.listSpaces().find(s => s.id === 'side')!.revision, true);
  assert.equal((await fetch(url + '/api/spaces/side?tasks=n0')).status, 404);
  // The raw path: fetch, and a URL given to request, drop a trailing question mark on some Node versions.
  const { request } = await import('node:http');
  const { hostname, port } = new URL(url);
  const status = (path: string) => new Promise<number>((resolve, reject) => {
    request({ hostname, port, path: '/api/spaces/' + path }, response => { response.resume(); resolve(response.statusCode!); })
      .on('error', reject).end();
  });
  for (const path of ['main?', 'main?tasks=a/b', 'main?tasks=a,,b', 'main?tree=', 'main?find=', 'main?find=%E0%A4%A', 'main?tasks=a&tree=b', 'main?other=a',
    'main?tasks=' + Array(51).fill('a').join()])
    assert.equal(await status(path), 404, path);
  assert.equal(partRoute('/api/spaces/main'), undefined);
});

test('find prints the matches of a host that folds case differently', async t => {
  const store = PlanningStore.memory();
  store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Space' });
  for (let i = 0; i < 25; i++)
    store.createAndPlace({ action: 'create', operation: 'task-' + i, id: 't' + i, kind: 'task', title: (i % 2 ? 'Odd ' : 'Even ') + i }, 's', 'place-' + i);
  const { server, url } = await startFixtureServer(store, '.', 0);
  t.after(() => { server.close(); store.close(); });
  // Stands in for a host whose Unicode version matches 'odd' where the client
  // would match 'even', and the other way around.
  const real = globalThis.fetch;
  const swap = (query: string) => query === 'odd' ? 'even' : 'odd';
  globalThis.fetch = async (input, options) => real(String(input).replace(/find=(\w+)$/, (_, q) => 'find=' + swap(q)), options);
  try {
    for (const [query, total] of [['odd', 13], ['even', 12]] as const) {
      const result = await run(url, 's', ['find', query]) as { total: number; matches: { title: string }[] };
      assert.equal(result.total, total, query);
      assert.equal(result.matches.length, Math.min(total, 20), query);
      assert.ok(result.matches.every(m => m.title.toLowerCase().includes(swap(query))), query);
    }
  } finally { globalThis.fetch = real; }
  // An older host sends the whole space, and the client matches by itself.
  assert.equal((await asOlder(() => run(url, 's', ['find', 'odd'])) as { total: number }).total, 12);
});

test('a part has the login, host and origin checks of the whole space', async t => {
  const store = PlanningStore.memory();
  store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Space' });
  store.createAndPlace({ action: 'create', operation: 'task', id: 't', kind: 'task', title: 'Task' }, 's', 'place');
  const { server, url } = await startFixtureServer(store, '.', 0, { host: 'board.example.ts.net:8444', login: 'me@example.com' });
  t.after(() => { server.close(); store.close(); });
  const { request } = await import('node:http');
  const status = (path: string, headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
    request(url + path, { headers }, response => { response.resume(); resolve(response.statusCode!); }).on('error', reject).end();
  });
  const host = 'board.example.ts.net:8444', login = { 'tailscale-user-login': 'me@example.com' };
  for (const [headers, expected] of [[{ host, ...login }, 200], [{ host }, 403], [{ host, 'tailscale-user-login': 'other@example.com' }, 403],
    [login, 403], [{ host, ...login, origin: 'https://evil.example' }, 403]] as [Record<string, string>, number][])
    for (const path of ['/api/spaces/s', '/api/spaces/s?tasks=t', '/api/spaces/s?tree=t', '/api/spaces/s?find=t'])
      assert.equal(await status(path, headers), expected, path + JSON.stringify(headers));
});

test('a dropped or refused part is an error and never starts the whole read', async t => {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url!);
    if (request.url!.includes('/denied')) { response.writeHead(403).end(); return; }
    if (request.url!.includes('/broken')) { response.writeHead(500).end(); return; }
    response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '1000' });
    response.write('{"space":{"id":"cut"');
    setTimeout(() => response.destroy(), 20);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); });
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  await assert.rejects(run(url, 'denied', ['show', 't']), /HTTP 403/);
  await assert.rejects(run(url, 'broken', ['show', 't']), /HTTP 500/);
  await assert.rejects(run(url, 'cut', ['show', 't']), /Invalid canvas JSON/);
  assert.deepEqual(paths, ['denied', 'broken', 'cut'].map(space => '/api/spaces/' + space + '?tasks=t'));
});

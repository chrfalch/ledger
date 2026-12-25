import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request as send } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { FollowStore, type Observation } from '../follow/store.js';
import { answerNotice, postNotice } from '../follow/work.js';
import { stableScope } from '../rounds/journal.js';
import { maxAge, replyReuse } from './reuse.js';
import { startFixtureServer } from './server.js';

const head = 'a'.repeat(40);
const pr = (number: number) => ({ repo: 'team/app', repoId: 'R', number });
const session = 'c'.repeat(32);
const mac = 'mac-000000000001';

// Two servers over the same files. Only one of them keeps answers.
async function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 2, 9) });
  const dir = mkdtempSync(join(tmpdir(), 'ledger-reuse-'));
  const file = (name: string) => join(dir, name);
  const first = PlanningStore.create(file('planning.sqlite'));
  let n = 0;
  const op = () => 'op-' + ++n;
  for (const spaceId of ['one', 'two', 'three']) first.apply({ action: 'create-space', spaceId, title: 'Space ' + spaceId, operation: op(),
    repositories: ['team/app'], ...(spaceId === 'one' && { logins: { own: ['robin'], reviewBots: ['garden-bot'] } }) });
  const tasks = Array.from({ length: 9 }, (_, i) => ({ id: 't' + i, space: ['one', 'two', 'three'][i % 3] }));
  for (const { id, space } of tasks) first.createAndPlace({ action: 'create', id, title: 'Task ' + id, kind: 'task', operation: op() }, space, op());
  first.apply({ action: 'add-dependency', taskId: 't3', dependsOn: 't0', revision: 0, operation: op() });
  first.close();
  const github = new DatabaseSync(file('pr-inbox.sqlite'));
  const follow = new FollowStore(github);
  const observe = (number: number, extra: Partial<Observation> = {}) => follow.observe(pr(number), { at: Date.now(), state: 'open', head, base: 'main',
    draft: false, merged: false, checks: 'SUCCESS', reviews: 'r', comments: 'c', reviewStates: [], reviewFingerprints: [], author: 'sprout', ...extra });
  for (const number of [1, 2, 3]) { follow.follow(pr(number), 't' + (number - 1)); observe(number); }
  github.close();
  postNotice(file('work-inbox.sqlite'), { id: 'n0', space: 'one', task: 't0', kind: 'question', message: 'Which one?' });
  mkdirSync(file('timelines/one'), { recursive: true });

  let around = (read: () => unknown) => read();
  const open = async (reuse: boolean) => {
    const store = PlanningStore.open(file('planning.sqlite'));
    const old = process.env.LEDGER_V2_REUSE;
    process.env.LEDGER_V2_REUSE = reuse ? 'on' : 'off';
    const { server, url } = await startFixtureServer(store, dir, 0, undefined, undefined, file('timelines'), undefined, file('worktrees'), file('meter.sqlite'),
      file('pr-inbox.sqlite'), file('work-inbox.sqlite'), file('handled.sqlite'), file('planning-grants.json'), undefined, () => true);
    if (old === undefined) delete process.env.LEDGER_V2_REUSE; else process.env.LEDGER_V2_REUSE = old;
    let reads = 0;
    // Every polled answer starts with one of these. A kept one calls none.
    for (const name of ['attention', 'inbox', 'canvasSnapshot', 'activityFeed', 'activitySnapshot'] as const) {
      const real = store[name].bind(store) as (...args: unknown[]) => unknown;
      Object.assign(store, { [name]: (...args: unknown[]) => { reads++; return around(() => real(...args)); } });
    }
    const get = async (path: string, headers = {}) => {
      const before = reads;
      const reply = await fetch(url + path, { headers });
      return { status: reply.status, tag: reply.headers.get('x-ledger-view'), type: reply.headers.get('content-type'), store: reply.headers.get('cache-control'),
        body: await reply.text(), kept: reads === before };
    };
    const post = async (path: string, data: unknown) => {
      const reply = await fetch(url + path, { method: 'POST', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json', 'X-Ledger-Fixture': '1' } });
      return { status: reply.status, body: await reply.json() };
    };
    return { store, server, url, get, post, close: async () => {
      server.closeAllConnections(); await new Promise(done => server.close(done)); store.close(); } };
  };
  let kept = await open(true);
  const plain = await open(false);
  t.after(async () => { await kept.close(); await plain.close(); rmSync(dir, { recursive: true, force: true }); });
  const paths = ['/api/changes', '/api/inbox', '/api/spaces/one', '/api/spaces/two', '/api/spaces/three', '/api/spaces/none', '/api/activity', '/api/activity/one',
    '/api/spaces/one/diagnostics', '/api/diagnostics'];
  let hits = 0;
  async function same(label: string) {
    for (const path of paths) {
      const { kept: _, ...expected } = await plain.get(path);
      for (const time of ['first', 'again']) {
        const { kept: hit, ...actual } = await kept.get(path);
        assert.deepEqual(actual, expected, `${label}, ${path}, ${time}`);
        if (hit && actual.status === 200) hits++;
      }
    }
  }
  const github2 = <T>(work: (store: FollowStore, db: DatabaseSync) => T, path = file('pr-inbox.sqlite')) => {
    const db = new DatabaseSync(path);
    try { db.exec('PRAGMA busy_timeout=2000'); return work(new FollowStore(db), db); } finally { db.close(); }
  };
  return { dir, file, op, tasks, paths, same, github: github2, plain, get kept() { return kept; }, hits: () => hits, during(next?: typeof around) { around = next ?? (read => read()); },
    restart: async () => { await kept.close(); kept = await open(true); } };
}

test('an idle poll sends the kept bytes again, and a tab that only says it is open changes nothing', async t => {
  const f = await setup(t);
  await f.same('start');
  await f.kept.post('/api/canvases', { session, spaceId: 'one' });
  await f.same('first registration');
  const before = f.hits();
  for (let i = 0; i < 3; i++) assert.equal((await f.kept.post('/api/canvases', { session, spaceId: 'one' })).status, 200);
  for (const path of f.paths.filter(p => p !== '/api/spaces/none')) assert.equal((await f.kept.get(path)).kept, true, path);
  assert.ok(before > 0);
  assert.equal((await f.kept.get('/api/spaces/none')).status, 404);
  // The same write by another process is a change like any other.
  t.mock.timers.tick(1);
  f.plain.store.canvases.sync(session, 'one');
  assert.equal((await f.kept.get('/api/inbox')).kept, false);
});

test('only the clock changed: never later than the limit, also after the clock went back', async t => {
  const f = await setup(t);
  t.mock.timers.tick(14 * 60_000);
  f.plain.store.applyPrRequirement({ action: 'link-pr', operation: f.op(), spaceId: 'one', taskId: 't0', revision: 0, kind: 'delivery', condition: 'merge', base: 'main',
    pr: { ...pr(1), forge: 'github.com' } });
  await f.same('fresh evidence');
  assert.equal(JSON.parse((await f.kept.get('/api/spaces/one')).body).prNodes[0].fresh, true);
  t.mock.timers.tick(maxAge - 1);
  assert.equal((await f.kept.get('/api/spaces/one')).kept, true);
  t.mock.timers.tick(1);
  assert.equal((await f.kept.get('/api/spaces/one')).kept, false);
  t.mock.timers.tick(5 * 60_000);
  await f.same('evidence too old');
  assert.equal(JSON.parse((await f.kept.get('/api/spaces/one')).body).prNodes[0].fresh, false);
  t.mock.timers.setTime(Date.now() - 1);
  assert.equal((await f.kept.get('/api/spaces/one')).kept, false);
});

test('a kept answer goes only to a request that passes every check', async t => {
  const f = await setup(t);
  for (const path of f.paths) await f.kept.get(path);
  const raw = (headers: Record<string, string>, path = '/api/inbox', method = 'GET') => new Promise<number>((done, fail) => {
    const { hostname, port, host } = new URL(f.kept.url);
    send({ hostname, port, path, method, headers: { host, ...headers } }, reply => { reply.resume(); reply.on('end', () => done(reply.statusCode!)); }).on('error', fail).end();
  });
  assert.equal(await raw({}), 200);
  assert.equal(await raw({ host: 'evil.example' }), 403);
  assert.equal(await raw({ origin: 'https://evil.example' }), 403);
  assert.equal(await raw({ 'x-ledger-key': 'k' }, '/api/activity'), 403);
  assert.equal(await raw({ 'x-ledger-signature': 's' }, '/api/diagnostics'), 403);
  assert.equal(await raw({}, '/api/inbox', 'HEAD'), 404);
});

test('a refused write reads fresh next time, and an answer without its sources is not kept', async t => {
  const f = await setup(t);
  await f.same('start');
  const revision = f.kept.store.listSpaces().find(s => s.id === 'three')!.revision;
  assert.equal((await f.kept.post('/api/removed-spaces', { action: 'remove', id: 'three', revision, tag: 'old' })).status, 409);
  assert.equal((await f.kept.get('/api/spaces/three')).kept, false);

  f.plain.store.applyPrRequirement({ action: 'link-pr', operation: f.op(), spaceId: 'one', taskId: 't0', revision: 0, kind: 'delivery', condition: 'merge', base: 'main',
    pr: { ...pr(1), forge: 'github.com' } });
  // A writer in the way for the whole read, that then commits nothing.
  const lock = new DatabaseSync(f.file('pr-inbox.sqlite'));
  lock.exec('BEGIN EXCLUSIVE');
  const blind = await f.kept.get('/api/spaces/one');
  assert.equal(JSON.parse(blind.body).prNodes[0].state, 'unknown');
  assert.match((await f.kept.get('/api/activity')).body, /"unavailable":\["Pull requests"\]/);
  lock.exec('ROLLBACK');
  assert.equal(JSON.parse((await f.kept.get('/api/spaces/one')).body).prNodes[0].state, 'open');
  await f.same('unlocked');
  // The same, but the way is free again before the answer is done.
  f.kept.store.apply({ action: 'rename', id: 't0', title: 'Again', revision: 1, operation: f.op() });
  f.during(read => {
    lock.exec('BEGIN EXCLUSIVE');
    try { return read(); } finally { lock.exec('ROLLBACK'); }
  });
  assert.equal(JSON.parse((await f.kept.get('/api/spaces/one')).body).prNodes[0].state, 'unknown');
  f.during();
  lock.close();
  await f.same('free again');
});

test('kept answers name their exact bytes, are bounded and leave out a source that failed', t => {
  const store = PlanningStore.memory();
  const reuse = replyReuse({ store });
  t.after(() => { reuse.close(); store.close(); });
  const ask = (path: string, text: string, headers: Record<string, string> = {}, held?: string) => {
    const sent: { status?: number; text?: string; headers: Record<string, unknown> } = { headers: { 'cache-control': 'no-store' } };
    const response = {
      setHeader(name: string, value: unknown) { sent.headers[name.toLowerCase()] = value; }, getHeaders: () => ({ ...sent.headers }), getHeaderNames: () => Object.keys(sent.headers),
      writeHead(status: number, fields = {}) { sent.status = status; Object.assign(sent.headers, fields); return response; }, end(body?: string) { sent.text = body; },
    };
    const request = { headers: held ? { 'if-none-match': held } : {}, headersDistinct: {} };
    const kept = reuse.answer(path, request as never, response as never);
    if (!kept) {
      assert.deepEqual(request.headers, {});
      for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(text);
    }
    return { kept, ...sent };
  };
  const shared = { 'cache-control': 'no-store' }, json = { ...shared, 'content-type': 'application/json' };
  assert.deepEqual(ask('/api/inbox', 'a'), { kept: false, status: 200, text: 'a', headers: json });
  assert.deepEqual(ask('/api/inbox', 'b'), { kept: true, status: 200, text: 'a', headers: json });
  // A route that sends an ETag keeps its empty 304, from the first request on.
  const etag = { ETag: '"1"', 'X-Ledger-View': 'v' }, named = { etag: '"1"', 'x-ledger-view': 'v' };
  assert.deepEqual(ask('/api/changes', 'c', etag, '"1"'), { kept: false, status: 304, text: undefined, headers: { ...shared, ...named } });
  assert.deepEqual(ask('/api/changes', '', {}, 'W/"1"'), { kept: true, status: 304, text: undefined, headers: { ...shared, ...named } });
  assert.deepEqual(ask('/api/changes', '', {}, '"2"'), { kept: true, status: 200, text: 'c', headers: { ...json, ...named } });
  ask('/api/activity', '{"unavailable":["Notices"]}');
  assert.equal(ask('/api/activity', '{"unavailable":[]}').kept, false);
  assert.equal(ask('/api/activity', '').kept, true);
  // Paths that no page polls are never kept.
  for (const path of ['/api/spaces', '/api/machines', '/api/activity?before=3', '/api/changes/one/t0', '/api/inbox?x']) { ask(path, 'x'); assert.equal(ask(path, 'x').kept, false, path); }
  for (let i = 0; i < 40; i++) ask('/api/spaces/s' + i, 'x');
  assert.equal(ask('/api/inbox', 'x').kept, false);
  assert.equal(ask('/api/spaces/s39', 'x').kept, true);
  reuse.forget();
  ask('/api/spaces/big', 'x'.repeat(33 * 1024 * 1024));
  assert.equal(ask('/api/spaces/big', 'x').kept, false);
});

// The oracle is the server without reuse. REUSE_STEPS and REUSE_SEED run it longer.
test('after any change the answers are those of a server that keeps nothing', async t => {
  const f = await setup(t);
  const steps = Number(process.env.REUSE_STEPS ?? 60);
  let seed = Number(process.env.REUSE_SEED ?? 7);
  const random = (below: number) => {
    seed = (seed * 48271) % 2147483647;
    return Math.floor(seed / 2147483647 * below);
  };
  const task = () => f.tasks[random(f.tasks.length)];
  const either = () => random(2) ? f.kept : f.plain;
  const refused = (work: () => unknown) => { try { work(); } catch (error) { assert.ok(error instanceof Error); } };
  let undo: { undo?: unknown } | undefined;
  let copied = false, attempt = 0;
  const report = (store: PlanningStore) => {
    const { id, space } = task(), revision = store.reportHistory(space, id)[0]?.revision ?? 0;
    const stage = (['Working', 'Waiting', 'Blocked', 'Review', 'Verified'] as const)[random(5)];
    store.report({ itemId: id, spaceId: space, revision, agent: 'Claude', stage, note: 'Note ' + random(99),
      ...(stage === 'Waiting' && random(2) && { needs: 'Pick one' }),
      ...(stage === 'Review' && { review: { reviewer: 'operator', check: 'Try it', evidence: 'Tests' } }) });
  };
  const actions: Record<string, () => unknown> = {
    report: () => refused(() => report(either().store)),
    'report by another process': () => {
      const { id, space } = task();
      const run = spawnSync(process.execPath, ['--input-type=module', '-e', `import { DatabaseSync } from 'node:sqlite';
        const db = new DatabaseSync(process.argv[1]); db.exec('PRAGMA busy_timeout=2000');
        db.prepare('UPDATE items SET title=title||? WHERE id=?').run('+', process.argv[2]); db.close();`, f.file('planning.sqlite'), id, space]);
      assert.equal(run.status, 0, String(run.stderr));
    },
    rename: () => { const { id } = task(), server = either(); return server.post('/api/commands', { action: 'rename', id, operation: f.op(), revision: server.store.get(id)!.revision, title: 'T ' + random(99) }); },
    fold: () => { const { id, space } = task(), { store } = either(), p = store.getPlacement(space, id);
      if (p && !('removed' in p)) store.apply({ action: 'update-placement', operation: f.op(), spaceId: space, itemId: id, revision: p.revision, position: null, folded: !p.folded, bookmarked: false }); },
    'rolled back': () => either().store.preview(() => refused(() => report(f.kept.store))),
    'failed write': () => assert.throws(() => f.kept.store.writeBatch(() => { report(f.kept.store); throw Error('no'); })),
    // A limit in hours must not fall on one of the next steps: only the clock would make that change.
    observe: () => f.github(store => { const key = pr(1 + random(3)); store.observe(key, { ...store.get(key)!.observation!, at: Date.now(),
      checks: ['SUCCESS', 'FAILURE', 'PENDING'][random(3)], ...(random(3) === 0 && { state: 'closed' as const }), ...(random(2) && { state: 'open' as const }),
      headSeen: { at: Date.now() - 1000 }, triage: { asked: [{ at: Date.now() - random(3) * 3600_000 - 30_000, trusted: true }], ...(random(2) && { pending: true as const }) } }); }),
    gap: () => f.github(store => store.gap(pr(1 + random(3)), Date.now())),
    'follow rolled back': () => f.github((_, db) => { db.exec("BEGIN; INSERT INTO github_changes(kind,body) VALUES ('gap','{}'); ROLLBACK"); }),
    link: () => refused(() => { const { id, space } = task(), number = 1 + random(3), { store } = either();
      const old = store.readPrRequirements(space, id).links.find(l => l.pr.number === number);
      store.applyPrRequirement({ action: old && !old.removed ? 'unlink-pr' : 'link-pr', operation: f.op(), spaceId: space, taskId: id, revision: old?.revision ?? 0,
        pr: { ...pr(number), forge: 'github.com' }, ...(!(old && !old.removed) && (random(2) ? { kind: 'tracking' } : { kind: 'delivery', condition: 'merge', base: 'main' })) } as never); }),
    npm: () => refused(() => { const { id, space } = task(); f.plain.store.applyNpmRequirement({ action: 'link-npm', kind: 'delivery', name: 'app', version: '1.0.' + random(3),
      operation: f.op(), spaceId: space, taskId: id, revision: 0 }); }),
    notice: () => { const { id, space } = task(); postNotice(f.file('work-inbox.sqlite'), { id: f.op(), space, task: id, kind: random(2) ? 'question' : 'instruction', message: 'M ' + random(9) }); },
    reply: () => refused(() => answerNotice(f.file('work-inbox.sqlite'), 'n0', 'This one')),
    seen: async () => { const { spaces } = JSON.parse((await f.plain.get('/api/changes')).body); if (spaces.length) await either().post('/api/changes/seen', spaces[random(spaces.length)]); },
    'inbox seen': async () => { const { receipts } = JSON.parse((await f.kept.get('/api/inbox')).body); undo = (await either().post('/api/inbox', { action: 'seen', spaces: receipts })).body; },
    done: async () => { const feed = JSON.parse((await f.kept.get('/api/inbox')).body), row = [...feed.needs, ...feed.ready].find(r => r.done);
      if (row) undo = (await either().post('/api/inbox', { action: 'done', space: row.space, task: row.task, ...row.done })).body; },
    undo: () => undo?.undo && either().post('/api/inbox', undo.undo),
    'space removed or restored': () => { const { store } = either(), [gone] = store.removedSpaces(), space = store.listSpaces()[random(store.listSpaces().length)];
      refused(() => gone ? store.setSpaceRemoved(gone.id, gone.revision, false) : store.setSpaceRemoved(space.id, space.revision, true)); },
    selection: async () => { const { body } = await f.kept.post('/api/canvases', { session, spaceId: 'one' });
      await f.kept.post('/api/canvases', { session, spaceId: 'one', revision: body.revision, itemIds: random(2) ? ['t0'] : [] }); },
    round: () => refused(() => f.plain.store.writeBatch(() => { const scope = stableScope('operator', 'one', 'R'); f.plain.store.roundCheckpoint(scope + ':alias', JSON.stringify('team/app'));
      f.plain.store.roundLog().open(scope, { roundId: f.op(), repoId: 'R', since: 0, until: 1, plan: { definitionId: null, version: 0 }, queue: [] }, Date.now()); })),
    start: async () => { const { id, space } = task(), route = `/api/spaces/${space}/items/${id}/start`, sheet = 'sheet-' + String(++attempt).padStart(16, '0'), server = either();
      const { body } = await server.post(route, { step: 'open', sheet });
      if (body.action && body.prompt) await server.post(route, { step: 'start', sheet, action: body.action, prompt: body.prompt.revision, press: 'press-' + String(attempt).padStart(16, '0'),
        choice: { installation: mac, repository: 'team/app', base: 'main', adapter: 'record', provider: 'p', model: 'm', mode: 'narrow' }, confirmations: [] });
      if (random(2)) either().store.claimStarts(mac); },
    'dispatcher poll': () => either().store.pollStarts('key-' + ++attempt, Date.now(), mac, { offer: { inFlight: false, repositories: [{ repository: 'team/app',
      adapters: [{ adapter: 'record', providers: [{ provider: 'p', models: ['m'], modes: [{ mode: 'narrow', allows: 'Edits only.' }] }] }] }] } }, undefined, Date.now()),
    'machine name': () => writeFileSync(f.file('planning-grants.json'), JSON.stringify({ k: { access: 'machine-report', name: 'Mac ' + random(9), installation: mac } }), { mode: 0o600 }),
    timeline: () => { const { id } = f.tasks[random(3) * 3]; writeFileSync(f.file('timelines/one/' + id + '.json'), random(5) ? JSON.stringify({ run: '00000000-0000-4000-8000-00000000000' + random(9),
      events: [{ sequence: 1, at: Date.now() - random(2) * 1000, source: 'worker', action: 'claim', state: 'claimed' }] }) : '{'); },
    'timeline removed': () => rmSync(f.file('timelines/one/t0.json'), { force: true }),
    health: () => writeFileSync(f.file('pr-inbox.sqlite.observer.json'), JSON.stringify({ at: Date.now(), mode: 'batch', status: 'healthy', requestsHour: random(9), budgetHour: 9, nextAt: 1 })),
    'file copied': () => { copyFileSync(f.file('pr-inbox.sqlite'), f.file('backup')); copied = true; },
    'file replaced': () => { if (!copied) return; copyFileSync(f.file('backup'), f.file('next')); renameSync(f.file('next'), f.file('pr-inbox.sqlite')); },
    'file overwritten': () => { if (copied) copyFileSync(f.file('backup'), f.file('pr-inbox.sqlite')); },
    'file missing': async () => { renameSync(f.file('work-inbox.sqlite'), f.file('away')); await f.same('missing file'); renameSync(f.file('away'), f.file('work-inbox.sqlite')); },
    settle: () => { for (const { id } of f.kept.store.listSpaces()) f.kept.store.settleCompletion(id, () => []); },
    'later, past every deadline': () => t.mock.timers.tick([maxAge, 3 * 60_000, 11 * 60_000, 16 * 60_000, 3 * 3600_000][random(5)]),
    restart: () => f.restart(),
    nothing: () => {},
  };
  const names = Object.keys(actions);
  await f.same('start');
  for (let i = 0; i < steps; i++) {
    const name = i < names.length ? names[i] : names[random(names.length)];
    t.mock.timers.tick(1);
    await actions[name]();
    await f.same(`step ${i}, ${name}, seed ${process.env.REUSE_SEED ?? 7}`);
  }
  // The second read of each address came from the kept answer, so the comparison covered them.
  assert.ok(f.hits() > steps * 8, 'kept answers: ' + f.hits());
});

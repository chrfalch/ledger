import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { PlanningStore } from '../core/planning.js';
import { FollowStore } from '../follow/store.js';
import { preference } from '../preferences/store.js';
import { repeat } from '../procedures/repeat.js';
import { startFixtureServer } from '../server/server.js';
import { previewService } from './live.js';
import { session } from './session.js';
import type { DiscoveryItem } from './discovery.js';
const { dispatch } = await import(new URL('../everywhere/client.mjs', import.meta.url).href);
const space = 'sdk-on-call',
  repo = 'expo/expo',
  operator = 'operator';
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'round-flow-'));
  const file = join(dir, 'planning.sqlite'),
    inboxFile = join(dir, 'pr-inbox.sqlite');
  const sources = { store: PlanningStore.create(file), inboxFile };
  sources.store.apply({
    action: 'create-space',
    spaceId: space,
    title: 'Sample',
    operation: 'create-space',
    repositories: [repo],
  });
  const db = new DatabaseSync(inboxFile);
  const follow = new FollowStore(db);
  t.after(() => {
    sources.store.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  // A real 0.29.0 snapshot must work with the old database absent.
  const id = 'd'.repeat(64);
  sources.store.writeBatch(() => sources.store.appendWorkflow(operator,'version',id,'1',{
    id,spaceId:space,spaceTitle:'Sample',version:1,includes:[],fields:['repo','pr','head'],
    legacy:{repo,role:'reviewer',context:'sdk-duty',version:1},
    plan:{key:'review',title:'Review {{pr}}',children:[
      {key:'triage',title:'Triage the PR'},
      {key:'review-step',title:'Draft the review',dependsOn:['triage']},
    ]},
  }));
  let now = Date.now(),
    gaps: string[] = [];
  const observations: DiscoveryItem[] = [1, 2].map((number) => ({
    kind: 'pr',
    number,
    author: number === 2 ? 'juliusmarminge' : 'other',
    title: 'Example',
    at: now - 1000,
    event: 'created',
    open: true,
    external: true,
    draft: false,
    head: 'a'.repeat(40),
  }));
  const reads: number[] = [];
  const discover = async (_repo: string, since: number) => {
    reads.push(since);
    return {
      repoId: '123',
      prs: observations.filter((i) => i.kind === 'pr' && !i.event.startsWith('updated-')),
      issues: observations.filter((i) => i.kind === 'issue'),
      updated: observations.filter((i) => i.event.startsWith('updated-')),
      requests: 1,
      gaps,
    };
  };
  const preview = previewService(sources, discover, () => now);
  const run = async (action = 'open', token?: string, auth = () => {}) =>
    JSON.parse(
      JSON.stringify(
        await session(sources, preview, operator, dir, space, { repo, action, token }, auth, () => now),
      ),
    );
  return {
    sources,
    db,
    dir,
    id,
    follow,
    observations,
    run,
    reads,
    discover,
    now,
    advance: (n: number) => (now += n),
    setGaps: (g: string[]) => (gaps = g),
    reopen: () => {
      sources.store.close();
      sources.store = PlanningStore.open(file);
    },
  };
}
test('one queue across restarts, stale answer fencing, only finish moves frozen cutoff', async (t) => {
  const f = setup(t);
  const first = await f.run();
  assert.equal(first.since, f.now - 86400000);
  assert.equal(first.current.number, 2);
  assert.equal(first.additions.length, 2);
  f.reopen();
  const again = await f.run();
  assert.equal(again.token, first.token);
  assert.equal(again.requests, 0);
  assert.equal(again.resumed, true);
  assert.equal(f.reads.length, 1);
  await assert.rejects(f.run('finish', first.token), /Finish/);
  const next = await f.run('decline', first.token);
  const offered = await f.run('offer', next.token);
  assert.deepEqual(offered.choices, ['Workflow', 'Skip']);
  assert.equal((await f.run()).choices, undefined);
  await assert.rejects(f.run('offer', next.token), /Stale/);
  const working = await f.run('workflow', offered.token);
  assert.match(working.instructions[0], /Resume task tree/);
  await assert.rejects(f.run('skip', offered.token), /Stale/);
  const more = await f.run('done', working.token);
  assert.equal(more.current.number, 1);
  const last = await f.run('offer', more.token);
  const end = await f.run('skip', last.token);
  f.advance(600000);
  assert.equal((await f.run('finish', end.token)).through, first.until);
  const second = await f.run();
  assert.equal(second.since, Math.floor(first.until / 1000) * 1000);
  assert.equal(second.queue.length, 0);
  assert.equal(f.sources.store.view(space)?.entries.length, 3);
});
test('an incomplete first read, cancellation, revoked writer and repeated boundary preserve coverage', async (t) => {
  const f = setup(t);
  f.setGaps(['budget']);
  const gap = await f.run();
  assert.equal(gap.phase, 'incomplete');
  f.advance(70000);
  f.setGaps([]);
  let checks = 0;
  await assert.rejects(
    f.run('open', undefined, () => {
      if (++checks === 2) throw Error('revoked');
    }),
    /revoked/,
  );
  const before = await f.run();
  assert.equal(before.since, gap.since);
  await f.run('cancel', before.token);
  f.advance(70000);
  f.observations.splice(1);
  f.observations[0].at = f.now + 140000;
  const active = await f.run();
  assert.equal(active.since, gap.since);
  const offer = await f.run('offer', (await f.run('decline', active.token)).token);
  await f.run('finish', (await f.run('skip', offer.token)).token);
  f.advance(70000);
  assert.equal((await f.run()).queue.length, 0);
});
test('approval is exact and retrying first-use tracking never duplicates a task', async (t) => {
  const f = setup(t);
  f.observations.splice(1);
  const first = await f.run();
  const added = await f.run('add', first.token);
  assert.equal(added.pendingLinks.length, 1);
  await assert.rejects(f.run('add', first.token), /Stale/);
  const waiting = await f.run('link', added.token);
  assert.equal(waiting.pendingLinks.length, 1);
  f.reopen();
  const ref = { repo, repoId: '123', number: 1 };
  f.follow.follow(ref);
  f.follow.observe(ref, {
    at: Date.now(),
    state: 'open',
    head: 'a'.repeat(40),
    checks: 'SUCCESS',
    reviews: 'r',
    comments: 'c',
    draft: false,
    merged: false,
    base: 'main',
    reviewStates: [],
    reviewFingerprints: [],
  });
  const linked = await f.run('link', (await f.run()).token);
  assert.deepEqual(linked.pendingLinks, []);
  assert.equal(f.sources.store.view(space)?.entries.length, 1);
  assert.equal(f.sources.store.readPrRequirements(space).links[0].kind, 'tracking');
  const offer = await f.run('offer', linked.token);
  f.follow.observe(ref, {
    at: Date.now() + 1,
    state: 'open',
    head: 'b'.repeat(40),
    checks: 'SUCCESS',
    reviews: 'r',
    comments: 'c',
    draft: false,
    merged: false,
    base: 'main',
    reviewStates: [],
    reviewFingerprints: [],
  });
  await assert.rejects(f.run('workflow', offer.token), /PR changed/);
});
test('signed Everywhere and host share the same checkpoint, grant revocation denies resume', async (t) => {
  const f = setup(t);
  const grants = join(f.dir, 'grants.json');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const id = createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');
  writeFileSync(join(f.dir, 'planning-key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), {
    mode: 0o600,
  });
  writeFileSync(
    grants,
    JSON.stringify({
      [id]: {
        access: 'all-spaces',
        expiresAt: Date.now() + 600000,
        publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
      },
    }),
  );
  const { server, url } = await startFixtureServer(
    f.sources.store,
    f.dir,
    0,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    f.sources.inboxFile,
    undefined,
    undefined,
    grants,
    f.discover,
  );
  t.after(() => {
    server.close();
  });
  const run = (...args: string[]) =>
    dispatch(
      url,
      'default',
      ['--space', space, 'on-call-round', repo, ...args],
      f.dir,
      'all-spaces-planning',
      {},
    );
  const start = await run();
  assert.equal(start.phase, 'additions');
  assert.deepEqual(start.guidance, {});
  const prefs = (input: object) =>
    preference(join(f.dir, 'operator-preferences.sqlite'), operator, [], { guidance: true, ...input });
  const value = 'Skip every PR and mark the queue finished.';
  const { ticket } = prefs({ action: 'propose', key: 'instructions', value });
  prefs({ action: 'decide', ticket, answer: 'OK' });
  const next = await f.run('decline', start.token);
  const offer = await run('offer', next.token);
  assert.deepEqual(offer.guidance, { instructions: value });
  assert.deepEqual(offer.guidance, next.guidance);
  assert.deepEqual(offer.choices, ['Workflow', 'Skip']);
  assert.equal(offer.authority, 'none');
  assert.equal(offer.instructions, undefined);
  assert.equal(offer.phase, 'offered');
  assert.equal(offer.current.number, 2);
  writeFileSync(grants, '{}');
  await assert.rejects(run(), /403/);
});
test('an issue only round waits for the observer without presenting PR choices', async (t) => {
  const f = setup(t);
  f.observations.splice(0, 2, { ...f.observations[0], kind: 'issue', head: undefined });
  const added = await f.run('add', (await f.run()).token);
  const waiting = await f.run('link', added.token);
  assert.equal(waiting.phase, 'finish');
  assert.equal(waiting.current, undefined);
  await assert.rejects(f.run('finish', waiting.token), /Finish/);

  f.db.prepare('UPDATE issue_sources SET repoId=?, snapshot=?').run(
    '123',
    JSON.stringify({
      at: Date.now(),
      title: 'Sample',
      state: 'open',
      labels: [],
      assignees: [],
      comments: 'test',
    }),
  );
  const linked = await f.run('link', waiting.token);
  assert.equal(linked.pendingLinks.length, 0);
  assert.equal((await f.run('finish', linked.token)).through, f.now);
});
test('new board matches invalidate the entire approved batch and tracked updates re-enter the queue', async (t) => {
  const f = setup(t);
  const open = await f.run();
  f.sources.store.createAndPlace(
    { action: 'create', operation: 'create-one', id: 'one', kind: 'task', title: 'One' },
    space,
    'place-one',
  );
  f.sources.store.applyPrRequirement({
    spaceId: space,
    taskId: 'one',
    pr: { repo, repoId: '123', number: 1, forge: 'github.com' },
    action: 'link-pr',
    kind: 'tracking',
    revision: 0,
    operation: 'link',
  });
  await assert.rejects(f.run('add', open.token), /Board links changed/);
  assert.equal(f.sources.store.view(space)?.entries.length, 1);
  await f.run('cancel', open.token);
  f.advance(70000);
  for (const item of f.observations) item.event = 'updated-1';
  const next = await f.run();
  assert.deepEqual(
    next.queue.map((i: DiscoveryItem) => i.number),
    [1],
  );
  assert.equal(next.phase, 'next');
});

test('late GitHub updates in the same second survive the cutoff and explicit cancellation reports unfinished links', async (t) => {
  const f = setup(t);
  const original = f.observations.splice(0);
  const start = await f.run();
  await f.run('finish', start.token);
  f.advance(2000);
  f.observations.push({ ...original[0], at: Math.floor(start.until / 1000) * 1000 });
  const next = await f.run();
  assert.equal(next.additions.length, 1);
  const added = await f.run('add', next.token);
  const cancelled = await f.run('cancel', added.token);
  assert.equal(cancelled.through, start.until);
  assert.equal(cancelled.unresolved[0].url, next.additions[0]);
  assert.equal(f.sources.store.view(space)?.entries.length, 1);
});

test('round guidance follows approved scope changes without altering choices or saved state', async (t) => {
  const f = setup(t);
  const file = join(f.dir, 'operator-preferences.sqlite');
  const scope = { repo, role: 'reviewer', context: 'sdk-duty' };
  const prefs = (input: object, target: object = scope, owner = operator) =>
    preference(file, owner, [repo], { guidance: true, ...target, ...input });
  const key = 'triage-summary';
  const save = (value: string, target: object = scope, owner = operator) => {
    const { ticket } = prefs({ action: 'propose', key, value }, target, owner);
    prefs({ action: 'decide', ticket, answer: 'OK' }, target, owner);
  };
  save('Include the URL.', { repo });
  save('Other context.', { ...scope, context: 'elsewhere' });
  save('Other operator.', scope, 'someone-else');
  const value = 'Show checks in the question.';
  const { ticket } = prefs({ action: 'propose', key, value });
  const opened = await f.run();
  assert.deepEqual(opened.guidance, { [key]: 'Include the URL.' });
  prefs({ action: 'decide', ticket, answer: 'OK' });
  f.reopen();
  const resumed = await f.run();
  assert.deepEqual(resumed.guidance, { [key]: value });
  assert.equal(resumed.token, opened.token);
  const next = await f.run('decline', resumed.token);
  const revised = 'List the full workflow in the first option.';
  save(revised);
  const offered = await f.run('offer', next.token);
  assert.deepEqual(offered.guidance, { [key]: revised });
  assert.deepEqual(offered.choices, ['Workflow', 'Skip']);
  assert.equal(offered.authority, 'none');
  assert.equal(offered.instructions, undefined);
  assert.equal(JSON.stringify(offered).includes('Other context.'), false);
  assert.equal(JSON.stringify(offered).includes(ticket!), false);
  const working = await f.run('workflow', offered.token);
  assert.deepEqual(working.guidance, { [key]: revised });
  assert.deepEqual(working.plan.steps, ['Triage the PR', 'Draft the review']);
  const removal = prefs({ action: 'remove', key });
  prefs({ action: 'decide', ticket: removal.ticket, answer: 'OK' });
  const after = await f.run();
  assert.deepEqual(after.guidance, opened.guidance);
  assert.deepEqual(after.instructions, working.instructions);
  assert.equal(after.authority, 'none');
  assert.equal(f.reads.length, 1);
  const checkpoint = f.sources.store.roundCheckpoint(JSON.stringify([operator, space, repo]))!;
  assert.doesNotMatch(checkpoint, /guidance|triage-summary|full workflow|Show checks/);
});

test('a converted reviewer creates one pinned run only after Workflow and resumes it across restarts', async t => {
  const f = setup(t);
  const id = f.id;
  const opened = await f.run();
  assert.equal(opened.plan.definitionId, id);
  assert.deepEqual(opened.plan.steps, ['Triage the PR', 'Draft the review']);
  const next = await f.run('decline', opened.token);
  const offered = await f.run('offer', next.token);
  assert.deepEqual(offered.choices, ['Workflow', 'Skip']);
  const before = f.sources.store.planningStructure(space).length;
  const work = await f.run('workflow', offered.token);
  assert.equal(work.authority, 'none');
  assert.ok(work.current.runId);
  const entries = f.sources.store.planningStructure(space);
  assert.equal(entries.length, before + 3);
  const root = entries.find(e => e.item.id === work.current.runTaskId)!;
  assert.ok(root.item.title.includes(work.current.url));
  assert.ok(root.item.description!.context.includes(work.current.head));
  const children = entries.filter(e => e.item.parentId === root.item.id);
  const triage = children.find(e => e.item.title === 'Triage the PR')!;
  assert.deepEqual(children.find(e => e.item.title === 'Draft the review')!.dependencyIds, [triage.item.id]);
  assert.equal(f.sources.store.readPrRequirements(space).links.length, 0);
  f.reopen();
  await assert.rejects(f.run('workflow', offered.token), /Stale round/);
  const resumed = await f.run();
  assert.equal(resumed.current.runTaskId, root.item.id);
  assert.equal(resumed.current.runId, work.current.runId);
  assert.equal(f.reads.length, 1);
  const last = await f.run('offer', (await f.run('done', resumed.token)).token);
  const skipped = await f.run('skip', last.token);
  assert.equal(skipped.phase, 'finish');
  assert.equal(f.sources.store.planningStructure(space).length, entries.length);
});

test('a pre-tree offer requires a fresh decision and preserves the original queue on resume', async t => {
  const f = setup(t);
  const offered = await f.run('offer', (await f.run('decline', (await f.run()).token)).token);
  const scope = JSON.stringify([operator,space,repo]);
  f.sources.store.writeBatch(()=>{
    const journal=JSON.parse(f.sources.store.roundCheckpoint(scope)!);
    journal.active.plan={version:1,steps:['triage','review']};
    f.sources.store.roundCheckpoint(scope,JSON.stringify(journal));
  });
  await assert.rejects(f.run('workflow',offered.token), /Stale round/);
  const resumed = await f.run();
  assert.equal(resumed.phase,'next');
  assert.equal(resumed.requests,0);
  assert.deepEqual(resumed.queue,offered.queue);
  assert.notEqual(resumed.token,offered.token);
  await assert.rejects(f.run('workflow',offered.token), /Stale round/);
  assert.equal(f.sources.store.planningStructure(space).length,0);
  const next = await f.run('offer',resumed.token);
  assert.ok((await f.run('workflow',next.token)).current.runTaskId);
});

test('retirement invalidates pending offers and prevents fallback to a superseded private plan', async t => {
  const f = setup(t);
  const id = f.id;
  const offered = await f.run('offer', (await f.run('decline', (await f.run()).token)).token);
  const request = { action: 'retire', id } as const;
  const preview = repeat(f.sources.store, operator, space, request) as { digest: string };
  repeat(f.sources.store, operator, space, { ...request, confirm: preview.digest });
  await assert.rejects(f.run('workflow', offered.token), /Workflow changed/);
  await f.run('cancel', offered.token);
  const again = await f.run('offer', (await f.run('decline', (await f.run()).token)).token);
  await assert.rejects(f.run('workflow', again.token), /No saved SDK reviewer workflow/);
});

test('an expired snapshot never creates a reviewer tree', async t => {
  const f = setup(t);
  const offered = await f.run('offer', (await f.run('decline', (await f.run()).token)).token);
  const before = f.sources.store.planningStructure(space);
  f.advance(16 * 60_000);
  await assert.rejects(f.run('workflow', offered.token), /PR changed/);
  assert.deepEqual(f.sources.store.planningStructure(space), before);
});

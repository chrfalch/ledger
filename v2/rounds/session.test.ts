import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { PlanningStore } from '../core/planning.js';
import { issueEdit } from '../follow/issues.js';
import { FollowStore } from '../follow/store.js';
import { preference } from '../preferences/store.js';
import { nextSteps } from '../procedures/next-steps.js';
import { acquireBatch } from '../follow/registration.js';
import { github } from '../server/github.js';
import { repeat, startReviewer } from '../procedures/repeat.js';
import { startFixtureServer } from '../server/server.js';
import { previewService } from './live.js';
import { stableScope, roundHistory } from './journal.js';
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
  sources.store.writeBatch(() =>
    sources.store.appendWorkflow(operator, 'version', id, '1', {
      id,
      spaceId: space,
      spaceTitle: 'Sample',
      version: 1,
      includes: [],
      fields: ['repo', 'pr', 'head'],
      legacy: { repo, role: 'reviewer', context: 'sdk-duty', version: 1 },
      plan: {
        key: 'review',
        title: 'Review {{pr}}',
        children: [
          { key: 'triage', title: 'Triage the PR' },
          { key: 'review-step', title: 'Draft the review', dependsOn: ['triage'] },
        ],
      },
    }),
  );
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
  assert.deepEqual((await f.run()).choices, offered.choices);
  await assert.rejects(f.run('offer', next.token), /Stale/);
  const working = await f.run('workflow', offered.token);
  assert.match(working.instructions[0], /Use task tree/);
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
  assert.equal(start.plan.url, url + '/#' + space + '?workflow=' + f.id);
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
  const checkpoint = f.sources.store.roundCheckpoint(stableScope(operator, space, '123'))!;
  assert.doesNotMatch(checkpoint, /guidance|triage-summary|full workflow|Show checks/);
});

test('a converted reviewer creates one pinned run only after Workflow and resumes it across restarts', async (t) => {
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
  const root = entries.find((e) => e.item.id === work.current.runTaskId)!;
  assert.ok(root.item.title.includes(work.current.url));
  assert.ok(root.item.description!.context.includes(work.current.head));
  const children = entries.filter((e) => e.item.parentId === root.item.id);
  const triage = children.find((e) => e.item.title === 'Triage the PR')!;
  assert.deepEqual(children.find((e) => e.item.title === 'Draft the review')!.dependencyIds, [
    triage.item.id,
  ]);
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

test('a pre-tree offer requires a fresh decision and preserves the original queue on resume', async (t) => {
  const f = setup(t);
  const offered = await f.run('offer', (await f.run('decline', (await f.run()).token)).token);
  const scope = stableScope(operator, space, '123');
  f.sources.store.writeBatch(() => {
    const journal = JSON.parse(f.sources.store.roundCheckpoint(scope)!);
    journal.active.plan = { version: 1, steps: ['triage', 'review'] };
    f.sources.store.roundCheckpoint(scope, JSON.stringify(journal));
  });
  await assert.rejects(f.run('workflow', offered.token), /Stale round/);
  const resumed = await f.run();
  assert.equal(resumed.phase, 'next');
  assert.equal(resumed.requests, 0);
  assert.deepEqual(resumed.queue, offered.queue);
  assert.notEqual(resumed.token, offered.token);
  await assert.rejects(f.run('workflow', offered.token), /Stale round/);
  assert.equal(f.sources.store.planningStructure(space).length, 0);
  const next = await f.run('offer', resumed.token);
  assert.ok((await f.run('workflow', next.token)).current.runTaskId);
});

test('retirement invalidates pending offers and prevents fallback to a superseded private plan', async (t) => {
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

test('an expired snapshot never creates a reviewer tree', async (t) => {
  const f = setup(t);
  const offered = await f.run('offer', (await f.run('decline', (await f.run()).token)).token);
  const before = f.sources.store.planningStructure(space);
  f.advance(16 * 60_000);
  await assert.rejects(f.run('workflow', offered.token), /PR changed/);
  assert.deepEqual(f.sources.store.planningStructure(space), before);
});

test('cancelled registration survives a restart even if the next scan omits it', async (t) => {
  const f = setup(t);
  f.observations.splice(1);
  const opened = await f.run();
  const added = await f.run('add', opened.token);
  const id = added.current.taskId;
  await f.run('cancel', added.token);
  f.reopen();
  f.observations.splice(0);
  f.advance(70000);
  const next = await f.run();
  assert.equal(next.current.taskId, id);
  assert.equal(next.pendingCount, 1);
  assert.deepEqual(next.additions, []);
  const retry = await f.run('link', next.token);
  assert.equal(retry.pendingCount, 1);
  assert.equal(f.sources.store.view(space)!.entries.length, 1);
});

test('history pages are scoped, bounded, stable across later rounds and omit transient fields', async (t) => {
  const f = setup(t);
  for (let n = 0; n < 3; n++) {
    const active = await f.run();
    await f.run('cancel', active.token);
    f.advance(70000);
  }
  const history = (q: Record<string, unknown> = {}) =>
    roundHistory(f.sources.store, operator, space, { repo, ...q });
  const first = history({ limit: 1, pr: 1 });
  assert.equal(first.rounds.length, 1);
  assert.ok(first.next);
  const active = await f.run();
  const calls = f.reads.length;
  const rest = history({ cursor: first.next, pr: 1 });
  assert.equal(rest.rounds.length, 2);
  assert.throws(() => history({ cursor: first.next, pr: 2 }));
  assert.equal(history({ pr: 11 }).rounds.length, 0);
  assert.equal(history({ issue: 1 }).rounds.length, 0);
  assert.equal(roundHistory(f.sources.store, 'elsewhere', space, { repo }).rounds.length, 0);
  const detail = history({ roundId: active.roundId });
  assert.ok('events' in detail && detail.events?.length === 3);
  assert.doesNotMatch(
    JSON.stringify(detail),
    new RegExp(active.token + '|Example|juliusmarminge|Triage the PR'),
  );
  assert.equal((await f.run()).token, active.token);
  assert.equal(f.reads.length, calls);
});

test('batch size, stale refresh, retry cap, park and carry preserve the remaining queue', async (t) => {
  const f = setup(t);
  for (let n = 3; n <= 23; n++)
    f.observations.push({ ...f.observations[0], number: n, title: 'x'.repeat(300) });
  const first = await f.run();
  assert.equal(first.queue.length, 20);
  assert.equal(first.queue.at(-1).title.length, 200);
  assert.equal(first.additions.length, 20);
  f.advance(16 * 60_000);
  await assert.rejects(f.run('add', first.token), /expired/);
  let next = first;
  for (let n = 0; n < 6; n++) next = await f.run('refresh', next.token);
  assert.equal(next.refreshRemaining, 0);
  await assert.rejects(f.run('refresh', next.token), /limit/);
  const declined = await f.run('decline', next.token);
  assert.equal(declined.additions.length, 3);
  const parked = await f.run('park', declined.token);
  assert.equal(parked.additions.length, 2);
  const carried = await f.run('carry', parked.token);
  assert.equal(carried.additions.length, 1);
});

test('skip recovery applies only to the exact observation and carry survives finish', async (t) => {
  const f = setup(t);
  const next = await f.run('decline', (await f.run()).token);
  const skipped = await f.run('skip', (await f.run('offer', next.token)).token);
  await f.run('cancel', skipped.token);
  const resumed = await f.run();
  assert.equal(resumed.current.number, 1);
  await f.run('cancel', resumed.token);
  f.observations[1].head = 'b'.repeat(40);
  f.advance(70000);
  const reopened = await f.run();
  assert.equal(reopened.current.number, 2);
  const one = await f.run('carry', (await f.run('decline', reopened.token)).token);
  const done = await f.run('skip', (await f.run('offer', one.token)).token);
  await f.run('finish', done.token);
  f.advance(70000);
  f.observations.splice(0);
  const recovered = await f.run();
  assert.equal(recovered.current.number, 2);
  assert.equal(recovered.current.requiresRefresh, true);
  await f.run('cancel', recovered.token);
  f.reopen();
  assert.equal((await f.run()).current.number, 2);
});

test('cancelled review resumes the same run, handoff is distinct from a terminal outcome', async (t) => {
  const f = setup(t);
  f.observations.splice(1);
  const offer = async () => f.run('offer', (await f.run('decline', (await f.run()).token)).token);
  const first = await f.run('workflow', (await offer()).token);
  await f.run('cancel', first.token);
  f.reopen();
  const second = await offer();
  assert.deepEqual(second.choices, ['Resume', 'Skip']);
  await assert.rejects(f.run('workflow', second.token), /Resume existing/);
  const resumed = await f.run('resume', second.token);
  assert.equal(resumed.current.runId, first.current.runId);
  assert.equal(resumed.current.runTaskId, first.current.runTaskId);
  const handed = await f.run('done', resumed.token);
  await f.run('finish', handed.token);
  const history = () => roundHistory(f.sources.store, operator, space, { repo, roundId: resumed.roundId });
  assert.equal(history().rounds[0].handoffs, 1);
  f.sources.store.report({
    spaceId: space,
    itemId: first.current.runTaskId,
    agent: 'Operator',
    stage: 'Abandoned',
    note: 'No longer needed',
    revision: 0,
  });
  assert.equal(history().rounds[0].handoffs, 0);
  f.advance(70000);
  f.observations[0].at = f.now + 69000;
  const terminal = await offer();
  assert.equal(terminal.current.offer.stage, 'Abandoned');
  assert.deepEqual(terminal.choices, ['Skip', 'Rereview']);
  await assert.rejects(f.run('workflow', terminal.token), /re-review/);
  const reviewed = await f.run('rereview', terminal.token);
  assert.notEqual(reviewed.current.runId, first.current.runId);
});

test('changed head starts independently and force-push back blocks a superseded resume', async (t) => {
  const f = setup(t);
  f.observations.splice(1);
  const offer = async () => f.run('offer', (await f.run('decline', (await f.run()).token)).token);
  const first = await f.run('workflow', (await offer()).token);
  await f.run('cancel', first.token);
  f.advance(70000);
  f.observations[0].head = 'b'.repeat(40);
  const second = await f.run('workflow', (await offer()).token);
  assert.notEqual(second.current.runId, first.current.runId);
  await f.run('cancel', second.token);
  f.advance(70000);
  f.observations[0].head = 'a'.repeat(40);
  const back = await offer();
  assert.equal(back.current.offer.superseded, true);
  await assert.rejects(f.run('resume', back.token), /Attempt changed/);
  for (const r of [first, second])
    f.sources.store.report({
      spaceId: space,
      itemId: r.current.runTaskId,
      agent: 'Operator',
      stage: 'Abandoned',
      note: 'Stopped',
      revision: 0,
    });
  const terminal = await f.run('reoffer', back.token);
  assert.deepEqual(terminal.choices, ['Skip', 'Rereview']);
  assert.notEqual((await f.run('rereview', terminal.token)).current.runId, first.current.runId);
});

test('event limit reserves cancellation and fences old checkpoint writers', async (t) => {
  const f = setup(t);
  const opened = await f.run();
  const db = new DatabaseSync(join(f.dir, 'planning.sqlite'));
  try {
    assert.throws(
      () => db.exec("INSERT OR REPLACE INTO on_call_rounds VALUES('test','{}')"),
      /ledger_review_writer/,
    );
    db.prepare('UPDATE round_sessions SET events=9999 WHERE roundId=?').run(opened.roundId);
    await assert.rejects(f.run('add', opened.token), /event limit/);
    assert.equal(f.sources.store.planningStructure(space).length, 0);
    assert.equal((await f.run('cancel', opened.token)).phase, 'cancelled');
    assert.equal(db.prepare('SELECT events FROM round_sessions').get()?.events, 10000);
  } finally {
    db.close();
  }
});

test('read-only history preserves the writer and direct starts after cancellation resume by ID', async (t) => {
  const f = setup(t);
  const { store } = f.sources;
  const offer = await f.run('offer', (await f.run('decline', (await f.run()).token)).token);
  const active = await f.run('workflow', offer.token);
  const subject = active.current;
  const reads = f.reads.length;
  const call = (command: object) => repeat(store, operator, space, command);
  const before = store.roundCheckpoint(stableScope(operator, space, '123'));
  const history = call({ action: 'round-history', repo, roundId: active.roundId, pr: subject.number });
  assert.ok('events' in history && history.events);
  assert.equal(history.events[0].runId, subject.runId);
  assert.equal(store.roundCheckpoint(stableScope(operator, space, '123')), before);
  assert.equal((await f.run()).token, active.token);
  assert.equal(f.reads.length, reads);
  await f.run('cancel', active.token);
  const request = { action: 'start', id: f.id, inputs: { repo, pr: subject.url, head: subject.head } };
  assert.throws(() => call(request), new RegExp(subject.runId));
  const command = { ...request, resumeAware: true };
  const preview = call(command) as { resume: { runId: string }; digest: string };
  assert.equal(preview.resume.runId, subject.runId);
  const confirm = { ...command, confirm: preview.digest };
  const accepted = call(confirm) as { run: { id: string; taskId: string } };
  assert.equal(accepted.run.id, subject.runId);
  assert.equal(accepted.run.taskId, subject.runTaskId);
  assert.equal((call(confirm) as typeof accepted).run.id, subject.runId);
  assert.equal(store.planningStructure(space).length, 3);
});

test('legacy round restores typed cards, prior decisions and issue handoff without discovery', async (t) => {
  const f = setup(t);
  f.observations.push({ ...f.observations[0], kind: 'issue', number: 3, head: undefined });
  const added = await f.run('add', (await f.run()).token);
  const store = f.sources.store;
  const issue = added.queue.find((i: DiscoveryItem) => i.kind === 'issue');
  const pr = added.current;
  const link = {
    action: 'link-issue',
    operation: 'issue',
    taskId: issue.taskId,
    revision: 0,
    repo,
    number: 3,
  } as const;
  issueEdit(f.db, link, false);
  f.db
    .prepare('UPDATE issue_sources SET repoId=?, snapshot=?')
    .run(
      '123',
      JSON.stringify({ at: f.now, title: 'Test', state: 'open', labels: [], assignees: [], comments: '' }),
    );
  assert.equal(issueEdit(f.db, link, false).status, 'linked');
  for (const i of added.queue) {
    if (i.kind === 'pr') {
      store.applyPrRequirement({
        spaceId: space,
        taskId: i.taskId,
        action: 'link-pr',
        kind: 'tracking',
        pr: { repo, repoId: '123', number: i.number, forge: 'github.com' },
        revision: 0,
        operation: 'track-' + i.number,
      });
    }
  }
  const waiting = await f.run('link', added.token);
  const scope = stableScope(operator, space, '123');
  const checkpoint = JSON.parse(store.roundCheckpoint(scope)!);
  await f.run('cancel', waiting.token);
  const active = checkpoint.active;
  delete active.roundId;
  active.phase = 'offered';
  for (const i of active.queue) {
    i.linked = [i.taskId];
    i.reconciliation = 'existing';
    delete i.pending;
    delete i.addition;
    if (i.number === 1) i.decision = 'done';
    delete i.taskId;
  }
  store.writeBatch(() => store.roundCheckpoint(scope, JSON.stringify(checkpoint)));
  const card = store.get(pr.taskId)!;
  const context = 'Bug fix 93%, severity medium.';
  store.apply({
    action: 'set-description',
    operation: 'record-triage',
    id: card.id,
    revision: card.revision,
    description: { ...card.description!, context },
  });
  const note = 'Bot requested earlier. Check the result before repeating.';
  store.report({ itemId: pr.taskId, spaceId: space, agent: 'test', revision: 0, stage: 'Waiting', note });
  const resumed = await f.run();
  assert.equal(resumed.current.taskId, pr.taskId);
  assert.equal(resumed.current.addition, undefined);
  const offered = await f.run('offer', resumed.token);
  assert.equal(offered.requests, 0);
  assert.equal(offered.priorWork.context, context);
  assert.equal(offered.priorWork.reports[0].note, note);
  assert.equal(store.roundCheckpoint(scope)!.includes(context), false);
  assert.match(offered.approvalPolicy, /separately/);
  assert.equal(store.roundCheckpoint(scope)!.includes(note), false);
  assert.equal(f.reads.length, 1);
  const started = await f.run('workflow', offered.token);
  const end = await f.run('done', started.token);
  assert.equal(end.issueHandoffs[0].taskId, issue.taskId);
  const receipt = await f.run('finish', end.token);
  assert.equal(receipt.issueHandoffs[0].taskId, issue.taskId);
  const history = roundHistory(store, operator, space, { repo, roundId: resumed.roundId });
  assert.equal(history.rounds[0].issueHandoffs, 1);
  assert.ok('importedAt' in history.rounds[0]);
  assert.ok(!('startedAt' in history.rounds[0]));
  const lookup = roundHistory(store, operator, space, { repo, pr: pr.number });
  const imported = lookup.rounds.find((r) => r.id === resumed.roundId)!;
  assert.equal(imported.decision.runId, started.current.runId);
  assert.equal(imported.decision.outcome, 'handoff');
  assert.equal(
    roundHistory(store, operator, space, { repo, issue: 3 }).rounds.find((r) => r.id === resumed.roundId)!
      .decision.taskId,
    issue.taskId,
  );
  assert.ok(history.events);
  assert.equal(history.events.filter((e) => e.kind === 'done' && e.outcome === 'legacy').length, 1);
  assert.ok(history.events.some((e) => e.kind === 'handoff' && e.taskId === issue.taskId));
});

test('the legacy bot request sentence is superseded only in the response', async (t) => {
  const f = setup(t);
  const file = join(f.dir, 'operator-preferences.sqlite');
  const prefs = (input: object) =>
    preference(file, operator, [repo], {
      guidance: true,
      repo,
      role: 'reviewer',
      context: 'sdk-duty',
      ...input,
    });
  const key = 'triage-question';
  const value =
    'Show checks. Workflow records the plan and requests expo-bot as reviewer unless requested. Show size.';
  const { ticket } = prefs({ action: 'propose', key, value });
  prefs({ action: 'decide', ticket, answer: 'OK' });
  const round = await f.run();
  assert.match(round.guidance[key], /^Show checks.*ask separately.*Show size\.$/);
  assert.equal(prefs({ action: 'effective' }).effective?.[key], value);
});

function oldReviewer(t: TestContext) {
  const f = setup(t);
  f.observations.splice(1);
  const taskId = 'old-review',
    id = 'e'.repeat(64);
  f.sources.store.createAndPlace(
    { action: 'create', operation: 'legacy-root', kind: 'task', id: taskId, title: 'Old review' },
    space,
    'place-old',
  );
  const db = new DatabaseSync(join(f.dir, 'planning.sqlite'));
  const run = {
    id,
    taskId,
    spaceId: space,
    definitionId: f.id,
    version: 1,
    startedAt: 1,
    keys: { [taskId]: 'review' },
    plan: { key: 'review', title: 'Old review' },
    inputs: { pr: 'https://github.com/expo/expo/pull/1', repo, head: 'a'.repeat(40) },
  };
  db.prepare("INSERT INTO repeatable_records VALUES(?,'run',?,?,?)").run(
    operator,
    f.id,
    id,
    JSON.stringify(run),
  );
  db.close();
  f.reopen();
  const offer = async () => f.run('offer', (await f.run('decline', (await f.run()).token)).token);
  return { f, run, offer };
}

test('explicit adoption keeps the legacy tree and claim across restart and never grants a new start', async (t) => {
  const { f, run, offer } = oldReviewer(t);
  const o = await offer();
  assert.deepEqual(o.choices, ['Adopt', 'Park', 'Skip']);
  assert.equal(o.current.offer.taskId, run.taskId);
  assert.equal(o.current.offer.unverified, true);
  await assert.rejects(f.run('workflow', o.token), /Confirm adoption/);
  await assert.rejects(f.run('resume', o.token), /Confirm adoption/);
  const adopted = await f.run('adopt', o.token);
  assert.equal(adopted.current.decision, 'adopt');
  assert.equal(adopted.current.runId, run.id);
  assert.equal(adopted.current.runTaskId, run.taskId);
  await assert.rejects(f.run('adopt', o.token), /Stale round/);
  await f.run('cancel', adopted.token);
  f.reopen();
  const next = await offer();
  assert.deepEqual(next.choices, ['Resume', 'Skip']);
  assert.equal((await f.run('resume', next.token)).current.runId, run.id);
  assert.equal(f.sources.store.planningStructure(space).length, 1);
  assert.equal(f.sources.store.runIndex().run(operator, space, run.id).subject?.repoId, '123');
});

test('legacy and indexed runs for the same name are searchable without trusting the legacy row', async (t) => {
  const { f, run, offer } = oldReviewer(t);
  const o = await offer();
  const store = f.sources.store;
  store.report({
    spaceId: space,
    itemId: run.taskId,
    agent: 'Operator',
    stage: 'Abandoned',
    note: 'Stopped',
    revision: 0,
  });
  await assert.rejects(f.run('adopt', o.token), /Attempt changed/);
  const renewed = await f.run('reoffer', o.token);
  assert.equal(renewed.refreshRemaining, o.refreshRemaining);
  await f.run('workflow', renewed.token);
  for (const pr of ['#1', 'expo/expo#1', run.inputs.pr]) {
    const rows = store.runIndex().history(operator, space, { action: 'history', pr }, [repo]).runs;
    assert.deepEqual(
      rows.map((r) => r.unverified),
      [false, true],
    );
  }
});

test('changed legacy head cannot be adopted or silently replaced', async (t) => {
  const { f, offer } = oldReviewer(t);
  f.observations[0].head = 'b'.repeat(40);
  const o = await offer();
  assert.deepEqual(o.choices, ['Park', 'Skip']);
  await assert.rejects(f.run('adopt', o.token), /Attempt changed/);
  assert.equal((await f.run('skip', o.token)).phase, 'finish');
});

test('removed root offers a safe skip with the original task identity', async (t) => {
  const f = setup(t);
  f.observations.splice(1);
  const offer = async () => f.run('offer', (await f.run('decline', (await f.run()).token)).token);
  const first = await f.run('workflow', (await offer()).token);
  await f.run('cancel', first.token);
  const itemId = first.current.runTaskId,
    store = f.sources.store;
  store.apply({
    action: 'remove-placement',
    operation: 'remove',
    spaceId: space,
    itemId,
    revision: store.getPlacement(space, itemId)!.revision,
  });
  const again = await offer();
  assert.equal(again.current.offer.taskId, itemId);
  assert.match(again.current.conflict, /Restore/);
  assert.deepEqual(again.choices, ['Park', 'Skip']);
  assert.equal((await f.run('skip', again.token)).phase, 'finish');
});

test('legacy round can be opened and cancelled while the observation journal is missing', async (t) => {
  const f = setup(t);
  const opened = await f.run();
  const scope = stableScope(operator, space, '123'),
    store = f.sources.store;
  const j = JSON.parse(store.roundCheckpoint(scope)!);
  await f.run('cancel', opened.token);
  delete j.active.roundId;
  store.writeBatch(() => store.roundCheckpoint(scope, JSON.stringify(j)));
  f.sources.inboxFile = join(f.dir, 'absent.sqlite');
  const migrated = await f.run();
  assert.equal(migrated.current.reconciliation, 'unresolved');
  assert.equal((await f.run('cancel', migrated.token)).phase, 'cancelled');
});

test('cancel during a recovered review preserves the same tree until handoff', async (t) => {
  const f = setup(t);
  const subject = f.observations[0];
  f.observations.splice(1);
  const first = await f.run('decline', (await f.run()).token);
  await f.run('finish', (await f.run('carry', first.token)).token);
  async function recover() {
    f.observations.splice(0);
    f.advance(70000);
    const recovered = await f.run();
    assert.equal(recovered.current?.number, subject.number);
    f.observations.push(subject);
    const refreshed = await f.run('refresh', recovered.token);
    const next = await f.run('decline', refreshed.token);
    return f.run('offer', next.token);
  }
  const started = await f.run('workflow', (await recover()).token);
  await f.run('cancel', started.token);
  f.reopen();
  const offer = await recover();
  assert.deepEqual(offer.choices, ['Resume', 'Skip']);
  const resumed = await f.run('resume', offer.token);
  assert.equal(resumed.current.runId, started.current.runId);
  assert.equal(resumed.current.runTaskId, started.current.runTaskId);
  await f.run('cancel', (await f.run('done', resumed.token)).token);
  f.observations.splice(0);
  f.advance(70000);
  assert.equal((await f.run()).phase, 'finish');
});

test('history before first legacy resume is empty and preserves the checkpoint and identity guards', (t) => {
  const { store } = setup(t).sources;
  const alias = JSON.stringify([operator, space, repo]);
  const scope = stableScope(operator, space, '123');
  const legacy = JSON.stringify({ repoId: '123', active: { repo, token: 'unchanged' } });
  store.writeBatch(() => store.roundCheckpoint(alias, legacy));
  assert.deepEqual(roundHistory(store, operator, space, { repo }), { rounds: [] });
  assert.equal(store.roundCheckpoint(alias), legacy);
  assert.equal(store.roundCheckpoint(scope), undefined);
  store.writeBatch(() => store.roundCheckpoint(scope + ':alias', JSON.stringify('different/name')));
  assert.throws(() => roundHistory(store, operator, space, { repo }), /identity changed/);
});

test('ready review steps are next steps, not unread news, until one waits for the operator', async (t) => {
  const f = setup(t);
  f.observations.splice(1);
  const offered = await f.run('offer', (await f.run('decline', (await f.run()).token)).token);
  const work = await f.run('workflow', offered.token);
  const { store } = f.sources;
  const children = store.planningStructure(space).filter((e) => e.item.parentId === work.current.runTaskId);
  const triage = children.find((e) => e.item.title === 'Triage the PR')!.item.id;
  const draft = children.find((e) => e.item.title === 'Draft the review')!.item.id;
  assert.deepEqual(work.nextSteps, [{ taskId: triage, title: 'Triage the PR', stage: 'Planned' }]);
  const report = (itemId: string) =>
    store.report({ itemId, spaceId: space, revision: 0, agent: 'Agent', stage: 'Verified', note: 'Done' });
  report(triage);
  assert.deepEqual(store.attention(space), []);
  const expected = [{ taskId: draft, title: 'Draft the review', stage: 'Planned' }];
  assert.deepEqual((await f.run()).nextSteps, expected);
  const saved = repeat(store, operator, space, { action: 'run', id: work.current.runId });
  assert.deepEqual('nextSteps' in saved && saved.nextSteps, expected);

  // Ordinary tasks keep their prompt.
  for (const id of ['plain', 'plain-next'])
    store.createAndPlace({ action: 'create', id, kind: 'task', title: id, operation: id }, space, 'place-' + id);
  store.apply({ action: 'add-dependency', taskId: 'plain-next', dependsOn: 'plain', revision: 0, operation: 'edge' });
  report('plain');
  assert.deepEqual(store.attention(space).map((a) => a.task), ['plain-next']);
});

test('a step that needs operator approval keeps its unread mark', (t) => {
  for (const [step, expected] of [
    [{ approvalRequired: true }, 1],
    [{ when: 'Needed', approvalRequired: true, decider: 'agent' }, 0],
    [{ when: 'Needed', decider: 'operator' }, 1],
  ] as const) {
    const { id, sources: { store } } = setup(t);
    store.writeBatch(() => store.appendWorkflow(operator, 'version', id, '2', {
      id, spaceId: space, spaceTitle: 'Sample', version: 2, includes: [], fields: ['repo', 'pr', 'head'],
      reviewer: { repo, role: 'reviewer', context: 'sdk-duty' },
      plan: { key: 'review', title: 'Review {{pr}}', children: [
        { key: 'triage', title: 'Triage' }, { key: 'bot', title: 'Bot', dependsOn: ['triage'], step }] },
    }));
    const run = store.writeBatch(() => startReviewer(store, operator, space, id, 2,
      { repo, pr: 'https://github.com/expo/expo/pull/1', head: 'a'.repeat(40) }, 'start',
      { repoId: '123', number: 1, roundId: 'r' }));
    const child = (title: string) => store.planningStructure(space).find((e) => e.item.title === title)!.item.id;
    store.report({ itemId: child('Triage'), spaceId: space, revision: 0, agent: 'Agent', stage: 'Verified', note: 'Done' });
    assert.equal(store.attention(space).length, expected, JSON.stringify(step));
    if (expected) continue;
    // Once the agent decides the step applies, it waits for the operator.
    const input = { action: 'decide', taskId: child('Bot'), revision: 0, decision: 'apply', reason: 'Needed' };
    const { digest } = store.decideStep(operator, space, input, 'agent') as { digest: string };
    store.decideStep(operator, space, { ...input, confirm: digest }, 'agent');
    assert.equal(store.attention(space).length, 1);
    assert.match(nextSteps(store, space, run.taskId)[0].waiting!, /Awaiting operator approval/);
  }
});

test('a tracking link finishes after its lookup resolved, however late the round returns', async (t) => {
  const f = setup(t);
  f.observations.splice(1);
  t.mock.timers.enable({ apis: ['Date'], now: f.now });
  const later = (ms: number) => {
    f.advance(ms);
    t.mock.timers.tick(ms);
  };
  const added = await f.run('add', (await f.run()).token);
  const waiting = await f.run('link', added.token);
  assert.equal(waiting.pendingLinks.length, 1);
  later(60_000);
  const execute = async () => JSON.stringify({ data: { r0: {
    id: 'R_1', databaseId: 123, nameWithOwner: repo,
    pullRequest: { number: 1, state: 'OPEN', merged: false, isDraft: false, title: 'Example', baseRefName: 'main',
      headRefOid: 'a'.repeat(40), updatedAt: new Date(Date.now()).toISOString(), reviewDecision: null,
      gateReviews: { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false } },
      comments: { totalCount: 0, nodes: [] }, reviewThreads: { totalCount: 0 },
      commits: { nodes: [{ commit: { oid: 'a'.repeat(40), statusCheckRollup: null } }] } } } } });
  await acquireBatch(f.db, f.follow, execute, false);
  later(20 * 60_000);
  // Delivery still needs fresh evidence.
  const delivery = github(f.sources, space, operator, { action: 'link-pr', taskId: waiting.queue[0].taskId, revision: 0,
    operation: 'delivery', ref: repo + '#1', kind: 'delivery', condition: 'merge', base: 'main' }, true);
  assert.equal((delivery as { unresolved?: boolean }).unresolved, true);
  const linked = await f.run('link', waiting.token);
  assert.deepEqual(linked.pendingLinks, []);
  assert.equal(f.sources.store.readPrRequirements(space).links[0].kind, 'tracking');
});

test('an issue link finishes after its lookup resolved, however late the round returns', async (t) => {
  const f = setup(t);
  f.observations.splice(0, 2, { ...f.observations[0], kind: 'issue', head: undefined });
  t.mock.timers.enable({ apis: ['Date'], now: f.now });
  const added = await f.run('add', (await f.run()).token);
  const waiting = await f.run('link', added.token);
  f.db.prepare('UPDATE issue_sources SET repoId=?, snapshot=?, generation=generation+1').run('123',
    JSON.stringify({ at: Date.now(), title: 'Sample', state: 'open', labels: [], assignees: [], comments: 'test' }));
  f.advance(20 * 60_000);
  t.mock.timers.tick(20 * 60_000);
  assert.deepEqual((await f.run('link', waiting.token)).pendingLinks, []);
});

test('listed internal and own logins are internal in this space, whatever GitHub reports', async (t) => {
  const f = setup(t);
  f.observations.push({ ...f.observations[0], number: 3, author: 'Teammate' }, { ...f.observations[0], number: 4, author: 'me' },
    { ...f.observations[0], number: 5, author: 'Teammate', kind: 'issue', head: undefined });
  const numbers = async () => {
    const round = await f.run();
    await f.run('cancel', round.token);
    return round.queue.map((i: { number: number }) => i.number).sort();
  };
  const preview = previewService(f.sources, f.discover, () => f.now);
  const query = new URLSearchParams({ repo, since: String(f.now - 86400000) }).toString();
  assert.equal((await preview(space, query)).excluded.internal, 0);
  const { store } = f.sources;
  const logins = (value: object, operation: string) => {
    const { title, revision } = store.listSpaces().find((s) => s.id === space)!;
    store.apply({ action: 'rename-space', operation, spaceId: space, title, revision, logins: value });
  };
  logins({ internal: ['TeamMate'] }, 'internal');
  logins({ own: ['me'] }, 'own');
  assert.deepEqual(store.listSpaces()[0].logins, { internal: ['teammate'], own: ['me'] });
  assert.deepEqual(store.listSpaces()[0].repositories, [repo]);
  // The cached GitHub read is shared. Only this space's view of it changes.
  assert.equal((await preview(space, query)).excluded.internal, 2);
  assert.deepEqual(await numbers(), [1, 2, 5]);
  assert.throws(() => logins({ internal: ['not a login'] }, 'bad'), /Invalid logins/);
  assert.throws(() => logins({ friends: [] }, 'other'), /Invalid logins/);
  logins({ internal: [], own: [] }, 'clear');
  assert.equal(store.listSpaces()[0].logins, undefined);
});

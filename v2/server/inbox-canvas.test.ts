import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { lead } from '../canvas/leadText.js';
import { PlanningStore, type SpaceView } from '../core/planning.js';
import type { Report } from '../core/progress.js';
import { FollowStore, type Observation } from '../follow/store.js';
import { repeat, startReviewer } from '../procedures/repeat.js';
import type { Definition, Preview, Run } from '../procedures/types.js';
import { stableScope } from '../rounds/journal.js';
import type { Inbox, InboxRow } from './inbox.js';
import { startFixtureServer } from './server.js';

// The same seed always makes the same board.
function dice(seed: number) {
  const next = () => {
    seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  return { below, chance: (p: number) => next() < p, pick: <T>(from: readonly T[]) => from[below(from.length)] };
}

const head = 'a'.repeat(40), repo = 'team/app', repoId = 'team';
const spaces = ['one', 'two'];
const plan: Definition['plan'] = { key: 'root', title: 'Review', containerOnly: true, children: [
  { key: 'check', title: 'Second look', step: { when: 'A second look is needed', decider: 'operator' } },
  { key: 'merged', title: 'Note the merge', step: { decider: 'ledger', signal: 'pr-merged' } },
  { key: 'undo', title: 'Undo', dependsOn: ['merged'], step: { when: 'Something has to be undone', decider: 'operator' } },
  { key: 'draft', title: 'Draft the answer' },
  { key: 'send', title: 'Send the answer', dependsOn: ['draft'], step: { approvalRequired: true } },
  { key: 'notes', title: 'File the notes', dependsOn: ['draft'] }] };

async function board(t: TestContext, seed: number) {
  const { below, chance, pick } = dice(seed);
  const dir = mkdtempSync(join(tmpdir(), 'inbox-canvas-'));
  const file = join(dir, 'planning.sqlite'), inboxFile = join(dir, 'pr-inbox.sqlite');
  const store = PlanningStore.create(file);
  const db = new DatabaseSync(inboxFile);
  const follow = new FollowStore(db);
  const { server, url } = await startFixtureServer(store, dir, 0, undefined, undefined, undefined, undefined, undefined, undefined, inboxFile);
  t.after(() => { server.close(); db.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  let count = 0, at = Date.now() - 1_000_000;
  const op = () => 'op-' + ++count;
  // A random board asks for things that the store refuses, such as a loop. Those change nothing.
  const attempt = (change: () => unknown) => { try { change(); return true; } catch { return false; } };

  for (const spaceId of spaces) {
    store.apply({ action: 'create-space', spaceId, title: spaceId, operation: op() });
    store.apply({ action: 'rename-space', spaceId, title: spaceId, revision: 1, repositories: [repo], operation: op() });
  }
  const tasks: string[] = [], homes = new Map<string, string[]>();
  for (let i = 0; i < 9; i++) {
    const id = 't' + i, home = pick(spaces), parent = tasks.length && chance(0.3) ? pick(tasks) : undefined;
    const made = parent && attempt(() => {
      store.apply({ action: 'create-row', operation: op(), parentId: parent, rowId: id, revision: 0, title: id });
      store.promoteAndPlace({ action: 'promote-row', operation: op(), parentId: parent, rowId: id, revision: 1, childId: id }, homes.get(parent)![0], op());
    });
    if (!made) store.createAndPlace({ action: 'create', id, title: 'Task ' + id, kind: 'task', operation: op() }, home, op());
    homes.set(id, [made ? homes.get(parent!)![0] : home]);
    const other = spaces.find(s => s !== homes.get(id)![0])!;
    if (chance(0.25) && attempt(() => store.apply({ action: 'add-placement', spaceId: other, itemId: id, revision: 0, operation: op() }))) homes.get(id)!.push(other);
    tasks.push(id);
  }
  for (const id of tasks) if (chance(0.4)) attempt(() => store.apply({ action: 'add-dependency', taskId: id, dependsOn: pick(tasks), revision: 0, operation: op() }));
  const numbers = [7, 8, 9];
  const link = (taskId: string, number: number, kind: 'tracking' | 'delivery') => attempt(() => store.applyPrRequirement({ action: 'link-pr', operation: op(),
    spaceId: homes.get(taskId)![0], taskId, revision: 0, pr: { forge: 'github.com', repo, repoId, number }, kind, ...(kind === 'delivery' && { condition: 'merge', base: 'main' }) }));
  for (const id of tasks) {
    if (chance(0.35)) link(id, pick(numbers), 'tracking');
    if (chance(0.35) && link(id, pick(numbers), 'delivery') && chance(0.7)) attempt(() => store.applyPrRequirement({ action: 'set-pr-handoff', operation: op(),
      spaceId: homes.get(id)![0], taskId: id, revision: 0, localWorkComplete: true }));
  }
  for (const spaceId of spaces) {
    const delivered = store.readPrRequirements(spaceId).links.filter(l => l.kind === 'delivery');
    for (const { taskId, pr } of delivered) if (chance(0.7)) attempt(() => store.applyDeliveryOrder({ action: 'set-delivery-order', operation: op(), spaceId, revision: 0,
      fulfilment: chance(0.7) ? 'operator' : 'agent', source: { type: 'pr', taskId, repoId, number: pr.number! },
      prerequisites: chance(0.5) ? [{ type: 'task', taskId: pick(tasks) }] : [] }));
  }
  const runs: Run[] = [];
  for (const spaceId of spaces) {
    const tracked = store.readPrRequirements(spaceId).links.find(l => l.kind === 'tracking' && l.pr.number === 7);
    const definition: Definition = { spaceId, spaceTitle: spaceId, id: (spaceId === 'one' ? 'd' : 'e').repeat(64), version: 1, fields: ['repo', 'pr', 'head'], includes: [],
      reviewer: { repo, role: 'reviewer', context: 'sdk-duty' }, plan };
    runs.push(store.writeBatch(() => {
      store.appendWorkflow('operator', 'version', definition.id, '1', definition);
      return startReviewer(store, 'operator', spaceId, definition.id, 1, { repo, pr: 'https://github.com/team/app/pull/7', head }, op(),
        { repoId, number: 7, ...(tracked && { trackingTaskId: tracked.taskId }) });
    }));
    store.writeBatch(() => {
      const scope = stableScope('operator', spaceId, repoId);
      store.roundCheckpoint(scope + ':alias', JSON.stringify(repo));
      store.roundLog().open(scope, { roundId: 'first-' + spaceId, repoId, since: 0, until: 1, plan: { definitionId: null, version: 0 }, queue: [] }, 1);
    });
  }
  // Steps that are ready belong to the round when the run knows its repository.
  const pinned = chance(0.5);
  if (!pinned) {
    const own = new DatabaseSync(file);
    own.exec('UPDATE run_summary SET repoId=NULL');
    own.close();
  }
  const steps = new Set(runs.flatMap(run => Object.keys(run.keys)));
  for (const run of runs) for (const id of Object.keys(run.keys)) homes.set(id, [run.spaceId]);
  const all = [...tasks, ...steps];
  for (const number of numbers) follow.follow({ repo, repoId, number }, tasks[0]);

  function change() {
    const id = pick(all), spaceId = pick(homes.get(id)!);
    switch (below(10)) {
      case 0: case 1: case 2: {
        const stage = pick(['Working', 'Waiting', 'Blocked', 'Review', 'Verified', 'Verified', 'Abandoned', 'Deferred'] as const);
        const extra: Partial<Report> = stage === 'Review' ? { review: { reviewer: pick(['operator', 'independent'] as const), check: 'Look at it', evidence: 'Here' } } :
          ['Working', 'Waiting', 'Blocked'].includes(stage) && chance(0.6) ? { needs: pick(['Pick a date', 'Merge #8', 'Read the draft of #7']) } : {};
        return attempt(() => store.report({ spaceId, itemId: id, stage, agent: 'Claude', note: 'Note', revision: store.reportHistory(spaceId, id)[0]?.revision ?? 0, ...extra }));
      }
      case 3: case 9: return attempt(() => store.apply({ action: 'add-dependency', taskId: pick(tasks), dependsOn: pick(tasks), revision: 0, operation: op() }));
      case 4: return attempt(() => store.apply({ action: 'update-placement', operation: op(), spaceId, itemId: id, revision: store.getPlacement(spaceId, id)!.revision,
        folded: chance(0.5), bookmarked: false, position: null }));
      case 5: {
        const step = pick([...steps]), home = homes.get(step)![0];
        const { revision = 0 } = store.view(home)!.entries.find(e => e.item.id === step)?.stepState ?? {};
        const request = { action: 'decide', taskId: step, revision, decision: pick(['apply', 'skip', 'approve', 'approve', 'decline']), reason: 'Seen' };
        return attempt(() => {
          const { digest } = repeat(store, 'operator', home, request, 'operator') as Preview;
          repeat(store, 'operator', home, { ...request, confirm: digest }, 'operator');
        });
      }
      case 6: return attempt(() => store.apply({ action: 'rename', id, title: 'Renamed ' + op(), revision: store.get(id)!.revision, operation: op() }));
      case 7: {
        const state = pick(['open', 'open', 'closed', 'merged'] as const);
        const ready = { value: 'ready' as const, at: at + 10, head };
        const observation: Observation = { at: ++at + 900_000, state, merged: state === 'merged', head, base: 'main', draft: chance(0.2), checks: 'SUCCESS', reviews: 'a', comments: 'a',
          author: 'sprout', headSeen: { at }, reviewStates: [], reviewFingerprints: [], ...(chance(0.6) && { reviewEvidence: { head, base: 'main', decision: 'APPROVED', submittedAt: 5, approvedAt: 5 } }),
          ...(chance(0.5) && { triage: { decision: ready } }) };
        return attempt(() => follow.observe({ repo, repoId, number: pick(numbers) }, observation));
      }
      default: return attempt(() => store.report({ spaceId: runs[0].spaceId, itemId: runs[0].taskId, stage: chance(0.5) ? 'Abandoned' : 'Working', agent: 'Claude', note: 'Note',
        revision: store.reportHistory(runs[0].spaceId, runs[0].taskId)[0]?.revision ?? 0 }));
    }
  }
  const get = async <T>(path: string) => (await fetch(url + path)).json() as Promise<T>;
  async function done(row: InboxRow) {
    if (!row.done) return;
    const response = await fetch(url + '/api/inbox', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Ledger-Fixture': '1' },
      body: JSON.stringify({ action: 'done', space: row.space, task: row.task, ...row.done }) });
    assert.equal(response.status, 200);
  }
  return { change, get, done, chance, pick, pinned: pinned ? steps : new Set<string>() };
}

test('on random boards the canvas and the inbox name the same cards for Needs you and for Ready', async t => {
  const told = { needs: 0, ready: 0, states: new Set<string>() };
  for (let seed = 1; seed <= 40; seed++) {
    const { change, get, done, chance, pick, pinned } = await board(t, seed);
    // Dismissing a card takes it off the list. The card itself can still start.
    const dismissed = new Set<string>();
    for (let round = 0; round < 5; round++) {
      for (let i = 0; i < 12; i++) change();
      const feed = await get<Inbox>('/api/inbox');
      for (const space of spaces) {
        const view = await get<SpaceView>('/api/spaces/' + space);
        const leads = view.entries.map(entry => ({ id: entry.item.id, ...lead(view, entry) }));
        // A parent repeats what its subtask asks. The subtask has the row.
        const asking = leads.filter(l => l.tone === 'needs' && l.state !== 'subtask-needs');
        const rows = feed.needs.filter(r => r.space === space);
        const where = `seed ${seed}, round ${round}, space ${space}`;
        assert.deepEqual([...new Set(rows.flatMap(r => [r.task, ...(r.also ?? []).map(other => other.task)]))].sort(), asking.map(l => l.id).sort(), where);
        const ready = leads.filter(l => l.title === 'Ready to start' && !pinned.has(l.id)).map(l => l.id);
        const listed = feed.ready.filter(r => r.space === space).map(r => r.task);
        // A parent that can start says first that one of its subtasks asks for something.
        const waiting = leads.filter(l => l.state === 'subtask-needs').map(l => l.id);
        assert.deepEqual(listed.filter(id => !ready.includes(id) && !waiting.includes(id)), [], where);
        assert.deepEqual(ready.filter(id => !listed.includes(id) && !dismissed.has(space + id)), [], where);
        for (const { state } of asking) told.states.add(state);
        told.needs += asking.length;
        told.ready += ready.length;
      }
      if (feed.needs.length && chance(0.5)) await done(pick(feed.needs));
      if (feed.ready.length && chance(0.2)) {
        const row = pick(feed.ready);
        await done(row);
        dismissed.add(row.space + row.task);
      }
    }
  }
  // The boards must really contain every way to ask.
  assert.deepEqual(['approval', 'decision', 'merge-you', 'needs', 'observed', 'review-you'].filter(state => !told.states.has(state)), []);
  assert.ok(told.needs > 200 && told.ready > 20, JSON.stringify([told.needs, told.ready]));
});

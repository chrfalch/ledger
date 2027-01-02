import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PlanningStore } from '../core/planning.js';
import { repeat, markRuns, markTemplates } from './repeat.js';
import type { Run, RunSummary, Definition, Preview } from './types.js';
import type { Followed } from '../follow/store.js';
import { workflowOperator } from '../client/workspace.js';
const id = 'a'.repeat(64),
  space = 'sdk',
  operator = 'one',
  repo = 'expo/expo',
  head = 'b'.repeat(40);
function fixture(t: TestContext) {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  store.apply({
    action: 'create-space',
    operation: 'create',
    spaceId: space,
    title: 'SDK',
    repositories: [repo, 'other/project'],
  });
  const d: Definition = {
    spaceId: space,
    spaceTitle: 'SDK',
    id,
    version: 1,
    plan: {
      key: 'r',
      title: 'Review',
      children: [
        { key: 'c', title: 'Check merge', step: { when: 'Merged', decider: 'ledger', signal: 'pr-merged' } },
      ],
    },
    reviewer: { repo, role: 'reviewer', context: 'sdk-duty' },
    fields: ['repo', 'pr', 'head'],
    includes: [],
  };
  store.writeBatch(() => store.appendWorkflow(operator, 'version', id, '1', d));
  return store;
}
test('exact subject pages over 1000 attempts use no run plans, stay scoped and exclude subsequent inserts', (t) => {
  const store = fixture(t);
  function seed(i: number) {
    const num = i === 1 ? 41230 : 4123;
    const name = i === 2 ? 'other/project' : repo;
    const r: Run = {
      id: i.toString(16).padStart(64, '0'),
      definitionId: id,
      spaceId: space,
      taskId: 'r' + i,
      keys: {},
      version: 1,
      inputs: {
        repo: name,
        pr: 'https://github.com/' + name + '/pull/' + num,
        head: i.toString(16).padStart(40, '0'),
      },
      subject: { repoId: name === repo ? '1' : '2', number: num },
      startedAt: 1700000000000,
      plan: { title: 'Private plan', key: 'root' },
    };
    store.appendWorkflow(operator, 'run', id, r.id, r);
  }
  store.writeBatch(() => {
    for (let i = 1; i <= 1000; i++) seed(i);
  });
  store.planningSnapshot = () => {
    throw Error('unexpected space snapshot');
  };
  const original = store.workflowRecords.bind(store);
  store.workflowRecords = (op, kind, key) => {
    assert.notEqual(kind, 'run');
    return original(op, kind, key);
  };
  const query = (pr: string, cursor?: string, op = operator) =>
    repeat(store, op, space, { action: 'history', id, pr, limit: 20, cursor }) as {
      runs: RunSummary[];
      next?: string;
    };
  assert.throws(() => query('#4123'), /Ambiguous/);
  assert.equal(query('https://github.com/expo/expo/pull/41230').runs.length, 1);
  const ref = 'expo/expo#4123';
  let page = query(ref);
  assert.equal(page.runs.length, 20);
  assert.ok(page.next);
  assert.throws(() => query('other/project#4123', page.next));
  assert.throws(() => query(ref, page.next, 'other'));
  assert.deepEqual(query(ref, undefined, 'other').runs, []);
  store.writeBatch(() => seed(1001));
  const ids = new Set<string>();
  for (;;) {
    for (const r of page.runs) {
      assert.ok(!('plan' in r));
      ids.add(r.runId);
    }
    if (!page.next) break;
    page = query(ref, page.next);
  }
  assert.equal(ids.size, 998);
  assert.equal(ids.has(query(ref).runs[0].runId), false);
  assert.deepEqual(repeat(store, operator, space, { action: 'insights', id }), { insights: [] });
  assert.throws(
    () => repeat(store, 'other', space, { action: 'run', id: query(ref).runs[0].runId }),
    /Unknown/,
  );
});
test('direct preview is pinned, retries are idempotent and ledger signal only consumes a matching tracked head', (t) => {
  const store = fixture(t);
  store.createAndPlace(
    { action: 'create', operation: 'tracker', id: 'track', kind: 'task', title: 'Tracker' },
    space,
    'place',
  );
  store.applyPrRequirement({
    spaceId: space,
    taskId: 'track',
    operation: 'link',
    action: 'link-pr',
    revision: 0,
    kind: 'tracking',
    pr: { repo, repoId: '42', number: 42, forge: 'github.com' },
  });
  const inputs = { repo, pr: 'https://github.com/expo/expo/pull/42', head };
  const request = { action: 'start', id, inputs, resumeAware: true };
  const observation = { at: Date.now(), state: 'open', merged: false, draft: false, base: 'main', head };
  const observe = () =>
    [{ repo, number: 42, repoId: '42', active: true, gapAt: null, observation }] as unknown as Followed[];
  const call = (confirm?: string) =>
    repeat(store, operator, space, { ...request, ...(confirm && { confirm }) }, 'agent', observe);
  const first = call() as Preview;
  const run = (call(first.digest) as { run: Run }).run;
  assert.equal((call(first.digest) as { run: Run }).run.id, run.id);
  const resume = call() as Preview;
  assert.equal(resume.resume?.runId, run.id);
  const view = store.canvasSnapshot(space, observe)!;
  markRuns(store, operator, view);
  markTemplates(store, view);
  assert.equal(view.entries.find((e) => e.item.id === run.taskId)?.reviewSubject?.trackingTaskId, 'track');
  assert.equal(view.entries.find((e) => e.item.id === run.taskId)?.run?.owner, 'track');
  assert.equal(store.readPrRequirements(space).links.length, 1);
  observation.merged = true;
  observation.state = 'merged';
  const state = () => store.canvasSnapshot(space, observe)!.entries.find((e) => e.item.step)?.stepState;
  assert.equal(state()?.status, 'ready');
  observation.head = 'c'.repeat(40);
  assert.equal(state()?.status, 'pending');
  store.report({
    spaceId: space,
    itemId: run.taskId,
    agent: 'Operator',
    stage: 'Abandoned',
    note: 'Stopped',
    revision: 0,
  });
  assert.throws(() => call(resume.digest), /Refresh|changed/);
  assert.equal(
    store.runIndex().history(operator, space, { action: 'history', open: true }, [repo]).runs.length,
    0,
  );
});
test('trusted host refuses missing or malformed identity outside an isolated fixture', () => {
  assert.throws(() => workflowOperator({ HOME: '/tmp' }));
  assert.throws(() => workflowOperator({ LEDGER_V2_WORKFLOW_OPERATOR: 'operator' }));
  assert.equal(workflowOperator({ LEDGER_V2_WORKFLOW_OPERATOR: id }), id);
});

test('indexed patterns match legacy evidence and page individual examples without plans', (t) => {
  const store = fixture(t);
  const d = {
    id: 'f'.repeat(64),
    spaceId: space,
    spaceTitle: 'SDK',
    version: 1,
    plan: { key: 'root', title: 'Measure' },
    fields: [],
    includes: [],
  };
  store.writeBatch(() => store.appendWorkflow(operator, 'version', d.id, '1', d));
  const call = (q: object) => repeat(store, operator, space, { id: d.id, ...q }) as any;
  for (let i = 0; i < 5; i++) {
    const start = { action: 'start', inputs: {} };
    const { run } = call({ ...start, confirm: call(start).digest });
    store.apply({
      action: 'rename',
      operation: 'edit' + i,
      id: run.taskId,
      title: 'Measure usage',
      revision: store.get(run.taskId)!.revision,
    });
  }
  const previous = call({ action: 'runs' }).insights[0];
  store.planningSnapshot = () => {
    throw Error('unexpected snapshot');
  };
  const first = call({ action: 'insights' }).insights[0];
  assert.equal(first.summary, previous.summary);
  assert.equal(first.runIds.length, 3);
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const result = call({ action: 'insights', evidence: first.evidence, cursor, limit: 2 });
    ids.push(...result.insights[0].runIds);
    cursor = result.next;
  } while (cursor);
  assert.deepEqual(ids, previous.runIds);
});

test('old runs rebuild as unverified, incompatible writers are fenced and the backup stays usable', async (t) => {
  const { mkdtempSync, rmSync, copyFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'review-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'planning.sqlite'),
    backup = join(dir, 'backup.sqlite');
  const old = PlanningStore.create(file);
  old.apply({ action: 'create-space', operation: 'space', spaceId: space, title: 'SDK' });
  old.createAndPlace(
    { action: 'create', operation: 'create', kind: 'task', id: 'a', title: 'Review' },
    space,
    'place',
  );
  old.close();
  const db = new DatabaseSync(file);
  db.exec(
    'CREATE TABLE repeatable_records(operator TEXT,kind TEXT,owner TEXT,id TEXT,body TEXT,PRIMARY KEY(operator,kind,owner,id)) STRICT',
  );
  const run = {
    id,
    taskId: 'a',
    spaceId: space,
    definitionId: id,
    version: 1,
    startedAt: 1,
    keys: { a: 'root' },
    plan: { key: 'root', title: 'Review' },
    inputs: { pr: 'https://github.com/expo/expo/pull/42', repo, head },
  };
  db.prepare("INSERT INTO repeatable_records VALUES(?,'run',?,?,?)").run(
    operator,
    id,
    id,
    JSON.stringify(run),
  );
  db.close();
  copyFileSync(file, backup);
  const upgraded = PlanningStore.open(file);
  assert.equal(
    upgraded.runIndex().history(operator, space, { action: 'history', pr: '#42' }, [repo]).runs[0].unverified,
    true,
  );
  upgraded.close();
  const stale = new DatabaseSync(file);
  assert.throws(
    () => stale.exec("INSERT INTO repeatable_records VALUES('operator','run','old','old','{}')"),
    /ledger_review_writer/,
  );
  stale.close();
  const rollback = PlanningStore.openReadOnly(backup);
  assert.deepEqual(rollback.workflowRecords(operator, 'run'), [JSON.stringify(run)]);
  assert.equal(rollback.runIndex().exists(), false);
  rollback.close();
});

test('untracked reviews consume a later unique typed link only on the pinned head', (t) => {
  const store = fixture(t);
  const inputs = { repo, pr: 'https://github.com/expo/expo/pull/42', head };
  store.writeBatch(() => store.roundCheckpoint(JSON.stringify([operator, space, repo]), JSON.stringify({ repoId: '42' })));
  const input = { action: 'start', id, inputs, resumeAware: true };
  const observation = { at: Date.now(), state: 'open', merged: false, draft: false, base: 'main', head };
  const observe = () =>
    [{ repo, number: 42, repoId: '42', active: true, gapAt: null, observation }] as unknown as Followed[];
  const { digest } = repeat(store, operator, space, input, 'agent', observe) as { digest: string };
  repeat(store, operator, space, { ...input, confirm: digest }, 'agent', observe);
  Object.assign(observation, { state: 'merged', merged: true });
  const state = () =>
    store.canvasSnapshot(space, observe)!.entries.find((e) => e.item.step)?.stepState?.status;
  const link = (taskId: string) => {
    store.createAndPlace(
      { action: 'create', id: taskId, operation: 'create-' + taskId, title: 'Track', kind: 'task' },
      space,
      'place-' + taskId,
    );
    store.applyPrRequirement({
      spaceId: space,
      taskId,
      operation: 'link-' + taskId,
      action: 'link-pr',
      revision: 0,
      kind: 'tracking',
      pr: { repo, repoId: '42', number: 42, forge: 'github.com' },
    });
  };
  assert.equal(state(), 'pending');
  link('one');
  assert.equal(state(), 'ready');
  observation.head = 'c'.repeat(40);
  assert.equal(state(), 'pending');
  observation.head = head;
  link('two');
  assert.equal(state(), 'pending');
});

test('a shared name never hides two verified repository identities', (t) => {
  const store = fixture(t);
  store.writeBatch(() => {
    for (const n of ['1', '2']) {
      store.appendWorkflow(operator, 'run', id, n, {
        id: n,
        definitionId: id,
        spaceId: space,
        taskId: 'task' + n,
        keys: {},
        version: 1,
        inputs: { repo, pr: 'https://github.com/expo/expo/pull/42', head },
        subject: { repoId: n, number: 42 },
        startedAt: 1,
        plan: { title: 'Review', key: 'root' },
      });
    }
  });
  for (const pr of ['#42', 'expo/expo#42'])
    assert.throws(
      () => store.runIndex().history(operator, space, { action: 'history', pr }, [repo]),
      /Ambiguous/,
    );
});

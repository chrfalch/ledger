import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PlanningStore } from '../core/planning.js';
import { instantiate, snapshot } from './tree.js';
import { repeat, markRuns, markTemplates } from './repeat.js';
import type { Change, RepeatRequest, Preview, Definition, Run, Catalog } from './types.js';

function fixture(t: TestContext) {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  for (const spaceId of ['home', 'child', 'other'])
    store.apply({
      action: 'create-space',
      spaceId,
      title: spaceId,
      operation: spaceId,
      ...(spaceId === 'child' && { parentSpaceId: 'home' }),
    });
  const taskId = instantiate(
    store,
    'home',
    { key: 'a', title: 'Clean {{machine}}', children: [{ key: 'b', title: 'Measure' }] },
    'seed',
  );
  const call = (r: RepeatRequest, space = 'home', operator = 'me') => repeat(store, operator, space, r);
  const preview = (r: Change, space = 'home') => call(r, space) as Preview;
  const confirm = (r: Change, space = 'home', digest = preview(r, space).digest) =>
    call({ ...r, confirm: digest }, space) as { definition: Definition; run: Run };
  const save: Change = { action: 'save', taskId, fields: ['machine'] };
  const id = confirm(save).definition.id;
  const start: Change = { action: 'start', id, inputs: { machine: 'Laptop' }, resumeAware:true };
  const rename = (id: string, title: string) =>
    store.apply({ action: 'rename', id, title, operation: 'rename-' + id, revision: store.get(id)!.revision });
  return { store, call, preview, confirm, save, id, start, rename, taskId };
}

test('a confirmed start can be retried, a new preview resumes the same machine until the run ends', (t) => {
  const { store, preview, confirm, start, id, call } = fixture(t);
  const { digest } = preview(start);
  assert.equal(store.planningStructure('home').length, 2);
  for (const inputs of [{}, { machine: '../bad' }, { machine: 'Laptop', branch: 'main' }])
    assert.throws(() => preview({ action: 'start', id, inputs }), /input/);
  const first = confirm(start, 'home', digest).run;
  assert.deepEqual(confirm(start, 'home', digest).run, first);
  assert.throws(() => confirm({ ...start, inputs: { machine: 'Other' } } as Change, 'home', digest), /changed/);
  assert.equal(preview(start).resume?.taskId, first.taskId);
  assert.equal(confirm(start).run.taskId, first.taskId);
  assert.equal(store.planningStructure('home').length, 4);
  store.report({spaceId:'home',itemId:first.taskId,revision:0,agent:'Test',stage:'Abandoned',note:'Stopped'});
  assert.notEqual(confirm(start).run.taskId, first.taskId);
  assert.equal(store.planningStructure('home').length, 6);
  confirm({ action: 'retire', id });
  assert.throws(() => preview(start), /Unknown/);
  const history = call({ action: 'runs', id }) as { runs: Run[]; versions: Definition[] };
  assert.equal(history.runs.length, 2);
  assert.equal(history.versions.length, 2);
});

test('run edits preserve inputs and original source, reject stale updates and bound text', (t) => {
  const { store, confirm, preview, start, id, rename, taskId } = fixture(t);
  const run = confirm(start).run;
  const other = confirm({...start,inputs:{machine:'Desktop'}} as Change).run;
  const change: Change = { action: 'save', id, taskId: run.taskId };
  const p = preview(change);
  rename(snapshot(store, 'home', run.taskId).children![0].key, 'Measure disk');
  assert.throws(() => confirm(change, 'home', p.digest), /changed/);
  const d = confirm(change).definition;
  assert.equal(d.sourceId, taskId);
  assert.equal(d.plan.title, 'Clean {{machine}}');
  assert.equal(d.plan.children![0].title, 'Measure disk');
  assert.ok(!JSON.stringify(d).includes('Laptop'));
  assert.throws(() => preview({ ...change, taskId: other.taskId }), /current version/);
  const fresh = confirm({...start,inputs:{machine:'New'}} as Change).run;
  rename(fresh.taskId, 'Clean New again');
  assert.throws(() => preview({ ...change, taskId: fresh.taskId }), /run-specific/);
  const view = store.planningSnapshot('home')!;
  markRuns(store, 'me', view);
  markTemplates(store, view);
  assert.deepEqual(
    view.entries.filter((e) => e.repeatableId).map((e) => e.item.id),
    [taskId],
  );
});

test('an untouched source is a template, recorded work and runs are not', (t) => {
  const { store, confirm, start, taskId, id } = fixture(t);
  const run = confirm(start).run;
  const child = snapshot(store, 'home', taskId).children![0].key;
  const read = (operator = 'me') => {
    const view = store.canvasSnapshot('home', () => [])!;
    markRuns(store, operator, view);
    markTemplates(store, view);
    return new Map(view.entries.map((e) => [e.item.id, e]));
  };
  const place = (folded: boolean) => {
    const { revision } = store.getPlacement('home', taskId)!;
    store.apply({ action: 'update-placement', operation: 'fold-' + revision, spaceId: 'home', itemId: taskId,
      revision, position: null, bookmarked: false, folded });
  };
  let view = read();
  assert.equal(view.get(taskId)!.template, 'root');
  assert.equal(view.get(child)!.template, 'step');
  assert.equal(view.get(taskId)!.placement.folded, true);
  assert.equal(store.getPlacement('home', taskId)!.revision, 1);
  assert.equal(view.get(run.taskId)!.template, undefined);
  assert.equal(view.get(run.taskId)!.placement.folded, false);
  assert.deepEqual(view.get(run.taskId)!.run, {
    machine: 'Laptop', startedAt: new Date(run.startedAt).toISOString(), owner: taskId,
  });
  assert.ok([...read('someone').values()].every((e) => !e.template && !e.run && !e.placement.folded));
  // Unfolding is a choice. It must survive the next read.
  place(false);
  assert.equal(read().get(taskId)!.placement.folded, false);
  assert.equal(read().get(taskId)!.template, 'root');
  // Work reported under a folded branch still counts as work.
  place(true);
  store.report({ spaceId: 'home', itemId: child, revision: 0, agent: 'Test', stage: 'Verified', note: 'Done' });
  view = read();
  assert.equal(view.get(taskId)!.template, undefined);
  assert.equal(view.get(taskId)!.repeatableId, id);
});

test('a listed run keeps its details when its saved card is folded', (t) => {
  const { store, confirm, start, taskId } = fixture(t);
  const run = confirm(start).run;
  const step = snapshot(store, 'home', run.taskId).children![0].key;
  store.report({ spaceId: 'home', itemId: step, revision: 0, agent: 'Test', stage: 'Working', note: 'Measuring' });
  store.apply({ action: 'update-placement', operation: 'fold', spaceId: 'home', itemId: run.taskId,
    revision: 1, position: null, bookmarked: false, folded: true });
  const read = (operator: string) => {
    const view = store.canvasSnapshot('home', () => [], (v) => markRuns(store, operator, v))!;
    return new Map(view.entries.map((e) => [e.item.id, e]));
  };
  assert.equal(read('me').get(run.taskId)!.placement.folded, false);
  assert.equal(read('me').get(step)!.updates?.[0].note, 'Measuring');
  const saved = store.getPlacement('home', run.taskId)!;
  assert.ok('folded' in saved && saved.folded);
  // Another operator has no such run. Their folded branch stays private.
  assert.equal(read('someone').get(run.taskId)!.placement.folded, true);
  assert.equal(read('someone').get(step)!.updates, undefined);
  // Without the source on the board the run is an ordinary, folded card.
  store.apply({ action: 'remove-placement', operation: 'drop', spaceId: 'home', itemId: taskId, revision: 1 });
  assert.equal(read('me').get(run.taskId)!.run!.owner, undefined);
  assert.equal(read('me').get(run.taskId)!.placement.folded, true);
});

test('a parent leaves templates out of its count without completing', (t) => {
  const { store, confirm } = fixture(t);
  const parent = instantiate(store, 'home', { key: 'p', title: 'Upkeep', children: [
    { key: 'a', title: 'Procedure' }, { key: 'b', title: 'Work' }] }, 'parent');
  const [procedure, work] = snapshot(store, 'home', parent).children!.map((c) => c.key);
  confirm({ action: 'save', taskId: procedure });
  store.report({ spaceId: 'home', itemId: work, revision: 0, agent: 'Test', stage: 'Verified', note: 'Done' });
  const view = store.canvasSnapshot('home', () => [])!;
  markRuns(store, 'me', view);
  markTemplates(store, view);
  const entry = view.entries.find((e) => e.item.id === parent)!;
  assert.deepEqual([entry.childrenProgress!.verified, entry.childrenProgress!.total, entry.childrenProgress!.templates], [1, 1, 1]);
  assert.notEqual(entry.completion?.stage, 'Verified');
});

test('discovery follows ancestry and operator, local history survives moving away', (t) => {
  const { store, call, id, confirm, start } = fixture(t);
  for (const [space, operator] of [
    ['child', 'someone'],
    ['other', 'me'],
  ])
    assert.equal((call({ action: 'catalog' }, space, operator) as Catalog).items.length, 0);
  assert.throws(() => confirm({ action: 'retire', id }, 'child'), /Copy/);
  const copy = confirm({ action: 'copy', id }, 'child').definition;
  const run = confirm(start, 'child').run;
  store.apply({
    action: 'rename-space',
    spaceId: 'child',
    title: 'child',
    operation: 'move',
    revision: 1,
    parentSpaceId: null,
  });
  assert.deepEqual(
    (call({ action: 'catalog' }, 'child') as Catalog).items.map((d) => d.id),
    [copy.id],
  );
  assert.deepEqual(call({ action: 'runs', id }, 'child'), { runs: [{ ...run, stage: 'Planned' }], versions: [] });
  assert.throws(() => call({ action: 'runs', id }, 'other'), /Unknown/);
});

test('composition pins child versions and rejects cycles', (t) => {
  const { store, id, confirm, preview, taskId, rename } = fixture(t);
  const parent = instantiate(store, 'home', { key: 'p', title: 'Maintenance' }, 'parent');
  const d = confirm({ action: 'save', taskId: parent, includes: [id] }).definition;
  assert.throws(() => preview({ action: 'save', id, taskId, includes: [d.id] }), /cycle/);
  rename(taskId, 'New title');
  confirm({ action: 'save', id, taskId });
  const p = preview({ action: 'start', id: d.id, inputs: { machine: 'Mini' } });
  assert.equal(p.definition.plan.children![0].title, 'Clean Mini');
  assert.equal(p.definition.includes[0].version, 1);
});

test('private drafts compare and swap, preserve active work and publish exactly once', t => {
  const {store,call,confirm,preview,start,id,taskId,save} = fixture(t);
  const run = confirm(start).run;
  const source = snapshot(store,'home',taskId);
  const plan = {...source,title:'Review {{machine}}'};
  const args = {id, version:1, plan, rationale:'Feedback', evidence:['Operator request']};
  const history = () => call({action:'runs',id}) as {proposals:{digest:string}[];versions:Definition[]};
  call({action:'propose', ...args});
  const expected = history().proposals[0].digest;
  assert.throws(() => call({action:'propose',...args}), /draft changed/);
  assert.throws(() => call({action:'propose',...args},'child'), /Copy inherited/);
  assert.throws(() => call({action:'propose',...args},'home','other'), /Unknown/);
  assert.throws(() => call({...save,id} as Change), /draft changed/);
  const revision = {action:'revise',...args,expected} as const;
  const stale = preview(revision);
  assert.deepEqual(stale.previous?.plan,source);
  assert.equal(stale.definition.version,2);
  assert.equal(history().versions.length,1);
  call({action:'propose',...args,expected});
  const next = history().proposals[0].digest;
  assert.notEqual(next,expected);
  assert.throws(() => call({action:'dismiss',id,version:1,expected}), /draft changed/);
  assert.throws(() => confirm(revision,'home',stale.digest), /draft changed/);
  const current = {...revision,expected:next};
  const {digest} = preview(current);
  assert.throws(() => confirm({...current,rationale:'Other'},'home',digest), /changed/);
  const saved = confirm(current,'home',digest).definition;
  assert.equal(saved.improvement?.rationale,'Feedback');
  assert.deepEqual(confirm(current,'home',digest).definition,saved);
  assert.equal(history().versions.length,2);
  assert.deepEqual(history().proposals,[]);
  assert.throws(() => call({action:'propose',...args}), /changed/);
  assert.deepEqual(snapshot(store,'home',taskId),source);
  assert.equal(store.get(run.taskId)?.title,'Clean Laptop');
  assert.equal(confirm(start).run.plan.title,'Clean Laptop');
  assert.equal(confirm({...start,inputs:{machine:'Desktop'}} as Change).run.plan.title,'Review Desktop');
});

test('reject invalid revisions before they become drafts', t => {
  const {store,id,call,taskId} = fixture(t);
  const source = snapshot(store,'home',taskId);
  const change = {action:'propose',id,version:1,rationale:'Improve clarity',plan:source} as const;
  assert.throws(() => call(change),/No workflow changes/);
  for (const patch of [
    {title:'{{undeclared}}'}, {title:''}, {key:'different'}, {authorization:true},
    {step:{approvalRequired:true, command:'execute'}}, {rows:[{title:'row',completed:true}]},
    {children:[{key:'a',title:'A',dependsOn:['b']},{key:'b',title:'B',dependsOn:['a']}]},
    {children:[{key:'a',title:'A',dependsOn:['outside']}]},
    {children:[{key:'a',title:'A'},{key:'a',title:'Duplicate'}]},
  ]) assert.throws(() => call({...change,plan:{...source,...patch}}));
  assert.throws(() => call({...change,rationale:' '}), /Invalid workflow proposal/);
  assert.equal(store.workflowRecords('me','draft',id).length,0);
  assert.equal(store.planningStructure('home').length,2);
});

test('pinned workflow contents cannot be rewritten through an outer definition', t => {
  const {store,confirm,id,preview} = fixture(t);
  const taskId = instantiate(store,'home',{key:'base',title:'Outer'},'outer');
  const outer = confirm({action:'save', taskId, includes:[id]}).definition;
  const plan = {...outer.plan,title:'Updated'};
  const change:Change = {action:'revise',id:outer.id,version:1,plan,rationale:'Clarify'};
  assert.deepEqual(preview(change).definition.includes,outer.includes);
  assert.throws(() => preview({...change,plan:{...plan,children:[]}}),/pinned/);
});

test('machine history isolates targets and spaces, fences stale previews and preserves pinned tasks', t => {
  const {store,call,confirm,preview,start,id} = fixture(t);
  const target = (machine:string):Change => ({action:'start',id,inputs:{machine},resumeAware:true});
  const first = confirm(start).run;
  const before = preview(target('laptop'));
  assert.equal(before.resume?.runId,first.id);
  assert.throws(() => preview({action:'start',id,inputs:{machine:'Laptop'}}),/updated client/);
  assert.notEqual(confirm(start,'child').run.id,first.id);
  assert.notEqual(confirm(target('Laptop 2')).run.id,first.id);
  const history = (machine:string) => call({action:'history',id,machine,open:true}) as {runs:{runId:string}[]};
  assert.deepEqual(history('Lap').runs,[]);
  assert.deepEqual(history('LAPTOP').runs.map(r=>r.runId),[first.id]);
  assert.throws(()=>call({action:'history',machine:'Laptop',pr:'1'}));
  assert.throws(()=>call({action:'history',machine:'../bad'}));
  assert.deepEqual(confirm(target('laptop')).run,first);
  const stale = preview(start);
  store.report({spaceId:'home',itemId:first.taskId,agent:'Test',revision:0,stage:'Abandoned',note:'Stopped safely'});
  assert.throws(()=>confirm(start,'home',stale.digest),/changed/);
  assert.equal(history('Laptop').runs.length,0);
  const detail=call({action:'run',id:first.id}) as {report:{note:string}};
  assert.equal(detail.report.note,'Stopped safely');
  const next=confirm(start).run;
  assert.notEqual(next.taskId,first.taskId);
  assert.deepEqual(history('Laptop').runs.map(r=>r.runId),[next.id]);
});

test('upgrading existing machine runs backfills exact names and refuses ambiguous open trees', async t => {
  const {mkdtempSync, rmSync} = await import('node:fs');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const {DatabaseSync} = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'machine-runs-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'planning.sqlite');
  const store = PlanningStore.create(file);
  store.apply({action:'create-space',spaceId:'home',title:'Home',operation:'home'});
  const taskId = instantiate(store,'home',{key:'root',title:'Maintenance'},'seed');
  const commit = (r:Change) => {
    const {digest} = repeat(store,'me','home',r) as Preview;
    return repeat(store,'me','home',{...r,confirm:digest}) as {definition:Definition;run:Run};
  };
  const {id} = commit({action:'save',taskId,fields:['machine']}).definition;
  const start = {action:'start',id,inputs:{machine:'Mini'},resumeAware:true} as const;
  const first = commit(start).run;
  const second = commit({...start,inputs:{machine:'Other'}}).run;
  store.close();
  const db = new DatabaseSync(file);
  db.exec('DROP INDEX run_machine; ALTER TABLE run_summary DROP COLUMN machine');
  db.prepare("UPDATE repeatable_records SET body=json_set(body,'$.inputs.machine','MINI') WHERE kind='run' AND id=?").run(second.id);
  db.close();
  const upgraded = PlanningStore.open(file);
  t.after(() => upgraded.close());
  const call = (r:RepeatRequest) => repeat(upgraded,'me','home',r);
  const history = call({action:'history',id,machine:'Mini'}) as {runs:Run[]};
  assert.equal(history.runs.length,2);
  assert.throws(()=>call(start),/conflicting/);
  upgraded.report({spaceId:'home',itemId:second.taskId,agent:'Test',stage:'Abandoned',revision:0,note:'Duplicate'});
  assert.equal((call(start) as Preview).resume?.runId,first.id);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { importTree } from './import-tree.js';

const root = { slug:'root', goal:'Ship', title:'Release' };
const child = { slug:'code', parent:{slug:'root'}, goal:'Implement', order:1, branch:'feature/code',
  status:{value:'waiting' as const}, pr:'https://github.com/org/repo/pull/12' };
const records = [{slug:'docs',parent:{slug:'root'},goal:'Document',order:2},root,child];

function fixture() {
  const store = PlanningStore.memory();
  store.apply({action:'create-space',operation:'init',spaceId:'s',title:'Test'});
  return store;
}

test('tree preview rolls back, imports in order and repeats without new history', t => {
  const store = fixture();
  t.after(() => store.close());
  const run = (digest?:string) => importTree(store,'s','org/repo',records,digest);
  const before = store.view('s');
  const preview = run();
  assert.deepEqual(store.view('s'),before);
  assert.equal(run(preview.digest).dryRun,false);
  const view = store.view('s')!;
  assert.deepEqual(view.entries.find(e => e.item.title === 'Release')!.rows?.map(r=>r.title),['code','docs']);
  const entry = view.entries.find(e => e.item.title === 'code')!;
  assert.equal(entry.item.description?.pullRequest,child.pr);
  assert.equal(entry.updates?.[0]?.stage,'Waiting');
  assert.throws(()=>run(preview.digest),/Stale/);
  assert.deepEqual(run().changes,[]);
  assert.deepEqual(store.view('s'),view);
});

test('refuse ambiguous or changed imports and roll back late failures', t => {
  const store = fixture();
  t.after(() => store.close());
  const before = store.view('s');
  const run = (data:Parameters<typeof importTree>[3],digest?:string) => importTree(store,'s','org/repo',data,digest);
  const preview = run(records);
  assert.throws(()=>run([root,child,child]),/duplicate/);
  assert.throws(()=>run([root,{...child,parent:{slug:'missing'}}]),/Missing/);
  assert.throws(()=>run([root,{...child,goal:'Changed'}],preview.digest),/Stale/);
  assert.throws(()=>run([root,{...child,title:' '}]),/title/i);
  assert.deepEqual(store.view('s'),before);
  store.apply({action:'rename-space',operation:'rename',spaceId:'s',title:'Other',revision:1});
  assert.throws(()=>run(records,preview.digest),/Stale/);
});

test('preserve Xcode constraints, explicit prerequisites, acceptance criteria and subsequent edits', t => {
  const store = fixture();
  t.after(() => store.close());
  const data = [root, { ...child, requires:['xcode>=27.3'], goal:'Ship. Done: passes tests.' },
    {slug:'docs',parent:{slug:'root'},goal:'Document',order:2, dependencies:[{slug:'code'}]}];
  const run = (digest?: string) => importTree(store,'s','org/repo',data,digest);
  const preview = run();
  assert.equal(store.view('s')!.entries.length,0);
  const [,code,docs] = run(preview.digest).tasks;
  assert.deepEqual(store.get(code.id)?.requirements,['tool.xcode>=27.3']);
  assert.equal(store.get(code.id)?.description?.goal,'Ship.');
  assert.equal(store.get(code.id)?.description?.acceptanceCriteria,'Done: passes tests.');
  assert.equal(store.getDependency(docs.id,code.id)?.revision,1);
  const item = store.get(code.id)!;
  store.apply({action:'set-description',operation:'edit',id:item.id,revision:item.revision,
    description:{...item.description!, goal:'Newer goal'}});
  assert.deepEqual(run().changes,[]);
  assert.equal(store.get(code.id)?.description?.goal,'Newer goal');
  store.apply({action:'remove-dependency',operation:'undo',taskId:docs.id,dependsOn:code.id,revision:1});
  assert.throws(()=>run(),/removed dependency/);
});

test('refuse unresolved edges and unsupported requirements without partial import', t => {
  const store = fixture();
  t.after(() => store.close());
  for (const extra of [{dependencies:[{slug:'absent'}]}, {dependencies:[{slug:'root',repo:'other/repo'}]},
    {requires:['unknown>=1']}, {requires:['xcode>=a']}]) {
    assert.throws(()=>importTree(store,'s','org/repo',[root,{...child,...extra}]),/dependency|requirement/i);
    assert.deepEqual(store.view('s')?.entries,[]);
  }
});

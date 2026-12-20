import assert from 'node:assert/strict';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { statSync, chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test, {type TestContext} from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';
import { runLocal } from '../client/workspace.js';
import { stageHistory } from './stage-history.js';
import { importHistory } from './history.js';
const {dispatch} = await import(new URL('../everywhere/client.mjs', import.meta.url).href);

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(),'history-'));
  const store = PlanningStore.memory();
  t.after(() => {store.close(); rmSync(dir,{recursive:true,force:true});});
  store.apply({action:'create-space',operation:'new',title:'Space',spaceId:'s'});
  store.createAndPlace({action:'create',operation:'other',id:'other',kind:'task',title:'Keep'},'s','place');
  const selection = {space:'s', stores:[dir], roots:[{repo:'a/app',slug:'root'},{repo:'b/lib',slug:'root'}],
    aliases:{'old/lib':'b/lib'}};
  const put = (repo:string, place:string, name:string, extra:object) => {
    const folder = join(dir,place,encodeURIComponent('github.com/' + repo));
    mkdirSync(folder,{recursive:true});
    writeFileSync(join(folder,name+'.json'),JSON.stringify({version:1,slug:'root',goal:'Ship',
      decisions:[{text:'Choose the library'}],children:[],notes:['private'],plan:{steps:[],exampleRow:false},
      stepReports:[],constraints:[],questions:[],report:[],next:'',...extra}));
  };
  put('a/app','backlog','root',{children:[{slug:'child',suffix:'(retired 2026-10-10)',mark:{kind:'retired',date:'2026-10-10'}}]});
  put('a/app','archive','2026-10-10-child',{slug:'',status:{value:'done'},pr:'https://github.com/a/app/pull/42'});
  put('a/app','archive','2026-09-01-child',{slug:'child'});
  put('old/lib','backlog','root',{dependencies:[{slug:'child',repo:'github.com/a/app'}]});
  put('b/lib','archive','2026-10-20-unknown',{parent:{slug:'root'},slug:'unknown'});
  put('b/lib','archive','2026-10-21-stopped',{parent:{slug:'root'},slug:'stopped',notes:['2026-10-21 abandoned: deprecated']});
  return {dir,store,selection,put};
}

async function signed(t: TestContext) {
  const {dir,store,selection}=setup(t);
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const key=createHash('sha256').update(publicKey.export({type:'spki',format:'der'})).digest('hex');
  writeFileSync(join(dir,'planning-key.pem'),privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});
  const grants=join(dir,'grants.json');
  writeFileSync(grants,JSON.stringify({[key]:{access:'all-spaces',expiresAt:Date.now()+60000,publicKey:publicKey.export({type:'spki',format:'pem'})}}));
  const {server,url}=await startFixtureServer(store,'.',0,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,grants);
  t.after(()=>{server.close();});
  const call=(...args:string[])=>dispatch(url,'other',['--space','s',...args],dir,'all-spaces-planning',{});
  const preview=()=>call('import-v1','--dry-run');
  const commit=(digest:string)=>call('import-v1','--commit',digest);
  return {dir,store,selection,call,preview,commit,grants,url};
}

test('a signed planner stages named roots without writing the board or overwriting another preview',async t => {
  const {dir,store,selection,call,preview,commit,grants,url}=await signed(t);
  const {roots,stores,aliases}=selection;
  const stage=(input:object)=>call('stage-v1',JSON.stringify(input));
  const config=grants+'.sources.json';
  const file=grants+'.history-s.json';
  await assert.rejects(dispatch(url,'s',['stage-v1','{}'],dir,'all-spaces-planning',{}),/--space/);
  await assert.rejects(dispatch(url,'s',['--space','s','stage-v1','{}'],dir,'selected-planning',{}),/all-spaces/);
  await assert.rejects(stage({roots,stores}),/Expected stage-v1/);
  await assert.rejects(stage({roots,archives:{'a/app:child':'../foo.json'}}),/Expected stage-v1/);
  await assert.rejects(stage({roots}),/Register each/);
  store.apply({action:'rename-space',operation:'repos',spaceId:'s',revision:1,title:'Space',repositories:['a/app','b/lib']});
  await assert.rejects(stage({roots}),/No accessible/);
  writeFileSync(config,JSON.stringify({stores,aliases}),{mode:0o600});
  chmodSync(config,0o644);
  await assert.rejects(stage({roots}),/No accessible/);
  chmodSync(config,0o600);
  const before=store.view('s');
  const first=await stage({roots});
  assert.equal(first.staged,true);
  assert.equal(first.result.tasks.length,5);
  assert.doesNotMatch(JSON.stringify(first),/private/);
  assert.equal(statSync(file).mode & 0o777,0o600);
  assert.equal((await stage({roots})).unchanged,true);
  const missing=await stage({roots:[{repo:'a/app',slug:'absent'}]});
  assert.equal(missing.staged,false);
  assert.match(missing.result.gaps[0],/Missing record/);
  const smaller={roots:roots.slice(0,1)};
  await assert.rejects(stage(smaller),/Stale selection/);
  assert.deepEqual((await preview()).result,first.result);
  const second=await stage({...smaller,replace:first.result.selection});
  assert.equal(second.result.tasks.length,2);
  await assert.rejects(commit(first.result.digest),/409/);
  await assert.rejects(stage({roots,replace:first.result.selection}),/Stale selection/);
  assert.deepEqual(store.view('s'),before);
  await commit(second.result.digest);
  assert.deepEqual((await preview()).result.changes,[]);
});

test('signed multi-repo history preview, import, evidence and repeat from an independent client',async t => {
  const {store,selection,call,preview,commit,grants}=await signed(t);
  await assert.rejects(preview(),/No private history/);
  await assert.rejects(call('import-v1','--commit','../foo'),/Expected/);
  const source=stageHistory(selection);
  assert.deepEqual(source.gaps,[]);
  assert.equal(source.tasks.length,5);
  assert.doesNotMatch(JSON.stringify(source),/private/);
  const file=grants+'.history-s.json';
  writeFileSync(file,JSON.stringify(source),{mode:0o600});
  const {result}=await preview();
  assert.equal(store.view('s')!.entries.length,1);
  const [root, child, lib, unknown, stopped]=result.tasks;
  assert.equal(store.importedHistory('s',child.id),null);
  assert.notEqual(lib.id,root.id);
  assert.equal(child.stage,'Verified');
  assert.equal(unknown.stage,'Archived');
  assert.equal(stopped.stage,'Abandoned');
  assert.match(stopped.provenance,/abandoned/);
  store.apply({action:'rename-space',operation:'rename',spaceId:'s',revision:1,title:'New'});
  await assert.rejects(commit(result.digest),/409/);
  const fresh=await preview();
  await commit(fresh.result.digest);
  assert.equal(store.get(child.id)?.parentId,root.id);
  assert.equal(store.get(child.id)?.description?.pullRequest,'https://github.com/a/app/pull/42');
  assert.equal(store.getDependency(lib.id,child.id)?.revision,1);
  assert.deepEqual((await preview()).result.changes,[]);
  unlinkSync(file);
  assert.equal((await call('v1-history',child.id)).record.history.decisions[0].text,'Choose the library');
  assert.equal(store.get('other')?.title,'Keep');
});

test('missing or competing records and changed source cannot be committed', t => {
  const {store,selection,put}=setup(t);
  const source=stageHistory(selection);
  const {digest}=importHistory(store,'s',source).result;
  source.tasks[0].title='Changed';
  assert.throws(()=>importHistory(store,'s',source,digest),/Stale/);
  put('b/lib','active','root',{goal:'Different replica'});
  selection.roots.push({repo:'a/app',slug:'absent'});
  const gaps=stageHistory(selection);
  assert.equal(gaps.gaps.length,2);
  assert.throws(()=>importHistory(store,'s',gaps,importHistory(store,'s',gaps).result.digest),/Resolve/);
  assert.equal(store.view('s')!.entries.length,1);
});

test('a late cycle rolls back tasks, historical evidence and repository changes', t => {
  const {store,selection}=setup(t);
  const source=stageHistory(selection);
  const before=store.view('s');
  source.tasks[1].dependencies.push('b/lib:root');
  assert.throws(()=>importHistory(store,'s',source),/cycle/i);
  assert.deepEqual(store.view('s'),before);
});

test('explicit archive choice, external reference, identical snapshots and empty root preview', t => {
  const {store,selection,dir,put}=setup(t);
  put('a/app','backlog','root',{children:[{slug:'child',suffix:''},{slug:'external',main:'/old/ext',suffix:''}]});
  assert.match(stageHistory(selection).gaps.join(' '),/2026-09-01-child.json, 2026-10-10-child.json/);
  const selected={...selection,stores:[dir,dir],archives:{'a/app:child':'2026-10-10-child.json'},
    checkouts:{'/old/ext':'c/ext'},external:['c/ext:external']};
  const source=stageHistory(selected);
  assert.deepEqual(source.gaps,[]);
  assert.deepEqual(source.tasks[0].history.external,['c/ext:external']);
  assert.equal(source.tasks[1].stage,'Verified');
  const missing=stageHistory({...selection,roots:[{repo:'a/app',slug:'none'}]});
  assert.deepEqual(importHistory(store,'s',missing).result.gaps,['Missing record: a/app:none']);
});

test('legacy markers block duplicate creation, and subsequent edits survive retries', t => {
  const {store,selection}=setup(t);
  const source=stageHistory(selection);
  const run=(digest?:string)=>importHistory(store,'s',source,digest).result;
  const first=run();
  store.apply({action:'set-description',operation:'existing',id:'other',revision:1,description:source.tasks[0].description});
  assert.match(run().gaps[0],/Existing v1 marker/);
  assert.throws(()=>run(first.digest),/Stale/);
  store.apply({action:'set-description',operation:'clear',id:'other',revision:2,description:{...source.tasks[0].description,context:''}});
  const {tasks}=run(run().digest);
  const id=tasks[0].id;
  store.apply({action:'set-description',operation:'edited',id,revision:store.get(id)!.revision,
    description:{...source.tasks[0].description,goal:'New work'}});
  assert.deepEqual(run().changes,[]);
  assert.equal(store.get(id)?.description?.goal,'New work');
});


test('trusted host CLI uses the same staged selection and evidence with an explicit space', t => {
  const {dir,selection}=setup(t);
  const db=join(dir,'host.sqlite');
  const host=PlanningStore.create(db);
  host.apply({action:'create-space',operation:'new',title:'Space',spaceId:'s',repositories:['a/app','b/lib']});
  host.close();
  writeFileSync(join(dir,'planning-grants.json.sources.json'),JSON.stringify({stores:selection.stores,aliases:selection.aliases}),{mode:0o600});
  const staged=runLocal([db,'s','--space','s','stage-v1','-'],{},()=>JSON.stringify({roots:selection.roots}));
  assert.ok('data' in staged && (staged.data as {staged:boolean}).staged);
  const call=(...args:string[]) => {
    const result=runLocal([db,'other','--space','s',...args]);
    assert.ok('data' in result);
    return result.data as { result:{digest:string; tasks:{id:string}[]; changes:string[]}; record:{key:string} };
  };
  assert.throws(()=>runLocal([db,'s','import-v1','--dry-run']),/--space/);
  assert.throws(()=>call('import-v1'),/digest/i);
  const preview=call('import-v1','--dry-run').result;
  call('import-v1','--commit',preview.digest);
  assert.deepEqual(call('import-v1','--dry-run').result.changes,[]);
  assert.equal(call('v1-history',preview.tasks[0].id).record.key,'a/app:root');
});

test('renamed archives follow the stored child ID in both directions and keep their original filename', t => {
  const {store,selection,put}=setup(t);
  const retired=(slug:string,date:string)=>({slug,suffix:'(retired '+date+')',mark:{kind:'retired',date}});
  put('a/app','backlog','root',{children:[
    retired('manifest','2026-10-11'),retired('package','2026-10-12'),{slug:'work',suffix:''},
  ]});
  const parent={slug:'root'};
  put('a/app','archive','2026-10-11-manifest',{slug:'manifest',parent});
  put('a/app','archive','2026-10-12-manifest',{slug:'package',parent});
  put('a/app','archive','2026-10-13-headers',{slug:'work',parent,dependencies:[{slug:'package'}]});
  const source=stageHistory({...selection,roots:selection.roots.slice(0,1)});
  assert.deepEqual(source.gaps,[]);
  assert.deepEqual(source.tasks.map(t=>t.key),['a/app:root','a/app:manifest','a/app:package','a/app:work']);
  assert.equal(source.tasks[2].history.name,'2026-10-12-manifest.json');
  assert.equal(source.tasks[3].history.originalSlug,'work');
  assert.deepEqual(importHistory(store,'s',source).result.gaps,[]);
});

test('same-day competing aliases need an explicit choice and unrelated parents cannot supply a child', t => {
  const {selection,put}=setup(t);
  put('a/app','backlog','root',{children:[{slug:'target',suffix:'(retired 2026-10-10)',mark:{kind:'retired',date:'2026-10-10'}}]});
  const input={...selection,roots:selection.roots.slice(0,1)};
  const record={slug:'target',parent:{slug:'root'}};
  put('a/app','archive','2026-10-10-a',{...record,parent:{slug:'other'}});
  assert.match(stageHistory(input).gaps.join(' '),/Missing record/);
  put('a/app','archive','2026-10-10-a',record);
  put('a/app','archive','2026-10-10-b',record);
  assert.match(stageHistory(input).gaps.join(' '),/Ambiguous.*10-a.json.*10-b.json/);
  const source=stageHistory({...input,archives:{'a/app:target':'2026-10-10-b.json'}});
  assert.deepEqual(source.gaps,[]);
  assert.equal(source.tasks.length,2);
  assert.equal(source.tasks[1].history.name,'2026-10-10-b.json');
});

test('numbered same-day archives retain distinct evidence when the original still exists', t => {
  const {selection,put}=setup(t);
  const parent={slug:'root'};
  put('a/app','archive','2026-10-10-child',{slug:'child',parent,goal:'First'});
  put('a/app','archive','2026-10-10-child-2',{slug:'child',parent,goal:'Second'});
  const source=stageHistory({...selection,roots:selection.roots.slice(0,1)});
  assert.deepEqual(source.gaps,[]);
  assert.deepEqual(source.tasks.slice(1).map(t=>[t.key,t.description.goal]),[
    ['a/app:child','First'],['a/app:child-2','Second'],
  ]);
});

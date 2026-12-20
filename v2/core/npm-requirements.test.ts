import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PlanningStore } from './planning.js';
import { displayStage, readyForVerification } from './parent-progress.js';
import { NpmObserver } from '../follow/npm-observer.js';

const link = { action: 'link-npm', name: '@team/p', version: '1.0.0', operation: 'link', spaceId: 's',
  taskId: 'release', revision: 0, kind: 'delivery' } as const;
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'npm-ledger-'));
  const file = join(dir, 'planning.sqlite');
  const store = PlanningStore.create(file);
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); store.close(); rmSync(dir, { recursive: true }); });
  for (const spaceId of ['s','other']) store.apply({action:'create-space', spaceId, title:spaceId, operation:spaceId});
  for (const id of ['release', 'one', 'two']) {
    store.createAndPlace({ action:'create', id, title:id, kind:'task', operation:id }, 's', 'place-'+id);
    if (id !== 'release') store.apply({action:'add-dependency', taskId:id, dependsOn:'release', revision:0, operation:'edge-'+id});
  }
  const entry = () => store.canvasSnapshot('s', () => [])!.entries.find(e=>e.item.id==='release')!;
  const handoff = () => store.applyPrRequirement({action:'set-pr-handoff', taskId:'release', spaceId:'s',
    localWorkComplete:true, revision:0, operation:'finish'});
  return {store,db,entry,handoff};
}

test('public npm edits are scope checked, replayable, reversible and shared', t => {
  const {store,entry} = setup(t);
  store.preview(()=>store.applyNpmRequirement(link));
  assert.deepEqual(store.readNpmRequirements('s','release'), []);
  assert.throws(()=>store.applyNpmRequirement({...link,spaceId:'other'}), /placed/);
  const result = store.applyNpmRequirement(link);
  assert.deepEqual(store.applyNpmRequirement(link), result);
  assert.throws(()=>store.applyNpmRequirement({...link,kind:'tracking'}), /reused/);
  assert.throws(()=>store.applyNpmRequirement({...link,operation:'again'}), /Stale/);
  store.apply({action:'add-placement', itemId:'release', spaceId:'other', operation:'share',revision:0});
  assert.equal(store.readNpmRequirements('other','release')[0].status,'unknown');
  const {kind, ...base} = link;
  store.applyNpmRequirement({...base,action:'unlink-npm',revision:1,operation:'remove'});
  assert.equal(entry().npmLinks,undefined);
  store.applyNpmRequirement({...link,kind:'tracking',revision:2,operation:'track'});
  assert.equal(entry().delivery,undefined);
  assert.equal(entry().npmLinks![0].revision,3);
});

test('only exact fresh publications and handoff make a task ready, verification releases two consumers once', async t => {
  const {store,db,entry,handoff} = setup(t);
  const versions: Record<string,{version:string}> = {};
  const observer = new NpmObserver(db,{fetch:async()=>Response.json({name:link.name,versions})});
  store.applyNpmRequirement(link);
  store.applyNpmRequirement({...link,version:'2.0.0',operation:'two-links'});
  const report = {spaceId:'s',itemId:'release',agent:'Test',note:'checked'} as const;
  store.report({...report,stage:'Working',revision:0});
  const verify = () => store.report({...report,stage:'Verified',revision:1});
  assert.throws(verify,/local work/);
  handoff();
  versions['1.0.0']={version:'1.0.0'};
  versions['2.0.0-rc.1']={version:'2.0.0-rc.1'};
  await observer.refresh(link.name);
  assert.equal(displayStage(entry()),'Waiting');
  assert.equal(readyForVerification(entry()),false);
  assert.throws(verify,/2.0.0/);
  versions['2.0.0']={version:'2.0.0'};
  db.exec('UPDATE npm_cache SET attempted=0,due=0');
  await observer.refresh(link.name);
  assert.ok(readyForVerification(entry()));
  assert.deepEqual(store.attention(),[]);
  verify();
  assert.deepEqual(store.attention().map(a=>a.task).sort(),['one','two']);
  store.report({...report,stage:'Verified',revision:2});
  assert.equal(store.attention().length,2);
});

test('PR and npm gates compose, and loss of integrity is a blocker', async t => {
  const {store,db,entry,handoff} = setup(t);
  store.applyNpmRequirement(link);
  handoff();
  const observer = new NpmObserver(db,{fetch:async()=>Response.json({name:link.name,versions:{[link.version]:{version:link.version,dist:{integrity:'first'}}}})});
  await observer.refresh(link.name);
  assert.ok(readyForVerification(entry()));
  store.applyPrRequirement({action:'link-pr',spaceId:'s',taskId:'release',revision:0,operation:'pr',kind:'delivery',
    pr:{forge:'github.com',repo:'team/repo',repoId:'1',number:1},base:'main'});
  assert.equal(readyForVerification(entry()),false);
  db.exec("UPDATE npm_versions SET integrity='different'");
  assert.equal(displayStage(entry()),'Blocked');
});

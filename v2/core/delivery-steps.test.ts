import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { NpmObserver } from '../follow/npm-observer.js';
import { PlanningStore } from './planning.js';
import type { OrderCommand } from './delivery-order.js';

const source = { type: 'npm', taskId: 'fix', name: '@team/cli', version: '1.2.3' } as const;
const pr = { forge: 'github.com', repo: 'team/cli', repoId: '1', number: 124 } as const;
const merge = { type: 'pr', taskId: 'fix', repoId: pr.repoId, number: pr.number } as const;
const order: OrderCommand = { action: 'set-delivery-order', operation: 'order', spaceId: 's',
  source, prerequisites: [merge], fulfilment: 'agent-with-approval', revision: 0 };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'order-'));
  const path = join(dir, 'planning.sqlite');
  let store = PlanningStore.create(path);
  const db = new DatabaseSync(path);
  t.after(() => { store.close(); db.close(); rmSync(dir, {recursive:true}); });
  const spaceId = 's';
  store.apply({action:'create-space', spaceId, title:'Example', operation:'space'});
  for (const id of ['fix','adopt','test']) store.createAndPlace(
    {action:'create', kind:'task', id, title:id, operation:id}, spaceId, 'place-'+id);
  store.apply({action:'add-dependency', taskId:'adopt', dependsOn:'fix', revision:0, operation:'after'});
  const scope = {spaceId, taskId:'fix', revision:0};
  store.applyPrRequirement({...scope, action:'link-pr', operation:'pr', kind:'delivery', pr, base:'main'});
  store.applyNpmRequirement({...scope, action:'link-npm', name:source.name, version:source.version, kind:'delivery', operation:'package'});
  store.applyPrRequirement({...scope, action:'set-pr-handoff', localWorkComplete:true, operation:'handoff'});
  let merged = false;
  const observe = () => [{ ...pr, standalone:true, active:true, tasks:[], gapAt:null,
    observation:{at:Date.now(), state:merged ? 'merged' as const : 'open' as const, merged, title:'Fix',
      draft:false, head:'a'.repeat(40), checks:'SUCCESS', comments:'none', reviews:'none', base:'main'} }];
  const snapshot = () => store.handoffSnapshot(spaceId,'fix',observe);
  return {
    db, observe,
    get store() { return store; }, snapshot, step: () => snapshot().deliverySteps![0],
    restart() { store.close(); store = PlanningStore.open(path); },
    merge() { merged = true; },
    tick: () => store.settleCompletion(spaceId,observe),
    loseEvidence: () => store.settleCompletion(spaceId, () => []),
    async registry(published: boolean) {
      const versions = published ? {[source.version]:{version:source.version}} : {};
      const observer = new NpmObserver(db,{ fetch: async () => Response.json({name:source.name, versions}) });
      db.exec('UPDATE npm_cache SET attempted=0,due=0');
      await observer.refresh(source.name);
    },
  };
}

test('merge unlocks one approval, publication verifies and unlocks adoption only once', async t => {
  const f = fixture(t);
  f.store.applyDeliveryOrder(order);
  await f.registry(false);
  assert.equal(f.step().state, 'waiting');
  assert.match(f.step().nextAction, /team\/cli#124/);
  assert.equal(f.tick(), 0);
  assert.deepEqual(f.store.attention(), []);
  f.merge();
  assert.equal(f.tick(), 0);
  assert.equal(f.step().state, 'ready');
  const [alert] = f.store.attention();
  assert.match(alert.text, /Request approval.*@team\/cli@1.2.3/);
  f.restart();
  f.tick();
  assert.deepEqual(f.store.attention(), [alert]);
  f.store.acknowledgeAttention('fix',[alert.id],'s');
  f.tick();
  assert.deepEqual(f.store.attention(), []);
  await f.registry(true);
  assert.equal(f.tick(), 1);
  assert.equal(f.step().state, 'satisfied');
  assert.equal(f.snapshot().stage, 'Verified');
  assert.equal(f.tick(), 0);
  assert.deepEqual(f.store.attention().map(a => a.task), ['adopt']);
});

test('an already published package never prompts a repeat, even with an unmet task prerequisite', async t => {
  const f = fixture(t);
  f.store.applyDeliveryOrder({...order, prerequisites:[merge, {type:'task',taskId:'test'}]});
  await f.registry(true);
  f.merge();
  assert.equal(f.tick(),0);
  assert.match(f.step().nextAction,/Waiting for test/);
  assert.equal(f.snapshot().completion?.stage,'Waiting');
  assert.deepEqual(f.store.attention(),[]);
  f.store.report({stage:'Verified',revision:0,spaceId:'s',itemId:'test',agent:'Tester',note:'Passed'});
  assert.equal(f.tick(),1);
  assert.deepEqual(f.store.attention().map(a => a.task),['adopt']);
});

test('automation and unset owners stay quiet, switching to operator creates actionable work', async t => {
  const f = fixture(t);
  f.merge();
  await f.registry(false);
  for (const [revision, fulfilment] of ([undefined,'automatic','operator','automatic'] as const).entries()) {
    f.store.applyDeliveryOrder({...order, fulfilment, revision, operation:'rule-'+revision});
    f.tick();
    assert.equal(f.store.attention().length,fulfilment === 'operator' ? 1 : 0);
  }
});

test('removed prerequisites hold completion without disclosing unavailable IDs', async t => {
  const f = fixture(t);
  f.store.applyDeliveryOrder({...order, prerequisites:[{type:'task',taskId:'test'}]});
  f.merge();
  await f.registry(true);
  f.store.apply({action:'remove-placement',itemId:'test',spaceId:'s',revision:1,operation:'unplace'});
  assert.equal(f.step().missingPrerequisites,1);
  assert.doesNotMatch(JSON.stringify(f.step()), /"test"/);
  assert.equal(f.snapshot().completion?.stage,'Blocked');
  assert.equal(f.tick(),0);
});

test('a new unknown cross-task gate invalidates prior proof, including through a PR', async t => {
  const f = fixture(t);
  f.merge();
  await f.registry(true);
  f.store.applyDeliveryOrder(order);
  assert.equal(f.tick(), 1);
  assert.equal(f.snapshot().stage, 'Verified');
  const other = {type:'npm', taskId:'test', name:'other', version:'2.0.0'} as const;
  f.store.applyNpmRequirement({action:'link-npm', operation:'other', spaceId:'s', revision:0,
    taskId:other.taskId, name:other.name, version:other.version, kind:'delivery'});
  f.store.applyDeliveryOrder({...order, operation:'before-pr', source:merge, prerequisites:[other]});
  assert.equal(f.step().state, 'unknown');
  assert.equal(f.snapshot().completion?.stage, 'Waiting');
  f.tick();
  f.restart();
  assert.equal(f.snapshot().stage, 'Waiting');
  assert.deepEqual(f.store.attention().map(a => [a.task, a.kind]), [['adopt', 'blocked']]);
});

test('losing evidence retires a prompt and refreshing it respects an acknowledgement', async t => {
  const f = fixture(t);
  f.store.applyDeliveryOrder(order);
  f.merge();
  await f.registry(false);
  f.tick();
  assert.equal(f.store.attention().length, 1);
  f.loseEvidence();
  assert.deepEqual(f.store.attention(), []);
  f.tick();
  const [prompt] = f.store.attention();
  f.store.acknowledgeAttention('fix', [prompt.id], 's');
  f.loseEvidence();
  f.tick();
  assert.deepEqual(f.store.attention(), []);
});

test('aged CLI merge, exact publication and bump merge stay complete across restart', async t => {
  const f = fixture(t);
  const bump = {...pr, repo:'team/app', repoId:'2', number:55849};
  const scope = {spaceId:'s',taskId:'adopt',revision:0};
  f.store.applyPrRequirement({...scope,action:'link-pr',operation:'bump',kind:'delivery',pr:bump,base:'main'});
  f.store.applyPrRequirement({...scope,action:'set-pr-handoff',operation:'finish',localWorkComplete:true});
  f.store.applyDeliveryOrder(order);
  f.store.applyDeliveryOrder({...order,operation:'before-bump',prerequisites:[source],
    source:{type:'pr',taskId:'adopt',repoId:bump.repoId,number:bump.number}});
  f.merge();
  await f.registry(true);
  f.db.exec('UPDATE npm_cache SET checkedAt=1000, failures=1');
  f.restart();
  const observe = () => [pr,bump].map(ref => {
    const [record] = f.observe();
    return {...record,...ref,observation:{...record.observation,at:1000}};
  });
  for (const id of ['fix','adopt']) {
    const read = f.store.handoffSnapshot('s',id,observe);
    assert.equal(read.completion?.stage,'Verified');
    assert.equal(read.deliverySteps![0].state,'satisfied');
    assert.match(read.deliverySteps![0].nextAction,/^Complete/);
  }
  await f.registry(false);
  assert.equal(f.store.handoffSnapshot('s','adopt',observe).deliverySteps![0].state,'blocked');
});

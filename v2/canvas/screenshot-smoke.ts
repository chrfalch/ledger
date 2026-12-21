import assert from 'node:assert/strict';
import { PlanningStore } from '../core/planning.js';
import { capture } from './screenshot.js';

const store = PlanningStore.memory();
try {
  const spaceId = 'sample';
  store.apply({action:'create-space', spaceId, title:'Sample', operation:'space'});
  for (const id of ['fix','bump','unrelated']) {
    store.createAndPlace({action:'create', kind:'task', id, title:id, operation:id}, spaceId, 'place-'+id);
  }
  store.apply({action:'add-dependency', taskId:'bump', dependsOn:'fix', revision:0, operation:'depends'});
  const link = {spaceId, taskId:'fix', kind:'delivery', revision:0} as const;
  store.applyPrRequirement({...link, action:'link-pr', operation:'pr', base:'main',
    pr:{forge:'github.com', repoId:'1', repo:'sample/cli', number:124}});
  store.applyNpmRequirement({...link, action:'link-npm', operation:'npm', name:'@sample/cli', version:'0.27.1'});
  store.applyDeliveryOrder({spaceId, action:'set-delivery-order', operation:'order', revision:0,
    source:{type:'npm', taskId:'fix', name:'@sample/cli', version:'0.27.1'},
    prerequisites:[{type:'pr',taskId:'fix',repoId:'1',number:124}]});
  const view = store.canvasSnapshot(spaceId, () => [])!;
  await assert.rejects(capture(view,['missing'],{}), /Unknown task/);
  const single = await capture(view,['fix'],{phone:true});
  assert.equal(single.png.subarray(1,4).toString(), 'PNG');
  assert.equal(single.png.readUInt32BE(16), 2*single.clip.width);
  assert.deepEqual(single.nodes.map(n => n.id).sort(), ['fix','npm:@sample/cli@0.27.1','pr:1:124']);
  assert.equal(single.edges.length, 1);
  assert.ok(single.paths.some(p => p.from === 'pr:1:124' && p.to === 'npm:@sample/cli@0.27.1' && p.d.startsWith('M')));
  assert.ok(single.edges.includes('@sample/cli@0.27.1 waits for sample/cli#124'));
  const [fix, pr, npm] = ['fix','pr:1:124','npm:@sample/cli@0.27.1'].map(id => single.nodes.find(n => n.id === id)!);
  assert.ok(pr.y + pr.height < npm.y);
  assert.ok(pr.x > fix.x && pr.x + pr.width < fix.x + fix.width && npm.y + npm.height < fix.y + fix.height);
  const pair = await capture(view,['bump','fix'],{light:true,cardsOnly:true});
  assert.deepEqual(pair.nodes.map(n => n.id).sort(), ['bump','fix']);
  assert.deepEqual(pair.edges, ['bump waits for fix']);
  assert.deepEqual(store.canvasSnapshot(spaceId, () => [])!.entries.map(e => e.placement),view.entries.map(e=>e.placement));
  const collapsed = structuredClone(view);
  collapsed.entries.find(e => e.item.id === 'fix')!.placement.folded = true;
  const folded = await capture(collapsed, ['fix','bump'], {});
  assert.deepEqual(folded.nodes.map(n => n.id).sort(), ['bump','fix',npm.id,pr.id]);
  assert.deepEqual(folded.edges.sort(), [...single.edges, 'bump waits for fix'].sort());
  const compact = folded.nodes.find(n => n.id === 'fix')!;
  for (const node of folded.nodes.filter(n => n.id === npm.id || n.id === pr.id)) {
    assert.ok(node.height < (node.id === pr.id ? pr.height : npm.height));
    assert.ok(node.y >= compact.y + 76 && node.y + node.height < compact.y + compact.height);
  }
  // Only the bump merge waits for publication. A task-level dependency
  // would also order the cards and could mask a broken delivery layout.
  store.apply({action:'remove-dependency', taskId:'bump', dependsOn:'fix', revision:1, operation:'remove-depends'});
  store.applyPrRequirement({...link, taskId:'bump', action:'link-pr', operation:'adopt', base:'main',
    pr:{forge:'github.com', repoId:'2', repo:'sample/app', number:55849}});
  store.applyDeliveryOrder({spaceId, action:'set-delivery-order', operation:'adopt-order', revision:0,
    source:{type:'pr', taskId:'bump', repoId:'2', number:55849},
    prerequisites:[{type:'npm', taskId:'fix', name:'@sample/cli', version:'0.27.1'}]});
  const chain = store.canvasSnapshot(spaceId, () => [])!;
  for (const entry of chain.entries) entry.placement.folded = true;
  const shot = await capture(chain, ['fix','bump'], {phone:true});
  const task = shot.nodes.find(n => n.id === 'bump')!;
  const target = shot.nodes.find(n => n.id === 'pr:2:55849')!;
  assert.ok(target.y >= task.y + 76);
  assert.equal(shot.paths.length, 2);
  assert.ok(shot.edges.some(label => label.includes('#55849 waits for @sample/cli@0.27.1')));
  for (const [from, to] of [[pr.id, npm.id], [npm.id, task.id]]) {
    const route = shot.paths.find(p => p.from === from && p.to === to);
    assert.ok(route, `Missing arrow from ${from} to ${to}`);
    const box = shot.nodes.find(n => n.id === to)!;
    // A final vertical segment retains the preceding curve's x coordinate.
    const points = route.d.trim().split(/[A-Z ,]+/).slice(1).map(Number);
    const tipX = points.at(/V[^A-Z]+$/.test(route.d) ? -3 : -2)!;
    assert.ok(Math.abs(tipX - (box.x + box.width / 2)) < 2, `Arrow must be centred on ${to}`);
    // The top handle can sit two pixels outside the task border.
    assert.ok(Math.abs(points.at(-1)! - box.y) <= 2.01, `Arrow must land on top of ${to}`);
  }
  store.apply({action:'reparent', operation:'nest', id:'fix', parentId:'unrelated', rowId:'child', revision:store.get('fix')!.revision});
  const parent = await capture(store.canvasSnapshot(spaceId, () => [])!,['unrelated'],{cardsOnly:true});
  assert.deepEqual(parent.nodes.map(n => n.id).sort(), ['fix','unrelated']);
  store.apply({action:'update-placement', operation:'fold', spaceId, itemId:'unrelated', revision:1,
    folded:true, bookmarked:false, position:null});
  await assert.rejects(capture(store.canvasSnapshot(spaceId, () => [])!,['fix'],{}), /Not visible|Unknown task/);
} finally { store.close(); }

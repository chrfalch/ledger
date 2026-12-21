import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';
import { runLocal } from '../client/workspace.js';
const { dispatch, schema, workflowArgs } = await import(new URL('./client.mjs', import.meta.url).href);

test('workflow discovery and preview parsing are offline and reject hidden confirmations', () => {
  const spec = schema(['workflow']);
  assert.equal(spec.steps, undefined);
  assert.match(spec.actions.decide, /apply\|skip/);
  assert.deepEqual(schema(['create-tree']).Child['step?'],spec.stepRule);
  assert.deepEqual(schema(['apply','set-step']).types.StepRule,spec.stepRule);
  assert.match(schema(['reconcile']).rules,/stepState.revision/);
  assert.match(spec.consent, /--confirm DIGEST/);
  const id = 'a'.repeat(64), confirm = 'b'.repeat(64);
  for (const action of ['copy', 'retire'])
    assert.deepEqual(workflowArgs([action, id, '--confirm', confirm]), { action, id, confirm });
  assert.deepEqual(workflowArgs(['save', 'base']), { action: 'save', taskId: 'base' });
  const options = { id, includes: [confirm], fields: ['machine'] };
  assert.deepEqual(workflowArgs(['save', 'base', JSON.stringify(options)]), { action: 'save', taskId: 'base', ...options });
  assert.deepEqual(workflowArgs(['start', id, '{}']), { action: 'start', id, inputs: {} });
  const edit = { version: 2, plan: { key: 'base', title: 'Clean' }, rationale: 'Clarify', evidence: ['Request'], fields: [], expected: id };
  for (const action of ['propose', 'revise']) {
    assert.deepEqual(workflowArgs([action,id,JSON.stringify(edit)]), { action, id, ...edit });
    for (const patch of [{version:0},{version:'2'},{plan:{}},{plan:null},{rationale:' '},{rationale:'x'.repeat(501)},
      {evidence:[1]},{evidence:['x'.repeat(241)]},{fields:['repo','repo']},{expected:'bad'},{action:'save'},{id},{confirm}])
      assert.throws(() => workflowArgs([action,id,JSON.stringify({...edit,...patch})]), /Expected workflow/);
  }
  assert.deepEqual(workflowArgs(['revise', id, JSON.stringify(edit), '--confirm', confirm]), {action:'revise',id,...edit,confirm});
  assert.deepEqual(workflowArgs(['dismiss',id,'2',id]), {action:'dismiss',id,version:2,expected:id});
  const decision = ['decide','task','0','skip','No candidates'];
  assert.deepEqual(workflowArgs([...decision,'--confirm',confirm]), {
    action:'decide',taskId:'task',revision:0,decision:'skip',reason:'No candidates',confirm,
  });
  for (const args of [
    ['propose',id,JSON.stringify(edit),'--confirm',confirm], ['dismiss',id,'2',id,'--confirm',confirm],
    ['dismiss',id,'2'], ['dismiss',id,'2','bad'], ['dismiss',id,'0',id], ['dismiss',id,'2.1',id],
    ['decide','task','0','approve','Yes'], ['decide','task','0','decline','No'],
    ['decide','task','-1','skip','Missing'], ['decide','task','1','apply',''],
    ['decide','task','0','apply','line\nbreak'], [...decision,'operator'],
    ['list'], ['history','a/b','a','b'], ['convert','a/b','a','b'], ['catalog', '--confirm', confirm], ['runs', id, '--confirm', confirm],
    ['propose', 'a/b', 'a', 'b', 'review'], ['suggest', 'a/b', 'a', 'b', 'a/b#1', 'a'.repeat(40)],
    ['rollback', 'a/b', 'a', 'b', '0'], ['decide', 'a/b', 'a', 'b', 'ticket', 'OK'],
    ['save', 'base', JSON.stringify({ confirm })], ['save', 'base', '{"action":"retire"}'],
    ['save', 'base', '{"includes":"bad"}'], ['save', 'base', '{"fields":["command"]}'],
    ['start', id, '[]'], ['start', id, '{"machine":1}'], ['start', id, 'null'], ['start', id, '{'],
    ['start', id, '{}', '--confirm', 'bad'], ['start', id, '{}', '--confirm', confirm, '--confirm', confirm],
  ]) assert.throws(() => workflowArgs(args), /Expected workflow/);
});

test('two signed installations share save and start previews with the host', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workflow-host-'));
  const file = join(dir, 'planning.sqlite'),
    grant = join(dir, 'grants.json');
  const store = PlanningStore.create(file);
  for (const spaceId of ['sdk', 'other'])
    store.apply({
      action: 'create-space',
      spaceId,
      title: spaceId,
      operation: spaceId,
      repositories: spaceId === 'sdk' ? ['team/project'] : ['other/repo'],
    });
  const { server, url } = await startFixtureServer(
    store,
    dir,
    0,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    grant,
  );
  t.after(() => {
    server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const grants: Record<string, unknown> = {};
  const rawClients = new Map<string, (input: unknown) => Promise<Response>>();
  const clients = ['one', 'two'].map((name) => {
    const root = join(dir, name);
    mkdirSync(root);
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const id = createHash('sha256')
      .update(publicKey.export({ format: 'der', type: 'spki' }))
      .digest('hex');
    grants[id] = {
      access: 'all-spaces',
      expiresAt: Date.now() + 60000,
      publicKey: publicKey.export({ format: 'pem', type: 'spki' }),
    };
    writeFileSync(join(root, 'planning-key.pem'), privateKey.export({ format: 'pem', type: 'pkcs8' }), {
      mode: 0o600,
    });
    // Exercise the server independently of the agent CLI's decision allowlist.
    rawClients.set(name, input => {
      const command = { action:'workspace', spaceId:'sdk', verb:'workflow', argument:JSON.stringify(input), expiresAt:Date.now()+60_000 };
      const payload = JSON.stringify(['ledger-planning-v1', url, command]);
      return fetch(url + '/api/spaces/sdk/proposals', {
        method:'POST', body:JSON.stringify({ command }),
        headers:{ origin:url, 'content-type':'application/json', 'x-ledger-fixture':'1', 'x-ledger-key':id,
          'x-ledger-signature':sign(null, Buffer.from(payload), privateKey).toString('base64') },
      });
    });
    return (...args: string[]) =>
      dispatch(url, 'sdk', ['--space', 'sdk', 'workflow', ...args], root, 'all-spaces-planning', {});
  });
  writeFileSync(grant, JSON.stringify(grants));
  const [one, two] = clients;
  const prefs = (account: string, ...args: string[]) =>
    dispatch(url, 'sdk', args, join(dir, account), 'all-spaces-planning', { HOME: join(dir, account) });
  const draftPref = await prefs('one', 'prefs', 'global', 'propose', 'questions', 'widget');
  assert.equal((await prefs('two', 'prefs', 'global', 'history')).current.version, 0);
  await prefs('one', 'prefs', 'global', 'decide', draftPref.ticket, 'OK');
  assert.equal((await prefs('two', 'prefs', 'global', 'history')).current.values.questions, 'widget');
  const project = await prefs('one', '--space', 'sdk', 'prefs', 'team/project', 'propose', 'questions', 'text');
  assert.equal(project.changes[0].inherited, schema(['prefs']).rules.questions.widget);
  await prefs('one', '--space', 'sdk', 'prefs', 'team/project', 'decide', project.ticket, 'Cancel');
  const plan = await prefs('two', 'prefs', 'global', 'preview-install');
  assert.equal(plan.targets.length, 3);
  assert.equal(
    plan.targets.every((t: { action: string }) => t.action === 'create'),
    true,
  );
  await assert.rejects(prefs('one', 'prefs', 'global', 'install', plan.digest), /Stale/);
  await prefs('two', 'prefs', 'global', 'install', plan.digest);
  assert.equal(
    (await prefs('two', 'prefs', 'global', 'preview-install')).targets.every(
      (t: { action: string }) => t.action === 'unchanged',
    ),
    true,
  );
  await assert.rejects(prefs('one', '--space', 'sdk', 'prefs', 'team/project', 'preview-install'), /Expected/);
  await assert.rejects(prefs('one', 'prefs', 'global', 'propose', 'questions', 'widget'), /No preference change/);
  store.createAndPlace(
    { action: 'create', operation: 'create-base', id: 'base', kind: 'task', title: 'Clean {{machine}}' },
    'sdk', 'place-base',
  );
  const rule = {when:'Candidates exist',decider:'agent'};
  await prefs('one','--space','sdk','apply',JSON.stringify({
    operation:'rule',action:'set-step',id:'base',revision:1,step:rule,
  }));
  const options = JSON.stringify({ fields: ['machine'] });
  const preview = await one('save', 'base', options);
  assert.equal((await two('catalog')).items.length, 0);
  const { definition } = await two('save', 'base', options, '--confirm', preview.digest);
  const local = runLocal([file, '--space', 'sdk', 'workflow', 'save', 'base', options, '--confirm', preview.digest], {});
  assert.deepEqual(local, {data:{definition,run:undefined}});
  const inputs = JSON.stringify({ machine: 'mini' });
  const start = await two('start', definition.id, inputs);
  assert.deepEqual((await one('runs', definition.id)).runs, []);
  await assert.rejects(one('start', definition.id, '{"machine":"other"}', '--confirm', start.digest), /Workflow changed/);
  const { run } = await one('start', definition.id, inputs, '--confirm', start.digest);
  assert.equal(run.plan.title, 'Clean mini');
  assert.equal((await two('start', definition.id, inputs, '--confirm', start.digest)).run.taskId, run.taskId);
  const history = await two('runs', definition.id);
  assert.equal(history.runs.length, 1);
  assert.equal(history.runs[0].taskId, run.taskId);
  assert.equal(history.versions.length, 1);
  const read = (id:string) => prefs('two','--space','sdk','reconcile',id);
  const original = await read(run.taskId);
  assert.deepEqual(original.step,rule);
  assert.equal(original.stepState.status,'pending');
  const request = {action:'decide',taskId:run.taskId,revision:0,decision:'apply',reason:'Check candidates'};
  const send = rawClients.get('one')!;
  assert.equal((await send(request)).status,200);
  for(const invalid of [{actor:'operator'},{decision:'approve'},{decision:'decline'}]) {
    const response = await send({...request,...invalid});
    assert.equal(response.status,400);
    assert.match(await response.text(), /Invalid workflow decision|Operator decision required/);
  }
  const args = ['decide',run.taskId,String(original.stepState.revision),'skip','Nothing to clean'];
  const decision = await one(...args);
  assert.deepEqual(runLocal([file,'--space','sdk','workflow',...args],{}), {data:decision});
  assert.throws(() => runLocal([file,'--space','sdk','workflow','decide',run.taskId,'0','approve','Yes'],{}),/Expected workflow/);
  assert.equal((await read(run.taskId)).stepState.status,'pending');
  await two(...args,'--confirm',decision.digest);
  const skipped = await read(run.taskId);
  assert.equal(skipped.stepState.status,'skipped');
  assert.equal(skipped.stage,'Skipped');
  const fresh = await two('start',definition.id,inputs);
  const next = await one('start',definition.id,inputs,'--confirm',fresh.digest);
  assert.equal((await read(next.run.taskId)).stepState.status,'pending');
  const reviewer = JSON.stringify({reviewerRepo:'team/project',fields:['repo','pr','head']});
  store.createAndPlace(
    { action: 'create', operation: 'create-review', id: 'review', kind: 'task', title: 'Inspect {{pr}}' },
    'sdk', 'place-review',
  );
  const reviewPreview = await one('save', 'review', reviewer);
  assert.equal(reviewPreview.definition.reviewer.repo,'team/project');
  await two('save','review',reviewer,'--confirm',reviewPreview.digest);
  await assert.rejects(one('save','review',JSON.stringify({reviewerRepo:'other/repo'})), /already has/);
  assert.equal((await two('catalog')).items.length,2);
  // Update a bound reviewer before its first run. Both clients and the
  // local planner must agree on the draft and publication preview.
  const reviewerId = reviewPreview.definition.id;
  const revision = {
    version: 1, plan: { ...reviewPreview.definition.plan, title: 'Read {{pr}}' },
    rationale: 'Clarify the first step', evidence: ['Operator feedback'],
  };
  await one('propose', reviewerId, JSON.stringify(revision));
  const pending = await two('runs', reviewerId);
  assert.equal(pending.proposals.length, 1);
  assert.equal(pending.versions.length, 1);
  assert.deepEqual(pending.insights, []);
  await assert.rejects(two('dismiss', reviewerId, '1', '0'.repeat(64)), /draft changed/);
  await two('dismiss', reviewerId, '1', pending.proposals[0].digest);
  assert.deepEqual((await one('runs', reviewerId)).proposals, []);
  const changes = ['revise', reviewerId, JSON.stringify(revision)];
  const revised = await one(...changes);
  assert.deepEqual(runLocal([file,'--space','sdk','workflow',...changes],{}), {data:revised});
  assert.equal((await two('runs', reviewerId)).versions.length, 1);
  await two(...changes, '--confirm', revised.digest);
  const updated = await one('runs', reviewerId);
  assert.equal(updated.versions[0].version, 2);
  assert.equal(updated.versions[0].reviewer.repo, 'team/project');
  assert.equal(updated.versions[0].plan.title, revision.plan.title);
  assert.deepEqual(updated.runs, []);
  writeFileSync(grant, '{}');
  await assert.rejects(two('catalog'), /403/);
  await assert.rejects(prefs('two', 'prefs', 'global', 'history'), /403/);
});

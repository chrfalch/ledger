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
  assert.deepEqual(workflowArgs(['start', id, '{}']), { action: 'start', id, inputs: {}, resumeAware: true });
  assert.deepEqual(workflowArgs(['start', id, '{}', '--confirm', confirm]), {
    action: 'start', id, inputs: {}, resumeAware: true, confirm,
  });
  assert.deepEqual(workflowArgs(['runs']), { action: 'history' });
  assert.deepEqual(workflowArgs(['runs', id]), { action: 'history', id });
  assert.deepEqual(
    workflowArgs(['runs', id, '--pr', '55849', '--open', '--cursor', 'eyJ0IjoxfQ', '--limit', '20']),
    { action: 'history', id, pr: '55849', open: true, cursor: 'eyJ0IjoxfQ', limit: 20 },
  );
  assert.deepEqual(
    workflowArgs(['runs', '--pr', 'https://github.com/expo/expo/pull/55849', '--limit', '100']),
    { action: 'history', pr: 'https://github.com/expo/expo/pull/55849', limit: 100 },
  );
  assert.deepEqual(
    workflowArgs(['runs', '--issue', 'expo/expo#42', '--open']),
    { action: 'history', issue: 'expo/expo#42', open: true },
  );
  assert.deepEqual(
    workflowArgs(['runs', '--issue', 'https://github.com/expo/expo/issues/42']),
    { action: 'history', issue: 'https://github.com/expo/expo/issues/42' },
  );
  assert.deepEqual(workflowArgs(['run', id]), { action: 'run', id });
  assert.deepEqual(workflowArgs(['versions', id]), { action: 'versions', id });
  assert.deepEqual(workflowArgs(['versions', id, '--cursor', 'cur1', '--limit', '10']), {
    action: 'versions', id, cursor: 'cur1', limit: 10,
  });
  assert.deepEqual(workflowArgs(['insights', id]), { action: 'insights', id });
  assert.deepEqual(workflowArgs(['insights', id, '--evidence', confirm, '--cursor', 'cur2', '--limit', '5']), {
    action: 'insights', id, evidence: confirm, cursor: 'cur2', limit: 5,
  });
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
    ['run'], ['run', id, 'extra'], ['run', id, '--confirm', confirm],
    ['runs', id, '--pr', '1', '--issue', '2'], ['runs', id, '--pr', '0'],
    ['runs', id, '--pr', 'https://github.com/expo/expo/issues/1'],
    ['runs', id, '--issue', 'https://github.com/expo/expo/pull/1'],
    ['runs', id, '--open', '--open'], ['runs', id, '--limit', '0'], ['runs', id, '--limit', '101'],
    ['runs', id, '--cursor', '--limit'], ['runs', id, '--bogus'],
    ['versions'], ['versions', id, '--confirm', confirm], ['versions', id, '--evidence', id], ['versions', id, '--limit', '0'],
    ['insights'], ['insights', id, '--confirm', confirm], ['insights', id, '--open'], ['insights', id, '--limit', '101'],
    ['propose', 'a/b', 'a', 'b', 'review'], ['suggest', 'a/b', 'a', 'b', 'a/b#1', 'a'.repeat(40)],
    ['rollback', 'a/b', 'a', 'b', '0'], ['decide', 'a/b', 'a', 'b', 'ticket', 'OK'],
    ['save', 'base', JSON.stringify({ confirm })], ['save', 'base', '{"action":"retire"}'],
    ['save', 'base', '{"includes":"bad"}'], ['save', 'base', '{"fields":["command"]}'],
    ['start', id, '[]'], ['start', id, '{"machine":1}'], ['start', id, 'null'], ['start', id, '{'],
    ['start', id, '{}', '--confirm', 'bad'], ['start', id, '{}', '--confirm', confirm, '--confirm', confirm],
  ]) assert.throws(() => workflowArgs(args), /Expected workflow/);
});

test('approval requests accept exact targets and cannot inject an operator answer', () => {
  const request = { summary:'Remove stale worktree', targets:['/repo/worktree'] };
  const parse = (value:unknown, revision='0') => workflowArgs(['request-approval','step',revision,JSON.stringify(value)]);
  assert.deepEqual(parse(request), {action:'request-approval',taskId:'step',revision:0,...request});
  for (const revision of ['01','-1','0.1','999999999999999999']) assert.throws(() => parse(request,revision));
  for (const patch of [{decision:'approve'},{actor:'operator'},{confirm:'a'.repeat(64)},{summary:' summary'},
    {summary:'line\nbreak'},{summary:'a\u200db'},{targets:['a\u202eb']},{targets:['a','a']},{targets:[]},{targets:['']},{targets:[false]},
    {targets:['a'.repeat(241)]},{targets:Array.from({length:51},(_,i)=>String(i))},
    {targets:Array.from({length:50},(_,i)=>String(i)+'界'.repeat(200))}]) assert.throws(() => parse({...request,...patch}));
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
  const rule = {when:'Candidates exist',decider:'agent',approvalRequired:true};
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
  assert.equal(history.runs[0].runId, run.id);
  assert.equal(history.runs[0].machine,'mini');
  assert.deepEqual(await two('runs',definition.id,'--machine','MINI','--open'),history);
  assert.deepEqual((await one('runs','--machine','mini2')).runs,[]);
  assert.deepEqual(runLocal([file,'--canvas-url',url,'--space','sdk','workflow','runs','--machine','mini'],{}),{data:history});
  const resume=await two('start',definition.id,inputs);
  assert.equal(resume.resume.taskId,run.taskId);
  assert.equal((await one('start',definition.id,inputs,'--confirm',resume.digest)).run.id,run.id);
  for(const args of [['--machine'],['--machine','../bad'],['--machine','mini','--pr','1'],['--issue','2','--machine','mini']])
    assert.throws(()=>workflowArgs(['runs',...args]));
  assert.equal(history.versions, undefined);
  assert.equal((await two('run', run.id)).run.plan.title, 'Clean mini');
  assert.equal((await two('versions', definition.id)).versions.length, 1);
  assert.deepEqual((await two('insights', definition.id)).insights, []);
  const legacyRuns = await rawClients.get('one')!({ action: 'runs', id: definition.id });
  assert.equal(legacyRuns.status, 200);
  const legacyBody = await legacyRuns.json();
  assert.equal(legacyBody.runs.length, 1);
  assert.equal(legacyBody.versions.length, 1);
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
  const page1 = await two('runs', definition.id, '--limit', '1');
  assert.equal(page1.runs.length, 1);
  assert.equal(page1.runs[0].runId, next.run.id);
  assert.ok(page1.next);
  const page2 = await two('runs', definition.id, '--limit', '1', '--cursor', page1.next);
  assert.equal(page2.runs.length, 1);
  assert.equal(page2.runs[0].runId, run.id);
  const openOnly = await two('runs', definition.id, '--open');
  assert.deepEqual(openOnly.runs.map((r: { runId: string }) => r.runId), [next.run.id]);
  const localPage = runLocal([file, '--space', 'sdk', 'workflow', 'runs', definition.id, '--open', '--limit', '1'], {});
  assert.ok('data' in localPage);
  assert.deepEqual(
    (localPage.data as { runs: { runId: string }[] }).runs.map(r => r.runId),
    [next.run.id],
  );
  // Every way to find a workflow returns the address of its definition.
  const workflowUrl = '#sdk?workflow=' + definition.id;
  assert.equal(openOnly.runs[0].workflowUrl, url + '/' + workflowUrl);
  const catalog = await two('catalog');
  assert.equal(catalog.items.find((d: { id: string }) => d.id === definition.id).url, url + '/' + workflowUrl);
  const hosted = (...flags: string[]) => (runLocal([file, ...flags, '--space', 'sdk', 'workflow', 'catalog'], {}) as
    { data: { items: { id: string; url: string }[] } }).data.items.find(d => d.id === definition.id)!.url;
  assert.equal(hosted(), workflowUrl);
  assert.equal(hosted('--canvas-url', url), url + '/' + workflowUrl);
  const applies = ['decide',next.run.taskId,'0','apply','One eligible target'];
  await one(...applies,'--confirm',(await two(...applies)).digest);
  const targets = ['/repo/stale'];
  const approval = ['request-approval',next.run.taskId,'1',JSON.stringify({summary:'Prune',targets})];
  const ask = await one(...approval);
  assert.equal(ask.approvalLink,undefined);
  assert.equal((await read(next.run.taskId)).stepState.request,undefined);
  const commit = [...approval,'--confirm',ask.digest];
  const asked = await two(...commit);
  const state = asked.stepState;
  assert.equal(state.status,'waiting');
  assert.equal(state.request.runId,next.run.id);
  assert.equal(state.request.machine,'mini');
  assert.deepEqual(state.request.targets,targets);
  assert.match(state.request.id,/^[0-9a-f]{64}$/);
  assert.equal(asked.approvalLink,url + '/#sdk?task=' + next.run.taskId + '&approval=' + state.request.id);
  assert.deepEqual(runLocal([file,'--canvas-url',url,'--space','sdk','workflow',...commit],{}),{data:asked});
  const forged = {...request,taskId:next.run.taskId,revision:state.revision,decision:'approve',requestId:state.request.id};
  assert.equal((await send(forged)).status,400);
  assert.equal((await read(next.run.taskId)).stepState.status,'waiting');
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
  const pending = await two('versions', reviewerId);
  assert.equal(pending.proposals.length, 1);
  assert.equal(pending.versions.length, 1);
  assert.deepEqual((await two('insights', reviewerId)).insights, []);
  await assert.rejects(two('dismiss', reviewerId, '1', '0'.repeat(64)), /draft changed/);
  await two('dismiss', reviewerId, '1', pending.proposals[0].digest);
  assert.deepEqual((await one('versions', reviewerId)).proposals, []);
  const changes = ['revise', reviewerId, JSON.stringify(revision)];
  const revised = await one(...changes);
  assert.deepEqual(runLocal([file,'--space','sdk','workflow',...changes],{}), {data:revised});
  assert.equal((await two('versions', reviewerId)).versions.length, 1);
  await two(...changes, '--confirm', revised.digest);
  const updated = await one('versions', reviewerId);
  assert.equal(updated.versions[0].version, 2);
  assert.equal(updated.versions[0].reviewer.repo, 'team/project');
  assert.equal(updated.versions[0].plan.title, revision.plan.title);
  assert.deepEqual((await one('runs', reviewerId)).runs, []);
  assert.deepEqual(
    await prefs('one', '--space', 'sdk', 'on-call-round', 'team/project', 'history', '--pr', '55849', '--limit', '20'),
    { rounds: [] },
  );
  await assert.rejects(two('run', '0'.repeat(64)), /404/);
  await assert.rejects(
    two('runs', definition.id, '--cursor', Buffer.from('["wrong",0,0,0]').toString('base64url')),
    /Invalid history page/,
  );
  await assert.rejects(
    prefs('one', '--space', 'sdk', 'on-call-round', 'other/repo', 'history'),
    /Invalid round scope/,
  );
  writeFileSync(grant, '{}');
  await assert.rejects(two('catalog'), /403/);
  await assert.rejects(prefs('two', 'prefs', 'global', 'history'), /403/);
});

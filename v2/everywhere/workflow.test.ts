import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';
import { runLocal } from '../client/workspace.js';
import { workflow } from '../procedures/shared.js';
const { dispatch, schema, workflowArgs } = await import(new URL('./client.mjs', import.meta.url).href);

test('workflow discovery and preview parsing are offline and reject hidden confirmations', () => {
  const spec = schema(['workflow']);
  assert.equal(spec.steps, undefined);
  assert.match(spec.consent, /--confirm DIGEST/);
  const id = 'a'.repeat(64), confirm = 'b'.repeat(64);
  for (const action of ['copy', 'retire'])
    assert.deepEqual(workflowArgs([action, id, '--confirm', confirm]), { action, id, confirm });
  assert.deepEqual(workflowArgs(['save', 'base']), { action: 'save', taskId: 'base' });
  const options = { id, includes: [confirm], fields: ['machine'] };
  assert.deepEqual(workflowArgs(['save', 'base', JSON.stringify(options)]), { action: 'save', taskId: 'base', ...options });
  assert.deepEqual(workflowArgs(['start', id, '{}']), { action: 'start', id, inputs: {} });
  for (const args of [
    ['list', 'x'], ['history'], ['catalog', '--confirm', confirm], ['runs', id, '--confirm', confirm],
    ['propose', 'a/b', 'a', 'b', 'review'], ['suggest', 'a/b', 'a', 'b', 'a/b#1', 'a'.repeat(40)],
    ['rollback', 'a/b', 'a', 'b', '0'], ['decide', 'a/b', 'a', 'b', 'ticket', 'OK'],
    ['save', 'base', JSON.stringify({ confirm })], ['save', 'base', '{"action":"retire"}'],
    ['save', 'base', '{"includes":"bad"}'], ['save', 'base', '{"fields":["command"]}'],
    ['start', id, '[]'], ['start', id, '{"machine":1}'], ['start', id, 'null'], ['start', id, '{'],
    ['start', id, '{}', '--confirm', 'bad'], ['start', id, '{}', '--confirm', confirm, '--confirm', confirm],
  ]) assert.throws(() => workflowArgs(args), /Expected workflow/);
});

test('two signed installations share conversion, save and start previews with the host', async (t) => {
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
  const scope = ['team/project', 'reviewer', 'sdk-duty'];
  const legacy = (input: object) => workflow(join(dir, 'workflows.sqlite'), 'operator', [scope[0]], {
    repo: scope[0], role: scope[1], context: scope[2], ...input,
  });
  const list = async (space: string) =>
    (
      await fetch(url + '/api/spaces/' + space + '/workflows', {
        method: 'POST',
        headers: { origin: url, 'content-type': 'application/json', 'x-ledger-fixture': '1' },
        body: JSON.stringify({ action: 'list' }),
      })
    ).json();
  assert.deepEqual(await list('sdk'), { items: [] });
  await assert.rejects(one('history', 'other/repo', 'reviewer', 'sdk-duty'), /registered repository/);
  const draft = legacy({ action: 'propose', steps: ['triage', 'check-backport'] });
  legacy({ action: 'decide', ticket: draft.ticket, answer: 'OK' });
  assert.equal((await one('list')).items[0].version, 1);
  assert.deepEqual(await list('other'), { items: [] });
  assert.deepEqual(runLocal([file, '--space', 'sdk', 'workflow', 'history', ...scope], {}), {
    data: await two('history', ...scope),
  });
  const conversion = await one('convert', ...scope);
  assert.equal((await two('catalog')).legacy.length, 1);
  const converted = await two('convert', ...scope, '--confirm', conversion.digest);
  assert.equal(converted.definition.legacy.version, 1);
  assert.equal((await one('catalog')).legacy.length, 0);
  assert.equal((await one('history', ...scope)).current.version, 1);

  store.createAndPlace(
    { action: 'create', operation: 'create-base', id: 'base', kind: 'task', title: 'Clean {{machine}}' },
    'sdk', 'place-base',
  );
  const options = JSON.stringify({ fields: ['machine'] });
  const preview = await one('save', 'base', options);
  assert.equal((await two('catalog')).items.length, 1);
  const { definition } = await two('save', 'base', options, '--confirm', preview.digest);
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
  writeFileSync(grant, '{}');
  await assert.rejects(two('list'), /403/);
  await assert.rejects(prefs('two', 'prefs', 'global', 'history'), /403/);
});

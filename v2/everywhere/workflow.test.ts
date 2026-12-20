import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';
import { runLocal } from '../client/workspace.js';
import { steps } from '../procedures/steps.js';
const { dispatch, schema, workflowArgs } = await import(new URL('./client.mjs', import.meta.url).href);

test('workflow discovery is offline and matches the vocabulary on the host', () => {
  assert.deepEqual(schema(['workflow']).steps, Object.keys(steps));
  for (const args of [
    ['list', 'x'],
    ['history'],
    ['propose', 'a/b', 'a', 'b', 'foo'],
    ['rollback', 'a/b', 'a', 'b', '-1'],
    ['decide', 'a/b', 'a', 'b', 'ticket', 'yes'],
  ])
    assert.throws(() => workflowArgs(args));
});

test('two signed installations and canvas share the operator, with separate save, use and restore decisions', async (t) => {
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
  const pr = ['team/project#4', 'a'.repeat(40)];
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
  const draft = await one('propose', ...scope, 'triage', 'check-backport');
  assert.deepEqual(await list('sdk'), { items: [] });
  await two('decide', ...scope, draft.ticket, 'Cancel');
  await assert.rejects(one('decide', ...scope, draft.ticket, 'OK'), /already recorded/);
  const save = await one('propose', ...scope, 'triage', 'check-backport');
  await one('decide', ...scope, save.ticket, 'OK');
  assert.equal((await list('sdk')).items[0].version, 1);
  assert.deepEqual(await list('other'), { items: [] });
  assert.deepEqual(runLocal([file, '--space', 'sdk', 'workflow', 'history', ...scope], {}), {
    data: await two('history', ...scope),
  });
  assert.equal((await two('suggest', scope[0], 'codeowner', scope[2], ...pr)).suggestion, null);
  const use = await two('suggest', ...scope, ...pr);
  await assert.rejects(two('decide', ...scope, use.ticket, 'OK', pr[0], 'b'.repeat(40)), /PR changed/);
  assert.equal((await two('decide', ...scope, use.ticket, 'OK', ...pr)).authority, 'none');
  const pending = await one('suggest', ...scope, ...pr);
  const disable = await two('rollback', ...scope, '0');
  await two('decide', ...scope, disable.ticket, 'OK');
  await assert.rejects(one('decide', ...scope, pending.ticket, 'OK', ...pr), /Workflow changed/);
  assert.equal((await one('suggest', ...scope, ...pr)).suggestion, null);
  writeFileSync(grant, '{}');
  await assert.rejects(two('list'), /403/);
  await assert.rejects(prefs('two', 'prefs', 'global', 'history'), /403/);
});

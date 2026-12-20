import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runLocal } from '../client/workspace.js';
import { PlanningStore } from '../core/planning.js';
import { startFixtureServer } from '../server/server.js';

const { dispatch, preferenceArgs, schema, publishPreferences } = await import(
  new URL('./client.mjs', import.meta.url).href
);
const repo = 'expo/expo';
const scoped = [repo, 'guidance', 'workflow', 'reviewer', 'sdk-duty'];
const text = 'Show severity and confidence.\nInclude the full URL in each question.';

test('guidance schema and parser distinguish free text from installable presets', () => {
  assert.match(schema(['prefs']).guidance.examples[2], /workflow reviewer sdk-duty propose/);
  assert.deepEqual(preferenceArgs([...scoped, 'propose', 'triage-details', text], true), {
    input: {
      guidance: true,
      repo,
      role: 'reviewer',
      context: 'sdk-duty',
      action: 'propose',
      key: 'triage-details',
      value: text,
    },
  });
  assert.deepEqual(preferenceArgs(['global', 'guidance', 'history'], false), {
    input: { guidance: true, action: 'history' },
  });
  assert.throws(() => preferenceArgs(['global', 'propose', 'triage', text], false), /guidance propose/);
  assert.throws(() => preferenceArgs([...scoped, 'history'], false));
  for (const args of [
    ['global', 'guidance', 'preview-install'],
    ['global', 'guidance', 'install', 'a'.repeat(64)],
    ['global', 'guidance', 'workflow', 'reviewer', 'sdk-duty', 'history'],
    [repo, 'guidance', 'workflow', 'reviewer', 'history'],
    [repo, 'guidance', 'workflow', 'bad role', 'sdk-duty', 'history'],
    [...scoped, 'decide', 'ticket', 'Yes'],
    [...scoped, 'remove', 'constructor'],
    [...scoped, 'propose', 'Bad', text],
    [...scoped, 'propose', 'ok', '🤔'.repeat(301)],
    [...scoped, 'propose', 'ok', 'hidden\u202econtrol'],
  ])
    assert.throws(() => preferenceArgs(args, true));
});

test('signed and local planners share approved guidance and keep it out of provider instructions', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-'));
  const file = join(dir, 'planning.sqlite');
  const grant = join(dir, 'grants.json');
  const store = PlanningStore.create(file);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.apply({
    action: 'create-space',
    operation: 'sdk',
    spaceId: 'sdk',
    title: 'SDK',
    repositories: [repo],
  });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const id = createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');
  writeFileSync(join(dir, 'planning-key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), {
    mode: 0o600,
  });
  writeFileSync(
    grant,
    JSON.stringify({
      [id]: {
        access: 'all-spaces',
        expiresAt: Date.now() + 60000,
        publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
      },
    }),
  );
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
  });
  const env = { HOME: dir };
  const remote = (...args: string[]) =>
    dispatch(url, 'sdk', ['--space', 'sdk', 'prefs', ...args], dir, 'all-spaces-planning', env);
  const local = (...args: string[]) => {
    const result = runLocal([file, '--space', 'sdk', 'prefs', ...args], env);
    assert.ok('data' in result);
    return JSON.parse(JSON.stringify(result.data));
  };

  const initial = local('global', 'guidance', 'propose', 'summary', 'Summarize changes.');
  await remote('global', 'guidance', 'decide', initial.ticket, 'OK');
  const draft = await remote(...scoped, 'propose', 'triage', text);
  assert.equal(local(...scoped, 'history').current.version, 0);
  local(...scoped, 'decide', draft.ticket, 'OK');
  const saved = await remote(...scoped, 'history');
  assert.deepEqual(saved.effective, { summary: 'Summarize changes.', triage: text });
  assert.equal(saved.authority, 'none');
  const compact = await remote(...scoped, 'effective');
  assert.deepEqual(compact.effective, saved.effective);
  assert.equal(compact.history, undefined);
  assert.deepEqual(local(...scoped, 'effective'), compact);
  assert.equal(local(repo, 'guidance', 'history').effective.triage, undefined);
  const removal = local(...scoped, 'remove', 'triage');
  await remote(...scoped, 'decide', removal.ticket, 'Cancel');
  assert.equal(local(...scoped, 'history').effective.triage, text);
  const rollback = await remote(...scoped, 'rollback', '0');
  local(...scoped, 'decide', rollback.ticket, 'OK');
  assert.deepEqual((await remote(...scoped, 'history')).effective, { summary: 'Summarize changes.' });
  assert.throws(() => publishPreferences(local('global', 'guidance', 'history'), '', env));
  assert.equal(local('global', 'history').current.version, 0);
  await assert.rejects(remote('other/repo', 'guidance', 'history'), /registered repository/);
});

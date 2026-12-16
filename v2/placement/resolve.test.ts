import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import { fakeT3, inside, recordCheckout, SESSION, world } from '../../tests/ledger-task-start-shared.js';
import { readDispatchSettings, settingsFile } from '../../tools/ledger/settings.js';
import { startTask } from '../../tools/ledger/start-task.js';
import { defaultModel, registry } from '../../tools/models.js';
import { capturePlacementSuite } from '../baseline/capture.js';
import { comparePlacementSuite, formatComparisonSummary } from '../baseline/compare.js';
import { V1_PLACEMENT_FIXTURES } from '../baseline/fixtures.js';
import { resolvePlacement } from './resolve.js';

const models = registry();

test('v2 shadow resolver matches the captured v1 placement suite', () => {
  const baseline = capturePlacementSuite(V1_PLACEMENT_FIXTURES);
  const comparison = comparePlacementSuite(baseline.captures, V1_PLACEMENT_FIXTURES,
    (scenario) => resolvePlacement(scenario, models));
  assert.equal(comparison.exactMatches, V1_PLACEMENT_FIXTURES.length, formatComparisonSummary(comparison));
});

test('v2 uses the injected model registry and usage payload', () => {
  const [local] = V1_PLACEMENT_FIXTURES;
  const model = { ...defaultModel(models, 'dispatch'), id: 'synthetic-claude' };
  const result = resolvePlacement({
    ...local,
    settings: {
      ...local.settings,
      model: undefined,
      accounts: { pool: ['acct-tight', 'acct-roomy'], usageFile: '/synthetic/unread-usage.json' },
    },
  }, { ...models, models: [model] });

  assert.equal(result.status, 'picked');
  assert.equal(result.model, model.id);
  assert.equal(result.account.kind, 'picked');
  assert.equal(result.account.instanceId, 'acct-roomy');
});

test('early local account validation closes the v1 backlog gap', (t) => {
  const [local] = V1_PLACEMENT_FIXTURES;
  const settings = { ...local.settings, accounts: { pool: ['duplicate', 'duplicate'] } };
  const invalidPool = /dispatch\.accounts\.pool\[1\].*names once/;
  assert.throws(() => resolvePlacement({ ...local, settings }, models), invalidPool);

  const w = world(t);
  recordCheckout(w, w.key, w.app);
  writeFileSync(settingsFile(w.h), JSON.stringify({ dispatch: settings }));
  const t3 = fakeT3();
  const options = { session: SESSION };

  inside(w, {}, (context) => {
    assert.throws(() => startTask(context, { new: { slug: 'original', repo: 'app', goal: 'Test start' } }, options, t3), invalidPool);
    assert.ok(context.store.backlog.has(w.key, 'original'));

    // Model the narrow v1 change for an implicit-provider local new thread.
    assert.throws(() => {
      readDispatchSettings(context.paths.home, context.store.fleet);
      startTask(context, { new: { slug: 'early-check', repo: 'app', goal: 'Test start' } }, options, t3);
    }, invalidPool);
    assert.equal(context.store.backlog.has(w.key, 'early-check'), false);
  });
  assert.deepEqual(t3.order, []);
});

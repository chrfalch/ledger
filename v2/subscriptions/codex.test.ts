import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { codexObservation, matchesCodexBinding } from './codex.js';
import { SubscriptionRegistry } from './index.js';

const at = 1_000_000;
const account = { userId: 'secret-user', workspaceRouting: { chatgptAccountId: 'secret-workspace' },
  account: { type: 'chatgpt', planType: 'plus', email: 'secret@example.org' } };
const bucket = { limitId: 'codex', planType: 'plus', individualLimit: null, rateLimitReachedType: null,
  spendControlReached: false, primary: { usedPercent: 12, resetsAt: 1200, windowDurationMins: 300 },
  secondary: { usedPercent: 70, resetsAt: 1800, windowDurationMins: 10080 } };
const snapshot = (rateLimits = bucket) => ({ ordinaryUsageAllowed: true, accountId: 'secret-workspace',
  rateLimits, rateLimitsByLimitId: { codex: rateLimits } });
const limits = snapshot();
const observe = (value: unknown) => codexObservation('a', at, account, value, account);

test('workspace fingerprint joins two machines without exposing account or session fields', () => {
  const a = observe(limits)!;
  const other = { ...account, userId: 'other-seat' };
  const b = codexObservation('b', at, other, limits, other)!;
  assert.match(a.subscription, /^codex-[a-f0-9]{64}$/);
  assert.equal(a.subscription, b.subscription);
  assert.equal(a.remaining, 30);
  assert.doesNotMatch(JSON.stringify(a), /secret|example|plus/);
  assert.equal(matchesCodexBinding(a, a, at), true);
  assert.equal(matchesCodexBinding(a, b, at), false);
  assert.equal(matchesCodexBinding(a, a, at - 1), false);
  assert.equal(matchesCodexBinding(a, a, at + 60_000), false);
  assert.equal(matchesCodexBinding(a, null, at), false);
  assert.equal(matchesCodexBinding({ ...a, subscription: 'other' }, a, at), false);
});

test('refuse missing or changed identity, an ambiguous bucket, and stale windows', () => {
  for (const value of [null, {}, { ...account, userId: null }, { ...account, userId: 'changed' },
    { ...account, workspaceRouting: null }, { ...account, account: { type: 'apiKey' } },
    { ...account, workspaceRouting: { chatgptAccountId: 'different' } }]) {
    assert.equal(codexObservation('a', at, account, limits, value), null);
    assert.equal(codexObservation('a', at, value, limits, account), null);
  }
  for (const value of [null, {}, { ...limits, accountId: null }, { ...limits, accountId: 'changed' },
    { ...limits, ordinaryUsageAllowed: null }, { ...limits, rateLimitsByLimitId: { codex: bucket, extra: bucket } },
    snapshot({ ...bucket, planType: 'team' }), snapshot({ ...bucket, secondary: { ...bucket.secondary, resetsAt: 1060 } }),
    snapshot({ ...bucket, primary: { ...bucket.primary, usedPercent: -1 } })]) assert.equal(observe(value), null);
  assert.equal(observe({ ...limits, ordinaryUsageAllowed: false })?.remaining, 0);
  assert.equal(observe(snapshot({ ...bucket, spendControlReached: true }))?.remaining, 0);
});

test('shared workspace consumes one registered slot and pickup requires fresh matching evidence', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const registry = SubscriptionRegistry.create(db);
    const a = observe(limits)!;
    const b = codexObservation('b', at, account, limits, account)!;
    registry.register({ id: a.subscription, provider: 'codex', slots: 1 });
    for (const sample of [a, b]) {
      registry.bind(sample);
      registry.report(sample, at);
    }
    const request = { provider: 'codex', now: at, maxAgeMs: 59_999 };
    const pin = registry.reserveNew({ ...request, machine: 'a', session: 'one' });
    assert.ok(registry.isPinned(pin) && matchesCodexBinding(pin, a, at));
    assert.equal(matchesCodexBinding(pin, b, at), false);
    assert.equal(registry.reserve({ ...request, machine: 'b', session: 'two' }).kind, 'blocked');
  } finally { db.close(); }
});

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { isNewActivity, readCheckpoint, resetCheckpoint, writeCheckpoint } from './activity-checkpoint.js';

function mockStorage(t: TestContext, get: () => Partial<Storage>) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
}

function memoryStorage(t: TestContext) {
  const values = new Map<string, string>();
  mockStorage(t, () => ({
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  }));
  return values;
}

test('checkpoints are explicit, independent per space and resettable', t => {
  const values = memoryStorage(t);
  assert.equal(readCheckpoint('a'), null);
  assert.equal(isNewActivity(1, null), false);
  assert.equal(values.size, 0);
  assert.equal(writeCheckpoint('a', 1), 1);
  assert.equal(writeCheckpoint('b', Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  assert.equal(isNewActivity(2, readCheckpoint('a')), true);
  assert.equal(readCheckpoint('a'), 1);
  assert.equal(writeCheckpoint('a', 2), 2);
  assert.equal(writeCheckpoint('a', 1), 2);
  assert.equal(readCheckpoint('a'), 2);
  assert.equal(resetCheckpoint('a'), true);
  assert.equal(readCheckpoint('a'), null);
  assert.equal(readCheckpoint('b'), Number.MAX_SAFE_INTEGER);
});

test('only strictly newer positive safe sequences qualify', t => {
  memoryStorage(t);
  writeCheckpoint('a', 4);
  assert.equal(isNewActivity(3, 4), false);
  assert.equal(isNewActivity(4, 4), false);
  assert.equal(isNewActivity(5, 4), true);
  for (const invalid of [0, -1, 4.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(writeCheckpoint('a', invalid), null);
    assert.equal(readCheckpoint('a'), 4);
    assert.equal(isNewActivity(invalid, 4), false);
    assert.equal(isNewActivity(5, invalid), false);
  }
});

test('malformed stored values are ignored without rewriting them', t => {
  const values = memoryStorage(t);
  writeCheckpoint('a', 1);
  const [key] = values.keys();
  for (const raw of ['', ' ', '0', '-1', '1.2', '1e2', ' 2', '0x10', 'NaN', '9007199254740992']) {
    values.set(key, raw);
    assert.equal(readCheckpoint('a'), null);
    assert.equal(values.get(key), raw);
  }
});

function denied(): never {
  throw new Error('Storage unavailable');
}

for (const [name, get] of Object.entries({
  access: denied,
  writes: () => ({ getItem: () => null, setItem: denied, removeItem: denied }),
  operations: () => ({ getItem: denied, setItem: denied, removeItem: denied }),
})) {
  test(`handles failures during storage ${name}`, t => {
    mockStorage(t, get);
    assert.equal(readCheckpoint('a'), null);
    assert.equal(writeCheckpoint('a', 1), null);
    assert.equal(resetCheckpoint('a'), false);
  });
}

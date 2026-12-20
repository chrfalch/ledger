import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { preference } from './store.js';

const repo = 'expo/expo';
const duty = { repo, role: 'reviewer', context: 'sdk-duty' };
const key = 'triage-summary';
const guidance = { action: 'history', guidance: true };
const propose = (value: string, name = key) => ({ action: 'propose', key: name, value });

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'private.sqlite');
  const call = (input: object, operator = 'alice', repos = [repo]) =>
    preference(file, operator, repos, input);
  const read = (scope: object = {}) => call({ ...guidance, ...scope });
  const preview = (scope: object, change: object) => {
    const result = read({ ...scope, ...change });
    assert.ok(result.ticket && result.changes);
    return result;
  };
  const decide = (scope: object, ticket: string, answer = 'OK') =>
    read({ ...scope, action: 'decide', ticket, answer });
  const save = (scope: object, change: object) => decide(scope, preview(scope, change).ticket);
  return { call, read, preview, decide, save };
}

test('guidance resolves by key and scope, isolated from provider preferences and other operators', (t) => {
  const { call, read, preview, decide, save } = fixture(t);
  const text = 'Include severity and checks.\nList the workflow steps first.';
  assert.equal(read().scope, 'guidance:global');
  save({}, propose('Full links', 'links'));
  save({}, propose('Brief summary'));
  save({ repo }, propose('PR details'));
  const offer = preview(duty, propose(text));
  assert.equal(offer.scope, 'guidance:expo/expo:reviewer:sdk-duty');
  assert.deepEqual(offer.changes, [{ key, before: null, after: text, inherited: 'PR details' }]);
  assert.deepEqual(read(duty).history, []);
  assert.equal(decide(duty, offer.ticket).authority, 'none');
  assert.equal(decide(duty, offer.ticket).replay, true);
  assert.deepEqual(read(duty).effective, { links: 'Full links', [key]: text });
  assert.deepEqual(read({ ...duty, role: 'author' }).effective, { links: 'Full links', [key]: 'PR details' });
  assert.deepEqual(read({ ...duty, context: 'other' }).current.values, {});
  assert.deepEqual(call({ ...guidance, ...duty }, 'bob').effective, {});
  assert.deepEqual(call({ action: 'history' }).history, []);
  assert.deepEqual(call({ action: 'history', repo }).history, []);
  assert.throws(() => call({ action: 'decide', ticket: offer.ticket, answer: 'OK' }), /altered/);
  assert.equal(read(duty).history?.length, 1);
  assert.equal(read(duty).authority, 'none');
  const removal = preview(duty, { action: 'remove', key });
  assert.deepEqual(removal.changes, [{ key, before: text, after: null, inherited: 'PR details' }]);
  decide(duty, removal.ticket);
  assert.equal(read(duty).effective?.[key], 'PR details');
  assert.deepEqual(read({ ...duty, action: 'effective' }), {
    scope: 'guidance:expo/expo:reviewer:sdk-duty',
    current: { version: 2, values: {} },
    effective: { links: 'Full links', [key]: 'PR details' },
    authority: 'none',
  });
  const restore = preview(duty, { action: 'rollback', version: 1 });
  assert.equal(read(duty).current.version, 2);
  assert.equal(decide(duty, restore.ticket).current.version, 3);
  assert.equal(read(duty).effective?.[key], text);
});

test('decisions bind operator, registration, scope and all ancestor versions, including unrelated changes', (t) => {
  const { preview, save, decide, call, read } = fixture(t);
  const draft = () => preview(duty, propose('Show confidence')).ticket;
  const first = draft();
  const accept = { ...guidance, ...duty, action: 'decide', ticket: first, answer: 'OK' };
  assert.throws(() => call(accept, 'bob'), /altered/);
  assert.throws(() => call(accept, 'alice', []), /registered/);
  assert.throws(() => decide({ repo }, first), /altered/);
  assert.throws(() => decide({ ...duty, context: 'other' }, first), /altered/);
  save({}, propose('Include links', 'links'));
  assert.throws(() => decide(duty, first), /Preferences changed/);
  const second = draft();
  save({ repo }, propose('Full links', 'links'));
  assert.throws(() => decide(duty, second), /Preferences changed/);
  const cancelled = draft();
  decide(duty, cancelled, 'Cancel');
  assert.throws(() => decide(duty, cancelled), /already recorded/);
  assert.deepEqual(read(duty).history, []);
});

test('reject malformed workflow scopes, control characters and unsafe or oversized values', (t) => {
  const { read, save, preview, decide } = fixture(t);
  for (const scope of [
    { role: 'reviewer', context: 'sdk-duty' },
    { repo, role: 'reviewer' },
    { repo, context: 'sdk-duty' },
    { ...duty, role: '../reviewer' },
    { ...duty, context: 'a'.repeat(65) },
    { ...duty, repo: 'other/repo' },
    { ...duty, authority: 'execute' },
    { guidance: 'true' },
  ])
    assert.throws(() => read(scope));
  for (const name of ['__proto__', 'prototype', 'constructor', 'toString', '0abc', 'a'.repeat(49)])
    assert.throws(() => preview(duty, propose('Text', name)), /Invalid guidance key/);
  for (const text of ['', '  ', 'line\n', 'a\rb', 'a\tb', 'a\0b', 'a\u202eb', 'a\ud800b', 'é'.repeat(601)])
    assert.throws(() => preview(duty, propose(text)), /Invalid guidance text/);
  for (const name of ['a', 'b', 'c', 'd']) save(duty, propose('é'.repeat(600), name));
  const max = preview(duty, propose('x'.repeat(664), 'e'));
  assert.ok(max.ticket.length <= 8192 + 44);
  decide(duty, max.ticket);
  assert.equal(Buffer.byteLength(JSON.stringify(read(duty).current.values)), 5500);
  assert.throws(() => preview(duty, propose('x'.repeat(665), 'e')), /5500 bytes/);
});

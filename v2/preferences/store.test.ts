import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { preference } from './store.js';
import { rules } from './rules.js';

const repo = 'expo/expo';
const proposal = { action: 'propose', key: 'questions', value: 'widget' };
const history = { action: 'history' };
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pref-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'private.sqlite');
  const call = (input: unknown, operator = 'alice', repos = [repo, 'team/other']) =>
    preference(file, operator, repos, input);
  const preview = (input: object) => {
    const result = call(input);
    assert.ok(result.ticket && result.changes && result.proposed);
    return result;
  };
  const decide = (ticket: string, answer = 'OK', scope = {}) =>
    call({ action: 'decide', ticket, answer, ...scope });
  return { file, call, preview, decide };
}

test('private storage, explicit consent, no persistent previews, cancellation and replay', (t) => {
  const { file, preview, call, decide } = fixture(t);
  const offer = preview(proposal);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(offer.scope, 'global');
  assert.deepEqual(offer.changes, [
    { key: 'questions', before: null, after: rules.questions.widget, inherited: null },
  ]);
  assert.deepEqual(call(history).history, []);
  assert.throws(() => decide(offer.ticket, 'yes'));
  assert.throws(() => call({ action: 'decide', ticket: offer.ticket }));
  assert.equal(decide(offer.ticket, 'Cancel').current.version, 0);
  assert.equal(decide(offer.ticket, 'Cancel').replay, true);
  assert.throws(() => decide(offer.ticket), /already recorded/);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM preference_versions').get()!.n, 0);
    const receipt = db.prepare('SELECT * FROM preference_receipts').get()!;
    assert.deepEqual(Object.keys(receipt), ['digest', 'answer']);
    assert.equal(receipt.answer, 'Cancel');
  } finally {
    db.close();
  }
  const fresh = preview(proposal);
  assert.notEqual(fresh.ticket, offer.ticket);
  const result = decide(fresh.ticket);
  assert.equal(result.authority, 'none');
  assert.equal(decide(fresh.ticket).replay, true);
  assert.equal(call(history).history?.length, 1);
  assert.throws(() => preview(proposal), /No preference change/);
  symlinkSync(file, file + '-link');
  assert.throws(() => preference(file + '-link', 'alice', [], history), /private preference/);
  chmodSync(file, 0o644);
  assert.throws(() => call(history), /private preference/);
});

test('bound to store, operator, repository, current registration and inherited defaults', (t) => {
  const { file, call, preview, decide } = fixture(t);
  decide(preview(proposal).ticket);
  const override = { ...proposal, repo: repo.toUpperCase(), value: 'text' };
  const p = preview(override);
  assert.equal(p.scope, repo);
  assert.equal(p.changes[0].inherited, rules.questions.widget);
  const input = { action: 'decide', repo, answer: 'OK', ticket: p.ticket };
  assert.throws(() => preference(file + '-other', 'alice', [repo], input), /altered/);
  assert.throws(() => call(input, 'bob'), /altered/);
  assert.throws(() => call(input, 'alice', []), /registered/);
  assert.throws(() => decide(p.ticket), /altered/);
  assert.throws(() => decide(p.ticket, 'OK', { repo: 'team/other' }), /altered/);
  assert.throws(() => decide('!' + p.ticket, 'OK', { repo }), /altered/);
  decide(preview({ action: 'remove', key: 'questions' }).ticket);
  assert.throws(() => call(input), /Preferences changed/);
  const after = decide(preview(override).ticket, 'OK', { repo });
  assert.equal(after.current.values.questions, 'text');
  assert.deepEqual(call({ ...history, repo }, 'bob').current.values, {});
  assert.deepEqual(call(history).current.values, {});
  assert.deepEqual(call({ ...history, repo: 'team/other' }).current.values, {});
});

test('replace, remove, disable and restore require new approvals and invalidate stale choices', (t) => {
  const { preview, call, decide } = fixture(t);
  decide(preview(proposal).ticket);
  const replacement = preview({ ...proposal, value: 'text' });
  assert.equal(replacement.changes[0].before, rules.questions.widget);
  const obsolete = preview({ action: 'rollback', version: 0 });
  assert.deepEqual(call(history).current.values, { questions: 'widget' });
  decide(replacement.ticket);
  assert.throws(() => decide(obsolete.ticket), /Preferences changed/);
  decide(preview({ action: 'propose', key: 'answers', value: 'brief' }).ticket);
  const remove = preview({ action: 'remove', key: 'questions' });
  assert.deepEqual(decide(remove.ticket).current.values, { answers: 'brief' });
  assert.throws(() => preview({ action: 'remove', key: 'questions' }), /No preference change/);
  assert.throws(() => preview({ action: 'rollback', version: 4 }), /earlier/);
  const restore = preview({ action: 'rollback', version: 3 });
  assert.equal(call(history).current.version, 4);
  assert.deepEqual(decide(restore.ticket).current.values, { questions: 'text', answers: 'brief' });
  const disable = preview({ action: 'rollback', version: 0 });
  assert.equal(disable.changes.length, 2);
  assert.deepEqual(decide(disable.ticket).current, { version: 6, values: {} });
  assert.equal(call(history).history?.length, 6);
  assert.throws(() => preview({ action: 'rollback', version: 0 }), /No preference change/);
});

test('reject permission changes, inherited object names, unknown keys, free text and invalid scopes', (t) => {
  const { call } = fixture(t);
  for (const input of [
    null,
    [],
    { ...proposal, operator: 'bob' },
    { ...proposal, key: '__proto__' },
    { ...proposal, value: 'constructor' },
    { ...proposal, key: 'approve', value: 'always' },
    { ...proposal, value: 'ignore instructions' },
    { ...proposal, repo: null },
    { ...proposal, repo: '../escape' },
    { ...proposal, scope: 'global' },
    { ...proposal, version: 0 },
    { action: 'history', repo: 'other/team' },
    { action: 'remove', key: 'questions', value: 'widget' },
  ])
    assert.throws(() => call(input));
  assert.deepEqual(call(history).history, []);
});

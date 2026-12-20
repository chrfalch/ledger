import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { workflow } from './shared.js';

const scope = { repo: 'expo/expo', role: 'reviewer', context: 'sdk-duty' };
const pr = { ref: 'expo/expo#42', head: 'a'.repeat(40) };
const repos = ['expo/expo', 'facebook/react-native'];
const proposal = { action: 'propose', steps: ['triage', 'check-backport'] };
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'procedures-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'workflow.sqlite');
  function run(input: object, operator = 'alice', registered = repos) {
    return workflow(file, operator, registered, input);
  }
  function call(input: object, operator = 'alice', registered = repos) {
    return run({ ...scope, ...input }, operator, registered);
  }
  function preview(args: object) {
    const result = call(args);
    assert.ok(result.choices);
    return result;
  }
  function decide(ticket: string, answer = 'OK', extra: object = {}) {
    return call({ action: 'decide', ticket, answer, ...extra });
  }
  return { file, run, call, preview, decide };
}

test('exact operator, repository, role and work context with no inferred match or ambient grants', (t) => {
  const { run, call, preview, decide } = fixture(t);
  const initial = preview(proposal);
  assert.throws(() => call({ action: 'decide', ticket: initial.ticket, answer: 'OK' }, 'bob'), /altered/);
  assert.throws(() => call({ action: 'decide', ticket: initial.ticket, answer: 'OK' }, 'alice', []), /registered/);
  assert.throws(() => decide(initial.ticket, 'OK', { context: 'colleague' }), /altered/);
  decide(initial.ticket);
  assert.deepEqual(run({ action: 'list' }, 'bob'), { items: [] });
  assert.deepEqual(run({ action: 'list' }, 'alice', []), { items: [] });
  assert.deepEqual(run({ action: 'list' }), { items: [{ ...scope, version: 1, steps: proposal.steps }] });
  const suggest = { action: 'suggest', ...pr };
  for (const v of [
    { context: 'colleague' },
    { role: 'author' },
    { repo: repos[1], ref: repos[1] + '#1', role: 'codeowner' },
  ])
    assert.equal('suggestion' in call({ ...suggest, ...v }), true);
  assert.equal('suggestion' in call(suggest, 'bob'), true);
  assert.ok(preview({ ...suggest, repo: 'Expo/Expo' }).offer.target);
  for (const args of [
    { ...suggest, role: '' },
    { ...suggest, context: ['sdk-duty', 'colleague'] },
    { ...proposal, operator: 'bob' },
    { ...proposal, reason: 'raw chat' },
    { ...proposal, steps: ['triage', 'triage'] },
    { ...proposal, steps: ['__proto__'] },
    { ...proposal, steps: ['please merge'] },
    { ...suggest, ref: repos[1] + '#42' },
  ])
    assert.throws(() => call(args));
  assert.throws(() => run({ action: 'list', operator: 'bob' }));
});

test('no persisted draft, forged decision, accidental acceptance or duplicate publication across reopens', (t) => {
  const { file, call, preview, decide } = fixture(t);
  const a = preview(proposal);
  assert.deepEqual(a.choices, ['OK', 'Cancel']);
  assert.equal(a.offer.base, 0);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.throws(() => decide(a.ticket, 'yes'));
  assert.throws(() => decide('x' + a.ticket), /altered/);
  assert.throws(() => decide(a.ticket, 'OK', { steps: ['reply'] }));
  assert.throws(
    () =>
      workflow(file + '-other', 'alice', repos, { ...scope, action: 'decide', answer: 'OK', ticket: a.ticket }),
    /altered/,
  );
  decide(a.ticket, 'Cancel');
  assert.throws(() => decide(a.ticket), /already recorded/);
  assert.deepEqual(call({ action: 'history' }), {
    scope: ['alice', 'expo/expo', 'reviewer', 'sdk-duty'],
    current: { version: 0, steps: [] },
    history: [],
  });
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare('SELECT * FROM workflow_receipts').all();
    assert.equal(rows.length, 1);
    assert.deepEqual(Object.keys(rows[0]), ['digest', 'answer']);
    assert.equal(rows[0].answer, 'Cancel');
  } finally {
    db.close();
  }
  const b = preview(proposal);
  const competing = preview({ ...proposal, steps: ['review'] });
  const first = decide(b.ticket);
  assert.ok('authority' in first && first.authority === 'none' && first.replay === false);
  assert.deepEqual(decide(b.ticket), { ...first, replay: true });
  assert.throws(() => decide(competing.ticket), /Workflow changed/);
  chmodSync(file, 0o644);
  assert.throws(() => call({ action: 'history' }), /private workflow/);
});

test('using a plan requires the same live target and head, rollback and disable append new versions', (t) => {
  const { call, preview, decide } = fixture(t);
  decide(preview(proposal).ticket);
  const use = preview({ action: 'suggest', ...pr });
  assert.throws(() => decide(use.ticket), /head/);
  assert.throws(() => decide(use.ticket, 'OK', { ...pr, ref: 'expo/expo#43' }), /PR changed/);
  assert.throws(() => decide(use.ticket, 'OK', { ...pr, head: 'b'.repeat(40) }), /PR changed/);
  const used = decide(use.ticket, 'OK', { ...pr, ref: 'https://github.com/expo/expo/pull/42' });
  assert.ok('authority' in used && used.authority === 'none');
  const update = preview({ ...proposal, steps: ['review'] });
  assert.deepEqual(update.current.steps, proposal.steps);
  decide(update.ticket);
  const outdated = preview({ action: 'suggest', ...pr });
  const restore = preview({ action: 'rollback', version: 1 });
  assert.equal(restore.current.version, 2);
  assert.equal(restore.offer.plan.version, 3);
  decide(restore.ticket);
  assert.throws(() => decide(outdated.ticket, 'OK', pr), /Workflow changed/);
  const restored = preview({ action: 'suggest', ...pr });
  assert.deepEqual(restored.offer.plan.steps, proposal.steps);
  decide(preview({ action: 'rollback', version: 0 }).ticket);
  assert.throws(() => decide(restored.ticket, 'OK', pr), /Workflow changed/);
  const history = call({ action: 'history' });
  assert.ok(history.history);
  assert.deepEqual(
    history.history.map((p) => p.version),
    [1, 2, 3, 4],
  );
  assert.deepEqual(history.current, { version: 4, restoredFrom: 0, steps: [] });
  assert.ok('suggestion' in call({ action: 'suggest', ...pr }));
});

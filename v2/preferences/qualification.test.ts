import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runLocal } from '../client/workspace.js';
import { PlanningStore } from '../core/planning.js';
import { rules } from './rules.js';

test('a project override, declined change and rollback leave published rules intact until explicitly installed', t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'preferences-trial-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, 'planning.sqlite');
  const repo = 'sample/app';
  const store = PlanningStore.create(file);
  try {
    store.apply({ action: 'create-space', operation: 'trial', spaceId: 'trial', title: 'Trial', repositories: [repo] });
  } finally {
    store.close();
  }

  function prefs(scope: string, ...args: string[]) {
    const result = runLocal([file, '--space', 'trial', 'prefs', scope, ...args], { HOME: home });
    assert.ok('data' in result);
    return JSON.parse(JSON.stringify(result.data));
  }
  function decide(scope: string, offer: { ticket: string }, answer: 'OK' | 'Cancel') {
    return prefs(scope, 'decide', offer.ticket, answer);
  }
  function install() {
    const preview = prefs('global', 'preview-install');
    prefs('global', 'install', preview.digest);
  }
  const files = ['.codex/AGENTS.md', '.claude/CLAUDE.md', '.gemini/AGENTS.md'];
  const read = () => files.map(path => readFileSync(join(home, path), 'utf8'));

  decide('global', prefs('global', 'propose', 'questions', 'widget'), 'OK');
  install();
  const original = read();
  for (const block of original) {
    assert.match(block, /native question widget for simple decisions when available, otherwise numbered text/);
    assert.match(block, /Wait until I am ready before opening the widget/);
  }

  const override = prefs(repo, 'propose', 'questions', 'text');
  assert.equal(override.changes[0].inherited, rules.questions.widget);
  decide(repo, override, 'OK');
  assert.throws(() => prefs(repo, 'preview-install'));
  const edit = prefs('global', 'propose', 'questions', 'text');
  decide('global', edit, 'Cancel');
  assert.throws(() => decide('global', edit, 'OK'), /already recorded/);
  assert.equal(prefs('global', 'history').current.version, 1);
  assert.deepEqual(read(), original);

  const stale = prefs(repo, 'rollback', '0');
  decide('global', prefs('global', 'propose', 'questions', 'text'), 'OK');
  assert.throws(() => decide(repo, stale, 'OK'), /Preferences changed/);
  assert.deepEqual(read(), original);
  install();
  const textOnly = read();
  for (const block of textOnly) {
    assert.ok(block.includes(rules.questions.text));
    assert.doesNotMatch(block, /native question widget/);
  }

  decide('global', prefs('global', 'rollback', '1'), 'OK');
  assert.deepEqual(read(), textOnly);
  install();
  const restored = prefs(repo, 'history');
  assert.deepEqual(restored.current, { version: 1, values: { questions: 'text' } });
  assert.deepEqual(restored.inherited, { version: 3, values: { questions: 'widget' } });
  for (const block of read()) {
    assert.ok(block.includes(rules.questions.widget));
    assert.ok(!block.includes(rules.questions.text));
  }
});

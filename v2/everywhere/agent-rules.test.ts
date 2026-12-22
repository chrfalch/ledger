import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const load = (name: string) => import(new URL(name, import.meta.url).href);
const { rule, sync, check } = await load('./agent-rules.mjs');
const { preview, apply } = await load('./distribute.mjs');
type Result = { provider: string; path: string; action: string; reason?: string };
const actions = (results: Result[]) => results.map(({ provider, action }) => provider + ' ' + action);
const claude = '.claude/rules/ledger.md', codex = '.codex/AGENTS.md', gemini = '.gemini/AGENTS.md';

function fixture(t: TestContext, agents = ['.claude', '.codex', '.gemini']) {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'agent-rules-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const agent of agents) fs.mkdirSync(join(home, agent));
  const set = (name: string, text: string) => {
    fs.mkdirSync(dirname(join(home, name)), { recursive: true });
    fs.writeFileSync(join(home, name), text);
  };
  const get = (name: string) => fs.readFileSync(join(home, name), 'utf8');
  const has = (name: string) => fs.existsSync(join(home, name));
  return { home, set, get, has };
}

test('each agent gets the rule and removal leaves the original files', t => {
  const { home, set, get, has } = fixture(t);
  const own = '# Mine\r\n\r\nNo newline at the end';
  set(codex, own);
  set('.claude/CLAUDE.md', 'mine');
  set('.claude/rules/other.md', 'other');
  assert.deepEqual(actions(check(home, true)), ['claude create', 'codex update', 'antigravity create']);
  assert.equal(has(claude), false);
  sync(home, true);
  for (const path of [claude, codex, gemini]) assert.ok(get(path).includes(rule), path);
  assert.ok(get(codex).startsWith(own));
  assert.deepEqual(actions(sync(home, true)), ['claude unchanged', 'codex unchanged', 'antigravity unchanged']);
  assert.deepEqual(actions(sync(home, false)), ['claude remove', 'codex update', 'antigravity remove']);
  assert.equal(get(codex), own);
  assert.equal(get('.claude/CLAUDE.md') + get('.claude/rules/other.md'), 'mineother');
  assert.equal(has(claude) || has(gemini), false);
  assert.deepEqual(sync(home, false), []);
});

test('agents that are not installed are left out', t => {
  const { home, has } = fixture(t, ['.claude']);
  assert.deepEqual(actions(sync(home, true)), ['claude create']);
  assert.equal(has('.codex') || has('.gemini'), false);
});

test('edited, foreign and linked files are skipped without stopping the others', t => {
  const { home, set, get } = fixture(t);
  set(claude, 'my own ledger notes');
  set('dotfiles/AGENTS.md', 'linked');
  fs.symlinkSync(join(home, 'dotfiles/AGENTS.md'), join(home, codex));
  const results: Result[] = sync(home, true);
  assert.deepEqual(actions(results), ['claude skipped', 'codex skipped', 'antigravity create']);
  assert.ok(results[0].reason && results[1].reason);
  assert.equal(get(claude), 'my own ledger notes');
  assert.equal(get('dotfiles/AGENTS.md'), 'linked');
  assert.deepEqual(actions(check(home, false)), ['antigravity remove']);
  const edited = get(gemini).replace('ask me once', 'never ask');
  set(gemini, edited);
  for (const enabled of [true, false]) {
    assert.equal(sync(home, enabled).at(-1).action, 'skipped');
    assert.equal(get(gemini), edited);
  }
});

test('text added around the rule survives removal and linked folders work', t => {
  const { home, set, get, has } = fixture(t, ['.claude']);
  fs.mkdirSync(join(home, 'dotfiles/rules'), { recursive: true });
  fs.symlinkSync(join(home, 'dotfiles/rules'), join(home, '.claude/rules'));
  sync(home, true);
  assert.ok(has('dotfiles/rules/ledger.md'));
  set(claude, get(claude) + 'mine\n');
  sync(home, false);
  assert.equal(get(claude), 'mine\n');
});

test('the rule follows the file Codex reads', t => {
  const { home, set, get } = fixture(t, ['.codex']);
  set(codex, 'base\n');
  sync(home, true);
  set('.codex/AGENTS.override.md', 'temporary\n');
  sync(home, true);
  assert.equal(get(codex), 'base\n');
  assert.ok(get('.codex/AGENTS.override.md').includes(rule));
  sync(home, false);
  assert.equal(get('.codex/AGENTS.override.md'), 'temporary\n');
});

test('preferences and the rule share a machine in either order', t => {
  const { home, set, get } = fixture(t);
  const prefs = (block: string) => apply(home, {}, block, preview(home, {}, block).digest);
  set(codex, 'mine\n');
  sync(home, true);
  prefs('Be brief.');
  sync(home, true);
  assert.ok(preview(home, {}, 'Be brief.').targets.every((item: Result) => item.action === 'unchanged'));
  assert.ok(check(home, true).every((item: Result) => item.action === 'unchanged'));
  sync(home, false);
  assert.ok(get(codex).includes('Be brief.'));
  sync(home, true);
  prefs('');
  assert.ok(get(codex).includes(rule));
  sync(home, false);
  assert.equal(get(codex), 'mine\n');
});

test('the installer adds the rule for planners only, and opting out or rolling back removes it', t => {
  const { home, get, has } = fixture(t, ['.codex']);
  const run = (path: string, ...args: string[]) => {
    const result = spawnSync(process.execPath, [path, ...args], { cwd: home, env: { HOME: home }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const installer = join(import.meta.dirname, 'install.mjs');
  const install = (...flags: string[]) =>
    run(installer, '--url', 'https://canvas.example.ts.net:8444', '--space', 'pilot', ...flags);
  const doctor = () => actions(run(join(home, '.local/bin/ledger-v2'), 'doctor').agentRules);
  assert.deepEqual(install().agentRules, []);
  assert.equal(has(claude), false);
  assert.deepEqual(actions(install('--all-spaces-planning').agentRules), ['claude create', 'codex create']);
  assert.deepEqual(doctor(), ['claude unchanged', 'codex unchanged']);
  fs.rmSync(join(home, claude));
  assert.deepEqual(doctor(), ['claude create', 'codex unchanged']);
  const again = install('--all-spaces-planning');
  assert.equal(again.unchanged, true);
  assert.ok(get(claude).includes(rule));
  install('--all-spaces-planning', '--no-agent-rules');
  assert.equal(has(claude) || has(codex), false);
  assert.deepEqual(doctor(), []);
  assert.deepEqual(actions(run(installer, '--rollback').agentRules), ['claude create', 'codex create']);
  assert.deepEqual(actions(run(installer, '--rollback').agentRules), ['claude remove', 'codex remove']);
  assert.equal(run(installer, '--rollback').active, false);
});

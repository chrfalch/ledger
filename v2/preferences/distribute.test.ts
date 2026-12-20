import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';

const { preview, apply } = await import(new URL('../everywhere/distribute.mjs', import.meta.url).href);
const block = 'Ask short questions.\nOffer a recommendation first.';
function fixture(t: TestContext) {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'rules-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  function set(name: string, value: string) {
    const path = join(home, name);
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(path, value, { mode: 0o640 });
    fs.chmodSync(path, 0o640);
    return path;
  }
  const plan = (text = block, env = {}) => preview(home, env, text);
  const publish = (text = block, env = {}) => apply(home, env, text, plan(text, env).digest);
  return { home, set, plan, publish };
}
test('preview has no effects and changing instructions or files invalidates consent', (t) => {
  const { home, set, plan, publish } = fixture(t);
  const draft = plan();
  assert.deepEqual(fs.readdirSync(home), []);
  assert.throws(() => apply(home, {}, 'different', draft.digest), /Stale/);
  const prior = set('.codex/AGENTS.md', 'prior text');
  assert.throws(() => apply(home, {}, block, draft.digest), /Stale/);
  assert.ok(!JSON.stringify(plan()).includes('prior text'));
  const installed = publish();
  assert.deepEqual(
    installed.targets.map((r: { action: string }) => r.action),
    ['update', 'create', 'create'],
  );
  assert.equal(fs.statSync(prior).mode & 0o777, 0o640);
  const other = join(home, '.gemini/AGENTS.md');
  assert.equal(fs.statSync(other).mode & 0o777, 0o600);
  fs.appendFileSync(other, 'later text\n');
  assert.ok(plan().targets.every((r: { action: string }) => r.action === 'unchanged'));
  publish('new rule');
  assert.equal(fs.readFileSync(prior, 'utf8').includes(block), false);
  publish('');
  assert.equal(fs.readFileSync(prior, 'utf8'), 'prior text');
  assert.equal(fs.readFileSync(other, 'utf8'), 'later text\n');
  assert.equal(fs.existsSync(join(home, '.claude/CLAUDE.md')), false);
});
test('effective homes, precedence, alternate global rules and drift', (t) => {
  const { home, set, plan, publish } = fixture(t);
  const env = { CODEX_HOME: join(home, 'cx'), CLAUDE_CONFIG_DIR: join(home, 'cl') };
  const lower = set('cx/AGENTS.md', 'base');
  const override = set('cx/AGENTS.override.md', '  ');
  assert.equal(plan(block, env).targets[0].path, lower);
  fs.writeFileSync(override, 'override');
  publish(block, env);
  assert.equal(fs.readFileSync(lower, 'utf8'), 'base');
  assert.ok(fs.readFileSync(join(home, 'cl/CLAUDE.md'), 'utf8').includes(block));
  fs.writeFileSync(override, fs.readFileSync(override, 'utf8').replace('recommendation', 'wrong'));
  assert.throws(() => plan('', env), /drift/);
  assert.throws(() => plan(block, { GEMINI_HOME: home }), /GEMINI_HOME/);
  set('.gemini/GEMINI.md', 'override');
  assert.throws(() => plan(), /alternate/);
});
test('reject shadowing or redirecting an existing managed file', (t) => {
  const { home, set, plan, publish } = fixture(t);
  publish();
  const hidden = set('.codex/AGENTS.override.md', 'different');
  assert.throws(() => plan(), /override/);
  fs.unlinkSync(hidden);
  fs.symlinkSync(join(home, '.codex/AGENTS.md'), hidden);
  assert.throws(() => plan(), /regular/);
  fs.unlinkSync(hidden);
  const link = join(home, 'link');
  fs.symlinkSync(join(home, '.codex'), link);
  assert.throws(() => plan(block, { CODEX_HOME: link }), /symlink/);
});
test('partial install rolls back unrelated bytes and modes, then retries cleanly', (t) => {
  const { home, set, publish } = fixture(t);
  const original = set('.codex/AGENTS.md', 'mine\r\n');
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (source: string, target: string) => {
    if (target.endsWith('.gemini/AGENTS.md')) throw Error('no space');
    rename(source, target);
  });
  assert.throws(() => publish(), /no space.*Rolled back/);
  assert.equal(fs.readFileSync(original, 'utf8'), 'mine\r\n');
  assert.equal(fs.statSync(original).mode & 0o777, 0o640);
  assert.deepEqual(fs.readdirSync(home), ['.codex']);
  mock.mock.restore();
  assert.ok(publish().applied);
});
test('rollback retains a concurrent edit and reports its path', (t) => {
  const { home, publish } = fixture(t);
  const rename = fs.renameSync;
  const first = join(home, '.codex/AGENTS.md');
  t.mock.method(fs, 'renameSync', (source: string, target: string) => {
    if (target.endsWith('CLAUDE.md')) {
      fs.appendFileSync(first, 'user edit');
      throw Error('failure');
    }
    rename(source, target);
  });
  assert.throws(() => publish(), /Rollback incomplete.*AGENTS.md/);
  assert.ok(fs.readFileSync(first, 'utf8').endsWith('user edit'));
});
test('a second machine requires its own approval and interrupted publication can resume', (t) => {
  const one = fixture(t),
    two = fixture(t);
  const published = one.publish();
  assert.throws(() => apply(two.home, {}, block, published.digest), /Stale/);
  const partial = two.set('.codex/AGENTS.md', fs.readFileSync(published.targets[0].path, 'utf8'));
  const snapshot = fs.readFileSync(partial);
  const after = two.publish();
  assert.deepEqual(
    after.targets.map((r: { action: string }) => r.action),
    ['unchanged', 'create', 'create'],
  );
  assert.deepEqual(fs.readFileSync(partial), snapshot);
  two.publish('');
  assert.ok(fs.existsSync(published.targets[0].path));
});

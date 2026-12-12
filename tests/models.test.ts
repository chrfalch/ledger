import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildRules } from '../tools/build-rules.js';
import { MODELS } from '../tools/deploy.js';
import { MODEL as EVAL_MODEL } from '../tools/eval-rules.js';
import { usdCost, type Usage } from '../tools/ledger/cost.js';
import { parseDispatchSettings } from '../tools/ledger/settings.js';
import { currentModels, defaultModel, loadRegistry, modelNamed, modelWithId, prices, REGISTRY_FILE } from '../tools/models.js';
import { freshHome, REPO } from './helpers.js';

const CURRENT = ['gpt-6-luna', 'haiku-5.5', 'gpt-6.2-sol', 'sonnet-5.5', 'gemini-4-neon', 'opus-5.5', 'gpt-6.3-astra', 'fable-5.2'];
const RETIRED = ['gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-6-astra', 'fable-5.1', 'haiku-4.5', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-argon'];
const AGENTS = ['researcher', 'runner', 'ui-runner', 'opus-implementer', 'fable-implementer', 'sol-implementer', 'astra-implementer', 'astra-reviewer', 'codex-runner', 'reviewer'];

type Json = { models: Record<string, unknown>[]; agents: Record<string, Record<string, unknown>>; defaults: Record<string, unknown> };

/** A copy of the real registry with `change` applied, written to a temp file; gives its path. */
function changedCopy(t: TestContext, change: (json: Json) => void): string {
  const json: Json = JSON.parse(readFileSync(REGISTRY_FILE, 'utf8'));
  change(json);
  const file = path.join(freshHome(t), 'models.json');
  writeFileSync(file, JSON.stringify(json, null, 2));
  return file;
}

const entry = (json: Json, name: string): Record<string, unknown> => {
  const found = json.models.find((model) => model.name === name);
  assert.ok(found, `no model ${name} in the registry`);
  return found;
};

test('the registry file sits next to the loader in tools/', () => {
  assert.equal(REGISTRY_FILE, path.join(REPO, 'tools/models.json'));
});

test('the loader accepts the real registry: current and retired models, every agent, and the defaults', () => {
  const registry = loadRegistry();
  assert.deepEqual(currentModels(registry).map((model) => model.name), CURRENT);
  assert.deepEqual(registry.models.filter((model) => model.status === 'retired').map((model) => model.name), RETIRED);
  assert.deepEqual(Object.keys(registry.agents).sort(), [...AGENTS].sort());
  assert.equal(modelNamed(registry, 'opus-5.5')?.id, 'claude-opus-5-5');
  assert.equal(modelWithId(registry, 'claude-haiku-5-5')?.name, 'haiku-5.5');
  assert.equal(modelNamed(registry, 'gpt-6.1-sol')?.replacedBy, 'gpt-6.2-sol');
  assert.equal(modelNamed(registry, 'no-such-model'), undefined);
  assert.equal(defaultModel(registry, 'dispatch').name, 'opus-5.5');
  assert.equal(defaultModel(registry, 'eval').name, 'opus-5.5');
});

test('the agents in the registry are the files in agents/, with the model and effort of their frontmatter', () => {
  const registry = loadRegistry();
  for (const [name, agent] of Object.entries(registry.agents)) {
    const text = readFileSync(path.join(REPO, 'agents', `${name}.md`), 'utf8');
    assert.match(text, new RegExp(`^model: ${modelNamed(registry, agent.model)?.id}$`, 'm'), name);
    const effort = /^effort: (.+)$/m.exec(text)?.[1] ?? null;
    assert.equal(agent.effort, effort, name);
  }
});

const REFUSED: [string, RegExp, (json: Json) => void][] = [
  ['two models with one name', /two models are named "opus-5\.5"/, (json) => json.models.push({ ...entry(json, 'opus-5.5'), id: 'claude-other' })],
  ['two models with one id', /two models have the id "claude-opus-5-5"/, (json) => json.models.push({ ...entry(json, 'opus-5.5'), name: 'opus-other' })],
  ['a replacedBy naming no model', /"gpt-6\.1-sol".*replacedBy names "gpt-9", which is not in models/, (json) => { entry(json, 'gpt-6.1-sol').replacedBy = 'gpt-9'; }],
  ['a replacedBy naming a retired model', /"gpt-6\.1-sol".*replacedBy names "fable-5\.1", which is retired/, (json) => { entry(json, 'gpt-6.1-sol').replacedBy = 'fable-5.1'; }],
  ['a replacedBy on a current model', /"opus-5\.5" is current, so it has no replacedBy/, (json) => { entry(json, 'opus-5.5').replacedBy = 'fable-5.2'; }],
  ['an agent naming an unknown model', /agent "runner".*names "sonnet-9", which is not in models/, (json) => { json.agents.runner.model = 'sonnet-9'; }],
  ['an agent naming a retired model', /agent "runner".*names "haiku-4\.5", which is retired/, (json) => { json.agents.runner.model = 'haiku-4.5'; }],
  ['an engine naming an unknown model', /agent "codex-runner".*names "gpt-9", which is not in models/, (json) => { json.agents['codex-runner'].engines = ['gpt-6.2-sol', 'gpt-9']; }],
  ['an engine naming a retired model', /agent "sol-implementer".*names "gpt-6\.1-sol", which is retired/, (json) => { json.agents['sol-implementer'].engines = ['gpt-6.1-sol']; }],
  ['a negative price rate', /"sonnet-5\.5".*price\.output must not be negative/, (json) => { entry(json, 'sonnet-5.5').price = { input: 2, output: -10, cacheRead: 0.1 }; }],
  ['a negative cache write factor', /defaults\.cacheWrite\.1h must not be negative/, (json) => { json.defaults.cacheWrite = { '5m': 1.25, '1h': -2 }; }],
  ['an unknown provider', /"opus-5\.5".*provider must be anthropic, openai or google, not "meta"/, (json) => { entry(json, 'opus-5.5').provider = 'meta'; }],
  ['an unknown status', /"opus-5\.5".*status must be current or retired, not "beta"/, (json) => { entry(json, 'opus-5.5').status = 'beta'; }],
  ['a default naming a retired model', /defaults\.dispatch names "fable-5\.1", which is retired/, (json) => { json.defaults.dispatch = 'fable-5.1'; }],
  ['a misspelt field', /"opus-5\.5".*has no field "replacdBy"/, (json) => { entry(json, 'opus-5.5').replacdBy = 'fable-5.2'; }],
];

for (const [what, message, change] of REFUSED) {
  test(`the loader refuses ${what}, naming the file`, (t) => {
    const file = changedCopy(t, change);
    assert.throws(() => loadRegistry(file), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(file), error.message);
      assert.match(error.message, message);
      return true;
    });
  });
}

test('the loader refuses a file that is not JSON, naming the file', (t) => {
  const file = path.join(freshHome(t), 'models.json');
  writeFileSync(file, '{ "models": [');
  assert.throws(() => loadRegistry(file), (error: unknown) => error instanceof Error && error.message.includes(file));
});

const NONE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
const MILLION = 1_000_000;

test('usdCost prices every priced current model at the rates of the registry', () => {
  const registry = loadRegistry();
  const priced = prices(registry);
  assert.deepEqual([...priced.keys()].sort(), ['claude-fable-5-2', 'claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5']);
  const { cacheWrite } = registry.defaults;
  for (const [id, price] of priced) {
    // Below every longPrompt threshold.
    assert.equal(usdCost(id, { ...NONE, input: 1000 }), (1000 * price.input) / MILLION, id);
    assert.equal(usdCost(id, { ...NONE, output: 1000 }), (1000 * price.output) / MILLION, id);
    assert.equal(usdCost(`${id}-20261103`, { ...NONE, cacheRead: 1000 }), (1000 * price.cacheRead) / MILLION, id);
    assert.equal(usdCost(id, { ...NONE, cacheWrite5m: 1000 }), (1000 * price.input * cacheWrite['5m']) / MILLION, id);
    assert.equal(usdCost(id, { ...NONE, cacheWrite1h: 1000 }), (1000 * price.input * cacheWrite['1h']) / MILLION, id);
  }
  const haiku = priced.get('claude-haiku-5-5');
  assert.ok(haiku?.longPrompt);
  const long = usdCost('claude-haiku-5-5', { ...NONE, input: haiku.longPrompt.over + 1 });
  assert.ok(Math.abs((long ?? 0) - ((haiku.longPrompt.over + 1) * haiku.input * haiku.longPrompt.factor) / MILLION) < 1e-12, String(long));
});

test('usdCost has no price for an unknown, unpriced or retired model', () => {
  for (const model of ['claude-unknown-1', 'gpt-6.2-sol', 'claude-haiku-4-5']) assert.equal(usdCost(model, { ...NONE, input: MILLION }), undefined, model);
});

/** buildRules on an empty rules folder: 0 when it knows every feature, 1 when it names an unknown one. */
function buildsWith(t: TestContext, features: string[]): number {
  t.mock.method(console, 'error', () => {});
  const home = freshHome(t);
  const src = path.join(home, 'src');
  mkdirSync(src);
  return buildRules({ src, out: path.join(home, 'out'), features: features.join(','), quiet: true });
}

test('the build-rules vocabulary holds every current model and no retired one', (t) => {
  assert.equal(buildsWith(t, [...CURRENT, 'codex', 'antigravity', 't3']), 0);
  for (const retired of RETIRED) assert.equal(buildsWith(t, [retired]), 1, retired);
});

test('build-rules --vocabulary reads the registry next to it from any working folder', (t) => {
  const tsx = import.meta.resolve('tsx');
  const result = spawnSync(process.execPath, ['--import', tsx, path.join(REPO, 'tools/build-rules.ts'), '--vocabulary'], { cwd: freshHome(t), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const vocabulary = result.stdout.trim().split(' ');
  for (const name of CURRENT) assert.ok(vocabulary.includes(name), name);
  for (const name of RETIRED) assert.ok(!vocabulary.includes(name), name);
});

test('deploy keeps every current model by default, in registry order', () => {
  assert.equal(MODELS, CURRENT.join(','));
});

test('the default dispatch model and the eval model are the ids of the registry defaults', () => {
  const registry = loadRegistry();
  assert.equal(parseDispatchSettings({}, 'test').model, defaultModel(registry, 'dispatch').id);
  assert.equal(EVAL_MODEL, defaultModel(registry, 'eval').id);
  assert.equal(EVAL_MODEL, 'claude-opus-5-5');
});

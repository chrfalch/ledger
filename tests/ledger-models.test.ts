import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fakeClock, home, runInProcessWith, type Ran } from './ledger-core-fixtures.js';
import { REPO, snapshot } from './helpers.js';
import { prices, registryFrom } from '../tools/models.js';

const CURRENT = ['gpt-6-luna', 'haiku-5.5', 'gpt-6.2-sol', 'sonnet-5.5', 'gemini-4-neon', 'opus-5.5', 'gpt-6.3-astra', 'fable-5.2'];
const ROUTING = 'notes/model-routing.md';

type Fixture = { root: string; models: (...args: string[]) => Promise<Ran>; read: (file: string) => string; write: (file: string, text: string) => void; edit: (file: string, from: string | RegExp, to: string) => void };

/** A ledger repo of copies of the real registry, agents, rules and notes. */
function fixture(t: TestContext, today = '2026-12-12'): Fixture {
  const h = home(t);
  const root = path.join(h, 'ledger');
  mkdirSync(path.join(root, 'tools'), { recursive: true });
  cpSync(path.join(REPO, 'tools/models.json'), path.join(root, 'tools/models.json'));
  for (const folder of ['agents', 'rules', 'notes']) cpSync(path.join(REPO, folder), path.join(root, folder), { recursive: true });
  const clock = fakeClock(`${today}T12:00:00`);
  const read = (file: string): string => readFileSync(path.join(root, file), 'utf8');
  const write = (file: string, text: string): void => writeFileSync(path.join(root, file), text);
  return {
    root,
    models: (...args) => runInProcessWith(h, h, { clock }, 'models', ...args, '--root', root),
    read,
    write,
    edit: (file, from, to) => {
      const before = read(file);
      const after = before.replace(from, to);
      assert.notEqual(after, before, `${String(from)} is not in ${file}`);
      write(file, after);
    },
  };
}

const registryOf = (f: Fixture) => JSON.parse(f.read('tools/models.json')) as {
  models: { name: string; status: string; replacedBy?: string; price?: Record<string, number>; rank?: Record<string, unknown> }[];
  agents: Record<string, { model: string; effort: string | null; engines?: string[] }>;
  defaults: { pricesAsOf: string };
};

const lineOf = (text: string, needle: string): number => text.split('\n').findIndex((line) => line.includes(needle)) + 1;

function assertDrift(ran: Ran, ...where: string[]): void {
  assert.equal(ran.status, 1, ran.stdout + ran.stderr);
  for (const place of where) assert.match(ran.stdout, new RegExp(`^${place.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: `, 'm'), ran.stdout);
}

async function assertChecks(f: Fixture): Promise<void> {
  const check = await f.models('check');
  assert.equal(check.status, 0, check.stdout + check.stderr);
}

async function assertDryRun(t: TestContext, args: string[], changed: string[]): Promise<void> {
  const f = fixture(t);
  const before = snapshot(f.root);
  const ran = await f.models('update', ...args, '--dry-run');
  assert.equal(ran.status, 0, ran.stderr);
  for (const file of changed) {
    assert.match(ran.stdout, new RegExp(`^--- a/${file}\n\\+\\+\\+ b/${file}\n@@ -\\d+(,\\d+)? \\+\\d+(,\\d+)? @@`, 'm'), ran.stdout);
  }
  assert.deepEqual([...ran.stdout.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((match) => match[1]).sort(), [...changed].sort());
  assert.deepEqual(snapshot(f.root), before);
}

test('models list prints each current model with its id, provider, price and agents', async (t) => {
  const f = fixture(t);
  const ran = await f.models('list');
  assert.equal(ran.status, 0, ran.stderr);
  const lines = ran.stdout.trimEnd().split('\n');
  assert.deepEqual(
    CURRENT.map((name) => lines.findIndex((line) => line.startsWith(`${name} `))).every((index, i, all) => index > 0 && (i === 0 || index > all[i - 1])),
    true,
    ran.stdout,
  );
  const opus = lines.find((line) => line.startsWith('opus-5.5 '));
  assert.match(opus ?? '', /claude-opus-5-5 +anthropic +4 \/ 20 \/ 0\.2 +researcher, ui-runner, opus-implementer, reviewer$/);
  assert.match(lines.find((line) => line.startsWith('gpt-6.2-sol ')) ?? '', /gpt-6\.2-sol +openai +none +sol-implementer, codex-runner$/);
  assert.doesNotMatch(ran.stdout, /fable-5\.1/);
});

test('models list --retired adds each retired model and what replaced it', async (t) => {
  const f = fixture(t);
  const ran = await f.models('list', '--retired');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /^fable-5\.1 +claude-fable-5-1 +anthropic +replaced by fable-5\.2$/m);
  assert.match(ran.stdout, /^gemini-4-carbon +gemini-4-carbon +google +not replaced$/m);
});

test('models list --json prints a stable view, with retired models only under --retired', async (t) => {
  const f = fixture(t);
  const current = JSON.parse((await f.models('list', '--json')).stdout);
  assert.equal(current.ok, true);
  assert.deepEqual(
    current.models.map((model: { name: string }) => model.name),
    CURRENT,
  );
  assert.deepEqual(current.models.find((model: { name: string }) => model.name === 'opus-5.5'), {
    name: 'opus-5.5',
    id: 'claude-opus-5-5',
    provider: 'anthropic',
    status: 'current',
    price: { input: 4, output: 20, cacheRead: 0.2 },
    agents: ['researcher', 'ui-runner', 'opus-implementer', 'reviewer'],
  });
  assert.equal(current.models.find((model: { name: string }) => model.name === 'gpt-6-luna').price, null);
  const all = JSON.parse((await f.models('list', '--retired', '--json')).stdout);
  assert.deepEqual(all.models.find((model: { name: string }) => model.name === 'fable-5.1'), {
    name: 'fable-5.1',
    id: 'claude-fable-5-1',
    provider: 'anthropic',
    status: 'retired',
    replacedBy: 'fable-5.2',
    price: null,
    agents: [],
  });
  assert.equal(all.models.find((model: { name: string }) => model.name === 'gemini-4-carbon').replacedBy, null);
});

test('models check passes on an unchanged copy of the repo', async (t) => {
  const f = fixture(t);
  const ran = await f.models('check');
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.equal(ran.stdout, 'ok\n');
  const json = await f.models('check', '--json');
  assert.deepEqual(JSON.parse(json.stdout), { ok: true, drift: [] });
});

test('models check passes on the real repo, found from the working folder or named by --root', async (t) => {
  const h = home(t);
  const named = await runInProcessWith(h, h, {}, 'models', 'check', '--root', REPO);
  assert.equal(named.status, 0, named.stdout + named.stderr);
  const found = await runInProcessWith(h, path.join(REPO, 'tools'), {}, 'models', 'check');
  assert.equal(found.status, 0, found.stdout + found.stderr);
});

test('models check exits 2 when the root has no registry', async (t) => {
  const f = fixture(t);
  rmSync(path.join(f.root, 'tools/models.json'));
  for (const args of [['check'], ['list'], ['update', 'price', 'opus-5.5', '--price', '1,2,3']]) {
    const ran = await f.models(...args);
    assert.equal(ran.status, 2, args.join(' '));
    assert.match(ran.stderr, /has no tools\/models\.json/);
  }
});

test('models check finds agent files and frontmatter that differ from the registry', async (t) => {
  const f = fixture(t);
  f.edit('agents/runner.md', 'model: claude-sonnet-5-5', 'model: claude-opus-5-5');
  f.edit('agents/ui-runner.md', 'model: claude-opus-5-5\n', 'model: claude-opus-5-5\neffort: high\n');
  f.edit('agents/reviewer.md', 'effort: medium', 'effort: high');
  f.edit('agents/researcher.md', 'effort: medium\n', '');
  rmSync(path.join(f.root, 'agents/codex-runner.md'));
  f.write('agents/stray.md', '---\nname: stray\nmodel: claude-opus-5-5\n---\n');
  const ran = await f.models('check');
  assertDrift(
    ran,
    `agents/runner.md:${lineOf(f.read('agents/runner.md'), 'model:')}`,
    `agents/ui-runner.md:${lineOf(f.read('agents/ui-runner.md'), 'effort:')}`,
    `agents/reviewer.md:${lineOf(f.read('agents/reviewer.md'), 'effort:')}`,
    `agents/researcher.md:${lineOf(f.read('agents/researcher.md'), 'model:')}`,
    'agents/codex-runner.md',
    'agents/stray.md:1',
  );
  const json = JSON.parse((await f.models('check', '--json')).stdout);
  assert.equal(json.ok, false);
  assert.equal(json.drift.length, 6);
});

test('models check finds Codex -m flags and description prefixes that differ from the engines', async (t) => {
  const f = fixture(t);
  const sol = 'agents/sol-implementer.md';
  f.write(sol, f.read(sol).replaceAll('-m gpt-6.2-sol', '-m gpt-6.3-astra'));
  f.edit('agents/astra-reviewer.md', '`gpt-6.3:`', '`gpt-6:`');
  const ran = await f.models('check');
  assertDrift(ran, `${sol}:${lineOf(f.read(sol), '-m gpt-6.3-astra')}`, `agents/astra-reviewer.md:${lineOf(f.read('agents/astra-reviewer.md'), 'description:')}`);
  assert.match(ran.stdout, /sol-implementer\.md:\d+: .*gpt-6\.2-sol/);
});

test('models check finds a rank table that differs from the registry, or no rank table', async (t) => {
  const f = fixture(t);
  f.edit(ROUTING, '| fable-5.2   | 4    | 10 ', '| fable-5.2   | 5    | 10 ');
  assertDrift(await f.models('check'), `${ROUTING}:${lineOf(f.read(ROUTING), '| fable-5.2 ')}`);
  f.edit(ROUTING, '| fable-5.2   | 5    | 10 ', '| fable-5.2   | 4    | 10 ');
  await assertChecks(f);
  f.edit(ROUTING, '<!-- /models:rank -->\n', '');
  assertDrift(await f.models('check'), ROUTING);
});

test('models check finds needs tags that name a retired model or no known name', async (t) => {
  const f = fixture(t);
  const rule = 'rules/70-context.md';
  f.write(rule, `${f.read(rule)}<!-- needs: opus-5.5, gpt-7-nova -->\nNova\n<!-- /needs -->\n<!-- needs: haiku-4.5 -->\nOld\n<!-- /needs -->\n`);
  const text = f.read(rule);
  const ran = await f.models('check');
  assertDrift(ran, `${rule}:${lineOf(text, 'gpt-7-nova')}`, `${rule}:${lineOf(text, 'needs: haiku-4.5')}`);
  assert.match(ran.stdout, /gpt-7-nova/);
});

test('models check finds a retired name or id as a whole word, outside the rationale', async (t) => {
  const f = fixture(t);
  const rule = 'rules/70-context.md';
  const notes = 'notes/delegation.md';
  f.write(rule, `${f.read(rule)}Ask fable-5.2, not fable-5.1x or gpt-6.1-sol-mini.\n`);
  f.write('notes/model-routing-rationale.md', `${f.read('notes/model-routing-rationale.md')}Once fable-5.1.\n`);
  await assertChecks(f);
  f.write(rule, `${f.read(rule)}Never fable-5.1.\n`);
  f.write(notes, `${f.read(notes)}The id was claude-haiku-4-5, once.\n`);
  assertDrift(await f.models('check'), `${rule}:${lineOf(f.read(rule), 'Never fable-5.1.')}`, `${notes}:${lineOf(f.read(notes), 'claude-haiku-4-5')}`);
});

test('models update add --dry-run prints a diff and changes no file', async (t) => {
  await assertDryRun(t, ['add', 'gpt-6.3-sol', '--id', 'gpt-6.3-sol', '--provider', 'openai', '--requires', 'codex', '--rank', '7,9,7', '--note', 'Codex plan', '--after', 'gpt-6.2-sol'], ['tools/models.json', ROUTING]);
});

test('models update add writes the model and its rank row, after which check passes', async (t) => {
  const f = fixture(t);
  const ran = await f.models('update', 'add', 'nova-1', '--id', 'claude-nova-1', '--provider', 'anthropic', '--price', '1,5,0.1', '--rank', '6,8,-', '--rank-needs', 't3', '--after', 'sonnet-5.5');
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  const registry = registryOf(f);
  const names = registry.models.map((model) => model.name);
  assert.equal(names.indexOf('nova-1'), names.indexOf('sonnet-5.5') + 1);
  assert.deepEqual(registry.models[names.indexOf('nova-1')].price, { input: 1, output: 5, cacheRead: 0.1 });
  const table = f.read(ROUTING);
  assert.match(table, /<!-- needs: sonnet-5\.5 -->\n\| sonnet-5\.5 .*\n<!-- \/needs -->\n<!-- needs: nova-1, t3 -->\n\| nova-1      \| 6    \| 8            \| —     \|                                        \|\n<!-- \/needs -->\n/);
  await assertChecks(f);
});

test('models update add without --after puts the model after the last current model', async (t) => {
  const f = fixture(t);
  assert.equal((await f.models('update', 'add', 'nova-1', '--id', 'nova-1', '--provider', 'google')).status, 0);
  const names = registryOf(f).models.map((model) => model.name);
  assert.equal(names.indexOf('nova-1'), names.indexOf('fable-5.2') + 1);
});

test('models update price --dry-run prints a diff and changes no file', async (t) => {
  await assertDryRun(t, ['price', 'opus-5.5', '--price', '5,25,0.25'], ['tools/models.json']);
});

test('models update price sets the price and pricesAsOf, today by default', async (t) => {
  const f = fixture(t, '2026-12-01');
  assert.equal((await f.models('update', 'price', 'haiku-5.5', '--price', '0.2,1,0.02')).status, 0);
  let registry = registryOf(f);
  assert.deepEqual(registry.models.find((model) => model.name === 'haiku-5.5')?.price, { input: 0.2, output: 1, cacheRead: 0.02, longPrompt: { over: 100000, factor: 5 } });
  assert.equal(registry.defaults.pricesAsOf, '2026-12-01');
  assert.equal((await f.models('update', 'price', 'opus-5.5', '--price', '5,25,0.25', '--as-of', '2026-11-30')).status, 0);
  registry = registryOf(f);
  assert.equal(registry.defaults.pricesAsOf, '2026-11-30');
  assert.match(f.read('tools/models.json'), /\n}\n$/);
});

test('models update writes the registry back byte for byte when nothing changes', async (t) => {
  const f = fixture(t, '2026-11-03');
  const ran = await f.models('update', 'price', 'opus-5.5', '--price', '4,20,0.2', '--dry-run');
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, 'No change.\n');
});

test('models update retire --dry-run prints a diff and changes no file', async (t) => {
  await assertDryRun(t, ['retire', 'gpt-6-luna', '--replaced-by', 'gpt-6.2-sol'], ['tools/models.json', ROUTING, 'agents/codex-runner.md']);
});

test('models update retire moves agents and defaults, rewrites names and ids, and check passes', async (t) => {
  const f = fixture(t);
  const rule = 'rules/70-context.md';
  f.write(rule, `${f.read(rule)}Use gpt-6.2-sol. Its id is gpt-6.2-sol; not gpt-6.2-sol-mini.\n`);
  const rationale = f.read('notes/model-routing-rationale.md');
  const ran = await f.models('update', 'retire', 'gpt-6.2-sol', '--replaced-by', 'gpt-6.3-astra');
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  const registry = registryOf(f);
  const sol = registry.models.find((model) => model.name === 'gpt-6.2-sol');
  assert.deepEqual([sol?.status, sol?.replacedBy, sol?.rank], ['retired', 'gpt-6.3-astra', undefined]);
  assert.equal(registry.models.find((model) => model.name === 'gpt-6.1-sol')?.replacedBy, 'gpt-6.3-astra');
  assert.deepEqual(registry.agents['sol-implementer'].engines, ['gpt-6.3-astra']);
  assert.deepEqual(registry.agents['codex-runner'].engines, ['gpt-6.3-astra', 'gpt-6-luna']);
  assert.match(f.read(rule), /Use gpt-6\.3-astra\. Its id is gpt-6\.3-astra; not gpt-6\.2-sol-mini\.\n$/);
  assert.match(f.read('agents/sol-implementer.md'), /-m gpt-6\.3-astra/);
  assert.doesNotMatch(f.read(ROUTING), /\| gpt-6\.2-sol /);
  assert.equal(f.read('notes/model-routing-rationale.md'), rationale);
  await assertChecks(f);
});

test('models update retire rewrites the description family of a wrapper whose engine changes family, and check passes', async (t) => {
  const f = fixture(t);
  const sol = f.read('agents/sol-implementer.md');
  assert.equal((await f.models('update', 'add', 'gpt-6.4-astra', '--id', 'gpt-6.4-astra', '--provider', 'openai', '--requires', 'codex')).status, 0);
  const ran = await f.models('update', 'retire', 'gpt-6.3-astra', '--replaced-by', 'gpt-6.4-astra');
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  for (const agent of ['astra-implementer', 'astra-reviewer']) {
    const text = f.read(`agents/${agent}.md`);
    assert.match(text, /`gpt-6\.4:`/, agent);
    assert.doesNotMatch(text, /`gpt-6\.3:`/, agent);
  }
  assert.equal(f.read('agents/sol-implementer.md'), sol);
  await assertChecks(f);
});

test('models update retire keeps the price, so past messages of the model still have a cost', async (t) => {
  const f = fixture(t);
  assert.equal((await f.models('update', 'retire', 'opus-5.5', '--replaced-by', 'fable-5.2')).status, 0);
  const registry = registryFrom(JSON.parse(f.read('tools/models.json')));
  const price = registry.models.find((model) => model.name === 'opus-5.5')?.price;
  assert.deepEqual([price?.input, price?.output, price?.cacheRead], [4, 20, 0.2]);
  assert.equal(prices(registry).get('claude-opus-5-5')?.input, 4);
});

test('models update retire moves the defaults to the replacement', async (t) => {
  const f = fixture(t);
  assert.equal((await f.models('update', 'retire', 'opus-5.5', '--replaced-by', 'fable-5.2')).status, 0);
  const registry = JSON.parse(f.read('tools/models.json'));
  assert.deepEqual([registry.defaults.dispatch, registry.defaults.eval, registry.agents.reviewer.model], ['fable-5.2', 'fable-5.2', 'fable-5.2']);
  assert.match(f.read('agents/reviewer.md'), /^model: claude-fable-5-2$/m);
});

test('models update lane --dry-run prints a diff and changes no file', async (t) => {
  await assertDryRun(t, ['lane', 'researcher', '--effort', 'none'], ['tools/models.json', 'agents/researcher.md']);
});

test('models update lane --effort none removes the effort line, and an effort adds one', async (t) => {
  const f = fixture(t);
  assert.equal((await f.models('update', 'lane', 'researcher', '--effort', 'none')).status, 0);
  assert.doesNotMatch(f.read('agents/researcher.md'), /^effort:/m);
  assert.equal(registryOf(f).agents.researcher.effort, null);
  assert.equal((await f.models('update', 'lane', 'runner', '--effort', 'high')).status, 0);
  assert.match(f.read('agents/runner.md'), /^model: claude-sonnet-5-5\neffort: high\n/m);
  await assertChecks(f);
});

test('models update lane --model rewrites the frontmatter and the short name in that agent only', async (t) => {
  const f = fixture(t);
  const reviewer = f.read('agents/reviewer.md');
  assert.equal((await f.models('update', 'lane', 'opus-implementer', '--model', 'fable-5.2')).status, 0);
  const text = f.read('agents/opus-implementer.md');
  assert.match(text, /^model: claude-fable-5-2$/m);
  assert.match(text, /work on fable-5\.2:/);
  assert.doesNotMatch(text, /opus-5\.5/);
  assert.equal(f.read('agents/reviewer.md'), reviewer);
  await assertChecks(f);
});

test('models update lane --engine rewrites -m flags, the name and the description family', async (t) => {
  const f = fixture(t);
  assert.equal((await f.models('update', 'lane', 'sol-implementer', '--engine', 'gpt-6-luna')).status, 0);
  const text = f.read('agents/sol-implementer.md');
  assert.match(text, /-m gpt-6-luna/);
  assert.match(text, /`gpt-6:`/);
  assert.doesNotMatch(text, /gpt-6\.2-sol|`gpt-6\.2:`/);
  assert.deepEqual(registryOf(f).agents['sol-implementer'].engines, ['gpt-6-luna']);
  await assertChecks(f);
});

test('models update refuses bad input with exit 2 and changes nothing', async (t) => {
  const f = fixture(t);
  const before = snapshot(f.root);
  const refused: string[][] = [
    ['price', 'nope-1', '--price', '1,2,3'],
    ['price', 'opus-5.5', '--price', '1,x,3'],
    ['price', 'opus-5.5', '--price', '1,2'],
    ['price', 'opus-5.5', '--price', '1,-2,3'],
    ['price', 'opus-5.5', '--price', '1,2,3', '--as-of', '12/01/2026'],
    ['price', 'fable-5.1', '--price', '1,2,3'],
    ['add', 'opus-5.5', '--id', 'x', '--provider', 'anthropic'],
    ['add', 'nova-1', '--id', 'claude-opus-5-5', '--provider', 'anthropic'],
    ['add', 'nova-1', '--id', 'nova-1', '--provider', 'acme'],
    ['add', 'nova-1', '--id', 'nova-1', '--provider', 'google', '--rank', '1,2'],
    ['add', 'nova-1', '--id', 'nova-1', '--provider', 'google', '--note', 'no rank'],
    ['add', 'nova-1', '--id', 'nova-1', '--provider', 'google', '--after', 'nope-1'],
    ['retire', 'opus-5.5', '--replaced-by', 'opus-5.5'],
    ['retire', 'opus-5.5', '--replaced-by', 'fable-5.1'],
    ['retire', 'nope-1', '--replaced-by', 'opus-5.5'],
    ['lane', 'nope', '--effort', 'high'],
    ['lane', 'runner', '--model', 'fable-5.1'],
    ['lane', 'runner', '--engine', 'gpt-6.2-sol'],
    ['lane', 'runner'],
  ];
  for (const args of refused) {
    const ran = await f.models('update', ...args);
    assert.equal(ran.status, 2, `${args.join(' ')}\n${ran.stdout}${ran.stderr}`);
    assert.notEqual(ran.stderr, '', args.join(' '));
  }
  assert.deepEqual(snapshot(f.root), before);
});

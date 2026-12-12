import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { currentModels, modelNamed, PROVIDERS, registryFrom, type Agent, type Model, type Price, type Rank, type Registry } from '../models.js';
import { fail } from './failure.js';
import { checkedFiles, checkModels, driftText, family, RATIONALE, readRegistry, REGISTRY, replaceWord, ROUTING, withFrontmatter, withRankTable, type Drift } from './models-cmd.js';
import { unifiedDiff } from './unified-diff.js';

// `ledger models update` (LLP 0006): one change to the registry, and the markdown rewritten to match it.

/** A change as the command line gives it: numbers and lists still as text. */
export type ModelsChange =
  | { kind: 'add'; name: string; id: string; provider: string; price?: string; requires?: string; rank?: string; note?: string; rankNeeds?: string; after?: string }
  | { kind: 'price'; name: string; price: string; asOf?: string }
  | { kind: 'retire'; name: string; replacedBy: string }
  | { kind: 'lane'; agent: string; model?: string; effort?: string; engine?: string };

export type UpdateResult = { dryRun: true; changed: string[]; diff: string } | { dryRun: false; changed: string[]; drift: Drift[] };

/** A whole-word rewrite of `word` as `by`, in the files `only` names, else in every file update rewrites. */
type Rewrite = { word: string; by: string; only?: string };

export async function updateModels(root: string, change: ModelsChange, { dryRun, today }: { dryRun: boolean; today: string }): Promise<UpdateResult> {
  const registry = readRegistry(root);
  const planned = plan(registry, change, today);
  let next: Registry;
  try {
    next = registryFrom(JSON.parse(JSON.stringify(planned.registry)));
  } catch (error) {
    fail(`${REGISTRY} would not load after this change: ${error instanceof Error ? error.message : String(error)}`, 2);
  }
  const before = new Map([[REGISTRY, readFileSync(path.join(root, REGISTRY), 'utf8')], ...checkedFiles(root)]);
  const after = new Map([[REGISTRY, `${JSON.stringify(next, null, 2)}\n`]]);
  for (const [file, text] of before) if (file !== REGISTRY && file !== RATIONALE) after.set(file, rewritten(file, text, next, planned.rewrites));
  const changed = [...after].filter(([file, text]) => before.get(file) !== text).map(([file]) => file);
  if (dryRun) return { dryRun, changed, diff: changed.map((file) => unifiedDiff(file, before.get(file) ?? '', after.get(file) ?? '')).join('\n') };
  for (const file of changed) writeFileSync(path.join(root, file), after.get(file) ?? '');
  return { dryRun, changed, drift: await checkModels(root) };
}

export function updateText(result: UpdateResult): string {
  if (result.changed.length === 0) return 'No change.';
  if (result.dryRun) return result.diff;
  const check = result.drift.length === 0 ? 'ledger models check passes.' : `ledger models check finds drift:\n${driftText(result.drift)}`;
  return `Changed ${result.changed.join(', ')}.\n${check}`;
}

function rewritten(file: string, text: string, registry: Registry, rewrites: readonly Rewrite[]): string {
  let result = rewrites.filter(({ only }) => only === undefined || only === file).reduce((current, { word, by }) => replaceWord(current, word, by), text);
  const agent = file.startsWith('agents/') ? registry.agents[path.basename(file, '.md')] : undefined;
  const model = agent && modelNamed(registry, agent.model);
  if (agent !== undefined && model !== undefined) result = withFrontmatter(result, model.id, agent.effort);
  return file === ROUTING ? withRankTable(result, registry) : result;
}

function plan(registry: Registry, change: ModelsChange, today: string): { registry: Registry; rewrites: Rewrite[] } {
  switch (change.kind) {
    case 'add':
      return { registry: added(registry, change), rewrites: [] };
    case 'price': {
      const model = current(registry, change.name, 'the model');
      const price = { ...parsePrice(change.price), longPrompt: model.price?.longPrompt };
      return {
        registry: { ...registry, models: registry.models.map((each) => (each === model ? { ...each, price } : each)), defaults: { ...registry.defaults, pricesAsOf: change.asOf ?? today } },
        rewrites: [],
      };
    }
    case 'retire':
      return retired(registry, change.name, change.replacedBy);
    case 'lane':
      return laneChanged(registry, change);
  }
}

function added(registry: Registry, change: Extract<ModelsChange, { kind: 'add' }>): Registry {
  if (modelNamed(registry, change.name) !== undefined) fail(`${REGISTRY} has a model named ${change.name} already.`, 2);
  const provider = PROVIDERS.find((each) => each === change.provider) ?? fail(`--provider is ${PROVIDERS.join(', ')}, not ${change.provider}.`, 2);
  if (change.rank === undefined && (change.note !== undefined || change.rankNeeds !== undefined)) fail('--note and --rank-needs belong to a rank row: give --rank too.', 2);
  const model: Model = {
    name: change.name,
    id: change.id,
    provider,
    status: 'current',
    price: change.price === undefined ? undefined : parsePrice(change.price),
    requires: change.requires === undefined ? undefined : list(change.requires),
    rank: change.rank === undefined ? undefined : parseRank(change.rank, change.note ?? '', list(change.rankNeeds ?? '')),
  };
  const after = change.after === undefined ? undefined : registry.models.findIndex((each) => each.name === change.after);
  if (after === -1) fail(`--after ${change.after} names no model in ${REGISTRY}.`, 2);
  // Without --after, it goes last of the current models, so the retired ones stay together below them.
  const at = (after ?? registry.models.lastIndexOf(currentModels(registry).at(-1) ?? registry.models[0])) + 1;
  return { ...registry, models: [...registry.models.slice(0, at), model, ...registry.models.slice(at)] };
}

function retired(registry: Registry, name: string, replacedBy: string): { registry: Registry; rewrites: Rewrite[] } {
  const old = current(registry, name, 'the model');
  if (replacedBy === name) fail(`A model cannot replace itself: give --replaced-by another current model than ${name}.`, 2);
  const by = current(registry, replacedBy, '--replaced-by');
  const move = (each: string): string => (each === name ? replacedBy : each);
  const others = registry.models
    .filter((model) => model !== old)
    .map((model) => (model.replacedBy === name ? { ...model, replacedBy } : model));
  const lastCurrent = others.lastIndexOf(currentModels({ ...registry, models: others }).at(-1) ?? others[0]);
  const entry: Model = { name: old.name, id: old.id, provider: old.provider, status: 'retired', replacedBy, ...(old.price && { price: old.price }) };
  return {
    registry: {
      models: [...others.slice(0, lastCurrent + 1), entry, ...others.slice(lastCurrent + 1)],
      agents: Object.fromEntries(
        Object.entries(registry.agents).map(([agent, lane]): [string, Agent] => [agent, { ...lane, model: move(lane.model), engines: lane.engines && [...new Set(lane.engines.map(move))] }]),
      ),
      defaults: { ...registry.defaults, dispatch: move(registry.defaults.dispatch), eval: move(registry.defaults.eval) },
    },
    rewrites: [
      { word: old.name, by: by.name },
      ...(old.id === old.name ? [] : [{ word: old.id, by: by.id }]),
      ...Object.entries(registry.agents).flatMap(([agent, lane]) => {
        const rest = (lane.engines ?? []).filter((engine) => engine !== name);
        return rest.length === lane.engines?.length ? [] : familyRewrites(name, replacedBy, rest, `agents/${agent}.md`);
      }),
    ],
  };
}

/** The description prefix of a wrapper whose engine `old` becomes `next`, unless another of its engines `rest` keeps the old family. */
function familyRewrites(old: string, next: string, rest: readonly string[], only: string): Rewrite[] {
  const [was, is] = [family(old), family(next)];
  return was === is || rest.some((engine) => family(engine) === was) ? [] : [{ word: `\`${was}:\``, by: `\`${is}:\``, only }];
}

function laneChanged(registry: Registry, change: Extract<ModelsChange, { kind: 'lane' }>): { registry: Registry; rewrites: Rewrite[] } {
  const lane = registry.agents[change.agent] ?? fail(`${REGISTRY} has no agent ${change.agent}.`, 2);
  if (change.model === undefined && change.effort === undefined && change.engine === undefined) fail('Give --model, --effort or --engine: the lane has nothing to change.', 2);
  const only = `agents/${change.agent}.md`;
  const rewrites: Rewrite[] = [];
  let next: Agent = lane;
  if (change.model !== undefined) {
    current(registry, change.model, '--model');
    rewrites.push({ word: lane.model, by: change.model, only });
    next = { ...next, model: change.model };
  }
  if (change.effort !== undefined) next = { ...next, effort: change.effort === 'none' ? null : change.effort };
  if (change.engine !== undefined) {
    const [old, ...rest] = lane.engines ?? fail(`${change.agent} passes no engine to Codex, so --engine does not apply to it.`, 2);
    current(registry, change.engine, '--engine');
    rewrites.push({ word: old, by: change.engine, only });
    rewrites.push(...familyRewrites(old, change.engine, rest, only));
    next = { ...next, engines: [change.engine, ...rest] };
  }
  return { registry: { ...registry, agents: { ...registry.agents, [change.agent]: next } }, rewrites };
}

function current(registry: Registry, name: string, what: string): Model {
  const model = modelNamed(registry, name);
  if (model?.status !== 'current') fail(`${what} ${name} is ${model === undefined ? 'no model' : 'a retired model'}; ledger models list shows the current ones.`, 2);
  return model;
}

const list = (text: string): string[] => text.split(',').map((each) => each.trim()).filter(Boolean);

function numbers(text: string, flag: string, example: string, count: number): number[] {
  const parts = text.split(',').map((each) => each.trim());
  const parsed = parts.map(Number);
  if (parts.length !== count || parts.some((part) => part === '') || parsed.some((value) => !Number.isFinite(value) || value < 0)) {
    fail(`${flag} takes ${count} numbers of 0 or more, such as ${example}; not ${text}.`, 2);
  }
  return parsed;
}

function parsePrice(text: string): Price {
  const [input, output, cacheRead] = numbers(text, '--price', '4,20,0.2', 3);
  return { input, output, cacheRead };
}

function parseRank(text: string, note: string, needs: string[]): Rank {
  const parts = text.split(',');
  const noTaste = parts.length === 3 && parts[2].trim() === '-';
  const [cost, intelligence, taste] = numbers(noTaste ? parts.slice(0, 2).join(',') : text, '--rank', '5,9,9 or 8,4,-', noTaste ? 2 : 3);
  return { cost, intelligence, taste: noTaste ? null : taste, note, needs };
}

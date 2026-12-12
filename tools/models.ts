import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The registry of LLP 0006: the one list of models, lanes and model defaults that code reads.

export const PROVIDERS = ['anthropic', 'openai', 'google'] as const;
export const STATUSES = ['current', 'retired'] as const;
export type Provider = (typeof PROVIDERS)[number];
export type Status = (typeof STATUSES)[number];

/** USD per million tokens. `longPrompt` multiplies every rate of a message whose prompt holds more than `over` tokens. */
export type Price = { readonly input: number; readonly output: number; readonly cacheRead: number; readonly longPrompt?: { readonly over: number; readonly factor: number } };

/** A row of the rank table in notes/model-routing.md. `taste` is null where the table shows "—"; `needs` holds the tags of its row beyond the model's own name. */
export type Rank = { readonly cost: number; readonly intelligence: number; readonly taste: number | null; readonly note: string; readonly needs: readonly string[] };

/** `name` is the short name that needs tags and `deploy --models` use; `id` is the one the provider takes. */
export type Model = {
  readonly name: string;
  readonly id: string;
  readonly provider: Provider;
  readonly status: Status;
  readonly replacedBy?: string;
  readonly price?: Price;
  readonly requires?: readonly string[];
  readonly rank?: Rank;
};

/** A lane: the model an agent's frontmatter names, its frontmatter effort (null when it has none), and the engines a Codex wrapper passes to `codex exec -m`. */
export type Agent = { readonly model: string; readonly effort: string | null; readonly engines?: readonly string[] };

/** `cacheWrite` multiplies the input rate for a cache write that lives 5 minutes or 1 hour (D77 in LLP 0001). */
export type Defaults = { readonly dispatch: string; readonly eval: string; readonly pricesAsOf: string; readonly cacheWrite: { readonly '5m': number; readonly '1h': number } };

export type Registry = { readonly models: readonly Model[]; readonly agents: Readonly<Record<string, Agent>>; readonly defaults: Defaults };

// Beside this module, not under the working folder: bin/ledger and bin/deploy run from any folder.
export const REGISTRY_FILE = fileURLToPath(new URL('./models.json', import.meta.url));

/** `file`, checked; an Error names the file and the first problem in it. */
export function loadRegistry(file: string = REGISTRY_FILE): Registry {
  try {
    return registryFrom(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    throw new Error(`model registry ${file}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** `json`, parsed and checked as loadRegistry does a file. */
export const registryFrom = (json: unknown): Registry => checked(parsed(json));

let shipped: Registry | undefined;

/** The registry in tools/models.json, read once. */
export function registry(): Registry {
  return (shipped ??= loadRegistry());
}

export const currentModels = (registry: Registry): Model[] => registry.models.filter((model) => model.status === 'current');

export const modelNamed = (registry: Registry, name: string): Model | undefined => registry.models.find((model) => model.name === name);

export const modelWithId = (registry: Registry, id: string): Model | undefined => registry.models.find((model) => model.id === id);

/** The current model `defaults[use]` names; the loader has made sure there is one. */
export function defaultModel(registry: Registry, use: 'dispatch' | 'eval'): Model {
  const model = modelNamed(registry, registry.defaults[use]);
  if (model === undefined) throw new Error(`defaults.${use} names no model`);
  return model;
}

/** The price of each model that has one, by id; a retired model keeps its price, so its past messages still have a cost. */
export const prices = (registry: Registry): Map<string, Price> =>
  new Map(registry.models.flatMap((model) => (model.price === undefined ? [] : [[model.id, model.price] as const])));

function checked(registry: Registry): Registry {
  const { models, agents, defaults } = registry;
  for (const key of ['name', 'id'] as const) {
    const seen = new Set<string>();
    for (const model of models) {
      if (seen.has(model[key])) throw new Error(key === 'name' ? `two models are named "${model.name}"` : `two models have the id "${model.id}"`);
      seen.add(model[key]);
    }
  }
  const status = new Map(models.map((model) => [model.name, model.status]));
  const mustBeCurrent = (name: string, where: string): void => {
    const found = status.get(name);
    if (found !== 'current') throw new Error(`${where} names "${name}", which is ${found === undefined ? 'not in models' : 'retired'}`);
  };
  for (const model of models) {
    if (model.replacedBy === undefined) continue;
    if (model.status === 'current') throw new Error(`model "${model.name}" is current, so it has no replacedBy`);
    mustBeCurrent(model.replacedBy, `model "${model.name}": replacedBy`);
  }
  for (const [name, agent] of Object.entries(agents)) {
    mustBeCurrent(agent.model, `agent "${name}": model`);
    for (const engine of agent.engines ?? []) mustBeCurrent(engine, `agent "${name}": engine`);
  }
  mustBeCurrent(defaults.dispatch, 'defaults.dispatch');
  mustBeCurrent(defaults.eval, 'defaults.eval');
  return registry;
}

function parsed(json: unknown): Registry {
  const top = fields(json, 'the registry', ['models', 'agents', 'defaults']);
  if (!Array.isArray(top.models)) throw new Error('models must be an array');
  const agents = fields(top.agents, 'agents');
  return {
    models: top.models.map((value: unknown, index) => parseModel(value, index)),
    agents: Object.fromEntries(Object.entries(agents).map(([name, value]) => [name, parseAgent(value, `agent "${name}"`)])),
    defaults: parseDefaults(top.defaults),
  };
}

function parseModel(value: unknown, index: number): Model {
  const raw = fields(value, `models[${index}]`);
  const name = nonempty(raw.name, `models[${index}].name`);
  fields(raw, `model "${name}"`, ['name', 'id', 'provider', 'status', 'replacedBy', 'price', 'requires', 'rank']);
  const where = `model "${name}":`;
  return {
    name,
    id: nonempty(raw.id, `${where} id`),
    provider: oneOf(raw.provider, PROVIDERS, `${where} provider`),
    status: oneOf(raw.status, STATUSES, `${where} status`),
    replacedBy: optional(raw.replacedBy, (given) => nonempty(given, `${where} replacedBy`)),
    price: optional(raw.price, (given) => parsePrice(given, `${where} price`)),
    requires: optional(raw.requires, (given) => names(given, `${where} requires`)),
    rank: optional(raw.rank, (given) => parseRank(given, `${where} rank`)),
  };
}

function parsePrice(value: unknown, where: string): Price {
  const raw = fields(value, where, ['input', 'output', 'cacheRead', 'longPrompt']);
  return {
    input: rate(raw.input, `${where}.input`),
    output: rate(raw.output, `${where}.output`),
    cacheRead: rate(raw.cacheRead, `${where}.cacheRead`),
    longPrompt: optional(raw.longPrompt, (given) => {
      const long = fields(given, `${where}.longPrompt`, ['over', 'factor']);
      return { over: rate(long.over, `${where}.longPrompt.over`), factor: rate(long.factor, `${where}.longPrompt.factor`) };
    }),
  };
}

function parseRank(value: unknown, where: string): Rank {
  const raw = fields(value, where, ['cost', 'intelligence', 'taste', 'note', 'needs']);
  if (typeof raw.note !== 'string') throw new Error(`${where}.note must be a string`);
  return {
    cost: number(raw.cost, `${where}.cost`),
    intelligence: number(raw.intelligence, `${where}.intelligence`),
    taste: raw.taste === null ? null : number(raw.taste, `${where}.taste`),
    note: raw.note,
    needs: names(raw.needs, `${where}.needs`),
  };
}

function parseAgent(value: unknown, where: string): Agent {
  const raw = fields(value, where, ['model', 'effort', 'engines']);
  return {
    model: nonempty(raw.model, `${where}: model`),
    effort: raw.effort === null ? null : nonempty(raw.effort, `${where}: effort`),
    engines: optional(raw.engines, (given) => names(given, `${where}: engines`)),
  };
}

function parseDefaults(value: unknown): Defaults {
  const raw = fields(value, 'defaults', ['dispatch', 'eval', 'pricesAsOf', 'cacheWrite']);
  const pricesAsOf = nonempty(raw.pricesAsOf, 'defaults.pricesAsOf');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(pricesAsOf)) throw new Error(`defaults.pricesAsOf must be a date such as 2026-11-03, not "${pricesAsOf}"`);
  const cacheWrite = fields(raw.cacheWrite, 'defaults.cacheWrite', ['5m', '1h']);
  return {
    dispatch: nonempty(raw.dispatch, 'defaults.dispatch'),
    eval: nonempty(raw.eval, 'defaults.eval'),
    pricesAsOf,
    cacheWrite: { '5m': rate(cacheWrite['5m'], 'defaults.cacheWrite.5m'), '1h': rate(cacheWrite['1h'], 'defaults.cacheWrite.1h') },
  };
}

/** `value` as a JSON object; with `allowed`, one that has no other field, so a misspelt optional field is not passed over. */
function fields(value: unknown, where: string, allowed?: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${where} must be a JSON object`);
  const extra = allowed === undefined ? undefined : Object.keys(value).find((key) => !allowed.includes(key));
  if (extra !== undefined) throw new Error(`${where} has no field "${extra}"`);
  return Object.fromEntries(Object.entries(value));
}

const optional = <T>(value: unknown, parse: (given: unknown) => T): T | undefined => (value === undefined ? undefined : parse(value));

function nonempty(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${where} must be a nonempty string`);
  return value;
}

function names(value: unknown, where: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${where} must be an array of names`);
  return value.map((item: unknown, index) => nonempty(item, `${where}[${index}]`));
}

function number(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${where} must be a number`);
  return value;
}

function rate(value: unknown, where: string): number {
  const given = number(value, where);
  if (given < 0) throw new Error(`${where} must not be negative, not ${given}`);
  return given;
}

function oneOf<T extends string>(value: unknown, options: readonly T[], where: string): T {
  const found = options.find((option) => option === value);
  if (found === undefined) throw new Error(`${where} must be ${options.slice(0, -1).join(', ')} or ${options.at(-1)}, not ${JSON.stringify(value)}`);
  return found;
}

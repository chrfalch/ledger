import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { currentModels, loadRegistry, modelNamed, type Agent, type Model, type Price, type Registry } from '../models.js';
import { fail } from './failure.js';
import { checkoutRoot } from './git.js';

// `ledger models list` and `check` (LLP 0005): the registry against the agents, rules and notes of a ledger repo.

export const REGISTRY = 'tools/models.json';
export const ROUTING = 'notes/model-routing.md';
/** History: it names old models on purpose, so neither check nor update reads it. */
export const RATIONALE = 'notes/model-routing-rationale.md';
const FOLDERS = ['agents', 'rules', 'notes'];
const RANK_OPEN = '<!-- models:rank -->';
const RANK_CLOSE = '<!-- /models:rank -->';
const RANK_HEADER = '| model       | cost | intelligence | taste | note                                   |';
const RANK_RULE = '|-------------|------|--------------|-------|----------------------------------------|';
// Where each column ends in the header. A cell too wide for its column pushes its `|` right, and the next cell takes up the slack.
const RANK_EDGES = [...RANK_HEADER].flatMap((char, index) => (char === '|' && index > 0 ? [index] : []));
const NEEDS_TAG = /^<!--\s*needs:\s*(.+?)\s*-->\s*$/;
const ENGINE_FLAG = /(?<![\w-])-m\s+([^\s`'"]+)/g;

/** The ledger repo `ledger models` works on: `given`, else the checkout that holds `cwd`. Exits 2 when it has no registry. */
export function modelsRoot(cwd: string, given?: string): string {
  const root = given === undefined ? checkoutRoot(cwd) : path.resolve(cwd, given);
  const hint = 'run ledger models in the ledger repo, or name it with --root <dir>';
  if (root === undefined) fail(`${cwd} is in no git checkout: ${hint}.`, 2);
  if (!existsSync(path.join(root, REGISTRY))) fail(`${root} has no ${REGISTRY}: ${hint}.`, 2);
  return root;
}

export function readRegistry(root: string): Registry {
  try {
    return loadRegistry(path.join(root, REGISTRY));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error), 2);
  }
}

/** Each Markdown file of agents/, rules/ and notes/, relative to `root`, with its text. */
export function checkedFiles(root: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const folder of FOLDERS) {
    const names = existsSync(path.join(root, folder)) ? readdirSync(path.join(root, folder)).filter((name) => name.endsWith('.md')).sort() : [];
    for (const name of names) files.set(`${folder}/${name}`, readFileSync(path.join(root, folder, name), 'utf8'));
  }
  return files;
}

export type ListedModel = Pick<Model, 'name' | 'id' | 'provider' | 'status'> & {
  /** For a retired model only; null when nothing replaced it. */
  replacedBy?: string | null;
  price: Price | null;
  /** The agents whose model or engines name it. */
  agents: string[];
};

export function listModels(registry: Registry, retired: boolean): ListedModel[] {
  const models = [...currentModels(registry), ...(retired ? registry.models.filter((model) => model.status === 'retired') : [])];
  return models.map(({ name, id, provider, status, replacedBy, price }) => ({
    name,
    id,
    provider,
    status,
    ...(status === 'retired' ? { replacedBy: replacedBy ?? null } : {}),
    price: price ?? null,
    agents: Object.entries(registry.agents)
      .filter(([, agent]) => agent.model === name || agent.engines?.includes(name))
      .map(([agent]) => agent),
  }));
}

export function modelsText(models: readonly ListedModel[]): string {
  const current = models.filter((model) => model.status === 'current');
  const retired = models.filter((model) => model.status === 'retired');
  const price = (given: Price | null): string => (given === null ? 'none' : `${given.input} / ${given.output} / ${given.cacheRead}`);
  const sections = [
    columns([
      ['model', 'id', 'provider', 'USD per M: in / out / cache read', 'agents'],
      ...current.map((model) => [model.name, model.id, model.provider, price(model.price), model.agents.join(', ')]),
    ]),
  ];
  if (retired.length > 0) {
    sections.push(
      columns([
        ['retired model', 'id', 'provider'],
        ...retired.map((model) => [model.name, model.id, model.provider, model.replacedBy ? `replaced by ${model.replacedBy}` : 'not replaced']),
      ]),
    );
  }
  return sections.join('\n\n');
}

function columns(rows: readonly string[][]): string {
  const widths = rows.reduce<number[]>((found, row) => row.map((cell, index) => Math.max(found[index] ?? 0, cell.length)), []);
  return rows.map((row) => row.map((cell, index) => cell.padEnd(widths[index])).join('  ').trimEnd()).join('\n');
}

/** A place where the markdown differs from the registry. `line` is absent when what is missing has no line of its own. */
export type Drift = { file: string; line?: number; reason: string };

export const driftText = (drift: readonly Drift[]): string => drift.map(({ file, line, reason }) => `${file}${line === undefined ? '' : `:${line}`}: ${reason}`).join('\n');

export async function checkModels(root: string): Promise<Drift[]> {
  const registry = readRegistry(root);
  const files = checkedFiles(root);
  // Loaded here, not at the top: build-rules reads the shipped registry when it loads, and every other ledger command must run when that is broken.
  const { AGENTS, TOOLS } = await import('../build-rules.js');
  const vocabulary = new Set([...currentModels(registry).map((model) => model.name), ...TOOLS, ...AGENTS]);
  return [...agentDrift(registry, files), ...rankDrift(registry, files), ...textDrift(registry, files, vocabulary)];
}

function agentDrift(registry: Registry, files: ReadonlyMap<string, string>): Drift[] {
  const drift: Drift[] = [];
  for (const [name, agent] of Object.entries(registry.agents)) {
    const file = `agents/${name}.md`;
    const text = files.get(file);
    if (text === undefined) drift.push({ file, reason: `missing, but ${REGISTRY} has the agent ${name}` });
    else drift.push(...frontmatterDrift(file, text.split('\n'), registry, agent), ...engineDrift(file, text.split('\n'), name, agent));
  }
  for (const file of files.keys()) {
    const name = path.basename(file, '.md');
    if (file.startsWith('agents/') && !Object.hasOwn(registry.agents, name)) drift.push({ file, line: 1, reason: `${REGISTRY} has no agent ${name}` });
  }
  return drift;
}

function frontmatterDrift(file: string, lines: readonly string[], registry: Registry, agent: Agent): Drift[] {
  const end = frontmatterEnd(lines);
  if (end === undefined) return [{ file, reason: 'no frontmatter' }];
  const id = modelNamed(registry, agent.model)?.id;
  const model = field(lines, end, 'model');
  const effort = field(lines, end, 'effort');
  const drift: Drift[] = [];
  if (model === undefined) drift.push({ file, reason: `no model: line; its model ${agent.model} has the id ${id}` });
  else if (model.value !== id) drift.push({ file, line: model.index + 1, reason: `model: is ${model.value}, but its model ${agent.model} has the id ${id}` });
  if (agent.effort === null) {
    if (effort !== undefined) drift.push({ file, line: effort.index + 1, reason: `effort: is ${effort.value}, but ${REGISTRY} gives it no effort` });
  } else if (effort === undefined) drift.push({ file, line: model === undefined ? undefined : model.index + 1, reason: `no effort: line; its effort is ${agent.effort}` });
  else if (effort.value !== agent.effort) drift.push({ file, line: effort.index + 1, reason: `effort: is ${effort.value}, but its effort is ${agent.effort}` });
  return drift;
}

function engineDrift(file: string, lines: readonly string[], name: string, { engines }: Agent): Drift[] {
  if (engines === undefined) return [];
  const drift: Drift[] = [];
  const flagged = new Set<string>();
  lines.forEach((line, index) => {
    for (const [, engine] of line.matchAll(ENGINE_FLAG)) {
      flagged.add(engine);
      if (!engines.includes(engine)) drift.push({ file, line: index + 1, reason: `-m ${engine} is none of the engines of ${name}: ${engines.join(', ')}` });
    }
  });
  for (const engine of engines) if (!flagged.has(engine)) drift.push({ file, reason: `no -m ${engine}, an engine of ${name}` });
  const end = frontmatterEnd(lines) ?? 0;
  const description = descriptionOf(lines, end);
  for (const engine of engines) {
    const prefix = `\`${family(engine)}:\``;
    if (!description?.text.includes(prefix)) drift.push({ file, line: description && description.index + 1, reason: `the description does not name ${prefix}, the family of its engine ${engine}` });
  }
  return drift;
}

function rankDrift(registry: Registry, files: ReadonlyMap<string, string>): Drift[] {
  const text = files.get(ROUTING);
  if (text === undefined) return [{ file: ROUTING, reason: 'missing; it holds the rank table' }];
  const lines = text.split('\n');
  const region = rankRegion(lines);
  if (region === undefined) return [{ file: ROUTING, reason: `no rank table between the lines ${RANK_OPEN} and ${RANK_CLOSE}` }];
  const expected = rankTable(registry);
  const found = lines.slice(region.start + 1, region.end);
  const differs = Array.from({ length: Math.max(expected.length, found.length) }, (_, index) => index).find((index) => expected[index] !== found[index]);
  if (differs === undefined) return [];
  const wanted = expected[differs] === undefined ? 'the end of the table' : `"${expected[differs]}"`;
  return [{ file: ROUTING, line: region.start + differs + 2, reason: `the rank table differs from ${REGISTRY}, which renders ${wanted} here` }];
}

function textDrift(registry: Registry, files: ReadonlyMap<string, string>, vocabulary: ReadonlySet<string>): Drift[] {
  const retired = registry.models.filter((model) => model.status === 'retired');
  const replaced = (name: string): string => {
    const by = modelNamed(registry, name)?.replacedBy;
    return by === undefined ? '' : `; ${by} replaced it`;
  };
  const drift: Drift[] = [];
  for (const [file, text] of files) {
    if (file === RATIONALE) continue;
    const lines = text.split('\n');
    const end = frontmatterEnd(lines) ?? 0;
    lines.forEach((line, index) => {
      const tag = NEEDS_TAG.exec(line)?.[1] ?? (index < end ? /^needs:\s*(.*)$/.exec(line)?.[1] : undefined);
      for (const name of tag?.split(',').map((each) => each.trim()).filter(Boolean) ?? []) {
        if (modelNamed(registry, name)?.status === 'retired') drift.push({ file, line: index + 1, reason: `the needs tag names ${name}, a retired model${replaced(name)}` });
        else if (!vocabulary.has(name)) drift.push({ file, line: index + 1, reason: `the needs tag names ${name}, which is no model, tool or agent` });
      }
      for (const model of retired) {
        for (const word of new Set([model.name, model.id])) {
          if (!wholeWord(word).test(line)) continue;
          const what = word === model.name ? `${word}, a retired model` : `${word}, the id of the retired model ${model.name}`;
          drift.push({ file, line: index + 1, reason: `names ${what}${replaced(model.name)}` });
        }
      }
    });
  }
  return drift;
}

/** The engine without its last `-segment`, as a wrapper's description names it: gpt-6.2-sol is of gpt-6.2. */
export const family = (engine: string): string => engine.replace(/-[^-]*$/, '');

/** `word` where no name goes on around it; a `.` after it may end a sentence. */
export const wholeWord = (word: string): RegExp => new RegExp(`(?<![A-Za-z0-9_.-])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, 'g');

export const replaceWord = (text: string, word: string, by: string): string => text.replace(wholeWord(word), () => by);

/** The index of the line that closes the frontmatter. */
function frontmatterEnd(lines: readonly string[]): number | undefined {
  if (lines[0] !== '---') return undefined;
  const end = lines.indexOf('---', 1);
  return end === -1 ? undefined : end;
}

function field(lines: readonly string[], end: number, key: string): { index: number; value: string } | undefined {
  const index = lines.slice(0, end).findIndex((line) => line.startsWith(`${key}:`));
  return index === -1 ? undefined : { index, value: lines[index].slice(key.length + 1).trim() };
}

/** The description of the frontmatter with the indented lines that carry it on. */
function descriptionOf(lines: readonly string[], end: number): { index: number; text: string } | undefined {
  const start = field(lines, end, 'description');
  if (start === undefined) return undefined;
  const rest = lines.slice(start.index + 1, end);
  const stop = rest.findIndex((line) => !/^\s/.test(line));
  const carried = stop === -1 ? rest : rest.slice(0, stop);
  return { index: start.index, text: [start.value, ...carried.map((line) => line.trim())].join(' ') };
}

/** `text` with its frontmatter `model:` set to `id`, and its `effort:` line set, added after `model:`, or removed for null. */
export function withFrontmatter(text: string, id: string, effort: string | null): string {
  const lines = text.split('\n');
  const end = frontmatterEnd(lines);
  const model = end === undefined ? undefined : field(lines, end, 'model');
  if (end === undefined || model === undefined) return text;
  lines[model.index] = `model: ${id}`;
  const current = field(lines, end, 'effort');
  if (effort === null) {
    if (current !== undefined) lines.splice(current.index, 1);
  } else if (current === undefined) lines.splice(model.index + 1, 0, `effort: ${effort}`);
  else lines[current.index] = `effort: ${effort}`;
  return lines.join('\n');
}

function rankRegion(lines: readonly string[]): { start: number; end: number } | undefined {
  const start = lines.indexOf(RANK_OPEN);
  const end = start === -1 ? -1 : lines.indexOf(RANK_CLOSE, start + 1);
  return end === -1 ? undefined : { start, end };
}

/** The lines of the rank table: each current model with a rank, in registry order, in a block its needs tag gates. */
export function rankTable(registry: Registry): string[] {
  const row = (cells: readonly string[]): string => cells.reduce((line, cell, column) => `${`${line} ${cell} `.padEnd(RANK_EDGES[column])}|`, '|');
  return [
    RANK_HEADER,
    RANK_RULE,
    ...currentModels(registry).flatMap(({ name, rank }) =>
      rank === undefined
        ? []
        : [`<!-- needs: ${[name, ...rank.needs].join(', ')} -->`, row([name, String(rank.cost), String(rank.intelligence), rank.taste === null ? '—' : String(rank.taste), rank.note]), '<!-- /needs -->'],
    ),
  ];
}

/** `text` with the lines between its rank table markers rendered from `registry`; unchanged without the markers. */
export function withRankTable(text: string, registry: Registry): string {
  const lines = text.split('\n');
  const region = rankRegion(lines);
  if (region === undefined) return text;
  lines.splice(region.start + 1, region.end - region.start - 1, ...rankTable(registry));
  return lines.join('\n');
}

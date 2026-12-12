import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isMain, parseArguments } from './cli.js';
import { currentModels, registry } from './models.js';

const MODELS = currentModels(registry());
export const TOOLS = ['codex', 'argent', 'gh-stack', 't3', 'antigravity'];
export const AGENTS = ['researcher', 'runner', 'ui-runner', 'opus-implementer', 'fable-implementer', 'sol-implementer', 'astra-implementer', 'astra-reviewer', 'codex-runner', 'reviewer'];
const VOCABULARY = new Set([...MODELS.map((model) => model.name), ...TOOLS, ...AGENTS]);
// Tools first: a model that requires a tool must see that tool already dropped when the tool's own requirement is missing.
const REQUIRES = new Map<string, readonly string[]>([
  ['antigravity', ['t3']],
  ...MODELS.flatMap((model) => (model.requires === undefined ? [] : [[model.name, model.requires] as const])),
]);

const OPEN = /^<!--\s*needs:\s*(.+?)\s*-->\s*$/;
const CLOSE = /^<!--\s*\/needs\s*-->\s*$/;
// ledger models check reads them; a deployed note has no use for them.
const RANK_MARKER = /^<!--\s*\/?models:rank\s*-->\s*$/;
const FRONT = /^---\n(.*?)\n---\n/s;

function parseNeeds(raw: string): Set<string> {
  return new Set(raw.split(',').map((name) => name.trim()).filter(Boolean));
}

function includes(needs: Set<string>, features: Set<string>): boolean {
  return [...needs].every((feature) => features.has(feature));
}

function wanted(text: string, features: Set<string>): boolean {
  const front = FRONT.exec(text);
  let needs = new Set<string>();
  if (front) {
    for (const line of front[1].split('\n')) {
      if (line.trim().startsWith('needs:')) needs = parseNeeds(line.slice(line.indexOf(':') + 1));
    }
  }
  return includes(needs, features);
}

function render(text: string, features: Set<string>): string {
  const out: string[] = [];
  const stack: boolean[] = [];
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const marker = line.replace(/\n+$/, '');
    if (RANK_MARKER.test(marker)) continue;
    const open = OPEN.exec(marker);
    if (open) {
      stack.push(includes(parseNeeds(open[1]), features));
    } else if (CLOSE.test(marker)) {
      if (!stack.length) throw new Error('closing marker without an opening one');
      stack.pop();
    } else if (stack.every(Boolean)) {
      out.push(line);
    }
  }
  if (stack.length) throw new Error('unclosed block marker');
  return collapseBlankLineRuns(out.join('')).trimEnd() + '\n';
}

function collapseBlankLineRuns(text: string): string {
  return text.replace(/\n{3,}/g, '\n\n');
}

/** Renders every .md file in src into out for these features. `quiet` leaves out the line naming the files not written. */
export function buildRules({ src, out, features: rawFeatures, quiet = false }: { src: string; out: string; features: string; quiet?: boolean }): number {
  const features = parseNeeds(rawFeatures);
  // applied here so every caller gets it
  for (const [feature, required] of REQUIRES) {
    if (!required.every((name) => features.has(name))) features.delete(feature);
  }
  const unknown = [...features].filter((feature) => !VOCABULARY.has(feature));
  if (unknown.length) {
    console.error(`unknown feature(s): ${unknown.sort().join(', ')}`);
    return 1;
  }
  mkdirSync(out, { recursive: true });
  let names: string[];
  try {
    names = readdirSync(src).filter((name) => name.endsWith('.md')).sort();
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) throw error;
    names = [];
  }
  const skipped: string[] = [];
  for (const name of names) {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path.join(src, name))).replace(/\r\n?/g, '\n');
    if (!wanted(text, features)) {
      skipped.push(name);
      continue;
    }
    const dest = path.join(out, name);
    // Old deploys symlink outputs into the repository; never write through them.
    if (lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink() || existsSync(dest)) unlinkSync(dest);
    let rendered: string;
    try {
      rendered = render(text, features);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      console.error(`ValueError: ${error.message}`);
      return 1;
    }
    writeFileSync(dest, rendered);
  }
  if (skipped.length && !quiet) console.log(`rules    not written: ${skipped.join(', ')}`);
  return 0;
}

function main(): number {
  const args = parseArguments([
    { name: '--src', value: 'SRC', default: 'rules' },
    { name: '--out', value: 'OUT' },
    { name: '--features', value: 'FEATURES', default: '' },
    { name: '--vocabulary' },
  ]);
  if (args['--vocabulary']) {
    console.log([...VOCABULARY].sort().join(' '));
    return 0;
  }
  if (args['--out'] === undefined) {
    console.error('--out is required');
    return 1;
  }
  return buildRules({
    src: String(args['--src']) || '.',
    out: String(args['--out']) || '.',
    features: String(args['--features']),
  });
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}

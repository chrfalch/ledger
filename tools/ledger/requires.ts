// @ref LLP 0001#14-decisions — D86: a task names what a machine must have to start it, and a host record says what it has.
import { fail } from './failure.js';

/** What a machine must have to start a task, written `<name><op><version>`, such as xcode>=27.3. */
export type Requirement = { name: 'xcode'; op: '>=' | '='; version: string };

const VERSION = /^\d+(?:\.\d+)*$/;
const REQUIREMENT = /^([A-Za-z][\w-]*)(>=|=)(\d+(?:\.\d+)*)$/;
const SHAPE = 'Write it as xcode>=<version> or xcode=<version>, such as xcode>=27.3.';

export const isVersion = (text: string): boolean => VERSION.test(text);

/** The requirement `text` is; undefined for any other text. */
export function readRequirement(text: string): Requirement | undefined {
  const [, name, op, version] = REQUIREMENT.exec(text) ?? [];
  return name === 'xcode' && (op === '>=' || op === '=') ? { name, op, version } : undefined;
}

/** Why `text`, which is no requirement, is none. */
function problemOf(text: string): string {
  const name = REQUIREMENT.exec(text)?.[1];
  return name === undefined ? `"${text}" is no requirement. ${SHAPE}` : `"${text}" names ${name}, and a requirement can name only xcode. ${SHAPE}`;
}

/** The requirement `text` is; a Failure that says why for any other text. */
export const parseRequirement = (text: string): Requirement => readRequirement(text) ?? fail(problemOf(text));

/** Why the value of a `- requires:` bullet does not read: the problem of its first item that is no requirement. */
export function requiresProblem(text: string): string | undefined {
  const bad = text.split(',').map((each) => each.trim()).find((each) => readRequirement(each) === undefined);
  return bad === undefined ? undefined : problemOf(bad);
}

/** Each of `texts` once, in the order given, once each reads as a requirement; a Failure for the first that does not. */
export function requirementsOf(texts: readonly string[]): string[] {
  for (const text of texts) parseRequirement(text);
  return [...new Set(texts)];
}

/** The value of a `- requires:` bullet: each comma-separated requirement; undefined unless each reads. */
export function parseRequires(text: string): string[] | undefined {
  const requires = text.split(',').map((each) => each.trim());
  return requires.every((each) => readRequirement(each) !== undefined) ? requires : undefined;
}

export const requiresText = (requires: readonly string[]): string => requires.join(', ');

/** What a task requires as its `- requires:` lines give it; `badRequires` is a line that does not read, or a second one. */
export type RequiresLines = { requires?: string[]; badRequires?: string };

/**
 * Reads the `- requires:` line `value` into `into`, so that the task fails closed: the first line is its requirements,
 * and one that does not read, or any line after them, is `badRequires`. A placeholder in `<...>` is no line. False for a
 * line `into` keeps nothing of: a placeholder, or any line after `badRequires`.
 */
export function readRequiresLine(into: RequiresLines, value: string): boolean {
  if (/^<.*>$/.test(value) || into.badRequires !== undefined) return false;
  const requires = into.requires === undefined ? parseRequires(value) : undefined;
  if (requires === undefined) into.badRequires = value;
  else into.requires = requires;
  return true;
}

/** Why the task with the line `- requires: <badRequires>` starts on no machine, ending with how to fix it. */
export function badRequiresText(badRequires: string, slug?: string): string {
  const line = `"- requires: ${badRequires}"`;
  const problem = requiresProblem(badRequires);
  const why = problem === undefined ? `${line} is a second - requires: line, and a task has one.` : `${line} does not read: ${problem}`;
  const task = slug ?? '<slug>';
  return `${why} Fix it with ledger task requires ${task} <requirement>..., or clear it with ledger task requires ${task}.`;
}

/** Below 0 when `left` is the older version, above 0 when it is the newer one, 0 when they are equal; a missing part is 0. */
export function compareVersions(left: string, right: string): number {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** `versions` oldest first, each version once; two spellings of one version, such as 27.3 and 27.3.0, both stay. */
export const sortedVersions = (versions: readonly string[]): string[] => [...new Set(versions)].sort((a, b) => compareVersions(a, b) || (a < b ? -1 : a > b ? 1 : 0));

const meets = ({ op, version }: Requirement, installed: string): boolean => {
  const order = compareVersions(installed, version);
  return op === '=' ? order === 0 : order >= 0;
};

/** How a machine with the Xcode versions `xcode` stands to `requires`; `unknown` when its record has no Xcode list at all. */
export type HostFit = { status: 'met' } | { status: 'unmet' | 'unknown'; reason: string };

/** Each requirement is met when one installed Xcode meets it; the reason names the first that none meets. */
export function hostFit(requires: readonly string[], xcode: readonly string[] | undefined): HostFit {
  if (requires.length === 0) return { status: 'met' };
  if (xcode === undefined) return { status: 'unknown', reason: 'xcode unknown' };
  const unmet = requires.find((text) => !xcode.some((installed) => meets(parseRequirement(text), installed)));
  return unmet === undefined ? { status: 'met' } : { status: 'unmet', reason: `needs ${unmet}, has ${xcode.length === 0 ? 'none' : xcode.join(', ')}` };
}

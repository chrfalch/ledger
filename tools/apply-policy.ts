import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseToml } from 'smol-toml';
import { isMain, parseArguments } from './cli.js';
import { writeAtomic } from './ledger/files.js';
import { isMachineKind, MACHINE_KINDS, type MachineKind } from './machine-kind.js';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** The file as text with LF line endings, and the line ending it had: CRLF when its first line ends so. */
function readLines(filename: string): { text: string; eol: string } {
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(filename));
  return { text: raw.replace(/\r\n?/g, '\n'), eol: /^[^\n]*\r\n/.test(raw) ? '\r\n' : '\n' };
}

function readText(filename: string): string {
  return readLines(filename).text;
}

function backup(source: string, backupDir: string): void {
  const relative = path.relative(os.homedir(), source);
  const withinHome = relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  const destination = path.join(backupDir, withinHome ? relative : path.basename(source));
  const metadata = statSync(source);
  mkdirSync(path.dirname(destination), { recursive: true });
  copyFileSync(source, destination);
  chmodSync(destination, metadata.mode);
  utimesSync(destination, metadata.atime, metadata.mtime);
}

type JsonObject = Record<string, unknown>;

/** The file that `file` names through its symbolic links, which may not exist yet. */
function linkedFile(file: string): string {
  const isLink = lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink();
  return isLink ? linkedFile(path.resolve(realpathSync(path.dirname(file)), readlinkSync(file))) : file;
}

/** Writes settings.json whole or not at all: half a file turns every hook off. A symbolic link stays, and its target is replaced. */
export function writeSettings(file: string, settings: JsonObject): void {
  writeAtomic(linkedFile(file), `${JSON.stringify(settings, null, 2)}\n`);
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown): JsonObject {
  if (!isObject(value)) throw new TypeError('Expected a JSON object');
  return value;
}

type MergeChild = (key: string, liveValue: unknown, policyValue: unknown) => unknown;

const takePolicy: MergeChild = (_key, _liveValue, policyValue) => policyValue;

// Word for word what the policy of 2026-09-17 wired as the v1 task list, before the hooks were scripts of their own.
const SEPTEMBER_PRE_COMPACT = String.raw`L=$(ls -t .claude/ledger.md .claude/worktrees/*/.claude/ledger.md .worktrees/*/.claude/ledger.md 2>/dev/null); N=$(echo "$L" | grep -c .); if [ "$N" = 1 ]; then echo "Task ledger at $L is authoritative. Preserve its path and its Next step section verbatim."; elif [ "$N" -gt 1 ]; then echo "$N task ledgers exist (most recently modified first). Preserve the path of the ledger this session is working on, and its Next step section verbatim:"; echo "$L"; fi`;
const SEPTEMBER_SESSION_START = String.raw`L=$(ls .claude/ledger.md .claude/worktrees/*/.claude/ledger.md .worktrees/*/.claude/ledger.md 2>/dev/null); N=$(echo "$L" | grep -c .); if [ "$N" = 1 ]; then echo "A task ledger exists at $L. Contents follow. If it has open steps, continue from Next step without re-verifying finished steps."; echo; cat "$L"; elif [ "$N" -gt 1 ]; then echo "$N task ledgers exist. Summary of each follows. If asked what we are working on, answer from this. Before continuing one, ask which, then read its full ledger."; for f in $L; do echo; echo "=== $f"; awk '/^## Goal/{g=1;next} /^## Location/{g=0} /^## Next step/{n=1;next} /^## /{n=0} g||n{print}' "$f"; done; fi`;

// Earlier deploys wired these bash ledger hooks, which `ledger hook` replaced, these hook scripts
// without logged.sh, and the two hooks of the v1 task list, which is off. They are removed from any
// entry, also one with hooks of your own, so that no hook runs twice and v1 stays off.
const RETIRED_HOOK_COMMANDS = new Set([
  SEPTEMBER_PRE_COMPACT,
  SEPTEMBER_SESSION_START,
  '"$HOME"/.claude/hooks/worktree-gate.sh',
  '"$HOME"/.claude/hooks/ledger-gate.sh',
  '"$HOME"/.claude/hooks/ledger-list.sh',
  '"$HOME"/.claude/hooks/ledger-list.sh prompt-submit',
  '"$HOME"/.claude/hooks/ledger-list.sh pre-compact',
  '"$HOME"/.claude/hooks/derived-data-gate.sh',
  '"$HOME"/.claude/hooks/denied-read-retry.sh',
  '"$HOME"/.claude/hooks/deploy-drift.sh',
  '"$HOME"/.claude/hooks/usage-pace.sh',
  '"$HOME"/.claude/bin/ledger hook session-start',
  '"$HOME"/.claude/bin/ledger hook pre-compact',
]);

const isRetiredHook = (hook: unknown, retired: ReadonlySet<string>): boolean => isObject(hook) && typeof hook.command === 'string' && retired.has(hook.command);

/** `entry` without its retired hooks; undefined when none is left. */
function withoutRetiredHooks(entry: unknown, retired: ReadonlySet<string>): unknown {
  if (!isObject(entry) || !Array.isArray(entry.hooks) || !entry.hooks.some((hook) => isRetiredHook(hook, retired))) return entry;
  const hooks = entry.hooks.filter((hook) => !isRetiredHook(hook, retired));
  return hooks.length === 0 ? undefined : { ...entry, hooks };
}

/** `entries` without their retired hooks; undefined when none is left. */
function withoutRetiredEntries(entries: unknown, retired: ReadonlySet<string>): unknown {
  if (!Array.isArray(entries)) return entries;
  const cleaned = entries.map((entry) => withoutRetiredHooks(entry, retired));
  if (cleaned.every((entry, index) => entry === entries[index])) return entries;
  const kept = cleaned.filter((entry) => entry !== undefined);
  return kept.length === 0 ? undefined : kept;
}

// Earlier deploys replaced this event whole, so a policy hook beside one of yours there is no choice of yours to run it twice.
const WIRED_ONCE_EVENT = 'SessionStart';

const mergeHookEvent = (retiredEverywhere: ReadonlySet<string>): MergeChild => (event, liveEntries, policyEntries) => {
  if (!Array.isArray(liveEntries) || !Array.isArray(policyEntries)) {
    return policyEntries;
  }
  const retired = event === WIRED_ONCE_EVENT
    ? new Set([...retiredEverywhere, ...hookCommands({ hooks: { [event]: policyEntries } }).map(({ command }) => command)])
    : retiredEverywhere;
  const isOwned = (entry: unknown): boolean => policyEntries.some((ownedEntry) => isDeepStrictEqual(entry, ownedEntry));
  const kept = liveEntries.map((entry) => withoutRetiredHooks(entry, retired)).filter((entry) => entry !== undefined && !isOwned(entry));
  return [...kept, ...policyEntries];
};

// Allow rules an earlier policy granted and this one no longer does; they are removed from your allow rules too.
export const RETIRED_ALLOW_RULES: ReadonlySet<string> = new Set();

const mergePermission = (retired: ReadonlySet<string>): MergeChild => (key, liveRules, policyRules) => {
  if (key !== 'allow' || !Array.isArray(liveRules) || !Array.isArray(policyRules)) return policyRules;
  const kept = liveRules.filter((rule) => !(typeof rule === 'string' && retired.has(rule)));
  const added = policyRules.filter((rule) => !kept.some((liveRule) => isDeepStrictEqual(liveRule, rule)));
  return [...kept, ...added];
};

/** A live child the policy does not set, as the merge keeps it; undefined drops it. */
type KeepChild = (key: string, liveValue: unknown) => unknown;

function mergeKey(
  liveValue: unknown,
  policyValue: unknown,
  mergeChild = takePolicy,
  keepChild: KeepChild = (_key, value) => value,
): [unknown, string[], string[]] {
  if (!(isObject(liveValue) && isObject(policyValue))) {
    return [policyValue, isDeepStrictEqual(liveValue ?? null, policyValue) ? [] : [''], []];
  }
  const merged = new Map(Object.entries(liveValue));
  const changed: string[] = [];
  for (const [key, value] of Object.entries(policyValue)) {
    const mergedValue = mergeChild(key, merged.get(key), value);
    if (!isDeepStrictEqual(merged.get(key) ?? null, mergedValue)) changed.push(key);
    merged.set(key, mergedValue);
  }
  const kept: string[] = [];
  for (const key of Object.keys(liveValue).filter((key) => !Object.hasOwn(policyValue, key))) {
    const keptValue = keepChild(key, liveValue[key]);
    if (keptValue === liveValue[key]) kept.push(key);
    else {
      changed.push(key);
      if (keptValue === undefined) merged.delete(key);
      else merged.set(key, keptValue);
    }
  }
  return [Object.fromEntries(merged), changed, kept];
}

/** `overlay` over `base`: objects merge key by key, arrays gain the overlay's new items after their own, and any other overlay value wins. */
function overlaid(base: unknown, overlay: unknown): unknown {
  if (Array.isArray(base) && Array.isArray(overlay)) {
    return [...base, ...overlay.filter((item) => !base.some((baseItem) => isDeepStrictEqual(baseItem, item)))];
  }
  if (!(isObject(base) && isObject(overlay))) return overlay;
  const merged: JsonObject = { ...base };
  for (const [key, value] of Object.entries(overlay)) merged[key] = Object.hasOwn(base, key) ? overlaid(base[key], value) : value;
  return merged;
}

export const readJsonPolicy = (policyPath: string): JsonObject => requireObject(JSON.parse(readText(policyPath)));

export const basePolicyFile = (repo = REPO): string => path.join(repo, 'settings.policy.json');
export const agentPolicyFile = (repo = REPO): string => path.join(repo, 'settings.policy.agent.json');

/** The Claude policy a Mac of `kind` gets from `repo`: the base policy, with the agent overlay over it on an agent Mac. */
export function claudePolicy(repo: string, kind: MachineKind | undefined): JsonObject {
  const base = readJsonPolicy(basePolicyFile(repo));
  return kind === 'agent' ? requireObject(overlaid(base, readJsonPolicy(agentPolicyFile(repo)))) : base;
}

export function hookCommands(policy: JsonObject): { event: string; matcher?: string; command: string }[] {
  if (!isObject(policy.hooks)) return [];
  return Object.entries(policy.hooks).flatMap(([event, entries]) =>
    (Array.isArray(entries) ? entries : []).flatMap((entry) =>
      isObject(entry) && Array.isArray(entry.hooks)
        ? entry.hooks.flatMap((hook) =>
          isObject(hook) && typeof hook.command === 'string'
            ? [{ event, ...(typeof entry.matcher === 'string' ? { matcher: entry.matcher } : {}), command: hook.command }]
            : [])
        : [],
    ),
  );
}

export interface JsonPolicyOptions {
  /** A policy merged over the one at `policyPath`: its hook entries and allow rules follow the base ones. */
  overlayPath?: string;
  /** Hook commands removed from your hooks, besides RETIRED_HOOK_COMMANDS. */
  retiredHookCommands?: Iterable<string>;
  retiredAllowRules?: ReadonlySet<string>;
  /** Leaves the plugins of the marketplace `ledger` on or off as they are: it is the operator's own. */
  keepLedgerPlugins?: boolean;
}

export function applyJson(
  policyPath: string,
  target: string,
  backupDir: string,
  dry = false,
  { overlayPath, retiredHookCommands = [], retiredAllowRules = RETIRED_ALLOW_RULES, keepLedgerPlugins = false }: JsonPolicyOptions = {},
): [string[], string[]] {
  const base = readJsonPolicy(policyPath);
  const policy = overlayPath === undefined ? base : requireObject(overlaid(base, readJsonPolicy(overlayPath)));
  if (keepLedgerPlugins && isObject(policy.enabledPlugins)) {
    policy.enabledPlugins = Object.fromEntries(Object.entries(policy.enabledPlugins).filter(([plugin]) => !plugin.endsWith('@ledger')));
  }
  if (!existsSync(target)) {
    if (!dry) writeSettings(target, policy);
    return [Object.keys(policy).sort(), []];
  }
  const retiredHooks = new Set([...RETIRED_HOOK_COMMANDS, ...retiredHookCommands]);
  const mergeChild: Record<string, MergeChild> = {
    hooks: mergeHookEvent(retiredHooks),
    permissions: mergePermission(retiredAllowRules),
  };
  const keepChild: Record<string, KeepChild> = {
    hooks: (_event, entries) => withoutRetiredEntries(entries, retiredHooks),
  };
  const live = requireObject(JSON.parse(readText(target)));
  const merged = new Map(Object.entries(live));
  const changed: string[] = [];
  const kept: string[] = [];
  for (const [key, value] of Object.entries(policy)) {
    const [newValue, subChanged, subKept] = mergeKey(
      Object.hasOwn(live, key) ? live[key] : undefined,
      value,
      Object.hasOwn(mergeChild, key) ? mergeChild[key] : takePolicy,
      Object.hasOwn(keepChild, key) ? keepChild[key] : undefined,
    );
    merged.set(key, newValue);
    changed.push(...subChanged.map((subkey) => (subkey === '' ? key : `${key}.${subkey}`)));
    kept.push(...subKept.map((subkey) => `${key}.${subkey}`));
  }
  kept.push(...Object.keys(live).filter((key) => !Object.hasOwn(policy, key)));
  if (changed.length === 0) return [[], kept.sort()];
  if (!dry) {
    backup(target, backupDir);
    writeSettings(target, Object.fromEntries(merged));
  }
  return [changed.sort(), kept.sort()];
}

/**
 * The indexes of the table header lines, `[t]` or `[[t]]`, which TOML allows after leading whitespace. A line inside a
 * multi-line array or string is not a header, so this follows brackets and strings from the start of the file.
 */
function tomlHeaders(lines: string[]): number[] {
  const headers: number[] = [];
  let depth = 0;
  let open: string | undefined;
  lines.forEach((line, index) => {
    if (depth === 0 && open === undefined && /^[ \t]*\[/.test(line)) {
      headers.push(index);
      return;
    }
    for (let at = 0; at < line.length; at++) {
      const rest = line.slice(at);
      if (open !== undefined) {
        if (open.startsWith('"') && line[at] === '\\') at++;
        else if (rest.startsWith(open)) {
          at += open.length - 1;
          // A multi-line string may end with one or two quotes of its own before its closing three.
          for (let extra = 0; open.length === 3 && extra < 2 && line[at + 1] === open[0]; extra++) at++;
          open = undefined;
        }
      } else if (line[at] === '#') break;
      else if (rest.startsWith('"""') || rest.startsWith("'''")) {
        open = rest.slice(0, 3);
        at += 2;
      } else if (line[at] === '"' || line[at] === "'") open = line[at];
      else if (line[at] === '[') depth++;
      else if (line[at] === ']') depth = Math.max(0, depth - 1);
    }
    // A basic or literal string ends with its line.
    if (open === '"' || open === "'") open = undefined;
  });
  return headers;
}

function setTomlKey(lines: string[], key: string, rawValue: string): boolean {
  const firstTable = tomlHeaders(lines)[0] ?? lines.length;
  for (let index = 0; index < firstTable; index++) {
    const stripped = lines[index]!.trimStart();
    if (stripped.startsWith(key) && stripped.slice(key.length).trimStart().startsWith('=')) {
      const replacement = `${key} = ${rawValue}\n`;
      if (lines[index] === replacement) return false;
      lines[index] = replacement;
      return true;
    }
  }
  // A file with no final newline keeps its last line bare, so end it before adding a line after it.
  if (firstTable > 0 && !lines[firstTable - 1]!.endsWith('\n')) lines[firstTable - 1] += '\n';
  lines.splice(firstTable, 0, `${key} = ${rawValue}\n`);
  if (firstTable + 1 < lines.length) lines.splice(firstTable + 1, 0, '\n');
  return true;
}

function formatTomlValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(formatTomlValue).join(', ')}]`;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return '-0.0';
    const formatted = String(value);
    return /^-?\d+$/.test(formatted) ? `${formatted}.0` : formatted;
  }
  return JSON.stringify(value);
}

export function applyToml(
  policyPath: string,
  target: string,
  backupDir: string,
  dry = false,
): [string[] | null, number | null] {
  const policy: unknown = parseToml(readText(policyPath), { integersAsBigInt: true });
  if (typeof policy !== 'object' || policy === null || Array.isArray(policy)) {
    throw new TypeError('Expected a TOML table');
  }
  const flat = Object.entries(policy).filter((entry) => {
    const value: unknown = entry[1];
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return true;
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype !== Object.prototype && prototype !== null;
  });
  if (!existsSync(target)) return [null, null];
  // Changed lines take the file's own line ending, so a CRLF file stays CRLF.
  const { text, eol } = readLines(target);
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const changed = flat
    .filter(([key, value]) => setTomlKey(lines, key, formatTomlValue(value)))
    .map(([key]) => key);
  const tables = tomlHeaders(lines).length;
  if (changed.length === 0) return [[], tables];
  const updated = lines.join('');
  parseToml(updated, { integersAsBigInt: true });
  if (!dry) {
    backup(target, backupDir);
    writeFileSync(target, eol === '\n' ? updated : updated.replaceAll('\n', eol));
  }
  return [changed, tables];
}

function applyPolicy({ backupDir, dry = false, noCodex = false, codex = false, kind, keepLedgerPlugins = false }: { backupDir: string; dry?: boolean; noCodex?: boolean; codex?: boolean; kind?: MachineKind; keepLedgerPlugins?: boolean }): number {
  const verb = dry ? 'would apply' : 'applied';
  // A human Mac loses the agent hooks an earlier setup wired. A Mac of no known kind keeps them, so a deploy before
  // anyone sets the kind does not strip the gate off an agent Mac.
  const agent: JsonPolicyOptions = kind === 'agent'
    ? { overlayPath: agentPolicyFile() }
    : kind === 'human'
      ? { retiredHookCommands: hookCommands(readJsonPolicy(agentPolicyFile())).map(({ command }) => command) }
      : {};
  const home = os.homedir();
  const [changed, untouched] = applyJson(basePolicyFile(), path.join(home, '.claude/settings.json'), backupDir, dry, { ...agent, keepLedgerPlugins });
  console.log(`claude   policy keys ${verb}: ${changed.length > 0 ? changed.join(', ') : 'already current'}`);
  if (untouched.length > 0) console.log(`         left alone: ${untouched.join(', ')}`);

  const target = path.join(home, '.codex/config.toml');
  if (noCodex) {
    console.log('codex    skipped (--no-codex)');
    return 0;
  }
  if (!existsSync(target)) {
    if (codex) {
      console.error(`codex    ERROR: ${target} not found`);
      return 1;
    }
    console.log('codex    skipped (no ~/.codex/config.toml; pass --codex to require it)');
    return 0;
  }
  const [codexChanged, tables] = applyToml(path.join(REPO, 'codex/policy.toml'), target, backupDir, dry);
  console.log(
    `codex    policy keys ${verb}: ${codexChanged !== null && codexChanged.length > 0 ? codexChanged.join(', ') : 'already current'}`,
  );
  console.log(`         left alone: ${tables} tables of local state (projects, plugins, mcp_servers)`);
  return 0;
}

/** Runs the command line `argv`, without the node and script paths, and gives its exit code. */
export function main(argv = process.argv.slice(2)): number {
  const args = parseArguments([
    { name: '--backup-dir', value: 'BACKUP_DIR', required: true },
    { name: '--no-codex' },
    { name: '--codex', help: 'fail if Codex is absent' },
    { name: '--dry-run', help: 'report changes, write nothing' },
    { name: '--kind', value: 'KIND', help: `${MACHINE_KINDS.join(' or ')}; only agent gets the agent overlay` },
    { name: '--keep-ledger-plugins', help: 'leave plugins of the marketplace ledger on or off as they are' },
  ], argv);
  const backupDir = args['--backup-dir'];
  if (typeof backupDir !== 'string') throw new TypeError('--backup-dir must be a string');
  const kind = args['--kind'];
  if (kind !== undefined && !isMachineKind(kind)) {
    console.error(`apply-policy: --kind takes ${MACHINE_KINDS.join(' or ')}, not ${String(kind)}`);
    return 2;
  }
  return applyPolicy({
    kind,
    backupDir,
    dry: args['--dry-run'] === true,
    noCodex: args['--no-codex'] === true,
    codex: args['--codex'] === true,
    keepLedgerPlugins: args['--keep-ledger-plugins'] === true,
  });
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}

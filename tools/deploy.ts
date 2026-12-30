import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentPolicyFile, hookCommands, readJsonPolicy } from './apply-policy.js';
import { buildRules } from './build-rules.js';
import { isMain } from './cli.js';
import { modsLines } from './deploy-mods-lines.js';
import { isMachineKind, MACHINE_KINDS, type MachineKind } from './machine-kind.js';
import { currentModels, registry } from './models.js';

// bin/deploy passes the path it was called through; import.meta.url is the realpath, and
// link targets and the CLAUDE.md retirement check must use the caller's path.
const REPO = process.env.DEPLOY_REPO || path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const ALL_AGENTS = ['researcher', 'runner', 'ui-runner', 'opus-implementer', 'fable-implementer', 'sol-implementer', 'astra-implementer', 'astra-reviewer', 'codex-runner', 'reviewer'];
export const CODEX_AGENTS = ['sol-implementer', 'astra-implementer', 'astra-reviewer', 'codex-runner'];
export const MODELS = currentModels(registry()).map((model) => model.name).join(',');
const HOOKS = ['commit-msg', 'prepare-commit-msg', 'pre-commit', 'pre-merge-commit', 'pre-push', 'pre-rebase', 'post-checkout', 'post-merge', 'post-commit', 'post-rewrite'];

interface DeployOptions {
  dry?: boolean;
  force?: boolean;
  revert?: boolean;
  noArgent?: boolean;
  t3?: boolean;
  noT3?: boolean;
  noAntigravity?: boolean;
  noStacks?: boolean;
  noGithooks?: boolean;
  noCodex?: boolean;
  noMods?: boolean;
  codex?: boolean;
  agents?: string;
  models?: string;
  migrate?: boolean;
  fromWorktree?: boolean;
  /** Saved as "machineKind" in ~/.claude/ledger-settings.json; a deploy without it uses the saved one. */
  kind?: MachineKind;
  /** Set by the wizard, which asks about the other moves itself: after the move of each .claude/ledger.md, name none. */
  asksAboutMoves?: boolean;
}

export class DeployError extends Error {
  constructor(message: string, readonly status = 1) { super(message); }
}

// NEEDS_OPERATOR of tools/ledger/failure.ts, which deploy does not import (see LEDGER); keep them in step.
export const NEEDS_OPERATOR = 6;

const NOT_WITH_MIGRATE: [keyof DeployOptions, string][] = [
  ['revert', '--revert'],
  ['force', '--force'],
  ['noArgent', '--no-argent'],
  ['t3', '--t3'],
  ['noT3', '--no-t3'],
  ['noAntigravity', '--no-antigravity'],
  ['noStacks', '--no-stacks'],
  ['noGithooks', '--no-githooks'],
  ['noCodex', '--no-codex'],
  ['noMods', '--no-mods'],
  ['codex', '--codex'],
  ['agents', '--agents'],
  ['models', '--models'],
  ['fromWorktree', '--from-worktree'],
  ['kind', '--kind'],
];

function machineKind(value: string | undefined): MachineKind {
  if (isMachineKind(value)) return value;
  throw new DeployError(`--kind takes ${MACHINE_KINDS.join(' or ')}${value ? `, not ${value}` : ''}`);
}

export function parseDeployArguments(argv: string[]): { options: DeployOptions; help: boolean } {
  const opts: DeployOptions = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    switch (arg) {
      case '--dry-run': opts.dry = true; break;
      case '--force': opts.force = true; break;
      case '--revert': opts.revert = true; break;
      case '--no-argent': opts.noArgent = true; break;
      case '--t3': opts.t3 = true; break;
      case '--no-t3': opts.noT3 = true; break;
      case '--no-antigravity': opts.noAntigravity = true; break;
      case '--no-stacks': opts.noStacks = true; break;
      case '--no-githooks': opts.noGithooks = true; break;
      case '--no-codex': opts.noCodex = true; break;
      case '--no-mods': opts.noMods = true; break;
      case '--codex': opts.codex = true; break;
      case '--migrate': opts.migrate = true; break;
      case '--from-worktree': opts.fromWorktree = true; break;
      case '--agents':
      case '--models': {
        const value = argv[++index];
        if (!value || value.startsWith('-')) throw new DeployError(`${arg} needs a comma-separated list`);
        opts[arg === '--agents' ? 'agents' : 'models'] = value;
        break;
      }
      case '--kind': opts.kind = machineKind(argv[++index]); break;
      case '-h':
      case '--help': return { options: opts, help: true };
      default:
        if (arg.startsWith('--agents=')) opts.agents = arg.slice('--agents='.length);
        else if (arg.startsWith('--models=')) opts.models = arg.slice('--models='.length);
        else if (arg.startsWith('--kind=')) opts.kind = machineKind(arg.slice('--kind='.length));
        else throw new DeployError(`unknown flag: ${arg}   (try --help)`);
    }
  }
  const conflict = opts.migrate ? NOT_WITH_MIGRATE.find(([key]) => opts[key] !== undefined) : undefined;
  if (conflict) throw new DeployError(`--migrate only moves stored task data and deploys no files, so it cannot go with ${conflict[1]}`);
  if (opts.t3 && opts.noT3) throw new DeployError('--t3 and --no-t3 cannot go together');
  return { options: opts, help: false };
}

// Run as a command, never imported: deploy runs on Node 20.12, and the ledger's SQLite storage needs 22.13.
const LEDGER = path.join(REPO, 'bin/ledger');

/** How deploy runs bin/ledger and tools/apply-policy.ts, and where the other commands it runs print their errors. */
export interface Children {
  /** Runs bin/ledger with `args` from `home`. */
  ledger(home: string, args: string[]): SpawnSyncReturns<string>;
  /** Runs tools/apply-policy.ts with `args`, and gives its exit code. */
  policy(args: string[]): number;
  /** The stderr of each other command: this process's own, or a pipe whose text deploy writes to process.stderr. */
  stderr: 'inherit' | 'pipe';
}

const AS_COMMANDS: Children = {
  ledger: (home, args) => spawnSync(LEDGER, args, { cwd: home, encoding: 'utf8' }),
  // A command, so that a policy file that fails to parse keeps the CLI's own diagnostics and stack.
  policy: (args) => {
    const policy = spawnSync(process.execPath, ['--import', 'tsx', path.join(REPO, 'tools/apply-policy.ts'), ...args], { cwd: REPO, stdio: 'inherit' });
    if (policy.error) throw policy.error;
    return policy.status ?? 1;
  },
  stderr: 'inherit',
};

let children = AS_COMMANDS;

/** Lets a test run deploy inside its own process, where what it prints must reach the streams the test reads. Gives the function that puts the commands back. */
export function replaceChildrenForTests(replacement: Children): () => void {
  children = replacement;
  return () => {
    children = AS_COMMANDS;
  };
}

function command(program: string, args: string[], allowFailure = false): string {
  const result = spawnSync(program, args, { encoding: 'utf8', stdio: ['inherit', 'pipe', children.stderr] });
  if (result.stderr) process.stderr.write(result.stderr);
  if (!allowFailure && (result.error || result.status !== 0)) {
    throw new DeployError(result.error?.message ?? '', result.status ?? 1);
  }
  return (result.stdout ?? '').replace(/\n+$/, '');
}

const MARKETPLACE = 'ledger';
/** Each mod and the feature it needs, in install order: ledger-t3 needs the ledger mod. */
const MODS: { name: string; feature?: string }[] = [{ name: 'ledger' }, { name: 'ledger-t3', feature: 't3' }];
const modId = (name: string): string => `${name}@${MARKETPLACE}`;
const MOD_COMMANDS = MODS.map(({ name }) => `/${name}`).join(', ');

function runClaude(args: string[]): string {
  const result = spawnSync('claude', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', children.stderr] });
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error || result.status !== 0) {
    throw new DeployError(`deploy: claude ${args.join(' ')} failed${result.error ? `: ${result.error.message}` : ''}`);
  }
  return result.stdout;
}

function claudeList<T>(args: string[]): T[] {
  const listArgs = [...args, 'list', '--json'];
  const stdout = runClaude(listArgs);
  let list: unknown;
  try {
    list = JSON.parse(stdout);
  } catch {
    list = undefined;
  }
  if (!Array.isArray(list)) {
    throw new DeployError(`deploy: claude ${listArgs.join(' ')} printed something that is not a JSON list:\n${stdout.slice(0, 200)}`);
  }
  return list as T[];
}

function samePath(first: string, second: string): boolean {
  const real = (file: string): string => existsSync(file) ? realpathSync(file) : path.resolve(file);
  return real(first) === real(second);
}

const PAST = { add: 'added', install: 'installed', uninstall: 'uninstalled' } as const;

function filesUnder(root: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(entryPath);
      else files.set(path.relative(root, entryPath), readFileSync(entryPath));
    }
  };
  visit(root);
  return files;
}

function sameTree(first: string, second: string): boolean {
  if (!existsSync(first) || !existsSync(second)) return false;
  const [a, b] = [filesUnder(first), filesUnder(second)];
  return a.size === b.size && [...a].every(([file, bytes]) => b.get(file)?.equals(bytes));
}

function savedConfigArgs(mod: string): string[] {
  const stdout = runClaude(['plugin', 'configure', mod, '--json']);
  let config: { configured?: unknown; inputs?: Record<string, unknown> };
  try {
    config = JSON.parse(stdout);
  } catch {
    throw new DeployError(`deploy: claude plugin configure ${mod} --json printed something that is not JSON:\n${stdout.slice(0, 200)}`);
  }
  const configured = Array.isArray(config.configured) ? config.configured.filter((key): key is string => typeof key === 'string') : [];
  return configured.flatMap((key) => ['--config', `${key}=${String(config.inputs?.[key] ?? '')}`]);
}

// Installed from this repo as a folder marketplace. Claude Code runs a cached copy of each mod, so deploy
// reinstalls a mod whose copy differs from mods/<name>, and uninstalls a mod whose feature is off. --revert
// leaves both in place: they live in Claude Code's own plugin state, which deploy does not own.
function deployMods(opts: DeployOptions, features: string[]): void {
  if (opts.noMods) {
    console.log('mods     skipped (--no-mods)');
    return;
  }
  if (!command('sh', ['-c', 'command -v claude'], true)) {
    console.log(modsLines.noClaude());
    return;
  }
  const change = (verb: keyof typeof PAST, args: string[], what: string, done = `mods     ${PAST[verb]} ${what}`): void => {
    if (opts.dry) {
      console.log(`mods     would ${verb} ${what}`);
      return;
    }
    runClaude([...args, '--scope', 'user']);
    console.log(done);
  };
  const marketplaces = claudeList<{ name: string; path?: string; installLocation?: string }>(['plugin', 'marketplace']);
  const located = (name: string) => {
    const found = marketplaces.find((entry) => entry.name === name);
    const location = found?.path ?? found?.installLocation;
    return found && { location, fromRepo: Boolean(location && samePath(location, REPO)) };
  };
  const wanted = MODS.filter(({ feature }) => !feature || features.includes(feature));
  const marketplace = located(MARKETPLACE);
  if (marketplace && !marketplace.fromRepo) {
    console.log(modsLines.marketplaceElsewhere(MARKETPLACE, marketplace.location ?? 'an unknown source'));
    console.log(modsLines.skippedInstall(wanted.map(({ name }) => modId(name))));
    return;
  }
  let plugins: { id: string; scope?: string; installPath?: string }[] | undefined;
  const listPlugins = () => (plugins ??= claudeList(['plugin']));
  // Deploy installs at user scope only; an install at another scope is the operator's own.
  const installedByDeploy = (mod: string) => listPlugins().find(({ id, scope }) => id === mod && scope === 'user');
  if (marketplace) console.log(`mods     marketplace ${MARKETPLACE} already added`);
  else change('add', ['plugin', 'marketplace', 'add', REPO], `marketplace ${MARKETPLACE} (this repo)`);
  for (const { name, feature } of MODS) {
    const mod = modId(name);
    const installed = installedByDeploy(mod);
    if (feature && !features.includes(feature)) {
      if (installed) change('uninstall', ['plugin', 'uninstall', mod], `${mod} (the ${feature} feature is off)`);
    } else if (!installed) change('install', ['plugin', 'install', mod], `${mod} (/${name})`, modsLines.installed(mod, name));
    else if (installed.installPath && sameTree(installed.installPath, path.join(REPO, 'mods', name))) console.log(`mods     ${mod} already installed`);
    else if (opts.dry) console.log(`mods     would reinstall ${mod} (installed copy differs from mods/${name})`);
    else reinstall(mod, name);
  }
}

// An uninstall drops the mod's saved config, so the install passes it back.
function reinstall(mod: string, name: string): void {
  const configArgs = savedConfigArgs(mod);
  runClaude(['plugin', 'uninstall', mod, '--scope', 'user', '--keep-data']);
  try {
    runClaude(['plugin', 'install', mod, '--scope', 'user', ...configArgs]);
  } catch (error) {
    if (!(error instanceof DeployError)) throw error;
    throw new DeployError(`${error.message}\ndeploy: ${mod} is now uninstalled; run deploy again to install it`, error.status);
  }
  console.log(modsLines.reinstalled(mod, name));
}

// A copy of MOVE_KINDS and Move in tools/ledger/pending.ts, which deploy must not import (see LEDGER); keep them in step.
const MOVE_KINDS = ['repo-ids', 'active', 'records'] as const;
type MoveKind = (typeof MOVE_KINDS)[number];

/**
 * One item of `ledger store migrate --pending --json`: `auto` is false for a task the move leaves, for `reason`;
 * `accepted` when that task needs no person. A ledger from before `accepted` sends none.
 */
export interface PendingMove {
  kind: MoveKind;
  from: string;
  to: string;
  auto: boolean;
  reason?: string;
  accepted?: true;
}

export const MIGRATE_HINT = 'Run bin/deploy --migrate to move them.';

/** Runs bin/ledger from HOME, not this repo: the repo's own worktrees are found through the task records, as every other repo's are. */
export function runLedger(home: string, args: string[]): SpawnSyncReturns<string> {
  return children.ledger(home, args);
}

export const printedLines = (ran: SpawnSyncReturns<string>): string[] => `${ran.stdout ?? ''}${ran.stderr ?? ''}`.split('\n').filter((line) => line.trim() !== '');

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

const isMove = (value: unknown): value is PendingMove =>
  isRecord(value)
  && MOVE_KINDS.some((kind) => kind === value.kind)
  && typeof value.from === 'string'
  && typeof value.to === 'string'
  && typeof value.auto === 'boolean';

/** What `ledger store migrate --pending` finds still to move, or why it could not check, with the code it exited with. */
export function pendingMoves(home: string): { moves: PendingMove[] } | { error: string; status: number | null } {
  const ran = runLedger(home, ['store', 'migrate', '--pending', '--json']);
  if (ran.error) return { error: ran.error.message, status: ran.status };
  let parsed: unknown;
  try {
    parsed = JSON.parse(ran.stdout);
  } catch {
    parsed = undefined;
  }
  const moves = isRecord(parsed) ? parsed.moves : undefined;
  if (ran.status === 0 && Array.isArray(moves) && moves.every(isMove)) return { moves };
  const error = isRecord(parsed) && typeof parsed.error === 'string' ? parsed.error : `${ran.stderr}${ran.stdout}`.trim();
  return { error: error || `ledger store migrate --pending exited ${ran.status ?? 'on a signal'}`, status: ran.status };
}

/** The moves still to do; or, reported, the code a failed check gives: 6 when the check needs a person, else 1, also when it exited 0. */
function checkMoves(home: string, what = 'moves'): PendingMove[] | number {
  const found = pendingMoves(home);
  if (!('error' in found)) return found.moves;
  console.log(`moves    could not check for ${what}: ${found.error}`);
  return found.status === NEEDS_OPERATOR ? NEEDS_OPERATOR : 1;
}

/** The moves a check found, or none when it failed, for a report that a failed check does not stop. */
const orNone = (checked: PendingMove[] | number): PendingMove[] => (typeof checked === 'number' ? [] : checked);

export const moveText = ({ from, to, auto, reason }: PendingMove): string => (auto ? `${from} → ${to}` : `${from} stays: ${reason ?? 'the move leaves it'}`);

const printMoves = (moves: PendingMove[]): void => {
  for (const move of moves) console.log(`moves    ${move.kind.padEnd(8)} ${moveText(move)}`);
};

const needsPerson = ({ auto, accepted }: PendingMove): boolean => !auto && !accepted;

/** An accepted move's task: its `from` without the place it starts with, `archive` or `evidence`, which means nothing to a reader. */
const acceptedName = ({ from }: PendingMove): string => from.slice(from.indexOf(' ') + 1);

// Prints the texts of pendingText in tools/ledger/pending.ts, which deploy cannot import (see LEDGER); keep them in step.
function printLeftovers(moves: PendingMove[]): void {
  const stuck = moves.filter(needsPerson);
  if (stuck.length > 0) {
    console.log(`moves    ${stuck.length === 1 ? '1 task needs a person to move it:' : `${stuck.length} tasks need a person to move them:`}`);
    printMoves(stuck);
  }
  const accepted = moves.filter((move) => move.accepted);
  if (accepted.length === 0) return;
  console.log(
    `moves    ${accepted.length === 1
      ? '1 finished task stays under its old repo folder name, as that folder is gone or unknown. Nothing to do: it stays readable in the archive.'
      : `${accepted.length} finished tasks stay under their old repo folder name, as that folder is gone or unknown. Nothing to do: they stay readable in the archive.`}`,
  );
  for (const move of accepted) console.log(`moves    ${acceptedName(move)}: ${move.reason}`);
}

const canMove = (moves: PendingMove[], kind?: MoveKind): boolean => moves.some((move) => move.auto && (kind === undefined || move.kind === kind));

/** The lines of `ledger store migrate --repo-ids` on what it left, each of which runMoves prints itself from its last check. */
const LEFT_BY_REPO_IDS = /^(left |(kept|would keep) \d+ finished tasks? )/;

function runMove(home: string, kind: MoveKind): SpawnSyncReturns<string> {
  const moved = runLedger(home, ['store', 'migrate', `--${kind}`]);
  for (const line of printedLines(moved)) {
    if (kind !== 'repo-ids' || !LEFT_BY_REPO_IDS.test(line)) console.log(`ledgers  ${line}`);
  }
  return moved;
}

/**
 * Runs each kind of move, in order, when a check made just before it lists a task it can take: a list shown earlier may
 * be out of date, and a move may make a task of a later kind movable. A move exits 1 for any task it leaves, also one the
 * check named already, which is no failure, and 6 when a task it leaves needs a person. Prints each task that stays, with
 * why, the accepted ones only with `showAccepted`. Gives 6 when a move or a check needs a person, or a task the last
 * check names needs one, ahead of any other failure, as that person must act either way. Else gives 1 when a check
 * fails, a move could not run or exited with another code above 1, or a task the last check names can still move.
 */
export function runMoves(home: string, { showAccepted = true } = {}): number {
  let broken = false;
  let forOperator = false;
  const status = (code: number): number => (forOperator ? NEEDS_OPERATOR : code);
  for (const kind of MOVE_KINDS) {
    const moves = checkMoves(home);
    if (typeof moves === 'number') return status(moves);
    if (!canMove(moves, kind)) continue;
    const moved = runMove(home, kind);
    if (moved.status === NEEDS_OPERATOR) {
      forOperator = true;
      continue;
    }
    const rerun = `ledger store migrate --${kind}`;
    if (moved.error) console.log(`ledgers  could not run ${rerun}: ${moved.error.message}`);
    else if (moved.status === null || moved.status > 1) console.log(`ledgers  ${rerun} exited ${moved.status ?? 'on a signal'}`);
    broken ||= moved.error !== undefined || moved.status === null || moved.status > 1;
  }
  const moves = checkMoves(home);
  if (typeof moves === 'number') return status(moves);
  printLeftovers(showAccepted ? moves : moves.filter(({ accepted }) => !accepted));
  if (canMove(moves)) {
    console.log('moves    still to do after the run:');
    printMoves(moves.filter(({ auto }) => auto));
  }
  if (moves.some(needsPerson)) return NEEDS_OPERATOR;
  return status(broken || canMove(moves) ? 1 : 0);
}

/** --migrate gives 6 while a task its last check names needs a person, as only that person can move it. */
function migrate(home: string, dry: boolean): number {
  const moves = checkMoves(home);
  if (typeof moves === 'number') return moves;
  if (moves.length === 0) {
    console.log('Nothing to move.');
    return 0;
  }
  if (!dry && canMove(moves)) return runMoves(home);
  printMoves(moves.filter(({ auto }) => auto));
  printLeftovers(moves);
  if (dry || !moves.some(needsPerson)) return 0;
  console.log('Nothing deploy can move: each task above stays for the reason it names.');
  return NEEDS_OPERATOR;
}

/**
 * After a deploy: moves each .claude/ledger.md into the ledger store, as the ledger now installed reads only the store,
 * then, unless `named` is false, names the other moves still to do. A ledger it leaves, a run that fails, or a check that
 * fails is reported and does not fail the deploy: the rest is installed.
 */
function moveAfterDeploy(home: string, named: boolean): void {
  const rerun = 'ledger store migrate --active';
  const moved = runMove(home, 'active');
  if (moved.error) console.log(`ledgers  could not run ${rerun}: ${moved.error.message}. Run it by hand.`);
  else if (moved.status !== 0) console.log(`ledgers  ${rerun} exited ${moved.status ?? 'on a signal'}; the deploy is done. Fix what it names above, then run ${rerun} again.`);
  if (!named) return;
  const other = orNone(checkMoves(home, 'other moves')).filter(({ auto }) => auto);
  if (other.length === 0) return;
  printMoves(other);
  console.log(`moves    ${MIGRATE_HINT}`);
}

function listMovesStillToDo(home: string): void {
  const moves = orNone(checkMoves(home)).filter(({ accepted }) => !accepted);
  if (moves.length === 0) return;
  console.log('moves    still to do:');
  printMoves(moves);
}

/** T3 Code is on this machine when ~/.t3 is a folder or T3CODE_HOME is not empty. */
export function detectT3(env: { T3CODE_HOME?: string }, home: string): boolean {
  return Boolean(env.T3CODE_HOME) || statSync(path.join(home, '.t3'), { throwIfNoEntry: false })?.isDirectory() === true;
}

const isFile = (filename: string): boolean => existsSync(filename) && statSync(filename).isFile();

// The file and key that readMachineKind in tools/ledger/settings.ts reads, which deploy does not import (see LEDGER).
const ledgerSettingsFile = (home: string): string => path.join(home, '.claude', 'ledger-settings.json');

/** The ledger settings; empty without the file. Fails for one it cannot read: taking the kind as unset would deploy the wrong hooks. */
function readLedgerSettings(home: string): Record<string, unknown> {
  const file = ledgerSettingsFile(home);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new DeployError(`deploy: cannot read ${file} (${(error as Error).message}). Fix it, then deploy again.`);
  }
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch {
    throw new DeployError(`deploy: ${file} is not valid JSON. Fix it, then deploy again.`);
  }
  if (!isRecord(settings) || Array.isArray(settings)) throw new DeployError(`deploy: ${file} holds no JSON object. Fix it, then deploy again.`);
  return settings;
}

function savedMachineKind(home: string): MachineKind | undefined {
  const kind = readLedgerSettings(home).machineKind;
  return isMachineKind(kind) ? kind : undefined;
}

function saveMachineKind(home: string, machineKind: MachineKind): void {
  const settings = readLedgerSettings(home);
  if (settings.machineKind === machineKind) return;
  mkdirSync(path.dirname(ledgerSettingsFile(home)), { recursive: true });
  writeFileSync(ledgerSettingsFile(home), `${JSON.stringify({ ...settings, machineKind }, null, 2)}\n`);
}

function isRepoLink(file: string, dir: string, repoDir: string): boolean {
  return file.startsWith(`${dir}/`)
    && Boolean(lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
    && readlinkSync(file).startsWith(path.join(REPO, repoDir, '/'));
}

/** Whether file, with its symlinks followed, is directory or lies inside it. Compared by device and inode, as a case-insensitive volume spells one folder more than one way. */
function isWithin(file: string, directory: string): boolean {
  const { dev, ino } = statSync(directory, { bigint: true });
  for (let at = realpathSync(file); ; at = path.dirname(at)) {
    const stat = statSync(at, { bigint: true });
    if (stat.dev === dev && stat.ino === ino) return true;
    if (at === path.dirname(at)) return false;
  }
}

function manifestLines(filename: string): string[] {
  if (!isFile(filename)) return [];
  return readFileSync(filename, 'utf8').split('\n').slice(0, -1).filter(Boolean);
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** The hash of each file a `shasum -a 256` listing names, by path. */
function hashLines(filename: string): Map<string, string> {
  const hashes = new Map<string, string>();
  for (const line of manifestLines(filename)) {
    const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (match) hashes.set(match[2], match[1]);
  }
  return hashes;
}

function markdownFiles(directory: string): string[] {
  const names = readdirSync(directory).filter((name) => !name.startsWith('.') && name.endsWith('.md')).sort();
  return (names.length ? names : ['*.md']).map((name) => path.join(directory, name));
}

function readReply(): string {
  let fd: number;
  try {
    fd = openSync('/dev/tty', 'r');
  } catch (error) {
    console.error(`deploy: /dev/tty: ${error instanceof Error ? error.message : String(error)}`);
    return '';
  }
  try {
    const bytes: number[] = [];
    const byte = Buffer.alloc(1);
    while (readSync(fd, byte, 0, 1, null) > 0 && byte[0] !== 10) {
      if (byte[0] !== 0) bytes.push(byte[0]);
    }
    return Buffer.from(bytes).toString('utf8').replace(/^[ \t]+|[ \t]+$/g, '');
  } catch {
    return '';
  } finally {
    closeSync(fd);
  }
}

export function deploy(opts: DeployOptions): number {
  const home = homedir();
  if (opts.migrate) return migrate(home, Boolean(opts.dry));
  const claude = path.join(home, '.claude');
  const rules = path.join(claude, 'rules');
  const hooks = path.join(claude, 'hooks');
  const notes = path.join(claude, 'notes');
  const manifest = path.join(claude, '.ledger-manifest');
  // The hash of each rule and note copy, which tells a copy edited since from deploy's own. Beside the manifest, not in it: older deploys read each manifest line as a path.
  const hashFile = `${manifest}.sha256`;
  const backup = path.join(claude, 'backups', `deploy-${command('date', ['+%Y-%m-%d-%H%M%S'])}`);
  const githooks = path.join(home, '.config/git/hooks');
  // path.join drops the slash a HOME like /x/ ends in, so match on HOME without it.
  const homePrefix = home.replace(/\/+$/, '');
  const short = (filename: string): string => filename.startsWith(homePrefix) ? `~${filename.slice(homePrefix.length)}` : filename;
  const note = (text: string): void => console.log(`${opts.dry ? 'would ' : ''}${text}`);
  const oldWrote = manifestLines(manifest);
  const copyHashes = hashLines(hashFile);
  let agents: string[];
  if (opts.agents) {
    const firstLine = opts.agents.split('\n')[0];
    agents = firstLine === '' ? [] : firstLine.replace(/,$/, '').split(',');
    for (const agent of agents) {
      if (!ALL_AGENTS.includes(agent)) throw new DeployError(`unknown agent: ${agent}\nknown agents: ${ALL_AGENTS.join(' ')}`);
    }
  } else {
    agents = ALL_AGENTS.filter((agent) => !(opts.noCodex && CODEX_AGENTS.includes(agent)) && !(opts.noArgent && agent === 'ui-runner'));
  }
  if (opts.dry) console.log('DRY RUN -- nothing below is written.\n');

  if (opts.revert) {
    let found = 0;
    // A folder now where deploy wrote or would restore a file is not deploy's to remove. Revert
    // leaves each one, goes on with the rest, and fails at the end naming them.
    const folders: { target: string; backup?: string }[] = [];
    const isFolder = (target: string) => lstatSync(target, { throwIfNoEntry: false })?.isDirectory() === true;
    for (const filename of oldWrote) {
      if (!lstatSync(filename, { throwIfNoEntry: false })) continue;
      found++;
      if (isFolder(filename)) {
        folders.push({ target: filename });
        console.log(`${opts.dry ? 'skip    ' : 'skipped '} ${short(filename)} (a folder is there now; revert leaves it)`);
        continue;
      }
      if (!opts.dry) command('rm', ['-f', filename]);
      console.log(`${opts.dry ? 'remove  ' : 'removed '} ${short(filename)}`);
    }
    if (!opts.dry) for (const file of [manifest, hashFile].filter(isFile)) command('rm', ['-f', file]);
    if (!found) console.log('nothing from this repo is in place');
    if (command('git', ['config', '--global', 'core.hooksPath'], true) === githooks) {
      console.log(`hooks    core.hooksPath still points at ${short(githooks)}`);
      console.log('         revert does not unset it; it is global git config, not a file');
      console.log('         to undo it fully: git config --global --unset core.hooksPath');
    }
    console.log(`mods     revert leaves the mods installed (${MOD_COMMANDS}); they are Claude Code plugin state, not files`);
    console.log('         to remove them:');
    for (const { name } of [...MODS].reverse()) console.log(`           claude plugin uninstall ${name}`);
    console.log(`           claude plugin marketplace remove ${MARKETPLACE}`);
    const backups = path.join(claude, 'backups');
    const newest = existsSync(backups) ? readdirSync(backups).filter((name) => name.startsWith('deploy-')).sort().at(-1) : undefined;
    if (!newest) console.log('no backup to restore');
    else {
      const source = path.join(backups, newest);
      console.log(`backup   ${short(source)}`);
      // backUp saves a link as a link, so restore links too, as links with the same target.
      const files = command('find', [source, '(', '-type', 'f', '-o', '-type', 'l', ')'], true);
      for (const file of files ? files.split('\n') : []) {
        const target = path.join(home, path.relative(source, file));
        if (isFolder(target)) {
          const entry = folders.find((f) => f.target === target);
          if (entry) entry.backup = file;
          else {
            folders.push({ target, backup: file });
            console.log(`${opts.dry ? 'skip    ' : 'skipped '} ${short(target)} (a folder is there now; revert leaves it)`);
          }
          continue;
        }
        if (!opts.dry) {
          mkdirSync(path.dirname(target), { recursive: true });
          if (lstatSync(file).isSymbolicLink()) {
            command('rm', ['-f', target]);
            command('cp', ['-pP', file, target]);
          } else command('cp', ['-p', file, target]);
        }
        console.log(`${opts.dry ? 'restore ' : 'restored'} ${short(target)}`);
      }
      console.log('\nRestored each file as it was at that deploy. Later local edits to those');
      console.log(`files are gone. Older backups are still in ${short(backups)}.`);
    }
    if (folders.length) {
      console.error(`\n${opts.dry ? 'Revert would leave' : 'Revert left'} ${folders.length} path${folders.length === 1 ? '' : 's'} alone, because a folder is there now:`);
      for (const { target, backup } of folders) console.error(`  ${short(target)}${backup ? `  (backup: ${short(backup)})` : ''}`);
      console.error('Move each folder away, then copy back any file you want from its backup.');
    }
    if (opts.dry) console.log('\nDRY RUN -- nothing was written.');
    return folders.length && !opts.dry ? 1 : 0;
  }

  // Read also with --kind, so a settings file deploy cannot save into stops it before it writes anything.
  const savedKind = savedMachineKind(home);
  const machine = opts.kind ?? savedKind;
  for (const [deployed, source, noun] of [[rules, 'rules', 'rule'], [notes, 'notes', 'note']] as const) {
    if (existsSync(deployed) && isWithin(deployed, path.join(REPO, source))) {
      throw new DeployError(`deploy: ${short(deployed)} resolves to ${realpathSync(deployed)}, this repo's own ${source}.\nDeploy writes its ${noun} copies there, so it would overwrite the sources.\nMake ${short(deployed)} a folder of its own, then deploy again.`);
    }
  }

  const wrote: string[] = [];
  const declined = new Set<string>();
  const realRepo = realpathSync(REPO);
  const replaceOwnNote = '(a file of your own: deploy would ask, then back it up)';
  /** Why the file at dst is the operator's own: a real file, or a link out of this repo the last deploy did not make. */
  const ownership = (dst: string): string | undefined => {
    const stat = lstatSync(dst, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isSymbolicLink()) return ', not a symlink';
    const target = path.resolve(path.dirname(dst), readlinkSync(dst));
    const intoRepo = existsSync(target)
      ? realpathSync(target).startsWith(`${realRepo}/`)
      : target.startsWith(`${REPO}/`) || target.startsWith(`${realRepo}/`);
    return intoRepo || oldWrote.includes(dst) ? undefined : ' (a symlink outside this repo)';
  };
  /** Whether dst is a rule or note copy changed since deploy wrote it, which replacing would lose: a file that holds neither the copy recorded then nor the one written now. */
  const editedCopy = (dst: string, hash: string): boolean =>
    lstatSync(dst, { throwIfNoEntry: false })?.isFile() === true && ![copyHashes.get(dst), hash].includes(sha256(readFileSync(dst)));
  /** Copies dst, a link as a link, into this deploy's backup folder under its path from HOME, and gives where. */
  const backUp = (dst: string): string => {
    const saved = path.join(backup, path.relative(home, dst));
    mkdirSync(path.dirname(saved), { recursive: true });
    command('cp', ['-pP', dst, saved]);
    return saved;
  };
  /** Asks, unless --force, before a file of the operator's own is replaced, then backs it up. False when the operator declines. */
  const replaceOwn = (dst: string, kind: string, replacement: string): boolean => {
    const label = short(dst);
    if (!opts.force) {
      if (!process.stdin.isTTY) {
        throw new DeployError(`\n${label} is a file of your own${kind}.\nDeploy would back it up and replace it with ${replacement}.\nRun bin/deploy --dry-run to see every change, then --force to proceed.`, NEEDS_OPERATOR);
      }
      process.stdout.write(`${label} is a file of your own${kind}. Back it up and replace it with ${replacement}? [y/N] `);
      if (!['y', 'Y', 'yes', 'YES'].includes(readReply())) {
        console.log(`skipped  ${label}`);
        return false;
      }
    }
    backUp(dst);
    return true;
  };
  /** A link at dst to src, planned from what dst holds now: the target it links to, and why it is a file of your own, if it is. */
  const planLink = (src: string, dst: string) => {
    const target = lstatSync(dst, { throwIfNoEntry: false })?.isSymbolicLink() ? readlinkSync(dst) : undefined;
    return { src, dst, target, kind: target === src ? undefined : ownership(dst) };
  };
  type PlannedLink = ReturnType<typeof planLink> & {
    /** dst is a file equal to src: not one of your own, so deploy backs it up and replaces it without asking. */
    equalCopy?: boolean;
  };
  const link = ({ src, dst, target, kind, equalCopy }: PlannedLink): void => {
    const label = short(dst);
    if (target === src) {
      wrote.push(dst);
      return;
    }
    if (opts.dry) {
      if (kind) console.log(`REPLACE  ${label}   ${replaceOwnNote}`);
      else if (equalCopy) console.log(`relink   ${label}   (replaces a copy equal to ${path.relative(REPO, src)}, after a backup)`);
      else if (target !== undefined) console.log(`relink   ${label}   (now points at ${target})`);
      else console.log(`link     ${label}`);
      wrote.push(dst);
      return;
    }
    if (declined.has(dst)) return;
    if (equalCopy) backUp(dst);
    mkdirSync(path.dirname(dst), { recursive: true });
    command('ln', ['-sfn', src, dst]);
    wrote.push(dst);
    console.log(`linked   ${label}`);
  };

  // --models takes any feature name, t3 included, and --no-t3 must still win.
  const models = (opts.models || MODELS).split(',').map((name) => name.trim()).filter((name) => !opts.noT3 || name !== 't3');
  const features = [...agents, ...models];
  if (!opts.noCodex) features.push('codex');
  if (!opts.noArgent) features.push('argent');
  if (opts.t3 || (!opts.noT3 && detectT3(process.env, home))) features.push('t3');
  if (!opts.noAntigravity) features.push('antigravity');
  if (!opts.noStacks) features.push('gh-stack');
  const agentHooks = path.join(REPO, 'hooks/agent');
  const agentHookNames = readdirSync(agentHooks).filter((f) => f.endsWith('.sh')).sort();
  // Agent Macs set up before deploy linked the gate hold a copy of it. One that differs from the repo copy may hold your own edits, so it stays.
  const agentHookLinks = machine !== 'agent' ? [] : agentHookNames.flatMap((hook): PlannedLink[] => {
    const src = path.join(agentHooks, hook);
    const dst = path.join(hooks, hook);
    if (!lstatSync(dst, { throwIfNoEntry: false })?.isFile()) return [planLink(src, dst)];
    if (readFileSync(dst).equals(readFileSync(src))) return [{ ...planLink(src, dst), kind: undefined, equalCopy: true }];
    console.log(`warning  ${short(dst)} differs from hooks/agent/${hook}; left as it is. Compare them, then delete yours and deploy again to link it.`);
    return [];
  });
  const links: PlannedLink[] = [
    planLink(path.join(REPO, 'ledger.template.md'), path.join(claude, 'ledger.template.md')),
    planLink(path.join(REPO, 'bin/ledger'), path.join(home, '.local/bin/ledger')),
    planLink(path.join(REPO, 'bin/codex-run'), path.join(home, '.local/bin/codex-run')),
    // The settings hooks run it by this path, so they need neither ~/.local/bin nor PATH.
    planLink(path.join(REPO, 'bin/ledger'), path.join(claude, 'bin/ledger')),
    ...readdirSync(path.join(REPO, 'hooks')).filter((f) => f.endsWith('.sh')).sort().map((hook) => planLink(path.join(REPO, 'hooks', hook), path.join(claude, 'hooks', hook))),
    ...agentHookLinks,
    ...agents.map((agent) => planLink(path.join(REPO, 'agents', `${agent}.md`), path.join(claude, 'agents', `${agent}.md`))),
    ...(opts.noGithooks ? [] : [
      planLink(path.join(REPO, 'githooks/_chain'), path.join(githooks, '_chain')),
      ...HOOKS.map((hook) => planLink(path.join(githooks, '_chain'), path.join(githooks, hook))),
    ]),
  ];
  const record = (files: string[]): void => {
    writeFileSync(manifest, `${files.join('\n')}\n`);
    writeFileSync(hashFile, files.filter((file) => copyHashes.has(file)).map((file) => `${copyHashes.get(file)}  ${file}\n`).join(''));
  };
  // A separate output directory prevents older, wider selections from being redeployed.
  const out = mkdtempSync(path.join(tmpdir(), 'ledger-rules-'));
  try {
    const sources = [['rules', rules], ['notes', notes]] as const;
    for (const [source] of sources) {
      // A note left out shares its gate with the rule text that points to it, so only the rules left out are named.
      const status = buildRules({ src: path.join(REPO, source), out: path.join(out, source), features: features.join(','), quiet: source === 'notes' });
      if (status !== 0) return status;
    }
    const copies = sources.flatMap(([source, deployed]) => markdownFiles(path.join(out, source)).map((file) => {
      const dst = path.join(deployed, path.basename(file));
      const hash = sha256(readFileSync(file));
      // A rule or note the last deploy wrote is replaced without asking, a copy or a link alike.
      const ours = oldWrote.includes(dst);
      return { file, dst, hash, kind: ours ? undefined : ownership(dst), edited: ours && editedCopy(dst, hash) };
    }));
    if (!opts.dry) {
      // Every question comes before the first write: a copy written before a refusal misses the manifest, and the next deploy takes it for a file of your own.
      for (const { dst, kind } of copies) if (kind && !replaceOwn(dst, kind, 'a copy deploy generates')) declined.add(dst);
      for (const { dst, kind } of links) if (kind && !replaceOwn(dst, kind, 'a symlink into this repo')) declined.add(dst);
    }
    try {
      const old = path.join(claude, 'CLAUDE.md');
      if (lstatSync(old, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(old).startsWith(`${REPO}/`)) {
        note(`retire   ${short(old)}   (the contract now ships as rules)`);
        if (!opts.dry) command('rm', [old]);
      }
      if (opts.dry) {
        for (const { dst, kind, edited } of copies) {
          if (kind) console.log(`REPLACE  ${short(dst)}   ${replaceOwnNote}`);
          else if (edited) console.log(`REPLACE  ${short(dst)}   (it may hold edits of your own: deploy would back it up)`);
          else console.log(`generate ${short(dst)}`);
          wrote.push(dst);
        }
      } else {
        for (const { file, dst, hash, edited } of copies) {
          if (declined.has(dst)) continue;
          if (edited) console.log(`backed up ${short(dst)} to ${short(backUp(dst))}   (it may hold edits of your own)`);
          // Rules and notes an older deploy linked must be replaced without writing through into the repo.
          mkdirSync(path.dirname(dst), { recursive: true });
          command('rm', ['-f', dst]);
          command('cp', [file, dst]);
          copyHashes.set(dst, hash);
          console.log(`generated ${short(dst)}`);
          wrote.push(dst);
        }
      }
      console.log('rules    generated with their notes, not linked: edits in the repo need another deploy');
      if (!opts.noT3 && !features.includes('t3')) console.log('rules    T3 Code not found, so its parts are left out; --t3 keeps them');
      for (const planned of links) link(planned);
      const onPath = (process.env.PATH ?? '').split(':').some((entry) => entry.replace(/\/+$/, '') === path.join(home, '.local/bin'));
      if (!onPath) {
        console.log('path     ~/.local/bin is not on PATH; add to your shell profile: export PATH="$HOME/.local/bin:$PATH"');
      }

      if (!opts.noGithooks) {
        const current = command('git', ['config', '--global', 'core.hooksPath'], true);
        if (!current) {
          note(`set      core.hooksPath -> ${short(githooks)}`);
          if (!opts.dry) command('git', ['config', '--global', 'core.hooksPath', githooks]);
        } else if (current !== githooks) {
          console.log(`hooks    core.hooksPath is ${current} -- left alone, so the guard is not active`);
          console.log(`         to use it: git config --global core.hooksPath ${short(githooks)}`);
        }
      }
      const skipped = ALL_AGENTS.filter((agent) => !agents.includes(agent));
      if (skipped.length) console.log(`agents   not deployed: ${skipped.join(' ')}`);
      const settingsFile = path.join(claude, 'settings.json');
      const overlayCommands = hookCommands(readJsonPolicy(agentPolicyFile())).map(({ command: line }) => line);
      const ownHookCommands = machine === 'human' && existsSync(settingsFile)
        ? hookCommands(readJsonPolicy(settingsFile)).map(({ command: line }) => line).filter((line) => !overlayCommands.includes(line))
        : [];
      // A link into any ledger checkout, or a copy equal to the repo one, is what an earlier setup placed; anything else may be yours.
      for (const hook of machine === 'human' ? agentHookNames : []) {
        const dst = path.join(hooks, hook);
        const stat = lstatSync(dst, { throwIfNoEntry: false });
        if (!stat) continue;
        // Without the file, Claude Code runs on with the hook silently off.
        if (ownHookCommands.some((own) => own.includes(`/hooks/${hook}`))) {
          console.log(`kept     ${short(dst)}   (your settings.json calls it)`);
          continue;
        }
        const placed = stat.isSymbolicLink() ? readlinkSync(dst).endsWith(`/hooks/agent/${hook}`) : stat.isFile() && readFileSync(dst).equals(readFileSync(path.join(agentHooks, hook)));
        if (!placed) {
          console.log(`warning  ${short(dst)} is neither a link to nor a copy of hooks/agent/${hook}; left as it is.`);
          continue;
        }
        if (!opts.dry) {
          if (stat.isFile()) backUp(dst);
          command('rm', ['-f', dst]);
        }
        console.log(opts.dry ? `remove   ${short(dst)}   (agent hooks are for agent Macs)` : `removed  ${short(dst)}`);
      }
      const agentHookFiles = new Set(agentHookNames.map((hook) => path.join(hooks, hook)));
      for (const filename of oldWrote) {
        if (wrote.includes(filename)) continue;
        if (machine !== 'agent' && agentHookFiles.has(filename)) {
          // A human Mac's were dealt with above. A Mac of no known kind keeps its agent hooks, and --revert still removes them.
          if (machine === undefined && lstatSync(filename, { throwIfNoEntry: false })) wrote.push(filename);
          continue;
        }
        // Older deploys linked notes, so only a note with a recorded hash is a copy deploy wrote.
        const copy = filename.startsWith(`${rules}/`) || (filename.startsWith(`${notes}/`) && copyHashes.has(filename));
        // Hooks, and notes before deploy copied them, are written only as links into the repo; a file or a link of your own in their place is left alone.
        if (!copy && !isRepoLink(filename, hooks, 'hooks') && !isRepoLink(filename, notes, 'notes')) continue;
        const edited = copy && editedCopy(filename, copyHashes.get(filename) ?? '');
        if (!opts.dry) {
          if (edited) console.log(`backed up ${short(filename)} to ${short(backUp(filename))}   (it may hold edits of your own)`);
          command('rm', ['-f', filename]);
        }
        console.log(opts.dry ? `remove   ${short(filename)}   (${copy ? 'no longer selected' : 'no longer in the repo'}${edited ? '; deploy would back it up' : ''})` : `removed  ${short(filename)}`);
      }
    } catch (error) {
      // A failed write leaves in place what this deploy wrote and what the last one wrote: the next deploy must know all of it as its own.
      if (!opts.dry) record([...wrote, ...oldWrote.filter((file) => !wrote.includes(file) && !declined.has(file))]);
      throw error;
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
  if (!opts.dry) record(wrote);
  const policyArgs = ['--backup-dir', backup];
  if (opts.dry) policyArgs.push('--dry-run');
  if (opts.noCodex) policyArgs.push('--no-codex');
  if (opts.codex) policyArgs.push('--codex');
  if (machine) policyArgs.push('--kind', machine);
  const status = children.policy(policyArgs);
  if (status !== 0) return status;
  if (opts.kind && !opts.dry) saveMachineKind(home, opts.kind);
  deployMods(opts, features);
  if (opts.dry) listMovesStillToDo(home);
  else moveAfterDeploy(home, !opts.asksAboutMoves);
  if (opts.dry) console.log('\nDRY RUN -- nothing was written.');
  else if (existsSync(backup) && statSync(backup).isDirectory()) console.log(`backup   ${short(backup)}`);
  return 0;
}

/** The main checkout of `repo` when `repo` is a linked worktree; undefined for a main checkout, or a folder git cannot read. */
function mainCheckoutOfWorktree(repo: string): string | undefined {
  const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], { cwd: repo, encoding: 'utf8' });
  if (result.error || result.status !== 0) return undefined;
  const [gitDir, commonDir] = result.stdout.trim().split('\n');
  return gitDir === commonDir ? undefined : path.dirname(commonDir);
}

/** Retiring a worktree's task deletes the folder, so every link a deploy from there makes would dangle. */
function checkNotLinkedWorktree(opts: DeployOptions): void {
  if (opts.migrate || process.env.DEPLOY_FROM_WORKTREE === '1') return;
  const main = mainCheckoutOfWorktree(REPO);
  if (main === undefined) return;
  const restore = `cd ${main} && bin/deploy`;
  if (!opts.fromWorktree) {
    throw new DeployError(`deploy: ${REPO} is a linked worktree, and retiring its task deletes it along with every link deploy would make. Run deploy from the main checkout: ${restore}`);
  }
  console.error(`deploy: deploying from the linked worktree ${REPO}; retiring its task deletes it and breaks every link made here. To restore them: ${restore}`);
}

export function shouldRunWizard(argv: string[], stdinTTY: boolean | undefined, stdoutTTY: boolean | undefined): boolean {
  return argv.length === 0 && Boolean(stdinTTY) && Boolean(stdoutTTY);
}

const HELP = `Deploy ledger.

Deploy links the ledger and codex-run commands into ~/.local/bin.

  bin/deploy                  link the owned files; apply policy; Codex if present
  bin/deploy --dry-run        print every change and write nothing
  bin/deploy --no-codex       skip Codex, and the four agents that drive it
  bin/deploy --codex          require Codex; fail if ~/.codex/config.toml is missing
  bin/deploy --no-argent      skip ui-runner and the UI automation rule
  bin/deploy --t3             keep the T3 Code parts of the rules where T3 Code is not found
  bin/deploy --no-t3          leave out the T3 Code parts, Gemini included, where it is found
  bin/deploy --no-antigravity skip Gemini through T3 Code's Antigravity provider
  bin/deploy --no-stacks      skip the stacked-PR rule (needs the gh stack extension)
  bin/deploy --no-githooks    skip the git hook guard; leave core.hooksPath alone
  bin/deploy --no-mods        skip the Claude Code mods (${MOD_COMMANDS})
  bin/deploy --agents a,b,c   deploy only these agents
  bin/deploy --models a,b     keep only these models in the routing rules
  bin/deploy --kind agent|human
                              save what this Mac is for; agent Macs also get the
                              agent hooks and the agent policy overlay
  bin/deploy --force          replace a file of your own without asking
  bin/deploy --revert         undo the last deploy
  bin/deploy --from-worktree  deploy from a linked worktree anyway (see below)
  bin/deploy --migrate        move stored task data to its newest format; deploy no files
  bin/deploy --migrate --dry-run
                              list what --migrate would move, and move nothing

Run --dry-run first against a config you care about.

Deploy links into the checkout it runs from. In a linked worktree, retiring its
task deletes that folder, and every link with it, so deploy refuses there and
names the command to run in the main checkout. --from-worktree deploys anyway,
for trying out a branch; run deploy from the main checkout again to restore the
links. --help and --migrate link nothing and run anywhere.

After the files, deploy moves each .claude/ledger.md into the ledger store, then
names any other stored task data still in an older format. --migrate moves it,
and does not offer to pull new commits first. Each move is a ledger store
migrate command, which checks again as it runs. A task a move cannot take
safely is left as it is and named with the reason, after the wizard's Deploy too.
--migrate exits 6 when such a task waits for a person to move it; its dry run
exits 0.

The contract ships as rule files in ~/.claude/rules/, which Claude Code loads
for every project. Deploy writes them as copies made for this machine, so an
edit to a rule in the repo takes effect at the next deploy. The notes the rules
point to are written the same way, to ~/.claude/notes/. T3 Code counts as
found when ~/.t3 is a folder or T3CODE_HOME is set. Your own
~/.claude/CLAUDE.md is never touched.

Deploy also installs a chaining git hook dispatcher in ~/.config/git/hooks and
points core.hooksPath at it. Each hook strips AI attribution trailers from the
commit message, then hands over to the repository's own hook of the same name,
so nothing a project keeps in .git/hooks stops working. If core.hooksPath is
already set to something else, deploy leaves it alone and says so. --revert
removes the files but does not unset core.hooksPath.

Deploy does NOT own ~/.claude/settings.json or ~/.codex/config.toml. Those hold
local state the apps write: project trust levels, plugins, marketplaces, MCP
servers, your model choice. It merges a few policy keys and leaves the rest.
`;

/** Runs the command line: the wizard in a terminal when there are no arguments, deploy otherwise. Sets process.exitCode. */
export function main(argv: string[]): void {
  const fail = (error: unknown): void => {
    if (error instanceof Error && error.message) console.error(error.message);
    process.exitCode = error instanceof DeployError ? error.status : 1;
  };
  try {
    const { options, help } = parseDeployArguments(argv);
    if (help) {
      process.stdout.write(HELP);
      return;
    }
    checkNotLinkedWorktree(options);
    if (shouldRunWizard(argv, process.stdin.isTTY, process.stdout.isTTY)) {
      // Not awaited: wizard.ts imports this module, so a top-level await here deadlocks.
      // Loaded on demand so scripted runs never load the prompt library.
      import('./wizard.js').then(({ runWizard }) => runWizard()).then((status) => { process.exitCode = status; }, fail);
    } else process.exitCode = deploy(options);
  } catch (error) {
    fail(error);
  }
}

if (isMain(import.meta.url)) main(process.argv.slice(2));

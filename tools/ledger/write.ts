import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { claimLedger, inThread, refuseIfHeld } from './claims.js';
import { hostOfflineMessage, offlineHosts, parentUnreachable, readLiveData } from './dispatch.js';
import {
  addChild,
  addDecision,
  addLocationBullet,
  clearStatus,
  fillLedger,
  markStarted,
  placeChildren,
  removeChildren,
  removeLine,
  setGoal,
  setLocationBullet,
  setStatus,
  unpark,
  withChildMain,
  withDesignRefsBullet,
  withoutClaim,
  withoutQuestion,
  withoutLocationBullets,
} from './edit.js';
import { fail, Failure, needsOperator } from './failure.js';
import { exists, isFolder, readText, writeAtomic } from './files.js';
import { clonedText, installPackages, type PackagesRestored } from './install.js';
import { findSection, isNewSlug, isPlaceholder, isReadableSlug, openingFence, isRepoKeyShape, parseDependencies, parseLedger, serializeLedger, showDependencies, startBlock, type Child, type ChildMark, type Claim, type Dependency, type Location, type StartParent, type Status, type StatusValue, type TaskRef } from './format.js';
import {
  addWorktree,
  branchExists,
  checkoutRoot,
  commitOf,
  commonDir,
  currentBranch,
  ghDefaultBranch,
  gitDir,
  inMainCheckout,
  isBranchName,
  mainCheckout,
  originHead,
  ownOpenPr,
  prState,
  removeWorktree,
  shortCommit,
} from './git.js';
import { tasksNaming } from './live-named.js';
import { withLock } from './lock.js';
import { samePath, taskWorktree, type LedgerPaths } from './paths.js';
import { isFolderName, withHint } from './migrate-repo-ids.js';
import { FINISHED, hasStage, isKind, KINDS, STAGES, type Kind } from './kinds.js';
import { labelsOf } from './labels.js';
import { badRequiresText, hostFit, requirementsOf, requiresText, type RequiresLines } from './requires.js';
import { thisHostXcodes } from './this-host.js';
import { ownNotes, parseRecord, renderRecord, storedText } from './record.js';
import { githubRepo, remoteKey, repoKey, repoLabel } from './repo-key.js';
import { isFolderHere, isRepoPath, knownReposText, oneRepoNamed, t3Titles, underHome } from './repo-name.js';
import { runClock, runConsole, runEnv } from './run-io.js';
import { arriveMoved } from './move.js';
import { holdsUnmovedLedger } from './unmoved.js';
import { plural } from './views.js';
import { prunedFields, shedWorktree } from './worktrees.js';
import { hostProblem, noteOwnHost, readFleetParallel } from './settings.js';
import { checkPrLink, checkTransition, stateOf } from './states.js';
import { keyAndAliases, type Change, type LedgerStore } from './store.js';
import { checkoutForGo } from './repo-clone.js';
import { pullAfterMiss } from './sync.js';
import { pauseForTest } from './wait.js';
import { holdsTask, startResult } from './start-reservation.js';
import { childOf, parseThreadAt, startedByLine, type T3Thread } from './parent-thread.js';
import {
  activeTask,
  archiveCopiesOf,
  asWritten,
  checkoutHere,
  checkoutsOf,
  childrenOf,
  dependenciesOf,
  dependencyTask,
  findTasks,
  findNamed,
  findNamedOfOneRepo,
  inRepo,
  keyOf,
  mainsHere,
  movedHere,
  recordedCheckout,
  standInRepoOf,
  storedMainHere,
  storedRepo,
  storedRepoOf,
  isDone,
  listedChildren,
  locateChild,
  namedChildren,
  notASlug,
  notOnThisMachine,
  orderedChildren,
  revivedNote,
  sameTask,
  taskRef,
  taskRefByKey,
  theTask,
  UNKNOWN_HOST,
  wasChildOf,
  type ChildStatus,
  type ListedChild,
  type MainHere,
  type Place,
  type RepoOf,
  type Task,
} from './tasks.js';

type Ref = Required<TaskRef>;
/**
 * `beforeClone`, when set, runs as checkBeforeClone does, right before `ledger go` clones the repo of `task`, and throws
 * to refuse the clone, as a start through startTask does when its plan is refused.
 */
export type Context = { paths: LedgerPaths; cwd: string; store: LedgerStore; beforeClone?: (task: Task, tasks: Task[]) => void };

/** A Context for work that the folder a command runs in plays no part in. */
export type StoreContext = Omit<Context, 'cwd'>;

export function readLedger({ store }: Context, task: Task): string {
  return (store[task.place].read(task.repo, task.name) ?? fail(`The ledger ${task.file} is gone.`)).text;
}

/** Rewrites a live ledger with `change` of its text as it is now, which may differ from the text in `task`. True when it was written. */
export function updateLedger(context: Context, task: Task, change: Change<string>): boolean {
  if (task.place === 'archive') throw new Error(`An archive copy is never changed: ${task.file}`);
  if (task.elsewhere) fail(notOnThisMachine(task));
  return task.place === 'active' ? updateActive(context, task, change) : context.store.backlog.update(task.repo, task.name, change);
}

/** Adds the host label this machine stamps on records to its own, so they stay its own after "host" changes. */
function noteStamped({ store, paths }: Context): void {
  if (store.host !== undefined) noteOwnHost(paths.home, store.host);
}

/**
 * Rewrites the active record `name` of `repo` with `change`, as Active.update does. A record that names a label this
 * machine stamped before "host" changed names its host now, so other machines see whose task it is. A record that
 * names another machine is refused as the record lock reads it, as a pull may have put one there since it was looked up.
 */
export function updateActive(context: Context, { repo, name }: { repo: string; name: string }, change: Change<string>): boolean {
  const { host, ownHosts } = context.store;
  let restamped = false;
  const written = context.store.active.update(repo, name, (text) => {
    const refused = otherMachineRecord(context.store, name, text);
    if (refused !== undefined) fail(refused);
    const changed = change(text);
    if (changed === undefined || host === undefined) return changed;
    const named = parseLedger(changed).location.host;
    restamped = named !== undefined && named !== host && (ownHosts?.has(named) ?? false);
    return restamped ? (setLocationBullet(changed, 'host', host) ?? changed) : changed;
  });
  if (restamped) noteStamped(context);
  return written;
}

/** Why updateActive refuses the active record `name` with `text`: it names a host that is none of this machine's. */
export function otherMachineRecord({ host, ownHosts }: LedgerStore, name: string, text: string): string | undefined {
  const { host: owner, worktree } = parseLedger(text).location;
  const others = owner !== undefined && host !== undefined && owner !== host && !(ownHosts?.has(owner) ?? false);
  return others ? notOnThisMachine({ slug: name, worktree, host: owner }) : undefined;
}

/** Why a slug an active task has names no other task: a slug is one task in every clone of a repo, as in the backlog. */
export const takenText = (slug: string, worktree: string | undefined, location: string): string =>
  `The task ${slug} is active already, in the worktree ${worktree ?? 'its ledger names'}, so no other task can take its name: ${location}`;

/** The local date, as the old scripts wrote it. */
export const today = (): string => runClock().today();

const oneLine = (text: string): string => text.trim().split(/\s+/).join(' ');

/** `text` as one shell word: unchanged when no character needs quoting, else in single quotes. */
export const shellWord = (text: string): string => (/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`);

/**
 * The command that prints the question of `gate` for `task`, as `<slug>@<main>` when it is not a task of `repo`, the
 * session's, so it names that repo's task; the slug alone when no main checkout of its repo is known. `main` is by
 * default the one its record names, which may be stale, so a caller that found the task at a checkout names that one.
 * A slug that starts with `-` follows `--`, or the CLI would read it as an option.
 */
export function gateCommand(gate: string, task: Task, repo: string, main = task.main): string {
  const { slug } = task;
  const ref = task.repoKeys.includes(repo) || main === undefined ? slug : shellWord(`${slug}@${main}`);
  return `ledger task gate ${gate} ${slug.startsWith('-') ? `-- ${ref}` : ref}`;
}

const slugRule = (slug: string): string =>
  `"${slug}" cannot name a new task. A new slug starts with a lowercase letter or digit and has only lowercase letters, digits and hyphens.`;

function repoOf(cwd: string): string {
  return mainCheckout(cwd) ?? fail(`${cwd} is not inside a git repository.`);
}

/** `<slug>` when the task is in the repo of `cwd`, else `<slug>@<main>`, the form every command takes. */
function nameFrom(cwd: string) {
  const here = mainCheckout(cwd);
  return ({ slug, main }: Ref): string => (here !== undefined && samePath(here, main) ? slug : `${slug}@${main}`);
}

/** How the ledger of a task in `fromMain` names `ref` in a line: `<slug>`, or `<slug> @ <main>` in another repo. */
const linkFrom = (fromMain: string, ref: Ref): string => (samePath(fromMain, ref.main) ? ref.slug : `${ref.slug} @ ${ref.main}`);

/** The active task this command runs in: the one of the linked worktree that holds `cwd`. A main checkout has none. */
export function currentTask(store: LedgerStore, cwd: string): Task | undefined {
  const root = checkoutRoot(cwd);
  const main = mainCheckout(cwd);
  if (root === undefined || main === undefined || samePath(root, main)) return undefined;
  return activeTask(store, root);
}

/** The ledger template; with `refs`, it holds a `- design refs:` bullet for fillLedger to fill. */
function readTemplate(paths: LedgerPaths, refs: string | undefined): string {
  const file = path.join(paths.home, '.claude', 'ledger.template.md');
  let text: string;
  try {
    text = readText(file);
  } catch {
    return fail(`No ledger template at ${paths.tilde(file)}. Run ledger deploy to install it.`);
  }
  if (refs === undefined) return text;
  return withDesignRefsBullet(text) ?? fail(`--design-refs needs a ## Location section for its - design refs: line, and the template ${paths.tilde(file)} has none. Add the section, or leave out --design-refs.`);
}

/** The design refs of a task that names none: `none` in a repo with an llp/ folder at `root`, and no line in any other. */
const designRefs = (root: string): string | null => (isFolder(path.join(root, 'llp')) ? 'none' : null);

function checkTarget(main: string, slug: string, branch: string): void {
  if (!isBranchName(main, branch)) fail(`${branch} is not a valid branch name.`);
  if (branchExists(main, branch)) fail(`The branch ${branch} already exists in ${main}.`);
  const folder = taskWorktree(main, slug);
  if (exists(folder)) fail(`The folder ${folder} already exists.`);
}

/** info/exclude is shared by every worktree of the repo and never committed. */
function excludeEvidence(main: string): void {
  const common = commonDir(main);
  if (common === undefined) return;
  const exclude = path.join(common, 'info', 'exclude');
  const current = exists(exclude) ? readText(exclude) : '';
  if (current.split('\n').includes('.claude/evidence/')) return;
  try {
    writeAtomic(exclude, `${current}${current === '' || current.endsWith('\n') ? '' : '\n'}.claude/evidence/\n`);
  } catch {
    runConsole().error(`warning: .claude/evidence/ was not added to ${exclude}`);
  }
}

const short = (folder: string, commit: string): string => shortCommit(folder, commit) ?? commit.slice(0, 7);

type Started = { worktree: string; branch: string; base: string; ledger: string };

const startedLines = ({ worktree, branch, base, ledger }: Started): string[] => [`worktree ${worktree}`, `branch   ${branch}`, `base     ${base}`, `ledger   ${ledger}`];

/**
 * A new task: a backlog ledger, or, with --stack or --here, a worktree. `main` is the checkout it was written for, which
 * a task written by repo key has none of. `repo` is the key it is filed under, which `<slug>@<repo>` names it by from
 * any folder. `noted` is the ledger that got a Decisions line.
 */
export type CreatedTask = { slug: string; main?: string; repo: string; status: 'backlog' | 'active'; ledger: string; worktree?: string; branch?: string; base?: string; noted?: string; start?: string };

export function createdText({ status, ledger, repo, worktree, branch, base, noted, start }: CreatedTask): string {
  const lines = worktree === undefined || branch === undefined || base === undefined ? [`ledger:  ${ledger}`, `status:  ${status}`] : startedLines({ worktree, branch, base, ledger });
  lines.push(`repo:    ${repo}`);
  if (noted !== undefined) lines.push(`${worktree === undefined ? 'noted:  ' : 'noted   '} ${noted}`);
  if (start !== undefined) lines.push(`start:   ${start}`);
  return lines.join('\n');
}

/** Fails when an active task filed under one of `repos`, a repo's key and its old ones, has `slug`, naming its worktree. */
function refuseActive(store: LedgerStore, slug: string, repos: readonly string[]): void {
  for (const repo of repos) {
    const found = store.active.read(repo, slug);
    if (found !== undefined) fail(takenText(slug, parseLedger(found.text).location.worktree, found.location));
  }
}

/** Fails when the backlog of the repo key `key` has `slug`, under that key or an old one. */
function refuseBacklog({ store, paths }: StoreContext, key: string, slug: string): void {
  const filedUnder = keyAndAliases(store.aliases.read(), key).find((repo) => store.backlog.has(repo, slug));
  if (filedUnder !== undefined) fail(`A backlog task ${slug} already exists: ${paths.tilde(store.backlog.location(filedUnder, slug))}`);
}

/**
 * A new task's ledger as `fill` makes it. A slug that a retired task of the repo had is refused without `revive`; with it,
 * the ledger notes which archive copy it revives, so it is not taken for a leftover copy of it (leftoverOf).
 */
function revivable({ store, paths }: StoreContext, key: string, slug: string, revive: boolean): (markdown: string) => string {
  const copy = archiveCopiesOf(store, key, slug)[0];
  if (copy === undefined) return (markdown) => markdown;
  if (!revive) needsOperator(`The task ${slug} was retired on ${copy.archived}: ${paths.tilde(copy.file)}. Give the new task another slug, or add --revive to use ${slug} again.`);
  return (markdown) => {
    const record = parseRecord(markdown);
    record.notes.push(revivedNote(today(), copy.name));
    return renderRecord(record);
  };
}

/** `markdown`, a new active ledger, naming this machine's host, which tells other machines whose task it is. */
const onThisHost = ({ host }: LedgerStore, markdown: string): string => (host === undefined ? markdown : (setLocationBullet(markdown, 'host', host) ?? markdown));

/**
 * Writes the active record of a new task, filed under the key of the repo at `main`. It fails, writing nothing, when the
 * slug is taken, and when `text` names no host or no worktree: lookup finds a record by its worktree, and other machines
 * tell whose task it is by its host.
 */
function createActive({ store, paths }: Context, main: string, slug: string, text: string): string {
  const ledger = parseLedger(text);
  const { host, worktree } = ledger.location;
  if (findSection(ledger.sections, 'Location') === undefined) fail(`The ledger of ${slug} has no ## Location section to name its host and worktree, so ${slug} was not made. Add a ## Location section to the template for a new task, then try again.`);
  if (host === undefined) fail(`${hostProblem(paths.home) ?? 'This machine has no host label.'} An active record must name its host, so ${slug} was not made.`);
  if (worktree === undefined) fail(`The ledger of ${slug} has no "- worktree:" line under ## Location to name its worktree, so ${slug} was not made. Add "- worktree: <path>" there, or to the template for a new task, then try again.`);
  const repo = repoKey(main);
  refuseActive(store, slug, keyAndAliases(store.aliases.read(), repo));
  const location = store.active.location(repo, slug);
  if (!store.active.create(repo, slug, text)) {
    // Another command took the slug since the check.
    refuseActive(store, slug, [repo]);
    fail(`Another command wrote ${location} while ${slug} was being made. Nothing was made. Try again.`);
  }
  return location;
}

/**
 * A new branch at `base` in the worktree <main>/.claude/worktrees/<slug>, with the active record `ledgerText` makes from
 * the Location values. `moved` runs once the record is written; a throw there removes the record again. Any failure
 * removes the worktree and branch again.
 */
function startWorktree(context: Context, main: string, slug: string, branch: string, base: string, ledgerText: (started: Omit<Started, 'ledger'>) => string, moved = (): void => {}): Started {
  const { store } = context;
  const commit = commitOf(main, base) ?? fail(`${base} names no commit in ${main}.`);
  checkTarget(main, slug, branch);
  const worktree = taskWorktree(main, slug);
  const error = addWorktree(main, worktree, branch, commit);
  if (error !== undefined) fail(`Could not make the worktree ${worktree}: ${error}`);
  const location = { worktree, branch, base: `${base} @ ${short(main, commit)}` };
  let started: Started;
  try {
    const text = onThisHost(store, ledgerText(location));
    started = { ...location, ledger: createActive(context, main, slug, text) };
    try {
      moved();
    } catch (error) {
      store.active.remove(repoKey(main), slug, storedText(text));
      throw error;
    }
  } catch (error) {
    removeWorktree(main, worktree, branch);
    throw error;
  }
  noteStamped(context);
  excludeEvidence(main);
  return started;
}

/** Gives each of `labels` the store's registry lacks its colour (D53), first used now. */
export function registerLabels(store: LedgerStore, labels: readonly string[]): void {
  if (labels.length > 0) store.labels.register(labels, runClock().now().toISOString());
}

function checkKind(kind: string): asserts kind is Kind {
  if (!isKind(kind)) fail(`--kind takes one of ${KINDS}. "${kind}" is not.`);
}

/**
 * A goal as a ledger keeps it: one line; undefined when it has no text. A heading or a placeholder fails, as the ledger
 * would read back no goal; so does a code fence, which a later fence in the ledger would close, past ## Goal.
 */
export function goalText(goal: string): string | undefined {
  const line = oneLine(goal);
  if (line.startsWith('#') || isPlaceholder(line) || openingFence(line) !== undefined) {
    fail(`A goal cannot start with #, \`\`\` or ~~~, or be a <placeholder>, as the ledger would not read it back as the goal: "${line}". Nothing was written.`);
  }
  return line || undefined;
}

export type TaskOptions = { goal?: string; designRefs?: string; kind?: string; label?: string[]; requires?: string[]; stack?: boolean; here?: boolean; repo?: string; revive?: boolean };

/** The content of a new task, read and checked from the options of `ledger task new`. */
export type TaskFields = { goal?: string; refs?: string; kind: Kind; labels: string[]; requires: string[] };

export function taskFields({ goal, designRefs: refs, kind = 'code', label = [], requires = [] }: TaskOptions): TaskFields {
  if (refs !== undefined && !/^\d+(?:,\d+)*$/.test(refs)) fail(`--design-refs takes LLP numbers, comma-separated, such as 3,12. "${refs}" is not.`);
  checkKind(kind);
  return { refs, kind, labels: labelsOf(label), requires: requirementsOf(requires), goal: goal === undefined ? undefined : goalText(goal) };
}

/** The repo a new task is written for: its key, and the checkout of it the caller named, which its `- main:` line keeps. */
export type NewTaskRepo = { key: string; main?: string };

/**
 * The repo `--repo <repo>` names for a new task (LLP 0004 "Repo by name"). A path (isRepoPath) names the checkout that
 * holds it, as serve passes one; where no checkout is, the repo whose key or old key that path is, as a refusal lists
 * the path keys of other machines. Any other text names the one repo reposNamed finds for it, T3 project titles in.
 * Without --repo, the repo of the checkout the command runs in. A checkout's repo goes by the key it has now, also where
 * its remote still has an old one. A refusal lists the repos it could mean, which never depend on the folder it runs in.
 */
function newTaskRepo({ cwd, store, paths }: Context, repo: string | undefined): NewTaskRepo {
  const inCheckout = (folder: string): NewTaskRepo | undefined => {
    const main = isFolderHere(folder) ? mainCheckout(folder) : undefined;
    if (main === undefined) return undefined;
    const key = repoKey(main);
    return { key: store.aliases.read().get(key) ?? key, main };
  };
  if (repo === undefined) return inCheckout(cwd) ?? fail(`${cwd} is not inside a git repository, so name the repo of the new task with --repo <name>. ${knownReposText(store)}`);
  if (repo === '') fail(`--repo needs the name of a repo, or the path of a checkout. ${knownReposText(store)}`);
  const typed = `--repo ${repo}`;
  if (isRepoPath(repo)) {
    const folder = path.resolve(cwd, underHome(repo, paths.home));
    return inCheckout(folder) ?? { key: oneRepoNamed(store, folder, typed) ?? fail(`${typed} is no folder in a git checkout, and no repo the ledger knows has that path as its key. ${knownReposText(store)}`) };
  }
  const t3 = t3Titles(store, readLiveData(paths.home, runClock().now()));
  const key = oneRepoNamed(store, repo, typed, t3) ?? fail(`${typed} names no repo: no key, alias, label, last segment of a key or T3 project title is ${repo}, ignoring case. ${knownReposText(store)} A checkout is named by its path, such as ./${repo}.`);
  return { key };
}

/**
 * Writes the backlog ledger of a new task `slug` to the store, under the key of `repo`, from the store and the
 * template alone: no checkout is needed, and the folder the command runs in plays no part. A slug a live task of the
 * repo has is refused, and so is one a retired task had, without `revive`. Without `refs`, a repo whose checkout here
 * has an llp/ folder records `none`; refs given are kept as they are, as there may be no checkout to check them in.
 * The branch and worktree folder of the slug are checked in the checkout `main` names, else when the task is started.
 */
export function createBacklogTask(context: StoreContext, slug: string, { key, main }: NewTaskRepo, { goal, refs, kind, labels, requires }: TaskFields, revive = false): CreatedTask {
  const { store, paths } = context;
  if (!isNewSlug(slug)) fail(slugRule(slug));
  const template = readTemplate(paths, refs);
  const backlog = store.backlog.location(key, slug);
  // Before the other checks, so an archived slug is refused with its archive date and --revive also beside a leftover backlog copy.
  const revived = revivable(context, key, slug, revive);
  const aliases = store.aliases.read();
  const keyNow = aliases.get(key) ?? key;
  refuseBacklog(context, keyNow, slug);
  refuseActive(store, slug, keyAndAliases(aliases, keyNow));
  const checkout = main ?? recordedCheckout(store, keyAndAliases(aliases, keyNow));
  const named = refs ?? (checkout === undefined ? null : designRefs(checkout));
  if (main !== undefined) checkTarget(main, slug, slug);
  pauseForTest();
  if (!store.backlog.create(key, slug, revived(fillLedger(template, { slug, goal, main, designRefs: named, kind, labels, requires })))) {
    fail(`A backlog task ${slug} already exists: ${paths.tilde(backlog)}`);
  }
  registerLabels(store, labels);
  return { slug, ...(main === undefined ? {} : { main }), repo: key, status: 'backlog', ledger: backlog };
}

/**
 * `ledger task new`: a backlog task by createBacklogTask, of the repo newTaskRepo finds; with --stack, a worktree on the
 * current branch, and with --here, a ledger for this worktree. With a current task in the folder it runs in, that
 * task's ledger notes the new one as separate work.
 */
export function createTask(context: Context, slug: string | undefined, options: TaskOptions): CreatedTask {
  const { cwd } = context;
  const { stack = false, here = false, repo, revive = false } = options;
  if (here && stack) fail('--here adds a ledger to this worktree, so it takes no --stack.');
  if (here && repo !== undefined) fail('--here adds a ledger to this worktree, so it takes no --repo.');
  if (stack && repo !== undefined) fail('--stack builds on the current branch, so it takes no --repo.');
  if (slug !== undefined && !isNewSlug(slug)) fail(slugRule(slug));
  const fields = taskFields(options);
  // Only once every option reads, as the first use of the store creates a SQLite store.
  const { store } = context;
  if (here) {
    const created = hereTask(context, slug, fields);
    registerLabels(store, fields.labels);
    return created;
  }
  if (slug === undefined) return fail('ledger task new needs a slug, or --here for this worktree.');

  const current = currentTask(store, cwd);
  let target: NewTaskRepo;
  let created: CreatedTask;
  if (stack) {
    const main = repoOf(cwd);
    target = { key: repoKey(main), main };
    created = stackTask(context, slug, main, fields, revive);
  } else {
    target = newTaskRepo(context, repo);
    created = createBacklogTask(context, slug, target, fields, revive);
  }
  return { ...created, ...noteNewTask(context, current, slug, target) };
}

/**
 * Notes the new task `slug` of `target` in the Decisions of `current`, the task the command runs in, as separate work;
 * the command that starts it from there, and the ledger noted.
 */
export function noteNewTask(context: Context, current: Task | undefined, slug: string, target: NewTaskRepo): { start: string; noted?: string } {
  const { named, start } = startCommand(context.cwd, slug, target);
  if (current === undefined) return { start };
  updateLedger(context, current, (text) => addDecision(text, `- New task ${named}: separate work, not part of this goal. ${start} starts it.`));
  return { start, noted: current.file };
}

/**
 * How a ledger of the repo at `cwd` names the new task `slug` of `repo`, and the command that starts it from there: by
 * its slug in its own repo, else by the checkout it was written for, or by its repo key when it names none.
 */
function startCommand(cwd: string, slug: string, { key, main }: NewTaskRepo): { named: string; start: string } {
  const here = mainCheckout(cwd);
  const ownRepo = here !== undefined && (main === undefined ? repoKey(here) === key : samePath(here, main));
  if (ownRepo) return { named: slug, start: `/ledger:go ${slug}` };
  if (main === undefined) return { named: `${slug} in ${key}`, start: `ledger go ${shellWord(`${slug}@${key}`)}` };
  return { named: `${slug} in ${main}`, start: `ledger go ${slug} --repo ${shellWord(main)}` };
}

/** A new task in a worktree on the branch checked out in `cwd`, the one of the repo `main`, as --stack makes it. */
function stackTask(context: Context, slug: string, main: string, { goal, refs, kind, labels, requires }: TaskFields, revive: boolean): CreatedTask {
  const { cwd, store, paths } = context;
  const template = readTemplate(paths, refs);
  const key = repoKey(main);
  const revived = revivable(context, key, slug, revive);
  const aliases = store.aliases.read();
  const keyNow = aliases.get(key) ?? key;
  refuseBacklog(context, keyNow, slug);
  refuseActive(store, slug, keyAndAliases(aliases, keyNow));
  const base = currentBranch(cwd) ?? fail(`--stack needs a branch, but HEAD is detached in ${cwd}.`);
  const root = checkoutRoot(cwd) ?? cwd;
  requirementsHere(store, slug, { requires }, 'Nothing changed. Without --stack, ledger task new puts it in the backlog, for a machine that meets it.');
  const started = startWorktree(context, main, slug, slug, base, (filled) => revived(fillLedger(template, { slug, goal, ...filled, designRefs: refs ?? designRefs(root), kind, labels, requires })));
  registerLabels(store, labels);
  return { slug, main, repo: key, status: 'active', ...started };
}

function hereTask(context: Context, given: string | undefined, { goal, refs, kind, labels, requires }: TaskFields): CreatedTask {
  const { paths, cwd, store } = context;
  const main = repoOf(cwd);
  const worktree = checkoutRoot(cwd) ?? fail(`${cwd} is not inside a git repository.`);
  if (samePath(worktree, main)) fail(`--here needs a linked worktree, and ${cwd} is in the main checkout. A ledger lives only in a linked worktree.`);
  const admin = gitDir(worktree) ?? fail(`git names no git folder for ${worktree}.`);
  // In the worktree's own git folder, so two commands that make a task for one worktree check and write one at a time.
  const { slug, ...started } = withLock(path.join(admin, 'ledger-task'), (): Started & { slug: string } => {
    const own = store.active.byWorktree(worktree);
    if (own !== undefined) fail(`This worktree already has a ledger: ${store.active.location(own.repo, own.slug)}`);
    if (holdsUnmovedLedger(store, worktree)) {
      fail(`This worktree already has a ledger in ${path.join(worktree, '.claude', 'ledger.md')}, not yet moved into the ledger store. Move it with ledger store migrate --active.`);
    }
    const branch = currentBranch(cwd);
    const slug = given ?? (branch?.split('/').at(-1) || path.basename(worktree));
    if (!isNewSlug(slug)) fail(`${slugRule(slug)} Name it: ledger task new --here <slug>`);
    refuseBacklog(context, repoKey(main), slug);
    const commit = commitOf(cwd, 'HEAD') ?? fail(`This worktree has no commit yet: ${worktree}`);
    const location = { worktree, branch: branch ?? 'detached HEAD', base: `HEAD @ ${short(cwd, commit)}` };
    requirementsHere(store, slug, { requires });
    return { slug, ...location, ledger: createActive(context, main, slug, onThisHost(store, fillLedger(readTemplate(paths, refs), { slug, goal, ...location, designRefs: refs ?? designRefs(worktree), kind, labels, requires }))) };
  });
  noteStamped(context);
  excludeEvidence(main);
  return { slug, main, repo: repoKey(main), status: 'active', ...started };
}

/**
 * Starts the backlog task `slug` in the checkout `main` of its repo, filed under `repo`: the repo's key, or an old key
 * that is an alias of it. Filed under that key, it is a task of this repo whatever its `- main:` line names, also when
 * it has none, as a task written by repo key has none. Exit 2 for no backlog task. The backlog ledger goes only as it
 * was read, or, for `arriving`, with the thread its start's launch recorded on it since (threadRecordedOn).
 */
function promote(context: Context, slug: string, main: string, repo: string, arriving?: Arriving): Started {
  const { store } = context;
  const backlog = store.backlog.read(repo, slug) ?? fail(withHint(store, `No backlog task ${slug} for the repo at ${main}.`), 2);
  const { text } = backlog;
  const { location } = parseLedger(text);
  const base = location.base?.ref ?? originHead(main) ?? currentBranch(main) ?? fail(`${main} has no origin/HEAD and a detached HEAD, so there is no branch to start from.`);
  const started = startWorktree(
    context,
    main,
    slug,
    location.branch ?? slug,
    base,
    ({ worktree, branch, base: from }) => fillLedger(text, { slug, worktree, branch, base: from }),
    () => {
      // A throw here makes startWorktree remove the new active record, worktree and branch, so the task stays one backlog ledger.
      if (store.backlog.remove(backlog.repo, backlog.name, text)) return;
      const now = store.backlog.read(backlog.repo, backlog.name)?.text;
      const recorded = arriving !== undefined && now !== undefined && threadRecordedOn(text, now, arriving);
      if (!recorded || !store.backlog.remove(backlog.repo, backlog.name, now)) {
        fail(`Another command changed the backlog ledger ${backlog.location} while ${slug} was being started. Nothing was started. Run ledger go ${slug} again.`);
      }
    },
  );
  return started;
}

/**
 * Whether the backlog ledger `now` is `read` but for the thread `arriving` runs in, which the launch of the start it
 * carries on recorded since (recordOwnThread, recordStartThread): that start, launched in that thread. So the arrival
 * goes on as it would have on `now`, and markArrived names that same thread. Any other change, or another thread, is not.
 */
function threadRecordedOn(read: string, now: string, { id, thread }: Arriving): boolean {
  const before = parseLedger(read).location.start;
  if (thread === undefined || before?.id !== id) return false;
  const recorded = startBlock({ ...before, state: 'launched', thread });
  return isDeepStrictEqual(parseLedger(now).location.start, recorded) && setLocationBullet(read, 'start', undefined) === setLocationBullet(now, 'start', undefined);
}

/**
 * What `ledger go` did. `chain` runs from the named task down to the child it started instead, empty when it started the
 * named task itself. `parent` is the started task's parent and `children` its own child tasks. `marked` is the parent
 * that now marks the task started; `unparked` the parked status it removed. `packages` names the package folders it cloned
 * from the main checkout, and the install command it ran.
 * `tookOverFrom` is the live claim of another session it took over; `unclaimed` says why the session given was not claimed.
 * `cloned` is the address it cloned the repo from, as this machine had no checkout of it. `movedFrom` is the host that
 * moved the task here, which this go gave its worktree.
 */
export type GoResult = {
  slug: string;
  main: string;
  ledger: string;
  worktree: string;
  branch?: string;
  base?: string;
  promoted: boolean;
  chain: Ref[];
  parent?: Ref;
  children: { slug: string; main: string; status: ChildStatus }[];
  unparked?: { date: string; reason: string };
  marked?: { parent: Ref; ledger: string };
  packages: PackagesRestored;
  cloned?: string;
  movedFrom?: string;
  tookOverFrom?: Claim;
  unclaimed?: string;
  warnings: string[];
};

/** The live tasks with the slug of `ref` of repos other than that of `ref`. */
function tasksOfOtherRepos(tasks: Task[], { slug, main }: Ref): Task[] {
  // A ledger the conversion to repo keys left under a folder name is this checkout's when it names it: --repo would lead
  // back here. One under a repo key is another repo's whatever path it names, as that path may hold an unrelated repo.
  const unconverted = (task: Task): boolean => isFolderName(task.repo) && task.main !== undefined && samePath(task.main, main);
  return tasks.filter((task) => task.slug === slug && task.place !== 'archive' && !inRepo(task, main) && !unconverted(task));
}

// A path another machine wrote is no help here, so only a checkout on this machine counts.
const knownCheckout = (store: LedgerStore, task: Task): string | undefined => checkoutHere(store, { keys: task.repoKeys, noRemote: false }, task.main, []);

/**
 * The checkout to start `ref` in when no live ledger of its repo has its slug, but a task of one other repo that this
 * machine has no checkout of does: a clone of that repo (D66). Exit 6 when tasks of more than one other repo have the slug.
 */
function cloneOfAnotherRepo({ paths, store }: Context, tasks: Task[], ref: Ref): GoRepo | undefined {
  const others = tasksOfOtherRepos(tasks, ref);
  const [other] = others;
  // A task active elsewhere or with a checkout here leaves the refusal of refuseMissing as it was before cloning.
  if (other === undefined || others.some((task) => task.elsewhere || knownCheckout(store, task) !== undefined)) return undefined;
  const keys = [...new Set(others.map(keyOf))];
  if (keys.length > 1) needsOperator(`${ref.slug} is a task of ${keys.length} other repos: ${keys.join(', ')}. Say which one: ledger go ${ref.slug} --repo <key>`);
  return checkoutForGo(store, paths.home, ref.slug, storedRepo(store, tasks, keyOf(other)));
}

/**
 * Why no live ledger of this repo has the slug of `ref`, with the exit codes of promote: 3 for a task of another repo,
 * 1 for a retired task or a worktree folder in the way, else 2, as /ledger:go makes a new task only on 2.
 */
function refuseMissing(store: LedgerStore, tasks: Task[], { slug, main }: Ref): never {
  const [elsewhere] = tasksOfOtherRepos(tasks, { slug, main });
  if (elsewhere !== undefined) {
    const checkout = knownCheckout(store, elsewhere);
    const owner =
      checkout === undefined
        ? `it is a task of the repo ${repoLabel(elsewhere.currentRepo ?? elsewhere.repo)}, and this machine has no known checkout of it. Run: ledger go ${slug} --repo <path of its checkout>`
        : `it is a task of the repo at ${checkout}. Run: ledger go ${slug} --repo ${shellWord(checkout)}`;
    fail(withHint(store, `No task ${slug} in the repo at ${main}: ${owner}`), 3);
  }
  const archived = findNamed(tasks, { slug, main }).find(({ place }) => place === 'archive');
  if (archived !== undefined) fail(`${slug} is retired: only its archive copy is left, ${archived.file}.`);
  const folder = taskWorktree(main, slug);
  if (exists(folder)) fail(`The folder ${folder} exists, but no task ledger in it has the slug ${slug}.`);
  return fail(withHint(store, `No backlog task ${slug} for the repo at ${main}.`), 2);
}

/** The live ledger of `ref`: an active task beats a backlog ledger. */
const liveLedger = (tasks: Task[], ref: Ref, repoOf: RepoOf = repoKey): Task | undefined => {
  const live = findNamedOfOneRepo(tasks, ref, repoOf).filter(({ place }) => place !== 'archive');
  return live.find(({ place }) => place === 'active') ?? live[0];
};

/**
 * The checkout to start the backlog task `found` in, named from the checkout `named`, in the order of checkoutHere (LLP
 * 0004 "Project and checkout"): the checkout this machine's host record names for the repo, else `named`. The main the
 * ledger names is left out, as it may be another machine's checkout on a shared disk.
 */
const checkoutToStart = (store: LedgerStore, found: Task, named: string): string => checkoutHere(store, { keys: found.repoKeys, noRemote: false }, undefined, [named]) ?? named;

/**
 * The checkout `ledger go --repo` names, and the key it named the repo by, if any, which picks the repo when the checkout
 * stands in for several. `cloned` is the address ledger go cloned it from.
 */
export type GoRepo = { main: string; key?: string; cloned?: string };

/** Why go refuses an elsewhere task: its machine is offline when a fresh live T3 snapshot says so. */
function notGoneHere({ paths, store }: Context, task: Task): string {
  const { host } = task;
  if (host !== undefined && offlineHosts(store.hosts.list(), readLiveData(paths.home, runClock().now())).has(host)) return hostOfflineMessage(task.slug, host);
  return notOnThisMachine(task);
}

/** The start `id` an arrival carries on (start-task.ts, arriveAt), and the T3 thread it arrives in, if any. */
export type Arriving = { id: string; thread?: string };

/**
 * `pulled` says this go pulled the store already, as for the clone of another repo it goes on in: a go pulls once at most.
 * `arriving` is the start an arrival carries on, which its launch may record a thread on while the go makes the worktree.
 */
type GoOptions = { session?: string; takeOver?: boolean; startedBy?: StartParent | Required<T3Thread>; pulled?: boolean; arriving?: Arriving };

/**
 * Exits 6 when this machine fails a requirement of the task `slug` (D86), by the Xcode versions it has now, as its
 * stored record may be older than an install, and names the hosts whose records meet them all. A `- requires:` line
 * that does not read, or a second one, exits 6 too, as the task would otherwise require nothing. `left`, the last
 * sentence, says what the refusal leaves. Gives the requirements it leaves unchecked, as the Xcode versions of this
 * machine cannot be read.
 */
function refuseUnmet(store: LedgerStore, slug: string, { requires = [], badRequires }: RequiresLines, left = 'Nothing changed.'): string[] {
  if (badRequires !== undefined) needsOperator(`${slug} cannot start: ${badRequiresText(badRequires, slug)} ${left}`);
  if (requires.length === 0) return [];
  const fit = hostFit(requires, thisHostXcodes());
  if (fit.status === 'met') return [];
  if (fit.status === 'unknown') return requires;
  const meeting = store.hosts.list().filter(({ host, xcode }) => host !== store.host && hostFit(requires, xcode).status === 'met').map(({ host }) => host);
  return needsOperator(
    meeting.length === 0
      ? `${slug} cannot start on this machine: ${fit.reason}, and no known host meets it. Install what it needs on a machine, then start it there. ${left}`
      : `${slug} cannot start on this machine: ${fit.reason}. Hosts whose records meet its requirements: ${meeting.join(', ')}. Start it on one of them, or install what it needs here. ${left}`,
  );
}

/**
 * refuseUnmet right before a worktree or an active ledger is made for `slug`, so that no task starts unchecked. Warns
 * at once of what it leaves unchecked, so that a later failure or --json does not lose the warning.
 */
function requirementsHere(store: LedgerStore, slug: string, lines: RequiresLines, left?: string): void {
  const unchecked = refuseUnmet(store, slug, lines, left);
  if (unchecked.length > 0) runConsole().error(`warning: could not read the Xcode versions of this machine, so ${requiresText(unchecked)}, which ${slug} requires, is not checked.`);
}

/**
 * Exits 6 when `task` is a child whose parent runs on another machine, and this one or the parent's has no mailbox to
 * carry its questions and its retire wake (LLP 0004 "Offline and unreachable machines"). Like a failed requirement, it
 * refuses also when the operator chose this machine. `left`, the last sentence, says what the refusal leaves.
 */
function refuseFarParent(store: LedgerStore, task: Task, tasks: Task[], left = 'Nothing changed.'): void {
  const here = store.host;
  if (here === undefined) return;
  const child = childOf(store, task, storedRepoOf(tasks));
  const refusal = child && parentUnreachable(store.hosts.list(), child, here);
  if (refusal !== undefined) needsOperator(`${refusal} ${left}`);
}

/**
 * refuseUnmet, before go clones the repo of `task` (D86), to save a needless clone, then the context's beforeClone. Only
 * for a task with no children: the child a parent starts may be one only the clone shows, and a wrong refusal is worse
 * than a needless clone. goTask checks the task it starts before its worktree, and alone warns of what it leaves
 * unchecked, so the warning comes once.
 */
export function checkBeforeClone({ store, beforeClone }: Context, tasks: Task[], task: Task): void {
  if (task.place !== 'backlog' || namedChildren(task, tasks).length > 0) return;
  refuseUnmet(store, task.slug, task.ledger.location);
  beforeClone?.(task, tasks);
}

/** The task goTarget picked, the chain of tasks down to it from the one named, and its live ledger, if it has one. */
type GoTarget = { chain: Ref[]; picked: Ref; live: Task | undefined; repoOfNamed: RepoOf };

/**
 * The task `ledger go` starts for `named`, out of `tasks`: a parent with a child still in the backlog gives that child.
 * A backlog parent with no such child fails, and so does a task active on another machine. `key` is the repo key that
 * --repo named the repo by, if any.
 */
export function goTarget(context: Context, tasks: Task[], named: Ref, key: string | undefined): GoTarget {
  const { cwd, store } = context;
  const task = liveLedger(tasks, named, key === undefined ? repoKey : standInRepoOf(named.main, key));
  const moved = task !== undefined && movedHere(store, task);
  if (task?.elsewhere && !moved) fail(notGoneHere(context, task));
  // A task found by folder name or by the key --repo gave is filed under a key that is not its checkout's, and so are its children without a path.
  const repoOfNamed = task === undefined ? repoKey : standInRepoOf(named.main, keyOf(task));
  let chain: Ref[] = [];
  // A moved parent is gone to itself, as its worktree comes only with this go; its children wait for the next.
  if (task !== undefined && !moved && namedChildren(task, tasks).length > 0) {
    const blocked: Blocked[] = [];
    chain = firstToStart(tasks, { task, ref: named }, blocked, [named], repoOfNamed, mainsHere(store, tasks, [named.main])) ?? [];
    if (chain.length === 0 && task.place === 'backlog') {
      fail(
        blocked.length > 0
          ? `No child task of ${named.slug} can start yet: ${waitingLines(cwd, blocked).join(' ')}`
          : `No child task of ${named.slug} is left in the backlog, so there is nothing to start. ledger tree show ${named.slug} shows its children.`,
      );
    }
  }
  const picked = chain.at(-1) ?? named;
  if (!isReadableSlug(picked.slug)) fail(notASlug(picked.slug));
  return { chain, picked, live: chain.length === 0 ? task : liveLedger(tasks, picked, repoOfNamed), repoOfNamed };
}

/**
 * The task `ledger go` starts: `found`, its live ledger, `target`, the task and checkout it starts in, and `chain`, from
 * the task named down to the child a parent starts instead. `repo` is the checkout go goes on in, which may be a clone of
 * another repo it made; `movedFrom` the host that moved the task here.
 */
export type GoPick = { chain: Ref[]; found: Task; tasks: Task[]; repoOfNamed: RepoOf; repo: GoRepo | undefined; target: Ref; movedFrom?: string };

/**
 * The task `ledger go` starts for `slug` in `repo`, the checkout --repo named, if any, cloning the repo of a task of
 * another repo this machine has no checkout of. Exit 2 for no task of the repo, 3 for a task of another repo, 1 for a
 * retired task, as refuseMissing gives them.
 */
export function goPick(context: Context, slug: string, repo: GoRepo | undefined, pulled = false): GoPick {
  const { cwd, store } = context;
  if (!isReadableSlug(slug)) fail(notASlug(slug));
  const named = { slug, main: repo?.main ?? repoOf(cwd) };
  let tasks = findTasks(store);
  // A live task of another repo, or a retired one of this repo, is refused as found, with no pull. A repo named with
  // --repo is the one meant, so a live task of another repo does not stand in for a pull.
  const missed = findNamed(tasks, named).length === 0 && (repo !== undefined || !tasks.some((task) => task.slug === slug && task.place !== 'archive'));
  const known = missed ? undefined : liveLedger(tasks, named, repo?.key === undefined ? repoKey : standInRepoOf(named.main, repo.key));
  // A move to this machine that it has not pulled yet still names the machine the task left. A lost task, one whose
  // worktree is gone, and one whose record names no host are refused as found: no pull can bring their worktree here.
  const onOtherMachine = known?.host !== undefined && known.host !== UNKNOWN_HOST;
  const pulls = !pulled && (missed || onOtherMachine);
  if (pulls) {
    pullAfterMiss(context.paths);
    tasks = findTasks(store);
  }
  const { chain, picked, live, repoOfNamed } = goTarget(context, tasks, named, repo?.key);
  const others = live === undefined && repo === undefined ? tasksOfOtherRepos(tasks, picked) : [];
  if (others.length === 1) checkBeforeClone(context, tasks, others[0]);
  const clone = live === undefined && repo === undefined ? cloneOfAnotherRepo(context, tasks, picked) : undefined;
  if (clone !== undefined) {
    const inClone = goPick(context, picked.slug, clone, pulled || pulls);
    return chain.length === 0 ? inClone : { ...inClone, chain };
  }
  const found = live ?? refuseMissing(store, tasks, picked);
  // The main and worktree a moved task's record names are those of the machine it left.
  const movedFrom = movedHere(store, found) ? found.ledger.location.moved?.from : undefined;
  if (found.elsewhere && movedFrom === undefined) fail(notGoneHere(context, found));
  const target = repo === undefined && found.place === 'backlog' ? { slug: picked.slug, main: checkoutToStart(store, found, picked.main) } : picked;
  if (found.place === 'active' && movedFrom === undefined && (found.main === undefined || !samePath(found.main, target.main))) fail(takenText(target.slug, found.worktree, found.file));
  return { chain, found, tasks, repoOfNamed, repo, target, ...(movedFrom === undefined ? {} : { movedFrom }) };
}

/**
 * Starts a task, as /ledger:go does: a parent with a child still in the backlog starts that child instead, a backlog
 * task gets its worktree, a task with a worktree is only gone to. Then its parked status is removed and its parent marks
 * it started; a parent that cannot be marked is a warning, not a failure. A parent in the backlog with no child left
 * there fails, as there is nothing to start. The slug names a ledger that exists, so the reading rule applies. The task is
 * claimed for `session`; a task with a worktree that another session holds live is refused with Held, unless `takeOver`.
 * With no session known, or for a task of another repo than the one it runs in, nothing is claimed. A task of a repo
 * this machine knows no checkout of starts in the checkout checkoutForGo finds or clones. Last, the worktree's
 * packages are installed when it needs it; a failed install exits INSTALL_FAILED and keeps the started task, claim
 * included, so the same start installs again. `startedBy`, the T3 thread that starts the task, with its parent task when
 * known, goes in its `- started by:` Location bullet when it has none; a bullet it has stays, whatever starts it again.
 */
export function goTask(context: Context, slug: string, repo: GoRepo | undefined, { pulled = false, ...options }: GoOptions = {}): GoResult {
  return goPicked(context, goPick(context, slug, repo, pulled), options);
}

/** goTask for the task goPick picked, so that a caller that picked it already does not pick, or clone, again. */
export function goPicked(context: Context, { chain, found, tasks, repoOfNamed, repo, target, movedFrom }: GoPick, { session, takeOver = false, startedBy, arriving }: Omit<GoOptions, 'pulled'> = {}): GoResult {
  const { cwd, store } = context;
  if (found.place === 'backlog' || movedFrom !== undefined) {
    const left = repo?.cloned === undefined ? undefined : `The clone ${repo.main} stays, and no worktree was made.`;
    requirementsHere(store, found.slug, found.ledger.location, left);
    refuseFarParent(store, found, tasks, left);
  }
  const cwdMain = mainCheckout(cwd);
  const inCwdRepo = cwdMain !== undefined && samePath(cwdMain, target.main);
  // A session stays in its own repo, and its touch and release reach only that repo, so a claim elsewhere would hold until it expires.
  const claimFor = inCwdRepo ? session : undefined;
  // A move keeps the claim of the machine it left until a go here, which ends the move and takes the claim over in one write.
  const arrived = movedFrom === undefined ? undefined : arriveMoved(context, found, target.main, claimFor);
  const place =
    arrived !== undefined
      ? { ledger: found.file, worktree: arrived.worktree, branch: arrived.branch, promoted: false }
      : found.place === 'active' && found.worktree !== undefined
        ? { ledger: found.file, worktree: found.worktree, ...(found.branch === undefined ? {} : { branch: found.branch }), promoted: false }
        : { ...promote(context, target.slug, target.main, found.repo, arriving), promoted: true };
  const record = place.promoted ? { repo: repoKey(target.main), name: target.slug } : found;
  const { tookOverFrom } =
    arrived ?? (claimFor === undefined ? {} : claimLedger(context, { slug: target.slug, file: place.ledger, repo: record.repo, name: record.name }, claimFor, { takeOver }));
  if (claimFor === undefined && found.place === 'active' && arrived === undefined) refuseIfHeld(context, found, takeOver);
  const unclaimed = session !== undefined && !inCwdRepo ? `the task is in another repo, so a session in ${target.main} claims it with ledger go ${target.slug}` : undefined;

  const { active } = context.store;
  const { location } = parseLedger(active.read(record.repo, record.name)?.text ?? fail(`The ledger ${place.ledger} is gone.`));
  const parked = parkedOf(location);
  if (parked !== undefined) updateActive(context, record, unpark);
  // @ref LLP 0004#parent-signal-started-by — written once, when the task has none; resumes and re-runs keep it.
  if (startedBy !== undefined && location.startedBy === undefined) updateActive(context, record, (text) => setLocationBullet(text, 'started by', startedByLine(startedBy, () => store.hosts.list())));
  const warnings: string[] = [];
  let marked: GoResult['marked'];
  const parentLine = location.parent;
  let parent: Ref | undefined;
  if (parentLine !== undefined) {
    parent = { slug: parentLine.slug, main: parentLine.main ?? target.main };
    try {
      const here = parentLine.main === undefined ? parent : { slug: parentLine.slug, main: storedMainHere(store, tasks, parent, [target.main]) };
      parent = here;
      if (parentLine.main !== undefined && !samePath(parentLine.main, here.main)) {
        updateActive(context, record, (text) => setLocationBullet(text, 'parent', linkFrom(target.main, here)));
      }
      if (place.promoted) nameChildClone(context, here, target, found.main);
      const change = changeParent(context, `${here.slug}@${here.main}`, 'start', `${target.slug}@${target.main}`);
      if (change.action === 'start' && change.marked) marked = { parent: here, ledger: change.ledger };
    } catch (error) {
      warnings.push(`${target.slug} is not marked started in ${parentLine.slug}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const children = childrenOf(found, target.main, tasks, repoOfNamed, mainsHere(store, tasks, [target.main])).map(({ slug: child, main, status }) => ({ slug: child, main, status }));
  const again = inCwdRepo ? `ledger go ${target.slug}` : `ledger go ${target.slug} --repo ${shellWord(target.main)}`;
  const { warnings: installWarnings, ...packages } = installPackages(place.worktree, again);
  return {
    ...target,
    ...place,
    chain,
    ...(parent === undefined ? {} : { parent }),
    children,
    ...(parked === undefined ? {} : { unparked: parked }),
    ...(marked === undefined ? {} : { marked }),
    packages,
    ...(repo?.cloned === undefined ? {} : { cloned: repo.cloned }),
    ...(movedFrom === undefined ? {} : { movedFrom }),
    ...(tookOverFrom === undefined ? {} : { tookOverFrom }),
    ...(unclaimed === undefined ? {} : { unclaimed }),
    warnings: [...warnings, ...installWarnings],
  };
}

export function goText(context: Context, { main, cloned: clonedFrom, ledger, worktree, branch, base, chain, unparked, marked, packages, movedFrom, tookOverFrom, unclaimed }: GoResult): string {
  const { installed } = packages;
  const cloned = clonedText(packages);
  const name = nameFrom(context.cwd);
  return [
    ...(clonedFrom === undefined ? [] : [`cloned   ${clonedFrom} to ${main}`]),
    ...(base === undefined ? [`worktree ${worktree}`, ...(branch === undefined ? [] : [`branch   ${branch}`]), `ledger   ${ledger}`] : startedLines({ worktree, branch: branch ?? '', base, ledger })),
    ...(movedFrom === undefined ? [] : [`moved    from ${movedFrom}`]),
    ...(chain.length === 0 ? [] : [`chain    ${chain.map(name).join(' ')}`]),
    ...(unparked === undefined ? [] : [`unparked ${unparked.date} — ${unparked.reason}`]),
    ...(marked === undefined ? [] : [`marked   ${marked.ledger}`]),
    ...(installed === undefined ? [] : [`packages ${installed}`]),
    ...(cloned === undefined ? [] : [`packages ${cloned}`]),
    ...(tookOverFrom === undefined ? [] : [`claim    took over from session ${tookOverFrom.session}`]),
    ...(unclaimed === undefined ? [] : [`claim    not claimed: ${unclaimed}`]),
  ].join('\n');
}

export function liveTask(context: Context, name: string): Linked {
  const ref = taskRef(context.cwd, name, context.store);
  return { task: theTask(tasksNaming(context.store, ref), ref, { live: true }), ref };
}

/** A parked status as `ledger go`, `park`, `unpark` and `list --json` give it, a field the status line leaves out as empty. */
type ParkedMark = { date: string; reason: string };

export const parkedOf = ({ status }: Location): ParkedMark | undefined =>
  status?.value === 'parked' ? { date: status.date ?? '', reason: status.detail ?? '' } : undefined;

export type ParkResult = Ref & { ledger: string; parked: ParkedMark };

/** `parked` is the parked status removed; unparked is false when there was none. */
export type UnparkResult = Ref & { ledger: string; unparked: boolean; parked?: ParkedMark };

/**
 * Fails unless the state table lets `task` move to `to` from the state `location` gives it. Set again, a status is only
 * updated, as a second park replaces the reason.
 */
function checkMove(task: Task, location: Location, to: StatusValue): void {
  const from = stateOf(location);
  if (from !== to) checkTransition(task.slug, from, to);
}

function movedTo(task: Task, text: string, status: Status): string {
  checkMove(task, parseLedger(text).location, status.value);
  if (status.value === 'waiting') checkPrLink(task.slug, parseRecord(text));
  return setStatus(text, status) ?? fail(`${task.file} has no ## Location section.`);
}

/**
 * `text` without the status `value`, which makes the task active again.
 * The check cannot fail today: only parked, blocked and waiting are cleared, and the table lets each go back to active.
 */
function movedFrom(task: Task, text: string, value: StatusValue): string {
  checkTransition(task.slug, value, 'active');
  return clearStatus(text, value);
}

export function parkTask(context: Context, name: string, reason: string): ParkResult {
  if (oneLine(reason) === '') fail('A parked task needs a reason: ledger task park <slug> --reason <text>');
  const { task, ref } = liveTask(context, name);
  // Before the write too: updateLedger refuses a lost task as one of another machine, which hides why it cannot move.
  checkMove(task, task.ledger.location, 'parked');
  const parked = { date: today(), reason: oneLine(reason) };
  updateLedger(context, task, (text) => movedTo(task, withoutQuestion(withoutClaim(text)), { value: 'parked', date: parked.date, detail: parked.reason }));
  return { ...ref, ledger: task.file, parked };
}

export const parkText = ({ slug, parked: { date, reason } }: ParkResult): string => `Parked ${slug}. Parked: ${date} — ${reason}`;

export function unparkTask(context: Context, name: string): UnparkResult {
  const { task, ref } = liveTask(context, name);
  const parked = parkedOf(task.ledger.location);
  if (parked === undefined) return { ...ref, ledger: task.file, unparked: false };
  updateLedger(context, task, (text) => movedFrom(task, text, 'parked'));
  return { ...ref, ledger: task.file, unparked: true, parked };
}

export const unparkText = ({ slug, parked }: UnparkResult): string =>
  parked === undefined ? `${slug} is not parked.` : `Unparked ${slug}. It was parked${parked.date ? ` on ${parked.date}` : ''}${parked.reason ? `: ${parked.reason}` : ''}.`;

/** A blocked status as `block` and `unblock` give it: what the task waits for is `on`, a field the line leaves out as empty. */
type BlockedMark = { date: string; on: string };

const blockedOf = ({ status }: Location): BlockedMark | undefined => (status?.value === 'blocked' ? { date: status.date ?? '', on: status.detail ?? '' } : undefined);

export type BlockResult = Ref & { ledger: string; blocked: BlockedMark };

/** `blocked` is the blocked status removed; unblocked is false when there was none. */
export type UnblockResult = Ref & { ledger: string; unblocked: boolean; blocked?: BlockedMark };

/** Unlike park, it keeps the claim: the session that holds a blocked task goes on with it once the block is gone. */
export function blockTask(context: Context, name: string, on: string): BlockResult {
  if (oneLine(on) === '') fail('A blocked task names what it waits for: ledger task block <slug> --on <text>');
  const { task, ref } = liveTask(context, name);
  checkMove(task, task.ledger.location, 'blocked');
  const blocked = { date: today(), on: oneLine(on) };
  updateLedger(context, task, (text) => movedTo(task, text, { value: 'blocked', date: blocked.date, detail: blocked.on }));
  return { ...ref, ledger: task.file, blocked };
}

export const blockText = ({ slug, blocked: { date, on } }: BlockResult): string => `Blocked ${slug}. Blocked: ${date} — ${on}`;

export function unblockTask(context: Context, name: string): UnblockResult {
  const { task, ref } = liveTask(context, name);
  const blocked = blockedOf(task.ledger.location);
  if (blocked === undefined) return { ...ref, ledger: task.file, unblocked: false };
  updateLedger(context, task, (text) => movedFrom(task, text, 'blocked'));
  return { ...ref, ledger: task.file, unblocked: true, blocked };
}

export const unblockText = ({ slug, blocked }: UnblockResult): string =>
  blocked === undefined ? `${slug} is not blocked.` : `Unblocked ${slug}. It was blocked${blocked.date ? ` on ${blocked.date}` : ''}${blocked.on ? `: ${blocked.on}` : ''}.`;

export type EditOptions = { goal?: string; kind?: string };

/** `goal` and `kind` are the values given; changed is false when the task had them already, and nothing was written. */
export type EditResult = Ref & { ledger: string; goal?: string; kind?: Kind; changed: boolean };

export function editTask(context: Context, name: string, { goal: rawGoal, kind }: EditOptions): EditResult {
  if (rawGoal === undefined && kind === undefined) fail('Name what to change: ledger task edit <slug> --goal <text>, --kind <kind>, or both.');
  if (kind !== undefined) checkKind(kind);
  const goal = rawGoal === undefined ? undefined : (goalText(rawGoal) ?? fail('--goal needs text: one paragraph, the problem, then what done looks like.'));
  const { task, ref } = liveTask(context, name);
  const changed = updateLedger(context, task, (text) => edited(task, text, goal, kind));
  // Not task.file: a write replaces a backlog ledger kept as Markdown from before records with a record.
  const ledger = context.store[task.place].location(task.repo, task.name);
  return { ...ref, ledger, ...(goal === undefined ? {} : { goal }), ...(kind === undefined ? {} : { kind }), changed };
}

/** `text` with `goal` and `kind`; undefined when it has both already. */
function edited(task: Task, text: string, goal: string | undefined, kind: Kind | undefined): string | undefined {
  const { kind: current = 'code', stage } = parseRecord(text);
  let next = text;
  if (kind !== undefined && kind !== current) {
    if (stage !== undefined && stage !== FINISHED && !hasStage(kind, stage)) {
      fail(`${task.slug} is at stage ${stage}, so it cannot become a ${kind} task. The stages of a ${kind} task are ${STAGES[kind].join(', ')}.`);
    }
    next = setLocationBullet(next, 'kind', kind) ?? fail(`${task.file} has no ## Location section.`);
  }
  if (goal !== undefined) next = setGoal(next, goal) ?? fail(`${task.file} has no ## Goal section.`);
  return next === text ? undefined : next;
}

export function editText({ slug, goal, kind, changed }: EditResult): string {
  const given = goal === undefined ? 'kind' : kind === undefined ? 'goal' : 'goal and kind';
  if (!changed) return `${slug} has this ${given} already. Nothing changed.`;
  return [`Edited ${slug}.`, ...(goal === undefined ? [] : [`goal: ${goal}`]), ...(kind === undefined ? [] : [`kind: ${kind}`])].join('\n');
}

/** `notice` is the line for stderr: the hint to finalize a task marked done, or why a merged one was not marked. */
export type MergedCheck = { marked: boolean; notice?: string };

/**
 * Marks `task` done when it is waiting, names its PR, and gh says that PR is merged. gh is asked about no other task,
 * and not about one with no live git worktree of its repo on this machine (`elsewhere`), as one of another machine. A
 * write that fails is no failure: `ledger list` and `ledger show` go on with the task as read.
 */
export function markMergedDone(context: Context, task: Task): MergedCheck {
  const { pr } = task.ledger.location;
  if (task.status !== 'waiting' || pr === undefined || task.elsewhere) return { marked: false };
  if (prState(task.main ?? context.cwd, pr) !== 'merged') return { marked: false };
  try {
    const marked = markWaitingDone(context, task);
    return marked ? { marked, notice: `${task.slug}: PR merged; marked done. Finalize it with the question from \`ledger task gate finalize ${task.slug}\`.` } : { marked };
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    return { marked: false, notice: `warning: ${task.slug}: its PR is merged, but it was not marked done: ${oneLine(error.message)}` };
  }
}

/** Marks a waiting task done, as its PR is merged; false when the record, as its lock reads it, is not waiting any more. */
export function markWaitingDone(context: Context, task: Task): boolean {
  return updateLedger(context, task, (text) => (stateOf(parseLedger(text).location) === 'waiting' ? movedTo(task, text, { value: 'done', date: today() }) : undefined));
}

export type DoneResult = { slug: string; ledger: string; finalize: string };

/**
 * Marks a task done: one with no PR link, as the operator answered "Goal met", or one whose PR gh says is merged. The
 * task `name` gives, or else the task of the worktree the command runs in.
 */
export function doneTask(context: Context, name: string | undefined): DoneResult {
  const task = name === undefined ? (currentTask(context.store, context.cwd) ?? fail('No task in this folder. Give its slug: ledger task done <slug>')) : liveTask(context, name).task;
  const { slug } = task;
  if (task.place === 'backlog') fail(`${slug} is in the backlog: it has not started, so it cannot be done. Start it with ledger go ${slug}.`);
  // Before gh and the write: updateLedger refuses a lost task as one of another machine, which hides why it cannot move.
  checkTransition(slug, stateOf(task.ledger.location), 'done');
  const main = mainCheckout(context.cwd);
  const repo = main === undefined ? '' : repoKey(main);
  const { pr } = task.ledger.location;
  if (pr !== undefined && !task.elsewhere) {
    const state = prState(task.main ?? context.cwd, pr);
    if (typeof state === 'object') {
      const setUp = state.unusable === 'not installed' ? 'Install gh and run gh auth login' : 'Run gh auth login';
      needsOperator(`${slug}: gh is ${state.unusable}, so it could not say whether its PR ${pr} is merged. ${setUp}, then ledger task done ${slug} again.`);
    }
    if (state === 'unknown') fail(`${slug}: gh could not say whether its PR ${pr} is merged, so the task is not done. Try again once gh answers.`);
    if (state === 'not merged') needsOperator(`${slug}: its PR ${pr} is not merged, so the task is not done. Merge it first, after the question from \`${gateCommand('merge', task, repo)}\`.`);
  }
  updateLedger(context, task, (text) =>
    parseLedger(text).location.pr === pr ? movedTo(task, withoutQuestion(text), { value: 'done', date: today() }) : fail(`${slug}: its PR link changed while it was being marked done. Run ledger task done again.`),
  );
  return { slug, ledger: task.file, finalize: gateCommand('finalize', task, repo) };
}

export const doneText = ({ slug, finalize }: DoneResult): string => `${slug} is done. Finalize it with the question from \`${finalize}\`.`;

/**
 * Makes a waiting task active again, as its PR needs fixes, at the build stage when its kind has one. Gives the stage
 * set, 'active' when none was, and undefined when the record, as its lock reads it, is not waiting any more.
 */
export function sendBackToBuild(context: Context, task: Task): 'build' | 'active' | undefined {
  let moved: 'build' | 'active' | undefined;
  updateLedger(context, task, (text) => {
    if (stateOf(parseLedger(text).location) !== 'waiting') return undefined;
    const active = movedFrom(task, text, 'waiting');
    moved = hasStage(parseRecord(text).kind, 'build') ? 'build' : 'active';
    return moved === 'build' ? (setLocationBullet(active, 'stage', 'build') ?? active) : active;
  });
  return moved;
}

const PR_FORM = 'https://github.com/<owner>/<repo>/pull/<number>';

/** `url` as the PR link to record: a GitHub PR address, without a trailing slash, query or fragment. */
function prLink(url: string): string {
  const link = /^(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*)\/?(?:[?#].*)?$/.exec(url.trim())?.[1];
  return link ?? fail(`${url} is not the address of a GitHub PR. Give it as ${PR_FORM}.`);
}

/** What `task pr` deleted from the task's worktree, and why it deleted less, if it did. */
export type Shed = { removed: string[]; problem?: string };

/** `shed` is left out when the task has no worktree folder on this machine. */
export type PrResult = { slug: string; ledger: string; pr: string; shed?: Shed; warnings: string[] };

function shedWhileWaiting(context: Context, worktree: string): Shed {
  try {
    const { folders, failures, error } = prunedFields(shedWorktree(context, worktree, false));
    const problems = [...(error === undefined ? [] : [error]), ...failures];
    return { removed: folders.map(({ path: folder }) => folder), ...(problems.length === 0 ? {} : { problem: problems.join('\n') }) };
  } catch (error) {
    return { removed: [], problem: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Records the PR link of a task, the one `name` gives or else the task of the worktree the command runs in, and makes
 * the task waiting at its pr stage, when its kind has one. A waiting task keeps waiting with the new link. Then it sheds
 * the task's worktree; a shed that falls short is a warning, as the PR is recorded.
 */
export function recordPr(context: Context, name: string | undefined, url: string): PrResult {
  const pr = prLink(url);
  const task = name === undefined ? (currentTask(context.store, context.cwd) ?? fail('No task in this folder. Pass --task <slug>.')) : liveTask(context, name).task;
  writePr(context, task, pr);
  return shedForPr(context, task, pr);
}

/**
 * Makes `task` waiting with the PR link `pr`, unless `still`, asked about the ledger's text under the lock of the write,
 * says no; false then, and nothing is written.
 */
function writePr(context: Context, task: Task, pr: string, still: (text: string) => boolean = () => true): boolean {
  if (task.place === 'backlog') fail(`${task.slug} is in the backlog, so it cannot become waiting. Start it first: ledger go ${task.slug}`);
  // Before the write too: updateLedger refuses a lost task as one of another machine, which hides why it cannot move.
  checkMove(task, task.ledger.location, 'waiting');
  return updateLedger(context, task, (text) => {
    if (!still(text)) return undefined;
    const linked = setLocationBullet(text, 'pr', pr) ?? text;
    const staged = hasStage(parseRecord(linked).kind, 'pr') ? (setLocationBullet(linked, 'stage', 'pr') ?? linked) : linked;
    return movedTo(task, staged, { value: 'waiting', date: today() });
  });
}

function shedForPr(context: Context, task: Task, pr: string): PrResult {
  // A task worked in the main checkout keeps its packages: the shed is for linked worktrees only.
  const shed = task.worktree !== undefined && isFolder(task.worktree) && !inMainCheckout(task.worktree) ? shedWhileWaiting(context, task.worktree) : undefined;
  const warnings = shed?.problem === undefined ? [] : [`Not every ignored folder of ${task.slug}'s worktree was deleted: ${shed.problem}`];
  return { slug: task.slug, ledger: task.file, pr, ...(shed === undefined ? {} : { shed }), warnings };
}

/**
 * The default branch of the GitHub repo `repo` as gh names it, else by origin/HEAD of `folder` when gh cannot; undefined
 * when neither knows.
 */
function defaultBranch(folder: string, repo: string): string | undefined {
  const remote = ghDefaultBranch(folder, repo);
  return typeof remote === 'string' ? remote : originHead(folder)?.replace(/^origin\//, '') || undefined;
}

/**
 * `ledger task auto-pr`, at the end of a turn that opened a PR some other way than `task pr`: records the one open PR
 * from the same repo that gh lists for the branch of the task in the linked worktree `worktree`, in the GitHub repo its
 * origin names, as `task pr` does. Undefined, with nothing changed, when the task has a PR recorded already, also one
 * recorded while gh was asked; when `worktree` is the main checkout, has no origin on github.com, or is on the default
 * branch, which no task's PR comes from, or on another branch by the time the PR is written; or when gh lists no such
 * PR, or more than one, or fails.
 */
export function recordOpenedPr(context: Context, worktree: string): PrResult | undefined {
  const task = currentTask(context.store, worktree);
  if (task === undefined || task.elsewhere || task.ledger.location.pr !== undefined) return undefined;
  const repo = githubRepo(worktree);
  const branch = currentBranch(worktree);
  if (repo === undefined || branch === undefined) return undefined;
  const base = defaultBranch(worktree, repo);
  if (base === undefined || branch === base) return undefined;
  const url = ownOpenPr(worktree, repo, branch);
  if (url === undefined) return undefined;
  const pr = prLink(url);
  const unchanged = (text: string): boolean => parseLedger(text).location.pr === undefined && currentBranch(worktree) === branch;
  return writePr(context, task, pr, unchanged) ? shedForPr(context, task, pr) : undefined;
}

export function recordPrText({ slug, pr, shed }: PrResult): string {
  const recorded = `Recorded PR ${pr} on ${slug}; the task is waiting.`;
  if (shed === undefined || shed.removed.length === 0) return recorded;
  return `${recorded}\nDeleted ${plural(shed.removed.length, 'ignored folder')} of its worktree while the PR waits; its packages come back on the next ledger go, cloned from the main checkout or installed.`;
}

export type ParentAction = 'add' | 'remove' | 'start' | 'next' | 'ready';

/** A backlog child passed over because it waits for `dependencies`, which are not done. */
export type Blocked = { child: Ref; dependencies: Required<Dependency>[] };

/**
 * What `ledger tree <action> <parent>` did. An add names in `added` each label of the parent the child lacked, which it
 * got, if any, and what the child's descendants got. A start that marks nothing says why: the line is `already-marked` with `mark`, or the child is `retired`.
 * A next names the chain from the parent down to the child to start, empty for none; with none, `blocked` names each
 * child that waits for a task not done. A ready names the chain to every child that can start now and to every child
 * already started, and each child that waits.
 */
export type ParentChange =
  | ({ action: 'add'; parent: Ref; child: Ref; added?: string[] } & Cascade)
  | { action: 'remove'; parent: Ref; child: Ref }
  | { action: 'start'; parent: Ref; child: Ref; ledger: string; marked: boolean; reason?: 'already-marked' | 'retired'; mark?: ChildMark['kind'] }
  | { action: 'next'; parent: Ref; chain: Ref[]; blocked?: Blocked[] }
  | { action: 'ready'; parent: Ref; ready: Ref[][]; running: Ref[][]; blocked: Blocked[] };

/** How messages name a dependency: `<slug>` in the repo of `cwd`, else `<slug>@<repo key>`. */
function dependencyName(cwd: string) {
  const main = mainCheckout(cwd);
  const here = main === undefined ? undefined : repoKey(main);
  return ({ slug, repo }: Required<Dependency>): string => (repo === here ? slug : `${slug}@${repo}`);
}

/** One `<child> waits for <task>, <task>.` line per blocked child. */
export function waitingLines(cwd: string, blocked: Blocked[]): string[] {
  const [name, dependency] = [nameFrom(cwd), dependencyName(cwd)];
  return blocked.map(({ child, dependencies }) => `${name(child)} waits for ${dependencies.map(dependency).join(', ')}.`);
}

/** One `<child> is running.` line per chain to a started child. */
export function runningLines(cwd: string, running: Ref[][]): string[] {
  const name = nameFrom(cwd);
  return running.map((chain) => `${name(chain[chain.length - 1])} is running.`);
}

/** The line to print, empty for none. */
export function parentChangeText({ cwd, paths }: Context, change: ParentChange): string {
  const name = nameFrom(cwd);
  switch (change.action) {
    case 'add': {
      const linked = `${name(change.child)} is a child of ${name(change.parent)}.`;
      const got = change.added === undefined ? '' : ` It got the labels of ${name(change.parent)} it lacked: ${change.added.join(', ')}.`;
      return `${linked}${got}${cascadeText(cwd, 'added to', change)}`;
    }
    case 'remove':
      return `${name(change.child)} is no longer a child of ${name(change.parent)}.`;
    case 'start':
      if (change.marked) return `Marked ${name(change.child)} started in ${paths.tilde(change.ledger)}.`;
      if (change.reason === 'retired') return `${name(change.child)} is retired, so it is not marked started.`;
      return `${name(change.child)} is already marked ${change.mark} in ${paths.tilde(change.ledger)}.`;
    case 'next':
      return change.chain.map(name).join(' ');
    case 'ready':
      return change.ready.map((chain) => chain.map(name).join(' ')).join('\n');
  }
}

/** `ledger tree <action> <parent> [<child>]`. */
export function changeParent(context: Context, parentName: string, action: ParentAction, childName: string | undefined): ParentChange {
  if (action === 'next' || action === 'ready') {
    if (childName !== undefined) fail(`ledger tree ${action} <parent> takes no child.`);
    const ref = taskRefByKey(context, parentName);
    const tasks = findTasks(context.store);
    const task = theTask(tasks, ref, { live: true });
    const walk: Walk = { blocked: [], running: [] };
    const mainHere = mainsHere(context.store, tasks, checkoutsOf(context.cwd, ref.main));
    if (action === 'ready') {
      const ready = [...startable(tasks, { task, ref }, walk, [ref], repoKey, mainHere)];
      return { action, parent: ref, ready, running: walk.running, blocked: walk.blocked };
    }
    const chain = firstToStart(tasks, { task, ref }, walk.blocked, [ref], repoKey, mainHere) ?? [];
    return { action, parent: ref, chain, ...(chain.length === 0 && walk.blocked.length > 0 ? { blocked: walk.blocked } : {}) };
  }
  if (childName === undefined) return fail(`ledger tree ${action} <parent> needs a child: ledger tree ${action} ${parentName} <child>`);
  const parentRef = taskRefByKey(context, parentName);
  const childRef = taskRefByKey(context, childName);
  const tasks = findTasks(context.store);
  const parent = theTask(tasks, parentRef, { live: true });
  const change = { add: addChildTask, remove: removeChildTask, start: startChildTask }[action];
  const mainHere = mainsHere(context.store, tasks, checkoutsOf(context.cwd, parentRef.main, childRef.main));
  return change(context, tasks, { task: parent, ref: parentRef }, childRef, mainHere);
}

export type Linked = { task: Task; ref: Ref };
type ParentLine = NonNullable<Location['parent']>;

/** The ref a parent or child line names, in `ownMain`, the repo of the ledger it is in, unless it names another. */
const linkRef = ({ slug, main }: { slug: string; main?: string }, ownMain: string, mainHere: MainHere): Ref => ({ slug, main: main === undefined ? ownMain : mainHere({ slug, main }) });

/** The lines under the parent's ## Children that name `child`: in the parent as it was read, or else in `text`. */
const linesOf = ({ task, ref }: Linked, child: Ref, text?: string, mainHere = asWritten): Child[] =>
  (text === undefined ? task.ledger : parseLedger(text)).children.filter((line) => sameTask(linkRef(line, ref.main, mainHere), child));

/**
 * Every clone of a repo shares a backlog parent, and a worktree child is in one of them only, so the child's line in
 * such a parent names that clone's main checkout.
 */
const namesClone = (parent: Task, place: Place): boolean => parent.place === 'backlog' && place === 'active';

/**
 * After `go` put the backlog child `child` in a worktree, its line in a backlog parent names the clone it is in. A line
 * that names a clone with a worktree task of that slug is that task's, so it stays. A line that names `stored`, the main
 * the child's backlog ledger named, is the child's. Else a line that names a folder that is no main checkout any more
 * names a clone that is gone, of a repo no one can tell, so it is taken for this child's.
 */
function nameChildClone(context: Context, parentRef: Ref, child: Ref, stored: string | undefined): void {
  if (/\s/.test(child.main)) return;
  const tasks = findTasks(context.store);
  const parent = liveLedger(tasks, parentRef);
  if (parent === undefined || !namesClone(parent, 'active')) return;
  const hasWorktreeTask = (main: string): boolean => tasks.some((task) => task.place === 'active' && task.slug === child.slug && task.main !== undefined && samePath(task.main, main));
  const isGone = (main: string): boolean => {
    const checkout = mainCheckout(main);
    return checkout === undefined || !samePath(checkout, main);
  };
  const namesChild = ({ slug, main }: Child): boolean =>
    main === undefined ? sameTask({ slug, main: parentRef.main }, child) : slug === child.slug && (isGone(main) || (sameTask({ slug, main }, child) && !hasWorktreeTask(main)));
  const namesStored = ({ slug, main }: Child): boolean => stored !== undefined && slug === child.slug && main !== undefined && samePath(main, stored);
  updateLedger(context, parent, (text) => {
    const lines = parseLedger(text).children;
    const line = lines.find(namesStored) ?? lines.find(namesChild);
    return line && withChildMain(text, line, child.main);
  });
}

/** The ## Children line of `child`, a task of `place`. */
const childLine = (parent: Linked, child: Ref, place: Place): string =>
  namesClone(parent.task, place) ? `- ${child.slug} @ ${child.main}` : `- ${linkFrom(parent.ref.main, child)}`;

/** Whether the `- parent:` line of a child in `childMain` names `parent`. */
const namesParent = (bullet: ParentLine | undefined, childMain: string, parent: Linked, mainHere: MainHere): bullet is ParentLine =>
  bullet !== undefined && sameTask(linkRef(bullet, childMain, mainHere), parent.ref);

/** The parent a ledger's Location names, in the task's own repo unless the line names another. */
function parentOf(task: Task, main: string, mainHere = asWritten): Ref | undefined {
  const parent = task.ledger.location.parent;
  return parent && linkRef(parent, main, mainHere);
}

/** The parent of a task, its parent, and so on, up to a task with no live ledger or one seen before. */
function ancestors(tasks: Task[], { task, ref }: Linked, mainHere: MainHere): Ref[] {
  const seen: Ref[] = [];
  let next = parentOf(task, ref.main, mainHere);
  while (next !== undefined) {
    const ancestor = next;
    const found = findNamed(tasks, ancestor).find(({ place }) => place !== 'archive');
    if (seen.some((known) => sameTask(known, ancestor))) break;
    seen.push(ancestor);
    next = found && parentOf(found, ancestor.main, mainHere);
  }
  return seen;
}

function addChildTask(context: Context, tasks: Task[], parent: Linked, childRef: Ref, mainHere: MainHere): ParentChange {
  const name = nameFrom(context.cwd);
  if (sameTask(parent.ref, childRef)) fail(`${name(childRef)} cannot be its own parent.`);
  const child = theTask(tasks, childRef, { live: true });
  if (wasChildOf(tasks, childRef, parent.ref)) fail(`${name(childRef)} is a retired child of ${name(parent.ref)}. Give the new task another slug.`);
  const current = parentOf(child, childRef.main, mainHere);
  if (current !== undefined && !sameTask(current, parent.ref)) {
    fail(`${name(childRef)} already has the parent ${name(current)}. First run: ledger tree remove ${name(current)} ${name(childRef)}`);
  }
  if (ancestors(tasks, parent, mainHere).some((ancestor) => sameTask(ancestor, childRef))) {
    fail(`${name(childRef)} is already a parent of ${name(parent.ref)}, or of one of its parents. Making it a child of ${name(parent.ref)} would make a cycle.`);
  }
  const spaced = samePath(parent.ref.main, childRef.main) ? undefined : [parent.ref.main, childRef.main].find((main) => /\s/.test(main));
  if (spaced !== undefined) fail(`The repo at ${spaced} has whitespace in its path, so none of its tasks can be linked to a task in another repo.`);
  if (namesClone(parent.task, child.place) && /\s/.test(childRef.main)) {
    fail(`The repo at ${childRef.main} has whitespace in its path, so none of its worktree tasks can be a child of a backlog task.`);
  }
  refuseElsewhere(parent.task, child);

  // A child already listed keeps its place, and so does one linked before with an order: adding it again changes no
  // order. Any other goes after every sibling, so live siblings without an order are numbered first, in the order of
  // their lines; without that they would sort after it.
  const isListed = linesOf(parent, childRef, undefined, mainHere).length > 0;
  const keepsPlace = isListed || (current !== undefined && child.ledger.location.order !== undefined);
  const numbered = keepsPlace ? undefined : numberSiblings(tasks, parent, child);
  const orders = new Map(numbered ?? []);
  const order = orders.get(child);
  for (const [sibling, place] of orders) {
    if (sibling !== child) updateLedger(context, sibling, (text) => setLocationBullet(text, 'order', String(place)));
  }
  // The child's line first: once it is written, running the same add again finishes the parent.
  const inherited = parent.task.ledger.location.labels ?? [];
  let added: string[] = [];
  updateLedger(context, child, (text) => {
    let changed: string | undefined = text;
    if (current === undefined) changed = addLocationBullet(changed, `- parent: ${linkFrom(childRef.main, parent.ref)}`);
    if (order !== undefined && changed !== undefined) changed = setLocationBullet(changed, 'order', String(order));
    const own = parseLedger(text).location.labels ?? [];
    added = inherited.filter((label) => !own.includes(label));
    if (added.length > 0 && changed !== undefined) changed = setLocationBullet(changed, 'labels', withLabels(own, inherited).join(', '));
    if (changed === undefined) return fail(`${child.file} has no ## Location section.`);
    return changed === text ? undefined : changed;
  });
  registerLabels(context.store, added);
  updateLedger(context, parent.task, (text) => {
    const listed = linesOf(parent, childRef, text, mainHere).length > 0 ? text : addChild(text, childLine(parent, childRef, child.place));
    const sorted = sortChildLines(listed, parent, tasks, orders);
    return sorted === text ? undefined : sorted;
  });
  const cascade = relabelDescendants(context, { task: child, ref: childRef }, (had) => withLabels(had, inherited));
  return { action: 'add', parent: parent.ref, child: childRef, ...(added.length > 0 ? { added } : {}), ...cascade };
}

/** Each live task under `parent`: its children, each followed by its own descendants, each task once; a cycle ends the walk. */
function liveDescendants(tasks: Task[], parent: Linked): Linked[] {
  const found: Linked[] = [];
  const visit = (from: Linked): void => {
    for (const { ref, task } of listedChildren(from.task, from.ref.main, tasks).filter(isLive)) {
      if (sameTask(ref, parent.ref) || found.some((known) => sameTask(known.ref, ref))) continue;
      found.push({ task, ref });
      visit({ task, ref });
    }
  };
  visit(parent);
  return found;
}

export const withLabels = (had: readonly string[], wanted: readonly string[]): string[] => [...had, ...wanted.filter((label) => !had.includes(label))];

/** A descendant whose labels a change of labels changed, with the labels it got or lost. */
export type Relabelled = Ref & { changed: string[] };
/** A descendant whose labels a change of labels would change, which is not written: its ledger is on another machine. */
export type Unrelabelled = Ref & { reason: 'elsewhere' };
/** What a change of labels did to the descendants; each list only when it names any. */
export type Cascade = { descendants?: Relabelled[]; skipped?: Unrelabelled[] };

const changedLabels = (had: readonly string[], labels: readonly string[]): string[] => [...had, ...labels].filter((label) => had.includes(label) !== labels.includes(label));

/**
 * Sets the labels of each live descendant of `parent` to what `relabel` makes of its own. One on another machine is
 * skipped when its copy here says its labels would change.
 */
export function relabelDescendants(context: Context, parent: Linked, relabel: (had: string[]) => string[]): Cascade {
  const descendants: Relabelled[] = [];
  const skipped: Unrelabelled[] = [];
  for (const { task, ref } of liveDescendants(findTasks(context.store), parent)) {
    if (task.elsewhere) {
      const had = task.ledger.location.labels ?? [];
      if (changedLabels(had, relabel(had)).length > 0) skipped.push({ ...ref, reason: 'elsewhere' });
      continue;
    }
    let changed: string[] = [];
    const written = updateLedger(context, task, (text) => {
      const had = parseLedger(text).location.labels ?? [];
      const labels = relabel(had);
      changed = changedLabels(had, labels);
      return changed.length === 0 ? undefined : setLocationBullet(text, 'labels', labels.length === 0 ? undefined : labels.join(', '));
    });
    if (written) descendants.push({ ...ref, changed });
  }
  return { ...(descendants.length > 0 ? { descendants } : {}), ...(skipped.length > 0 ? { skipped } : {}) };
}

/** The sentences that name the descendants a change of labels changed, and those it skipped; empty for none. */
export function cascadeText(cwd: string, verb: 'added to' | 'removed from', { descendants = [], skipped = [] }: Cascade): string {
  const name = nameFrom(cwd);
  const them = new Set(descendants.flatMap(({ changed }) => changed)).size === 1 ? 'it' : 'them';
  const which = descendants.length === 1 ? 'the descendant that' : 'the descendants that';
  const changed = descendants.length === 0 ? '' : ` Also ${verb} ${descendants.map(name).join(', ')}, ${which} ${verb === 'added to' ? 'lacked' : 'had'} ${them}.`;
  const far = skipped.length === 1 ? 'is on another machine, so its labels were' : 'are on other machines, so their labels were';
  return skipped.length === 0 ? changed : `${changed} ${skipped.map(name).join(', ')} ${far} not changed.`;
}

/** A change of a parent and child writes both ledgers, so either one being elsewhere refuses it before the other is written. */
function refuseElsewhere(...tasks: Task[]): void {
  const far = tasks.find(({ elsewhere }) => elsewhere);
  if (far !== undefined) fail(notOnThisMachine(far));
}

/**
 * The orders to write so `child` comes after every other child of `parent`: each live sibling without an order, in the
 * order of its line, gets the next number after the highest order, and `child` the one after those. A sibling whose own
 * ledger names another parent is left out: its order places it among that parent's children. A sibling elsewhere
 * cannot be written here, so it stays without an order.
 */
function numberSiblings(tasks: Task[], parent: Linked, child: Task): [Task, number][] {
  const siblings = listedChildren(parent.task, parent.ref.main, tasks).flatMap((listed) =>
    listed.task === undefined || listed.task === child || namesAnotherParent(tasks, parent, listed) ? [] : [listed.task],
  );
  const highest = Math.max(0, ...siblings.flatMap((task) => task.ledger.location.order ?? []));
  const unordered = siblings.filter((task) => task.place !== 'archive' && !task.elsewhere && task.ledger.location.order === undefined);
  return [...unordered, child].map((task, index) => [task, highest + index + 1]);
}

/** Whether the listed child's ledger names a parent other than `parent`. A child with no ledger that counts for `parent` may have an archive copy, retired under another parent. */
const namesAnotherParent = (tasks: Task[], parent: Linked, { ref, task }: ListedChild): boolean =>
  (task === undefined ? findNamed(tasks, ref) : [task]).some((each) => {
    const named = parentOf(each, ref.main);
    return named !== undefined && !sameTask(named, parent.ref);
  });

/**
 * `text`, the ledger of `parent`, with the lines of its children by order. `orders` holds orders just written, which
 * `tasks` predates. A line that names no task keeps its place, and so does one of a task whose ledger names another
 * parent: its order places it among that parent's children.
 */
function sortChildLines(text: string, parent: Linked, tasks: Task[], orders: ReadonlyMap<Task, number>): string {
  const now = { ...parent.task, ledger: parseLedger(text) };
  const children = orderedChildren(now, parent.ref.main, tasks, (task) => orders.get(task) ?? task.ledger.location.order);
  return placeChildren(text, children.flatMap((listed) => (namesAnotherParent(tasks, parent, listed) ? [] : [listed.line])));
}

function removeChildTask(context: Context, tasks: Task[], parent: Linked, childRef: Ref, mainHere: MainHere): ParentChange {
  const name = nameFrom(context.cwd);
  const child = theTask(tasks, childRef, { live: true });
  if (!namesParent(child.ledger.location.parent, childRef.main, parent, mainHere)) fail(`${name(childRef)} is not a child of ${name(parent.ref)}.`);
  refuseElsewhere(parent.task, child);
  // The parent first: until the child's line is gone, running the same remove again still finds the pair.
  updateLedger(context, parent.task, (text) => {
    const listed = linesOf(parent, childRef, text, mainHere);
    return listed.length === 0 ? undefined : removeChildren(text, listed.map(({ line }) => line));
  });
  // The order places a task among the children of its parent, and started by names the parent, so both go with the parent line.
  updateLedger(context, child, (text) => {
    const bullet = parseLedger(text).location.parent;
    if (!namesParent(bullet, childRef.main, parent, mainHere)) return undefined;
    const unordered = setLocationBullet(removeLine(text, bullet.line), 'order', undefined);
    return unordered && setLocationBullet(unordered, 'started by', undefined);
  });
  return { action: 'remove', parent: parent.ref, child: childRef };
}

/** The Children mark is only a hint, so a marked line and a retired child are both left as they are. */
function startChildTask(context: Context, tasks: Task[], parent: Linked, childRef: Ref, mainHere: MainHere): ParentChange {
  const name = nameFrom(context.cwd);
  const notListed = (): never => fail(`${name(childRef)} is not listed under ## Children of ${name(parent.ref)}. Add it with: ledger tree add ${name(parent.ref)} ${name(childRef)}`);
  const child = locateChild(tasks, childRef, parent.ref);
  const [line] = linesOf(parent, childRef, undefined, mainHere);
  if (line === undefined) {
    if (child === undefined) fail(`${name(childRef)} is not listed under ## Children of ${name(parent.ref)}, and no task ledger has the slug ${childRef.slug}.`);
    notListed();
  }
  if (!namedChildren(parent.task, tasks).includes(line)) fail(`${name(childRef)} names no task: its line under ## Children of ${name(parent.ref)} is a note, not a child.`);
  const started = { action: 'start', parent: parent.ref, child: childRef, ledger: parent.task.file } as const;
  if (line.mark !== undefined) return { ...started, marked: false, reason: 'already-marked', mark: line.mark.kind };
  if (child?.status === 'retired') return { ...started, marked: false, reason: 'retired' };
  let mark: ChildMark['kind'] | undefined;
  updateLedger(context, parent.task, (text) => {
    const [now] = linesOf(parent, childRef, text, mainHere);
    if (now === undefined) return notListed();
    mark = now.mark?.kind;
    return mark === undefined ? markStarted(text, now, today()) : undefined;
  });
  return mark === undefined ? { ...started, marked: true } : { ...started, marked: false, reason: 'already-marked', mark };
}

/** What a walk of the children passed over: each child that waits, and the chain to each child already started. */
type Walk = { blocked: Blocked[]; running: Ref[][] };

/**
 * The chain from the parent down to each child, by order, that is still in the backlog, by disk, and waits for no task
 * that is not done. A child with children of its own is not started itself: the walk goes on into its children. A task
 * already on the chain is a cycle and is skipped. Each child passed over is added to `walk`, up to the last chain taken.
 */
function* startable(tasks: Task[], parent: Linked, walk: Walk, chain: Ref[] = [parent.ref], repoOf: RepoOf = repoKey, mainHere?: MainHere): Generator<Ref[]> {
  for (const { ref: child, task: found } of orderedChildren(parent.task, parent.ref.main, tasks, undefined, repoOf, mainHere)) {
    if (chain.some((ref) => sameTask(ref, child, repoOf))) continue;
    if (found?.place === 'active') walk.running.push([...chain, child]);
    if (found?.place !== 'backlog') continue;
    const waiting = dependenciesOf(found).filter((dependency) => !isDone(dependencyTask(tasks, dependency)));
    if (waiting.length > 0) walk.blocked.push({ child, dependencies: waiting });
    else if (namedChildren(found, tasks).length === 0) yield [...chain, child];
    else yield* startable(tasks, { task: found, ref: child }, walk, [...chain, child], repoOf, mainHere);
  }
}

/** The first chain `startable` gives; each child passed over for what it waits for is added to `blocked`. */
function firstToStart(tasks: Task[], parent: Linked, blocked: Blocked[], chain: Ref[] = [parent.ref], repoOf: RepoOf = repoKey, mainHere?: MainHere): Ref[] | undefined {
  const [first] = startable(tasks, parent, { blocked, running: [] }, chain, repoOf, mainHere);
  return first;
}

/**
 * The task `ledger tree next` would start under `parent`; it starts nothing. `repoOf` tells the repo of a checkout, by git
 * unless the caller must read the store alone.
 */
export const nextToStart = (tasks: Task[], parent: Linked, repoOf: RepoOf = repoKey): Ref | undefined => firstToStart(tasks, parent, [], [parent.ref], repoOf)?.at(-1);

/** A child task that `ledger tree run` gives to start: `ledger go <slug>@<key>` starts it, in the checkout `main`. */
export type RunStart = { slug: string; key: string; main: string };

/** What `ledger tree run` gives: how many child tasks may run at once, those running, and those to start now, by order. */
export type TreeRun = { parent: string; limit: number; running: string[]; start: RunStart[] };

const LAUNCHED = /^launched (\S+) in thread (\S+) at (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)$/;

/** How long a launched child counts as running before it claims its task: a launch that never claims stops holding a place. */
const LAUNCH_HOLDS_MS = 60 * 60_000;

/**
 * The children that `launched <child> in thread <thread>@<environment> at <UTC time>` notes of `parent` name, which the
 * hook writes on a launch, launched less than LAUNCH_HOLDS_MS before `now`.
 */
export function launchedChildren(parent: Task, now: Date): Set<string> {
  const notes = ownNotes(parseRecord(serializeLedger(parent.ledger)));
  return new Set(
    notes.flatMap((note) => {
      const [, child, thread, at] = LAUNCHED.exec(note) ?? [];
      if (child === undefined || thread === undefined || at === undefined || parseThreadAt(thread) === undefined) return [];
      const launchedAt = Date.parse(at);
      return Number.isFinite(launchedAt) && now.getTime() - launchedAt < LAUNCH_HOLDS_MS ? [child] : [];
    }),
  );
}

/**
 * Whether a parent of `task`, of the checkout `main`, notes a launch of it within LAUNCH_HOLDS_MS: its own parent, or any
 * above it, as a parent run notes each child it launches in the parent it runs, however deep the child.
 */
export function isLaunchNoted(tasks: Task[], task: Task, main: string, now: Date, mainHere: MainHere = asWritten): boolean {
  return ancestors(tasks, { task, ref: { slug: task.slug, main } }, mainHere).some((ref) => {
    const parent = findNamed(tasks, ref).find(({ place }) => place !== 'archive');
    return parent !== undefined && launchedChildren(parent, now).has(task.slug);
  });
}

/**
 * `ledger tree run <parent>`. Run in a T3 thread, it records that thread, its environment and the main checkout in the
 * parent's Location, so that a retired child wakes this thread. Its running children, by order, are those started and
 * not done, and the ready ones a launched note of the last hour in any parent of theirs names (isLaunchNoted) or a start
 * reservation holds, which run before they claim their task; it gives the other ready children, as `ledger tree ready`
 * finds them, that "fleetParallel"
 * leaves room for beside those. A task with no child is no parent, and fails with the code not-a-parent; a slug no
 * ledger of the repo has fails with the code no-such-task, so that a caller can tell a new task from one that is no
 * parent.
 */
export function treeRun(context: Context, parentName: string): TreeRun {
  const ref = taskRefByKey(context, parentName);
  const tasks = findTasks(context.store);
  if (findNamed(tasks, ref).length === 0) throw new Failure(`No task ledger has the slug ${ref.slug} in the repo at ${ref.main}.`, 1, 'no-such-task');
  const task = theTask(tasks, ref, { live: true });
  if (namedChildren(task, tasks).length === 0) throw new Failure(`${nameFrom(context.cwd)(ref)} has no child tasks, so it is not a parent.`, 1, 'not-a-parent');
  if (runEnv().T3CODE_THREAD_ID !== undefined) {
    updateLedger(context, task, (text) => {
      const recorded = setLocationBullet(inThread(text), 'main', ref.main);
      return recorded === text ? undefined : recorded;
    });
  }
  const childOf = (chain: Ref[]): Task | undefined => locateChild(tasks, chain[chain.length - 1], chain[chain.length - 2]);
  const now = runClock().now();
  const mainHere = mainsHere(context.store, tasks, checkoutsOf(context.cwd, ref.main));
  const launched = launchedChildren(task, now);
  // A run of a parent above this one or below it notes the child's launch in that parent, not in this one.
  const isLaunched = (chain: Ref[]): boolean => {
    const { slug, main } = chain[chain.length - 1];
    const child = childOf(chain);
    return launched.has(slug) || (child !== undefined && isLaunchNoted(tasks, child, main, now, mainHere));
  };
  // Read as reserveStart reads it, so a start that its target released early with an expired result is to start again.
  const isReserved = (child: Task | undefined): boolean => {
    const start = child?.ledger.location.start;
    return start !== undefined && holdsTask(start, startResult(context, start), now);
  };
  const walk: Walk = { blocked: [], running: [] };
  const running: string[] = [];
  const ready: Ref[][] = [];
  // The walk adds a started child to walk.running before it yields a later ready one, so taking them as it goes keeps the order.
  const takeStarted = (): void => {
    for (const chain of walk.running.splice(0)) if (!isDone(childOf(chain))) running.push(chain[chain.length - 1].slug);
  };
  for (const chain of startable(tasks, { task, ref }, walk, [ref], repoKey, mainHere)) {
    takeStarted();
    const { slug } = chain[chain.length - 1];
    if (isLaunched(chain) || isReserved(childOf(chain))) running.push(slug);
    else ready.push(chain);
  }
  takeStarted();
  const limit = readFleetParallel(context.paths.home);
  const start = ready.slice(0, Math.max(0, limit - running.length)).map((chain) => {
    const { slug, main } = chain[chain.length - 1];
    const child = childOf(chain);
    return { slug, key: child === undefined ? repoKey(main) : keyOf(child), main };
  });
  return { parent: task.slug, limit, running, start };
}

/** What `ledger tree order` set: the children of `parent`, first to last. */
export type OrderResult = { action: 'order'; parent: Ref; children: Ref[] };

type LiveChild = ListedChild & { task: Task };
const isLive = (child: ListedChild): child is LiveChild => child.task !== undefined && child.task.place !== 'archive';

/**
 * `ledger tree order <parent> <child>...`: gives the children the orders 1 to n, as named, and sorts the parent's lines.
 * The names must be the children with a live ledger, each once; else it fails, naming each problem, and writes nothing.
 */
export function orderChildren(context: Context, parentName: string, childNames: string[]): OrderResult {
  const { cwd } = context;
  const parentRef = taskRefByKey(context, parentName);
  const named = childNames.map((childName) => taskRefByKey(context, childName));
  const tasks = findTasks(context.store);
  const parent = { task: theTask(tasks, parentRef, { live: true }), ref: parentRef };
  const mainHere = mainsHere(context.store, tasks, checkoutsOf(cwd, parentRef.main));
  const current = listedChildren(parent.task, parentRef.main, tasks, repoKey, mainHere).filter(isLive);
  const name = nameFrom(cwd);
  const elsewhere = current.flatMap(({ ref, task }) => {
    const named = parentOf(task, ref.main, mainHere);
    return named === undefined || sameTask(named, parentRef) ? [] : [`${name(ref)} (parent ${name(named)})`];
  });
  if (elsewhere.length > 0) {
    fail(`Lines under ## Children of ${name(parentRef)} name tasks whose own ledger names another parent: ${elsewhere.join(', ')}. Remove those lines first. Nothing was changed.`);
  }

  const picked: LiveChild[] = [];
  const strangers: Ref[] = [];
  const repeated: LiveChild[] = [];
  for (const ref of named) {
    const child = current.find((each) => sameTask(ref, each.ref));
    if (child === undefined) {
      if (!strangers.some((known) => known.slug === ref.slug && samePath(known.main, ref.main))) strangers.push(ref);
    }
    else if (!picked.includes(child)) picked.push(child);
    else if (!repeated.includes(child)) repeated.push(child);
  }
  const unnamed = current.filter((child) => !picked.includes(child));
  if (unnamed.length + strangers.length + repeated.length > 0) {
    const listed = (label: string, refs: Ref[]): string[] => (refs.length === 0 ? [] : [`${label}: ${refs.map(name).join(', ')}.`]);
    fail(
      [
        `Name each child task of ${name(parentRef)} once, first to last.`,
        ...listed('Not named', unnamed.map(({ ref }) => ref)),
        ...listed(`Not a live child task of ${name(parentRef)}; a retired child keeps no order`, strangers),
        ...listed('Named more than once', repeated.map(({ ref }) => ref)),
      ].join(' '),
    );
  }
  const readOnly = [parent.task, ...picked.map(({ task }) => task)].filter(({ elsewhere }) => elsewhere);
  if (readOnly.length > 0) fail(`${readOnly.map(notOnThisMachine).join(' ')} Nothing was changed.`);
  const unlocated = picked.filter(({ task }) => findSection(task.ledger.sections, 'Location') === undefined);
  if (unlocated.length > 0) {
    const named = unlocated.map(({ ref, task }) => `${name(ref)} (${task.file})`).join(', ');
    fail(`${named} ${unlocated.length === 1 ? 'has' : 'have'} no ## Location section to hold an order. Nothing was changed.`);
  }
  const orders = new Map(picked.map(({ task }, index) => [task, index + 1]));
  for (const [task, order] of orders) updateLedger(context, task, (text) => setLocationBullet(text, 'order', String(order)) ?? fail(`${task.file} has no ## Location section.`));
  updateLedger(context, parent.task, (text) => {
    const sorted = sortChildLines(text, parent, tasks, orders);
    return sorted === text ? undefined : sorted;
  });
  return { action: 'order', parent: parentRef, children: picked.map(({ ref }) => ref) };
}

export const orderText = ({ cwd }: Context, { parent, children }: OrderResult): string => {
  const name = nameFrom(cwd);
  return `The child tasks of ${name(parent)} are in this order now: ${children.map(name).join(', ')}.`;
};

/** What `ledger tree depends` set: the tasks `child` waits for, each with the key of its repo. */
export type DependsResult = { action: 'depends'; child: Ref; dependencies: Required<Dependency>[] };

/** A URL, or git's scp form `[user@]host:path`: a colon before any slash. */
const REMOTE_URL = /^[^/]*:/;

/**
 * A task as `tree depends` names it: `<slug>`, in the repo `key`; `<slug>@<path>`, in the repo that holds the path; or
 * `<slug>@<address>`, in the repo of that remote address, given as a repo key or as git takes a remote.
 */
function dependencyFrom(cwd: string, key: string, name: string): Required<Dependency> {
  const at = name.indexOf('@');
  const slug = at === -1 ? name : name.slice(0, at);
  if (!isReadableSlug(slug)) fail(notASlug(slug));
  if (at === -1) return { slug, repo: key };
  const where = name.slice(at + 1);
  if (where === '') fail(`${name} names no repo after the @. Name a folder or a repo address, such as ${slug}@github.com/owner/repo, or leave out the @ for a task in this repo.`);
  const found = repoAfterAt(cwd, where);
  if (found === undefined) {
    const folder = path.resolve(cwd, where);
    fail(exists(folder) ? `${folder} is not inside a git repository.` : `"${where}" in ${name} is neither a folder nor a repo address such as github.com/owner/repo.`);
  }
  if (found.main === undefined && !path.isAbsolute(found.repo) && repoAfterAt(cwd, found.repo)?.repo !== found.repo) {
    fail(`"${where}" in ${name} would be stored as ${found.repo}, which would not read back as the same repo.`);
  }
  return { slug, repo: found.repo };
}

/** The repo `where`, the text after the @ of a dependency, names from `cwd`; undefined for none. `main` is the main checkout a folder names. */
function repoAfterAt(cwd: string, where: string): { repo: string; main?: string } | undefined {
  const folder = path.resolve(cwd, where);
  if (exists(folder)) {
    const main = mainCheckout(folder);
    return main === undefined ? undefined : { repo: repoKey(main), main };
  }
  // A repo with no remote is keyed by its main checkout's path, which must stay usable after that checkout is gone.
  if (path.isAbsolute(where) && isRepoKeyShape(where)) return { repo: where };
  // Read in the shape of a key first, so a key this command stored, such as host:2222/r, names the same repo again.
  const unslashed = where.replace(/\/+$/, '');
  const address = isRepoKeyShape(unslashed) ? remoteKey(`https://${unslashed}`, cwd) : REMOTE_URL.test(where) ? remoteKey(where, cwd) : undefined;
  return address !== undefined && isRepoKeyShape(address) ? { repo: address } : undefined;
}

/** The tasks from `start` on, each one a dependency of the one before, up to one `isEnd` holds for; undefined for none. */
function dependencyPath(tasks: Task[], start: Required<Dependency>, isEnd: (dependency: Required<Dependency>) => boolean, seen = new Set<string>()): Required<Dependency>[] | undefined {
  if (isEnd(start)) return [start];
  const id = `${start.repo}\n${start.slug}`;
  if (seen.has(id)) return undefined;
  seen.add(id);
  const task = dependencyTask(tasks, start);
  for (const next of task === undefined ? [] : dependenciesOf(task)) {
    const rest = dependencyPath(tasks, next, isEnd, seen);
    if (rest !== undefined) return [start, ...rest];
  }
  return undefined;
}

/**
 * `ledger tree depends <child> [<task>...]`: replaces the tasks `child` waits for; none clears them. It refuses a task
 * that waits for itself, and any cycle through the dependencies of the ledgers it can read.
 */
export function setDependencies(context: Context, childName: string, names: string[]): DependsResult {
  const { cwd } = context;
  const childRef = taskRefByKey(context, childName);
  const key = repoKey(childRef.main);
  const given = names.map((each) => dependencyFrom(cwd, key, each));
  const aliases = context.store.aliases.read();
  // By the key each names once its alias is resolved: an old key and the new one name one task.
  const idOf = ({ slug, repo }: Required<Dependency>): string => `${aliases.get(repo) ?? repo}\n${slug}`;
  const dependencies = given.filter((each, index) => given.findIndex((other) => idOf(other) === idOf(each)) === index).map(({ slug, repo }) => ({ slug, repo }));
  const tasks = findTasks(context.store);
  const child = theTask(tasks, childRef, { live: true });
  const name = dependencyName(cwd);
  const self = { slug: childRef.slug, repo: key };
  // By any key of its repo, as dependencyTask finds a task by an old key that is an alias now.
  const isSelf = ({ slug, repo }: Required<Dependency>): boolean => slug === self.slug && child.repoKeys.includes(repo);
  if (dependencies.some(isSelf)) fail(`${name(self)} cannot wait for itself.`);
  for (const dependency of dependencies) {
    const cycle = dependencyPath(tasks, dependency, isSelf);
    if (cycle !== undefined) fail(`${name(self)} cannot wait for ${name(dependency)}: that would make a cycle: ${[self, ...cycle].map(name).join(' → ')}.`);
  }
  const stored = dependencies.map(({ slug, repo }) => (repo === key ? { slug } : { slug, repo }));
  const unreadable = stored.find((dependency) => !isDeepStrictEqual(parseDependencies(showDependencies([dependency])), [dependency]));
  if (unreadable !== undefined) {
    fail(
      `The repo of ${unreadable.slug} has the key "${unreadable.repo}", which a ledger cannot hold as a dependency. A key is a host and path, such as github.com/owner/repo, or the path of a main checkout, with no empty folder, whitespace or comma. Nothing was changed.`,
    );
  }
  updateLedger(context, child, (text) => setLocationBullet(text, 'depends on', stored.length === 0 ? undefined : showDependencies(stored)) ?? fail(`${child.file} has no ## Location section.`));
  return { action: 'depends', child: childRef, dependencies };
}

export type RequiresResult = { slug: string; requires: string[] };

/** `ledger task requires <slug> [<requirement>...]`: replaces what a machine must have to start the task (D86); none clears it. */
export function setRequirements(context: Context, name: string, given: string[]): RequiresResult {
  const requires = requirementsOf(given);
  const task = theTask(findTasks(context.store), taskRef(context.cwd, name, context.store), { live: true });
  updateLedger(context, task, (text) => {
    // Every line goes first, as a second - requires: line would make the task fail closed.
    const cleared = withoutLocationBullets(text, 'requires') ?? fail(`${task.file} has no ## Location section.`);
    return requires.length === 0 ? cleared : setLocationBullet(cleared, 'requires', requiresText(requires));
  });
  return { slug: task.slug, requires };
}

export const requirementsText = ({ slug, requires }: RequiresResult): string => `${slug} requires ${requires.length === 0 ? 'nothing' : requiresText(requires)}.`;

export function dependsText({ cwd }: Context, { child, dependencies }: DependsResult): string {
  const waits = dependencies.length === 0 ? 'no task' : dependencies.map(dependencyName(cwd)).join(', ');
  return `${nameFrom(cwd)(child)} waits for ${waits}.`;
}

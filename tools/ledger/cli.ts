import { Argument, Command, CommanderError, Option } from 'commander';
import { spawnSync } from 'node:child_process';
import { Console } from 'node:console';
import { readSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { isatty } from 'node:tty';
import { accountSourceHere, accountText, choiceText, pickAccountForHost, type AccountChoice } from './accounts.js';
import { activityOff, noticingChanges, RunActivity } from './activity-log.js';
import { recordOf, stageOf, statusLineText, taskTitle } from './awareness.js';
import { AUTONOMY_LEVEL_NAMES } from './autonomy.js';
import { autoClean, cleanScratch, dailyClean } from './cleanup.js';
import { claimClock, claimResultText, claimTask, Held, knownSession, liveClaimsByHost, releaseAll, releaseTask, requiredSession, touchAll, touchTask, type AllResult } from './claims.js';
import { limitCloneGitCalls } from './clone.js';
import { systemClock, type Clock } from './clock.js';
import { deployLatest } from './deploy-latest.js';
import { isHeavyTask, machineFor, offlineHosts, readLiveData, readT3Readings, writeLiveData, type NoMachine, type PickMachineResult } from './dispatch.js';
import { driftLines } from './drift.js';
import { fail, Failure, NEEDS_OPERATOR, needsOperator } from './failure.js';
import { exists } from './files.js';
import { finalizeQuestion } from './finalize.js';
import { changeFleet, fleetText, SETTABLE, settingKey, settingValue, shownFleet, withoutDisabled, withoutSetting, withSetting } from './fleet.js';
import { parseLedger, planProgress, plainLine, titleText, withTitleSlug } from './format.js';
import { ALL_GATE_NAMES, FINALIZE_GATE, gateQuestion, PLAN_GATE, planQuestion, PR_GATE, prQuestion, RETRO_GATE, retroQuestion } from './gates.js';
import { checkoutRoot, limitGitCalls, mainCheckout, prFacts, prQuery, resetGitLimits, type PrFacts } from './git.js';
import { logHookFailure, oneLine } from './hook-failures.js';
import { answerHook, HOOK_EVENTS, sessionLedgers, sessionTitle, type HookContext, type HookEvent, type SessionLedgers } from './hooks.js';
import { statusLineKeeper } from './kept-statusline.js';
import { KINDS, STAGES } from './kinds.js';
import { checkoutNamedBy, hostsText, listedHosts } from './hosts.js';
import { hasLabels, labelColours, labelPainter, labelsOf, labelStyle, type PaintLabels } from './labels.js';
import { limitLockWaits } from './lock.js';
import { pickUpMoves, pickUpSends, pickUpStarts, serveMailbox } from './mailbox-pickup.js';
import { receiveMailboxMessage } from './mailbox-receipt.js';
import { reportRequests } from './mailbox-report.js';
import { republishRequests } from './mailbox-requester.js';
import { MAILBOX_FLOOR } from './mailbox-rollout.js';
import { noMailboxWriter, offReason } from './mailbox-store.js';
import { tidyMailbox } from './mailbox-tidy.js';
import { addMeterEvent, askedEvent, meteredText, meterTarget, sessionEvent, type Asked, type SessionOptions } from './meter.js';
import type { MeterEvent } from './meter-log.js';
import { markQuestion, openedAt, questionText } from './question.js';
import { ledgerBin, ledgerPaths, ledgerRepo as LEDGER_REPO, realPath, type LedgerPaths } from './paths.js';
import { childOf, parentSignal, parentThread, parseThreadAt, signalledParent, type T3Thread } from './parent-thread.js';
import { forgetRepoKeys, isRepoKey, repoKey, repoLabel } from './repo-key.js';
import { checkoutForGo } from './repo-clone.js';
import { migrateStorage } from './migrate.js';
import { migrateActive } from './migrate-active.js';
import { migrateRecords } from './migrate-records.js';
import { isFolderName, messageOf, migrateRepoIds } from './migrate-repo-ids.js';
import { checkModels, driftText, listModels, modelsRoot, modelsText, readRegistry, type Drift } from './models-cmd.js';
import { updateModels, updateText, type ModelsChange } from './models-update.js';
import { moveTarget, moveTask, moveText } from './move.js';
import { moveByRequest, moveByRequestText } from './move-request.js';
import { pendingMoves, pendingText } from './pending.js';
import { repairStore, SEARCH_DEPTH, type RepairContext } from './repair.js';
import { readPace, reportText, reportWindow, routingReport } from './report.js';
import { reviewStateOf } from './review-state.js';
import {
  addConstraint,
  addConstraintText,
  addDecision,
  addDecisionText,
  addNote,
  addNoteText,
  addLabels,
  addLabelsText,
  removeLabels,
  removeLabelsText,
  addQuestion,
  addQuestionText,
  addStep,
  addStepText,
  approvePlan,
  approvePlanText,
  type BatchItem,
  type Change,
  checkTask,
  count,
  LEDGER_SIZE_LIMIT,
  notesBatch,
  positive,
  previewChange,
  recordStage,
  recordStageText,
  REMOVABLE,
  removeItem,
  removeItemText,
  type Removable,
  reportStep,
  reportStepText,
  reportToParent,
  reportToParentText,
  resolveQuestion,
  resolveQuestionText,
  type Said,
  saidChange,
  setAutonomy,
  setAutonomyText,
  setNext,
  setNextText,
  setPlanSummary,
  setPlanSummaryText,
  setStep,
  setStepText,
  TAGS,
  type Tag,
  writeChange,
  writeTaskChange,
} from './notes.js';
import { openStore, openToRead } from './open-store.js';
import { discardedText, discardTask } from './discard.js';
import { abandonTask, retireTask, retireText } from './retire.js';
import { ROOT_MINUTES, rootMinutes, rootSegment, rootState, rootStateText, switchRootOff, switchRootOn } from './root.js';
import { checkedShortName, dispatchOrigin, ownHosts, readDispatchSettings, readHost, readLinkBaseOrNone, readShortName, readStorage, resolveLinkBase, RUNTIME_MODES, setShortName, shownSettingsFile, STORAGES, type DispatchHost, type RuntimeMode, type Storage } from './settings.js';
import { linkedLedger, linkTarget, namedRepos, ownLedger, sectionText, shownLedger, shownRecord, type ShownLedger } from './show.js';
import { launchctl, installServeAgent, pause, serveAgentStatus, tailscale, uninstallServeAgent, type ServeAgentHost } from './serve-agent.js';
import { markdownTaskLink, taskLink, taskNamer } from './task-link.js';
import { addRepoToThisHost, checkThisHostServeHub, setThisHostServeHub, setThisHostShortName } from './this-host.js';
import { sqliteFile } from './sqlite-store.js';
import { Collected, inRun, runActivity, runClock, runConsole, runEnv } from './run-io.js';
import { DEFAULT_PORT, hubPortHolder, serve } from './serve.js';
import { holdsTask, isReleasedStart, startResult } from './start-reservation.js';
import { knownReposText, oneRepoNamed, underHome } from './repo-name.js';
import { byCodeUnit, forgetCreatedCopies, keyAndAliases, type LedgerStore } from './store.js';
import { initSync, pullAfterMiss, pullLedgers, syncInBackground, syncLedgers } from './sync.js';
import * as t3Client from './t3-client.js';
import {
  autoPrune,
  listWorktrees,
  pruneOrphans,
  prunedFields,
  pruneReport,
  pruneWorktrees,
  shedReport,
  shedWorktree,
  worktreeNamed,
  worktreesView,
  type PruneReport,
} from './worktrees.js';
import { archivedTasks, checkoutHere, checkoutsOf, childrenOf, dependenciesOf, findNamedOfOneRepo, findTasks, isCheckoutOf, keyOf, mainsHere, movedHere, namedChildren, orderedChildren, parentProgress, recordedCheckout, retiredCopies, storedCheckout, storedLiveTasks, storedRepo, storedRepoOf, taskRef, taskRefByKey, theTask, type Task } from './tasks.js';
import { childReservationText, dropLaunch, launchParent, recordLaunch, reserveLaunch } from './child-launch.js';
import { arriveResultText, arriveTask, droppedStartText, dropReservedStart, goContext, goStart, isGoResult, startResultText, startTask, type StartTarget } from './start-task.js';
import { archiveView, formatStartWait, formatWait, listView, parentView, writtenBranch, type ArchiveRow, type Wait } from './views.js';
import {
  blockTask,
  blockText,
  changeParent,
  createdText,
  createTask,
  currentTask,
  dependsText,
  doneTask,
  doneText,
  editTask,
  editText,
  goTarget,
  goText,
  isLaunchNoted,
  launchedChildren,
  markMergedDone,
  orderChildren,
  orderText,
  parentChangeText,
  parkedOf,
  parkTask,
  parkText,
  recordPr,
  recordPrText,
  recordOpenedPr,
  checkBeforeClone,
  requirementsText,
  runningLines,
  setDependencies,
  setRequirements,
  treeRun,
  unblockTask,
  unblockText,
  unparkTask,
  unparkText,
  waitingLines,
  type Blocked,
  type Context,
  type EditOptions,
  type GoRepo,
  type ParentAction,
  type TaskOptions,
} from './write.js';
import { sleep } from './wait.js';
import { knownOpenChildren, knownWaits, waitingOn, waitsFinder, type OpenChildren } from './waiting.js';

const newestFirst = (a: Task, b: Task): number => b.mtimeMs - a.mtimeMs;

/** `retiredCopyOf` names the archive copy that a backlog task is a leftover copy of. */
function listed(task: Task, retiredCopyOf?: string) {
  const { ledger } = task;
  const parent = ledger.location.parent;
  const parked = parkedOf(ledger.location);
  const parentMain = parent?.main ?? task.main;
  return {
    slug: task.slug,
    title: taskTitle(task),
    repo: task.repo,
    ...(task.currentRepo === undefined ? {} : { currentRepo: task.currentRepo }),
    ...(task.main === undefined ? {} : { main: task.main }),
    status: task.status,
    place: task.place,
    ...stageOf(recordOf(task)),
    ...(task.worktree === undefined ? {} : { worktree: task.worktree }),
    ...(task.elsewhere ? { elsewhere: true } : {}),
    ...(task.host === undefined ? {} : { host: task.host }),
    branch: task.branch ?? '',
    ...(ledger.location.pr === undefined ? {} : { pr: ledger.location.pr }),
    ...(ledger.location.thread === undefined ? {} : { thread: ledger.location.thread }),
    ...(ledger.location.environment === undefined ? {} : { environment: ledger.location.environment }),
    ...(ledger.location.questionOpen === undefined ? {} : { questionOpen: ledger.location.questionOpen }),
    ...(ledger.location.dependencies?.length ? { dependsOn: dependenciesOf(task) } : {}),
    labels: ledger.location.labels ?? [],
    ...(ledger.location.requires === undefined ? {} : { requires: ledger.location.requires }),
    ...(ledger.location.designRefs === undefined ? {} : { designRefs: ledger.location.designRefs }),
    ...(parent === undefined ? {} : { parent: { slug: parent.slug, ...(parentMain === undefined ? {} : { main: parentMain }) } }),
    updated: new Date(task.mtimeMs).toISOString(),
    goal: ledger.goal,
    next: ledger.next,
    ...planProgress(ledger),
    ...(parked === undefined ? {} : { parked }),
    ...(ledger.location.lost === undefined ? {} : { lost: ledger.location.lost }),
    ...(task.archived === undefined ? {} : { archived: task.archived }),
    ...(retiredCopyOf === undefined ? {} : { retiredCopyOf }),
  };
}

/** `text` with a line for each of `waits` after its title line. */
function withWaitLines(text: string, waits: readonly Wait[]): string {
  if (waits.length === 0) return text;
  const lines = text.split('\n');
  lines.splice(lines.findIndex((line) => titleText(plainLine(line)) !== undefined) + 1, 0, ...waits.map(formatWait));
  return lines.join('\n');
}

/**
 * The tasks the live task of `found` waits on, among the live tasks read with no git call: a backlog task between them
 * leads to the active ones. A ledger that records no thread or lists no child waits on none, so the tasks are read only
 * for one that may.
 */
function shownWaits({ store, paths }: Context, found: ShownLedger): Wait[] {
  const { location, children } = parseLedger(found.text);
  if (found.place === 'archive' || location.thread === undefined || children.length === 0) return [];
  const live = storedLiveTasks(store);
  const parent = live.find(({ file }) => file === found.location);
  return parent === undefined ? [] : waitingOn(parent, live, claimClock(paths.home));
}

/** The tasks the one task a session owns waits on, among the live tasks read with no git call, as the status line reads them. */
function ownWaits(store: LedgerStore, { tasks, own }: SessionLedgers, home: string): Wait[] {
  const [task] = tasks;
  if (!own || tasks.length !== 1 || task.ledger.location.thread === undefined || task.ledger.children.length === 0) return [];
  return waitingOn(task, storedLiveTasks(store), claimClock(home));
}

/**
 * What GitHub says of the PR of each task that can have a review state: one with a PR that is neither done nor retired,
 * the tasks ledger serve polls, an elsewhere one too. Each PR is asked once, all at once; a task GitHub gives no answer
 * for is left out.
 */
function reviewedPrs(tasks: Task[]): Map<Task, PrFacts> {
  const asked = tasks.flatMap((task) => {
    const { pr } = task.ledger.location;
    const query = pr === undefined || task.status === 'done' || task.place === 'archive' ? undefined : prQuery(pr, task.repo, task.main);
    return query === undefined ? [] : [{ task, query }];
  });
  const facts = prFacts(asked.map(({ query }) => query));
  return new Map(
    asked.flatMap(({ task, query }) => {
      const answer = facts.get(query.key);
      return answer === undefined ? [] : [[task, answer] as const];
    }),
  );
}

/**
 * `value` with every `main` field at any depth as its real path. A ledger may name its repo through a symbolic link or
 * with a trailing slash, and the ledger plugin, which cannot resolve a path, compares mains as strings.
 */
function realMains<T>(value: T): T {
  if (Array.isArray(value)) return value.map(realMains) as T;
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, key === 'main' && typeof field === 'string' ? realPath(field) : realMains(field)])) as T;
}

/**
 * The tasks of every known repo, newest first, retired ones only with `archived`; the backlog tasks that are leftover
 * copies, each with its archive copy; and every task, retired ones too, which the children of a task are found among.
 */
function list(context: Context, archived: boolean): { tasks: Task[]; copies: Map<Task, Task>; all: Task[] } {
  const all = findTasks(context.store);
  return { tasks: all.filter((task) => archived || task.place !== 'archive').sort(newestFirst), copies: retiredCopies(all), all };
}

/**
 * The children of `task` that `ledger tree show` gives, each in the shape of `parent`, in its order; for a task whose main
 * is unknown, which tree show cannot name, in the order of their lines.
 */
function childrenField(task: Task, all: Task[]) {
  const { main } = task;
  const found =
    main === undefined
      ? namedChildren(task, all).map(({ slug, main: childMain }) => ({ slug, ...(childMain === undefined ? {} : { main: childMain }) }))
      : orderedChildren(task, main, all).map(({ ref }) => ({ slug: ref.slug, main: ref.main }));
  return found.length === 0 ? {} : { children: found };
}

function firstMatch(task: Task, term: string): string | undefined {
  const needle = term.toLowerCase();
  return task.ledger.lines.find((line) => line.toLowerCase().includes(needle))?.trim();
}

/** `repo` is undefined for the archive of every repo. */
type ArchiveList = { repo?: string; term: string; folder: string; rows: ArchiveRow[] };

function archive({ cwd, store }: Context, term: string, everyRepo: boolean): ArchiveList {
  const main = everyRepo ? undefined : (mainCheckout(cwd) ?? fail(`Could not tell which repo ${cwd} is in. It is not inside a git repository. Add --all to list the archive of every repo.`));
  const repo = main === undefined ? undefined : repoKey(main);
  const rows: ArchiveRow[] = archivedTasks(store, repo).flatMap((task) => {
    if (!term) return [{ task }];
    const match = firstMatch(task, term);
    return match === undefined ? [] : [{ task, match }];
  });
  const date = ({ task }: ArchiveRow): string => task.archived ?? '';
  rows.sort((a, b) => date(b).localeCompare(date(a)) || b.task.mtimeMs - a.task.mtimeMs || a.task.slug.localeCompare(b.task.slug));
  return { ...(repo === undefined ? {} : { repo }), term, folder: store.archive.repoLocation(repo), rows };
}

const archiveFields = ({ repo, term, folder, rows }: ArchiveList) => ({
  repo: repo ?? null,
  term,
  folder,
  ledgers: rows.map(({ task, match }) => ({
    date: task.archived ?? '',
    repo: task.repo,
    slug: task.slug,
    path: task.file,
    branch: writtenBranch(task),
    labels: task.ledger.location.labels ?? [],
    goal: task.ledger.goal,
    ...(match === undefined ? {} : { match }),
  })),
});

/** The slug of `<slug>` or `<slug>@<repo>`, and that `<repo>`, which --repo `repo` may not name as well. */
function slugAndRepo(name: string, repo: string | undefined): { slug: string; atRepo?: string } {
  const at = name.indexOf('@');
  if (at === -1) return { slug: name };
  const slug = name.slice(0, at);
  if (repo !== undefined) fail(`${name} names the repo of ${slug}, and so does --repo ${repo}. Name it once.`);
  return { slug, atRepo: name.slice(at + 1) };
}

/**
 * The repo `go <slug> --repo <repo>` names: the checkout that holds the folder `repo`, else the checkout repoHere finds,
 * after a pull when it finds none, as another machine may have pushed the task since (D68). With `asKey`, for
 * `<slug>@<repo>` as another machine relays it, `repo` is a key, or a path for a repo with no remote: repoHere, and the
 * pull, come before the folder, and repoHere takes no label, as a key of one repo may be the label of another. With
 * `readOnly`, as for a pick, it neither pulls, as a pull commits and rebases the store, nor clones.
 */
function goRepo(context: Context, slug: string, repo: string, { asKey, readOnly = false }: { asKey: boolean; readOnly?: boolean }): GoRepo {
  const inFolder = (): GoRepo | undefined => {
    const main = mainCheckout(path.resolve(context.cwd, repo));
    return main === undefined ? undefined : { main };
  };
  const known = (): GoRepo | undefined => repoHere(context, slug, repo, { labels: !asKey, readOnly });
  const pulled = (): GoRepo | undefined => {
    if (readOnly) return undefined;
    pullAfterMiss(context.paths);
    return known();
  };
  return (
    (asKey ? (known() ?? pulled() ?? inFolder()) : (inFolder() ?? known() ?? pulled())) ??
    fail(`--repo ${repo} is no folder in a git repository, and this machine has no known checkout of a repo with that key, alias or label. Pass the path of its checkout.`, 3)
  );
}

/** The readOnly failure of repoHere: the task's repo has no checkout on this machine, and only `ledger go` clones it. */
class NoCheckoutHere extends Failure {}

/**
 * This machine's checkout of the repo whose key, alias or label `repo` is, with that repo's key; the `- main:` of the
 * ledger of `slug` in that repo is the stored path checkoutHere tries after the host record, and last for a task moved
 * here (D87). With no checkout here of a repo that has the task, it is cloned, or with `readOnly` that fails. Else, for
 * an absolute path, which another machine may have written as the path of its own checkout, this machine's checkout of
 * the repo whose ledger of `slug` names it (D65).
 */
function repoHere(context: Context, slug: string, repo: string, { labels, readOnly }: { labels: boolean; readOnly: boolean }): GoRepo | undefined {
  const { cwd, paths, store } = context;
  const [key] = isRepoKey(repo) ? namedRepos(store, repo, mainCheckout(cwd), { labels }) : [];
  if (key !== undefined) {
    const tasks = findTasks(store);
    const task = tasks.find((candidate) => candidate.slug === slug && candidate.place !== 'archive' && candidate.repoKeys.includes(key));
    const stored = storedRepo(store, tasks, key);
    // The main of a task moved here is the checkout of the machine it left, which a shared disk can show here too.
    const arriving = task !== undefined && movedHere(store, task);
    const checkout = arriving
      ? (checkoutHere(store, stored, undefined, checkoutsOf(cwd)) ?? checkoutHere(store, stored, task.main, []))
      : checkoutHere(store, stored, task?.main, checkoutsOf(cwd));
    if (checkout !== undefined) return { main: checkout, key };
    if (task !== undefined && (!task.elsewhere || arriving)) {
      if (readOnly) throw new NoCheckoutHere(`${slug} is a task of the repo ${key}, which has no checkout on this machine. ledger go ${slug}@${key} clones it.`, 3);
      // checkoutForGo clones nothing for a folder-name key, so there is no clone to save.
      if (!isFolderName(stored.keys[0])) checkBeforeClone(context, tasks, task);
      const clone = checkoutForGo(store, paths.home, slug, stored);
      if (clone !== undefined) return clone;
    }
  }
  const checkout = path.isAbsolute(repo) ? storedCheckout(store, findTasks(store), { slug, main: repo }, checkoutsOf(cwd)) : undefined;
  return checkout === undefined ? undefined : { main: checkout };
}

function parent(context: Context, name: string) {
  const ref = taskRefByKey(context, name);
  const { main } = ref;
  const tasks = findTasks(context.store);
  if (findNamedOfOneRepo(tasks, ref).length === 0) throw new Failure(`No task ledger has the slug ${ref.slug} in the repo at ${ref.main}.`, 1, 'no-such-task');
  const task = theTask(tasks, ref);
  const children = childrenOf(task, main, tasks, repoKey, mainsHere(context.store, tasks, checkoutsOf(context.cwd, main)));
  return { task, main, children, progress: parentProgress(task, main, tasks), waits: waitingOn(task, tasks, claimClock(context.paths.home)) };
}

function withParentThread(row: ReturnType<typeof listed>, thread: T3Thread | undefined): ReturnType<typeof listed> & { parent?: { thread?: T3Thread } } {
  if (thread === undefined || row.parent === undefined) return row;
  return { ...row, parent: { ...row.parent, thread } };
}

/** The key the store files the repo at `main` under, as `dispatch pick` resolves it: a key that is an alias gives the key it stands for. */
function storedKey(store: LedgerStore, main: string): string {
  const key = repoKey(main);
  return store.aliases.read().get(key) ?? key;
}

/**
 * The ledgers a session in `folder` works on, as `ledger hook session-start` finds them; none when the folder is gone.
 * `main` is the main checkout of the repo that holds the folder, and `repo` the key the store files that repo under.
 * A ledger with a parent signal has `startedBy`, its thread; the folder's own task then has `parentAddress` too, where
 * its questions go, and its parent's thread from the lookup that gives that address.
 */
function session(store: LedgerStore, folder: string) {
  if (!exists(folder)) return { folder, removed: true, own: false, ledgers: [] };
  const found = sessionLedgers(store, folder);
  const title = sessionTitle(found);
  const main = mainCheckout(folder);
  return {
    folder,
    removed: false,
    ...(main === undefined ? {} : { main, repo: storedKey(store, main) }),
    own: found.own,
    ...(title === undefined ? {} : { title }),
    ledgers: found.tasks.map((task) => {
      const signal = parentSignal(store, task);
      const signalled = found.own && signal !== undefined ? signalledParent(store, task, signal) : undefined;
      const thread = found.own && signal === undefined ? parentThread(store, task) : signalled?.thread;
      return {
        ...withParentThread(listed(task), thread),
        ...(signal === undefined ? {} : { startedBy: { thread: signal.thread, environment: signal.environment } }),
        ...(signalled === undefined ? {} : { parentAddress: signalled.address }),
        children: task.ledger.children.map(({ slug, main, mark }) => ({
          slug,
          ...((main ?? task.main) === undefined ? {} : { main: main ?? task.main }),
          ...(mark === undefined ? {} : { mark }),
        })),
      };
    }),
  };
}

const STATUS_LINE_GIT_MS = 2000;

/**
 * The status line text of `folder` (D28), from the store as it is, `given` or else opened to read: no sync, no gh, no
 * network git. It refreshes often, so any error gives no text rather than a message.
 */
function statusLine(paths: LedgerPaths, folder: string, given: LedgerStore | undefined): string {
  let opened: LedgerStore | undefined;
  const started = Date.now();
  // A local git that hangs (a lock, a slow mount) would otherwise stall every refresh.
  limitGitCalls(STATUS_LINE_GIT_MS);
  limitCloneGitCalls(Date.now() + STATUS_LINE_GIT_MS);
  try {
    const storage = given === undefined ? readStorage(paths.home) : undefined;
    const keep = storage === undefined ? undefined : statusLineKeeper(paths, folder, storage, started);
    opened = storage === undefined ? undefined : openToRead(paths, storage);
    const store = given ?? opened;
    if (store === undefined) return '';
    const found = sessionLedgers(store, folder);
    const text = statusLineText(found, ownWaits(store, found, paths.home));
    keep?.(found, text);
    return text;
  } catch {
    return '';
  } finally {
    opened?.close?.();
  }
}

/** `ledger task title --json`: the task whose ledger records the thread, the title of that thread, which is the task's slug, and the tasks it waits on; or none. */
type ThreadTitled = { slug: string; title: string; waits: Wait[] } | { slug: null };

/** Where the store keeps an active or backlog record that it cannot read, the first such one; it fails where it cannot tell. */
function unreadableLive(store: LedgerStore): string | undefined {
  for (const records of [store.active, store.backlog]) {
    records.checkRepos?.();
    for (const repo of records.repos()) {
      const [name] = records.unreadable(repo);
      if (name !== undefined) return records.location(repo, name);
    }
  }
  return undefined;
}

/**
 * The title of the T3 thread `thread` on `environment`, from the store as it is, `given` or else opened to read, with no
 * sync: the one live task whose Location records both, and the tasks that thread waits on. A thread that no task, or more
 * than one, records gets none, as its title is then no task's to give. It fails while a record it would need cannot be
 * read: a live one when no task records the thread, as that may be its task's, and one below the task, as a wait it
 * holds is then not known. The hooks ask at every prompt, so it reads only the active and backlog tasks, with no git call.
 */
function threadTitled(paths: LedgerPaths, given: LedgerStore | undefined, thread: string, environment: string): ThreadTitled {
  const opened = given === undefined ? openToRead(paths, readStorage(paths.home)) : undefined;
  try {
    const store = given ?? opened;
    if (store === undefined) return { slug: null };
    const live = storedLiveTasks(store);
    const named = live.filter(({ ledger: { location } }) => location.thread === thread && location.environment === environment);
    const unknown = named.length === 0 ? unreadableLive(store) : undefined;
    if (unknown !== undefined) fail(`The record ${paths.tilde(unknown)} cannot be read, so whether its task runs in the thread ${thread} is not known.`);
    if (named.length !== 1) return { slug: null };
    const [task] = named;
    const known = knownWaits(store, task, live, claimClock(paths.home));
    if ('unreadable' in known) fail(`The record ${paths.tilde(known.unreadable)} cannot be read, so the tasks the thread of ${task.slug} waits on are not known.`);
    return { slug: task.slug, title: taskTitle(task), waits: known.waits };
  } finally {
    opened?.close?.();
  }
}

/** `ledger task waiting --json`: the parent and its open children; with --save, whether their lines became its next step. */
type ParentWaiting = { slug: string; saved?: boolean } & OpenChildren;

/**
 * The open children of the parent `name` names, or else of the task of the worktree `ledger task waiting` runs in, from
 * the active and backlog tasks: the tasks its thread waits on, and those it launched or reserved a start of that have not
 * claimed their task yet. It fails while a record below the parent cannot be read, as a child it holds is then not known.
 */
function parentWaiting(context: Context, name: string | undefined): ParentWaiting & { parent: Task } {
  const { store, paths } = context;
  const tasks = storedLiveTasks(store);
  const parent =
    name === undefined ? (currentTask(store, context.cwd) ?? fail('No task in this folder. Give its slug: ledger task waiting <parent>')) : theTask(tasks, taskRefByKey(context, name), { live: true });
  const clock = claimClock(paths.home);
  const open = knownOpenChildren(store, parent, tasks, clock, launchedChildren(parent, clock.now));
  if ('unreadable' in open) fail(`The record ${paths.tilde(open.unreadable)} cannot be read, so the children ${parent.slug} waits on are not known.`);
  return { parent, slug: parent.slug, ...open };
}

/** One line per open child, by slug. */
const openChildLines = ({ waits, starting }: OpenChildren): string[] =>
  [...waits.map((wait) => ({ task: wait.task, line: formatWait(wait) })), ...starting.map((task) => ({ task, line: formatStartWait(task) }))]
    .sort((a, b) => byCodeUnit(a.task, b.task))
    .map(({ line }) => line);

function deploy(args: string[]): number {
  const script = path.join(LEDGER_REPO, 'bin/deploy');
  const result = spawnSync(process.execPath, [script, ...args], { stdio: 'inherit', env: runEnv() });
  if (result.error) {
    runConsole().error(`ledger deploy: ${result.error.message}`);
    return 1;
  }
  if (result.signal) {
    runConsole().error(`ledger deploy: bin/deploy terminated by ${result.signal}`);
    return 1;
  }
  return result.status ?? 1;
}

const JSON_HELP = 'print one JSON object: {"ok":true,...} or {"ok":false,"error":"..."}';
const PR_CHECK_HELP = 'do not ask GitHub about PRs, and so never mark a task done';
const sessionOption = (): Option => new Option('--session <id>', 'the Claude Code session; by default $CLAUDE_CODE_SESSION_ID');
const ACTIVE_SLUG = 'the active task in this repo, or <slug>@<path> for the repo at <path>; by default the task of the worktree you are in';
const CLAIMED_SLUG = 'the active task in this repo, <slug>@<key> for the repo of that key, or <slug>@<path> for the repo at <path>; by default the task of the worktree you are in';
const repeated = (value: string, previous: string[] = []): string[] => [...previous, value];
const REQUIREMENT_HELP = 'xcode>=<version> or xcode=<version>, such as xcode>=27.3';
const labelOption = (description: string): Option => new Option('--label <label>', description).argParser(repeated);
const labelFilter = (what: string): Option => labelOption(`keep only the ${what} that carry this label; repeat it to keep those that carry each label named`);
type LabelOption = { label?: string[] };
/** What a listing filtered by `labels` says when it keeps nothing. */
const noneCarry = (labels: string[], what: string): string => `No ${what} carries ${labels.length === 1 ? 'the label' : 'each of the labels'} ${labels.join(', ')}.`;

type ClaimsOptions = { session?: string; all?: boolean };

function sessionForAll(slug: string | undefined, session: string | undefined): string {
  if (slug !== undefined) fail(`--all acts on every active task of this repo, so it takes no slug: drop ${slug} or --all.`, 2);
  return requiredSession(session);
}

/** `tty` says whether stdout is a terminal, which gets labels in colour, and `stdinTty` whether stdin is one; false by default. */
export type LedgerIo = { home: string; cwd: string; env: NodeJS.ProcessEnv; store?: LedgerStore; stdin?: string; clock?: Clock; tty?: boolean; stdinTty?: boolean };
export type LedgerRun = { code: number; stdout: string; stderr: string };

/** A run's inputs, with stdin read only by a command that needs it, and the streams it prints to. */
type RunInputs = Omit<LedgerIo, 'stdin' | 'clock'> & { stdin: () => string; clock: Clock; stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream };

/**
 * All of stdin, read from fd 0 itself: process.stdin, even its isTTY, would make a pipe nonblocking. On a pipe that is
 * nonblocking all the same, a read before the writer writes fails with EAGAIN, so the read waits a moment and tries again.
 */
function readStdin(): string {
  const chunk = Buffer.alloc(65_536);
  const chunks: Buffer[] = [];
  for (;;) {
    let size: number;
    try {
      size = readSync(0, chunk);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error;
      sleep(10);
      continue;
    }
    if (size === 0) return Buffer.concat(chunks).toString('utf8');
    chunks.push(Buffer.from(chunk.subarray(0, size)));
  }
}

/** Runs the `ledger` command line `argv`, without the node and script paths, and returns its exit code. */
export async function main(argv: string[]): Promise<number> {
  return run(argv, {
    home: process.env.HOME || homedir(),
    cwd: process.cwd(),
    env: process.env,
    stdin: readStdin,
    clock: systemClock,
    stdout: process.stdout,
    stderr: process.stderr,
    tty: process.stdout.isTTY === true,
    stdinTty: isatty(0),
  });
}

/** Runs `argv` as main does, inside this process: with the inputs of `io`, and with what it prints collected. A store given in `io` stays open. */
export async function runLedger(argv: string[], { stdin = '', clock = systemClock, ...io }: LedgerIo): Promise<LedgerRun> {
  const stdout = new Collected();
  const stderr = new Collected();
  const code = await run(argv, { ...io, stdin: () => stdin, clock, stdout, stderr });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

/** Each run starts as a fresh process does: without the time limits, cache and notes an earlier run left in the modules. */
function resetRunState(): void {
  resetGitLimits();
  limitCloneGitCalls(Infinity);
  limitLockWaits(Infinity);
  forgetRepoKeys();
  forgetCreatedCopies();
}

async function run(argv: string[], io: RunInputs): Promise<number> {
  resetRunState();
  const activity = activityOff(io.env) ? undefined : new RunActivity();
  return inRun({ env: io.env, console: new Console({ stdout: io.stdout, stderr: io.stderr }), clock: io.clock, activity }, async () => {
    let exit = 1;
    try {
      exit = await commandLine(argv, io);
      return exit;
    } finally {
      // After commandLine closed the store. Each entry is a change the store wrote, not one git storage has committed: a
      // commit that fails at close only warns, leaves the exit code as it was, and is made by the next command or sync.
      activity?.log(io.home, io.clock.now(), exit);
    }
  });
}

/** The commands under `root` that the first of `words` name, one inside the other, such as plan and its add. */
function commandsNamed(root: Command, words: string[]): Command[] {
  const named: Command[] = [];
  for (const word of words) {
    const command = (named.at(-1) ?? root).commands.find((each) => each.name() === word);
    if (command === undefined) break;
    named.push(command);
  }
  return named;
}

async function commandLine(argv: string[], { home, cwd, store: given, stdin, stdout, stderr, tty = false, stdinTty = false }: RunInputs): Promise<number> {
  // Shadows the global console, so that each command prints to the streams of this run.
  const console = runConsole();
  const paths = ledgerPaths(home);
  const activity = runActivity();
  const noticed = (opened: LedgerStore): LedgerStore => (activity === undefined ? opened : noticingChanges(opened, (repo, slug) => activity.note({ repo, slug, source: 'command', host: opened.host })));
  let store = given && noticed(given);
  const context: Context = {
    paths,
    cwd,
    // Opened on first use, so help and deploy work with a broken settings file, and its error reaches the handler below.
    get store() {
      return (store ??= noticed(openStore(paths, readStorage(paths.home))));
    },
  };
  // From argv rather than the parsed options, so a command line commander refuses still gets a JSON answer.
  const json = argv.includes('--json');
  let exitCode = 0;
  const print = (text: string): void => {
    if (text !== '') console.log(text);
  };
  const printJson = (fields: object, error?: string): void => console.log(JSON.stringify(error === undefined ? { ok: true, ...fields } : { ok: false, error, ...fields }, null, 2));
  const offline = (): ReadonlySet<string> => offlineHosts(context.store.hosts.list(), readLiveData(home, runClock().now()));
  /** The result as JSON with --json, else as the text `view` makes of it. */
  const show = <T extends object>(result: T, view: (result: T) => string): void => (json ? printJson(result) : print(view(result)));
  const warn = (warnings: string[]): void => {
    if (!json) for (const warning of warnings) console.error(`warning: ${warning}`);
  };
  /** How a table shows labels: in colour on a terminal, else after their squares (D53). */
  const painter = (): PaintLabels => labelPainter(context.store.labels.read(), labelStyle(tty, runEnv()));
  /** A folder skipped by a safety rule is no failure; one that could not be deleted is. */
  const printPruned = ({ text, failed }: PruneReport): void => {
    console.log(text);
    if (failed) exitCode = 1;
  };
  /** The tasks a `--all` touch or release changed, which stay changed when another task failed; then the failures, with exit 1. */
  const printAll = (key: 'touched' | 'released', { changed, failures }: AllResult): void => {
    const error = failures.length === 0 ? undefined : failures.join('\n');
    if (json) printJson({ [key]: changed }, error);
    else {
      print(changed.map((slug) => `${key} ${slug}`).join('\n'));
      if (error !== undefined) console.error(error);
    }
    if (error !== undefined) exitCode = 1;
  };

  // Shared by `ledger task <name>` and its short form `ledger <name>`, so the two cannot drift apart.
  const goCommand = (command: Command): Command =>
    command
      .description(
        "Start a task: a backlog task gets its worktree, and a branch from the ledger's \"- base:\" or the default branch; a parent starts its first backlog child. Claims the task for this session in this repo only; a live claim of another session exits 3 unless --take-over. Restores missing packages: on macOS it clones node_modules and ios/Pods from the main checkout when the lockfile there is the same, else it installs node_modules; a failed install exits 5 and keeps the worktree. With no checkout here of the task's repo, it clones the repo into <reposFolder>/<repo label> (<owner>/<name>, or the last folder of a path key); \"reposFolder\" in ~/.claude/ledger-settings.json, ~/repos without it. A repo with no remote, or a key whose folder would fall outside reposFolder, exits 3. Exits 6 when a person must act first, such as when git storage is not set up, a clone failed, tasks of several repos share the slug (rerun with --repo), or the backlog task it starts has a \"- requires:\" line that the Xcode versions this machine has now fail, or that does not read; it checks that task right before its worktree, and, to save a needless clone, a task with no children before a clone too.",
      )
      .argument('<slug>', 'the task; <slug>@<path> names its repo as --repo <path> does')
      .option('--repo <repo>', "start the task of another repo: the path of a folder in its checkout, or its key, alias or label, which names this machine's checkout of it; a path that is no checkout here may be another machine's, which a ledger of the task names")
      .addOption(sessionOption())
      .option('--take-over', "take the claim over from the session that holds it live, and go on")
      .option('--from <thread>@<environment>', 'the T3 thread, and its T3 environment, that starts the task, as a parent does; recorded as "- started by:" in its ledger when it has none, and a bullet it has stays')
      .option('--json', JSON_HELP)
      .action((name: string, { repo, session, takeOver = false, from }: { repo?: string; session?: string; takeOver?: boolean; from?: string }) => {
        const startedBy = from === undefined ? undefined : (parseThreadAt(from) ?? fail(`--from ${from} is not <thread>@<environment>, such as --from T1@E1: a T3 thread id and its environment id, joined by @.`, 2));
        const { slug, atRepo } = slugAndRepo(name, repo);
        const named = atRepo ?? repo;
        const checkout = named === undefined ? undefined : goRepo(goContext(context, session), slug, named, { asKey: atRepo !== undefined });
        const started = goStart(context, slug, checkout, { session, takeOver, ...(startedBy === undefined ? {} : { from: startedBy }) });
        if (!isGoResult(started)) return show(started, startResultText);
        warn(started.warnings);
        if (json) printJson(realMains(started));
        else print(goText(context, started));
      });
  const listCommand = (command: Command): Command =>
    command
      .description(
        'List the live tasks of every known repo: active, parked, blocked, waiting, done, lost and backlog. A waiting task whose PR gh says is merged is marked done first. Retired tasks are in ledger task archive.',
      )
      .option('--archived', 'list the retired tasks too')
      .addOption(labelFilter('tasks'))
      .option('--no-pr-check', 'do not ask GitHub about PRs, and so never mark a task done or give one a reviewState')
      .option(
        '--json',
        'print one JSON object: {"ok":true,"tasks":[...],"labelColours":{"<label>":{"square":...,"hex":...}}}. A task that recorded the T3 Code thread it last ran in has "thread" and, when known, "environment", the T3 environment of that thread. Every task has "waiting": the tasks below it, at any depth, that its thread waits on, [{"thread","task","reason"},...] by task, each active with a live claim in a thread of its own that the thread and environment of the task started; [] for none. A task whose session waits on the answer to a question box has "questionOpen", the time the box showed. A task whose start reservation expired before the start arrived has "startExpired": true, until the next start. A task whose PR is open and no draft has "reviewState": "in-review" once its review stage has passed and no review thread is unresolved, else "ready". A task elsewhere, on another machine, gets one too. A task has no reviewState when it is done or retired, has no PR, or its PR is a draft, closed or merged, is neither a github.com PR address nor a bare number, is a bare number and the task has no checkout on this machine, or gets no answer from GitHub',
      )
      .action(({ archived = false, label = [], prCheck }: { archived?: boolean; prCheck: boolean } & LabelOption) => {
        const labels = labelsOf(label);
        const found = list(context, archived);
        const linkBase = readLinkBaseOrNone(home, context.store.hosts);
        const checks = prCheck ? found.tasks.map((task) => markMergedDone(context, task)) : [];
        const { tasks: listedTasks, copies, all } = checks.some(({ marked }) => marked) ? list(context, archived) : found;
        const tasks = listedTasks.filter((task) => hasLabels(task.ledger.location.labels, labels));
        for (const { notice } of checks) if (notice !== undefined) console.error(notice);
        const shown = tasks.flatMap((task) => task.ledger.location.labels ?? []);
        const offlineNow = offline();
        const now = runClock().now();
        const startExpired = (task: Task): boolean => isReleasedStart(context, task.ledger.location.start, now);
        const waitsOf = waitsFinder(all, claimClock(home));
        if (json) {
          const prs = prCheck ? reviewedPrs(tasks) : new Map<Task, PrFacts>();
          const rows = tasks.map((task) => {
            const progress = parentProgress(task, task.main, all);
            const row = {
              ...listed(task, copies.get(task)?.name),
              waiting: waitsOf(task),
              ...(linkBase === undefined ? {} : { link: taskLink(linkBase, keyOf(task), task.slug) }),
              ...(task.host !== undefined && offlineNow.has(task.host) ? { hostOffline: true } : {}),
              ...(startExpired(task) ? { startExpired: true } : {}),
              ...childrenField(task, all),
              ...(progress === undefined ? {} : { progress }),
            };
            const reviewState = reviewStateOf(row.kind, row.stage, prs.get(task));
            return reviewState === undefined ? row : { ...row, reviewState };
          });
          printJson({ tasks: realMains(rows), labelColours: labelColours(context.store.labels.read(), shown) });
        } else console.log(tasks.length === 0 && labels.length > 0 ? noneCarry(labels, 'task') : listView(tasks, all, painter(), startExpired, copies, offlineNow, taskNamer(linkBase), waitsOf));
      });
  const showCommand = (command: Command): Command =>
    command
      .description("Print a task's ledger from this repo: its active ledger, whichever clone holds its worktree, else its backlog ledger, else its newest archive copy. A waiting task whose PR gh says is merged is marked done first.")
      .argument('[slug]', 'the task, or a full archive name <date>-<slug>[-N] for that one copy; by default the task of the worktree you are in')
      .option('--repo <repo>', 'read the ledgers of another repo: its key, such as github.com/me/app, an alias, or its short label, such as me/app')
      .addOption(new Option('--evidence [file]', "list the archive copy's evidence files, one path per line, or print the bytes of one").conflicts(['json', 'section']))
      .addOption(new Option('--section <name>', 'print only this section of the ledger, such as plan, goal or next; repeat it for more').argParser(repeated))
      .option('--no-pr-check', PR_CHECK_HELP)
      .option('--json', 'print one JSON object with repo, name, location, text and an editable record (null for legacy Markdown)')
      .action((slug: string | undefined, { repo, evidence, section, prCheck }: { repo?: string; evidence?: string | true; section?: string[]; prCheck: boolean }) => {
        // With --json, stdout holds the ledger, or for a failure a person must act on the JSON error every command prints. Any
        // other failure goes to stderr only, as plain text.
        try {
          if (slug === undefined && (repo !== undefined || evidence !== undefined)) fail('--repo and --evidence name a task of their own: ledger show <slug>');
          const found = slug === undefined ? ownLedger(context, { prCheck }) : shownLedger(context, slug, { repo, archived: evidence !== undefined, prCheck });
          const sections = section === undefined ? undefined : sectionText(found.text, section);
          if (found.notice !== undefined) console.error(found.notice);
          if (evidence === true) stdout.write(context.store.archive.evidenceFiles(found.repo, found.name).map((file) => `${file}\n`).join(''));
          else if (evidence !== undefined) {
            const bytes = context.store.archive.readEvidence(found.repo, found.name, evidence) ?? fail(`${evidence} is not an evidence file of ${slug}, archived as ${found.name} in the repo ${repoLabel(found.repo)}.`);
            stdout.write(bytes);
          } else {
            const hostOffline = found.host !== undefined && offline().has(found.host);
            const linkBase = readLinkBaseOrNone(home, context.store.hosts);
            const target = linkBase === undefined ? undefined : { base: linkBase, ...linkTarget(context.store, found) };
            if (json) {
              const ledger = parseLedger(found.text);
              const { status } = ledger.location;
              printJson({
                repo: found.repo,
                name: found.name,
                location: found.location,
                ...(target === undefined ? {} : { link: taskLink(target.base, target.repo, target.slug) }),
                ...(found.host === undefined ? {} : { host: found.host }),
                ...(hostOffline ? { hostOffline } : {}),
                ...(status === undefined ? {} : { status }),
                text: sections ?? found.text,
                record: shownRecord(found, ledger),
              });
            } else {
              const name = (slug: string): string => (target === undefined ? slug : markdownTaskLink(target.base, target.repo, slug));
              const offlineNote = hostOffline ? ' — host offline' : '';
              if (found.host !== undefined) console.log(`${target === undefined ? found.name : name(target.slug)} is in a worktree on ${found.host}${offlineNote}. This is a read-only copy of its ledger:`);
              stdout.write(sections ?? withWaitLines(withTitleSlug(found.text, name), shownWaits(context, found)));
            }
          }
        } catch (error) {
          if (!(error instanceof Failure) || (json && error.exitCode === NEEDS_OPERATOR)) throw error;
          console.error(error.message);
          exitCode = error.exitCode;
        }
      });

  const program = new Command('ledger').description('Read and change the task ledgers on this machine.').enablePositionalOptions().exitOverride();
  program.configureOutput({ writeOut: (text) => void stdout.write(text), writeErr: (text) => void stderr.write(text) });
  const taskGroup = program.command('task').description('Make, start, claim, move, park, block, retire, abandon and read tasks, and record their PRs.');
  taskGroup
    .command('new')
    .description('Write a backlog ledger for a new task, from ~/.claude/ledger.template.md. /ledger:go <slug> starts it.')
    .argument('[slug]', 'the new task: lowercase letters, digits and hyphens; with --here, the branch name by default')
    .option('--goal <text>', 'one paragraph: the problem, then what done looks like')
    .option('--design-refs <n,n>', 'the LLP numbers for the "- design refs:" line, comma-separated')
    .option('--kind <kind>', `the kind of task for the "- kind:" line, which sets its stages: ${KINDS}; code by default`)
    .addOption(labelOption('a label for the "- labels:" line, such as sdk-59: 1 to 40 lowercase letters, digits, dots, underscores and hyphens; repeat it for each label'))
    .addOption(new Option('--requires <requirement>', `what a machine must have to start the task, for the "- requires:" line: ${REQUIREMENT_HELP}; repeat it for each`).argParser(repeated))
    .option('--stack', 'make the worktree and branch at once, on top of the current branch')
    .option('--here', 'add a ledger to this linked worktree instead; prints no start line')
    .option('--repo <name>', 'write the task for the repo <name> names, ignoring case: its key, an old key, the last part of its key, its label, such as chrfalch/ledger, or the title of its T3 project; or for the checkout that holds a path, such as ~/repos/app, and where no checkout is, for the repo whose key that path is. A relative path needs ./ or ../: a bare folder name is a name')
    .option('--revive', 'use a slug that a retired task of this repo had; without it, such a slug is refused')
    .option('--json', JSON_HELP)
    .action((slug: string | undefined, options: TaskOptions) => show(createTask(context, slug, options), createdText));
  taskGroup
    .command('requires')
    .description('Set what a machine must have to start a task: its "- requires:" line. ledger go refuses with exit 6 when the Xcode versions this machine has now fail it. dispatch pick leaves out another machine whose host record fails it; when the record of this machine fails it, the pick ranks this machine last and asks. Name none to clear the list.')
    .argument('<slug>', 'the task in this repo, or <slug>@<path> for the repo at <path>')
    .argument('[requirement...]', REQUIREMENT_HELP)
    .option('--json', JSON_HELP)
    .action((slug: string, requires: string[]) => show(setRequirements(context, slug, requires), requirementsText));
  goCommand(taskGroup.command('go'));
  taskGroup
    .command('start')
    .description(
      'Start a task, the one way to start one: a new task with --new, or the task or parent <slug>[@<repo>] names. It reserves the task, then goes on in this session when the session runs in the checkout of the task\'s repo and holds no other task, else opens one T3 thread in that checkout whose first message is "go <slug>@<key> #start:<id>". A repo this machine has no checkout of is cloned first. With --on another machine, that machine opens the thread: through its mailbox when both machines have one, else by a launch over MCP from the calling T3 thread. It gives one status, each with exit 0: started, in-place, starting (another start of the task is under way), requested (the start waits in the mailbox of the other machine), relay (the calling T3 thread launches the start line there), asks (one question, with its options) or refused (with the reason). A failure, such as a slug a new task cannot take, a failed clone or a failed package install, exits non-zero as ledger go does, with its error; exit 6 when a person must act first.',
    )
    .argument('[task]', 'the task or parent: <slug>, searched in every repo, or <slug>@<repo>, with the repo as --repo names it')
    .option('--new', 'write a new backlog task to the store first, by --slug, --goal, --design-refs, --repo, --kind and --label, as ledger task new does')
    .option('--slug <slug>', 'with --new, the slug of the new task')
    .option('--goal <text>', 'with --new, one paragraph: the problem, then what done looks like')
    .option('--design-refs <n,n>', 'with --new, the LLP numbers for the "- design refs:" line, comma-separated')
    .option('--repo <name>', 'with --new, the repo of the new task: its key, an old key, the last part of its key, its label or the title of its T3 project, ignoring case; a name of several repos asks which, and so does no --repo, among every repo the ledger knows')
    .option('--kind <kind>', `with --new, the kind of task: ${KINDS}; code by default`)
    .addOption(labelOption('with --new, a label for the task; repeat it for each label'))
    .addOption(new Option('--provider <id>', 'the T3 provider instance a thread it opens runs with, with --model, in place of the account a pool of Claude accounts would pick').hideHelp())
    .addOption(new Option('--default-provider <id>', 'the T3 provider instance a thread it opens runs with, with --model, unless a pool of Claude accounts picks one').hideHelp())
    .addOption(new Option('--model <slug>', 'the model a thread it opens runs with, with --provider or --default-provider').hideHelp())
    .option('--on <host>', 'start it on the machine with this host label, as ledger hosts lists it; this machine\'s own label starts it here. A requirement that ledger dispatch pick enforces, such as the task\'s - requires: line, refuses it there all the same')
    .addOption(new Option('--runtime-mode <mode>', 'with --on another machine, the runtime mode of the thread there, which only T3\'s launch tool sets: the start never goes through the mailbox, and gives relay').choices(RUNTIME_MODES).hideHelp())
    .addOption(sessionOption())
    .option('--json', 'print one JSON object: {"ok":true,"status":"started"|"in-place"|"starting"|"requested"|"relay"|"asks"|"refused",...}; started has slug, repo, host, project, thread and start, and with a pool of Claude accounts and no --provider, account: {"instanceId","reason"} for the account its new thread runs on, or {"reason"} for a pool not used, in-place slug, repo, start and worktree, or parent: true for a parent, starting slug, repo and host, requested slug, repo, host, start and a note when the remote holds the request in another text, relay slug, repo, host, start, expires, line and root or clone {url, folder}, asks question and options, refused reason')
    .action((name: string | undefined, { new: isNew = false, slug, goal, designRefs, repo, kind, label, session, provider, defaultProvider, model, on, runtimeMode }: { new?: boolean; slug?: string; goal?: string; designRefs?: string; repo?: string; kind?: string; label?: string[]; session?: string; provider?: string; defaultProvider?: string; model?: string; on?: string; runtimeMode?: RuntimeMode }) => {
      if (provider !== undefined && defaultProvider !== undefined) fail('ledger task start takes --provider or --default-provider, not both.', 2);
      if (((provider ?? defaultProvider) === undefined) !== (model === undefined)) fail('ledger task start takes --provider and --model together, or --default-provider and --model, as t3 thread start does.', 2);
      let target: StartTarget;
      if (isNew) {
        if (name !== undefined) fail(`--new takes the slug of the new task from --slug, not ${name}.`, 2);
        target = { new: { slug: slug ?? fail('--new needs --slug <slug>.', 2), goal, designRefs, repo, kind, label } };
      } else {
        if (name === undefined) fail('ledger task start needs <slug>[@<repo>], or --new --slug <slug>.', 2);
        if ([slug, goal, designRefs, repo, kind, label].some((given) => given !== undefined)) fail(`--slug, --goal, --design-refs, --repo, --kind and --label go with --new. Name the repo of ${name} as <slug>@<repo>.`, 2);
        target = { name };
      }
      const given = (id: string | undefined) => (id === undefined || model === undefined ? undefined : { provider: id, model });
      const [explicit, fallback] = [given(provider), given(defaultProvider)];
      show(startTask(context, target, { session, ...(explicit === undefined ? {} : { model: explicit }), ...(fallback === undefined ? {} : { defaultModel: fallback }), ...(on === undefined ? {} : { on }), ...(runtimeMode === undefined ? {} : { runtimeMode }) }), startResultText);
    });
  taskGroup
    .command('drop-start', { hidden: true })
    .description('Drop a start relayed to this T3 thread, as the T3 hook does once its launch of the start line on another machine surely opened no thread, as it never reached T3, so that the next start need not wait out the reservation. Only the T3 thread that holds the start drops it, only while this machine logged its relay and its block is still reserved; any other start stays, outside T3 every one.')
    .argument('<task>', '<slug>@<key>: the task, and the key of its repo')
    .requiredOption('--start <id>', 'the start id the launch carried')
    .addOption(sessionOption())
    .option('--json', 'print one JSON object: {"ok":true,"slug":...,"repo":...,"start":...,"dropped":true|false}')
    .action((name: string, { start, session }: { start: string; session?: string }) => show(dropReservedStart(context, name, start, { session }), droppedStartText));
  taskGroup
    .command('arrive', { hidden: true })
    .description('Carry a start on in this session, as the prompt hook and ledger task start do: --start <id> needs a live start of this machine with that id, and gives the worktree to enter; --resume goes on with an active task this session holds, or that --from handed it at a clear point.')
    .argument('<task>', '<slug>@<key>: the task, and the key of its repo; with --resume, a bare <slug> names the one active task of that slug in the store')
    .option('--start <id>', 'the start id of the first message, "#start:<id>"; waits up to 30 s for it to reach this machine')
    .option('--resume', 'go on with an active task this session holds; one another session holds live exits 3 with its claim, as ledger task claim does')
    .option('--from <session>', 'with --resume, the session that handed the task over at a clear point')
    .addOption(sessionOption())
    .option('--json', 'print one JSON object: {"ok":true,"status":"arrived"|"refused",...}; arrived has slug, repo and worktree, or parent: true for a parent, refused reason')
    .action((name: string, { start, resume = false, from, session }: { start?: string; resume?: boolean; from?: string; session?: string }) => {
      if ((start === undefined) === !resume) fail('ledger task arrive takes one of --start <id> and --resume.', 2);
      if (start !== undefined && from !== undefined) fail('--from goes with --resume only.', 2);
      show(arriveTask(context, name, start === undefined ? { resume: true, ...(from === undefined ? {} : { from }) } : { start }, { session }), arriveResultText);
    });
  taskGroup
    .command('reserve', { hidden: true })
    .description(
      "Reserve a backlog child for a parent run before the run's hook launches the child's thread, as ledger task start reserves a start it launches itself: --host <host> --from <thread>@<environment> reserves it for the parent run in that thread, launching on <host>, with the parent link that the launched thread's ledger go --from arrives on. Then --thread <id> --from <thread>@<environment> records the thread that launch opened on that run's start and gives the parent to note the launch in; --drop --from <thread>@<environment> drops that run's start of a launch that opened no thread; --parent only gives the parent.",
    )
    .argument('<task>', '<slug>@<key>: the child, and the key of its repo')
    .option('--host <host>', 'the machine the launch opens the thread on')
    .option('--from <thread>@<environment>', "the parent run's T3 thread and its environment, as the launched ledger go --from names them; --host, --thread and --drop need it")
    .option('--thread <id>', 'record the thread the launch opened')
    .option('--drop', 'drop the start of a launch that opened no thread')
    .option('--parent', 'give the parent to note a launch in, and change nothing')
    .addOption(sessionOption())
    .option('--json', 'print one JSON object: {"ok":true,...}; with --host "status" reserved with start and host, starting with the host of the start under way, or with "noted" for a launch a parent of it notes, or refused with reason; with --thread "recorded", the "reason" when a start of this parent run did not take the thread, and the "parent"; with --drop "dropped"; with --parent the "parent"')
    .action((name: string, { host, from, thread, drop = false, parent = false }: { host?: string; from?: string; thread?: string; drop?: boolean; parent?: boolean }) => {
      if ([host !== undefined, thread !== undefined, drop, parent].filter(Boolean).length !== 1) fail('ledger task reserve takes one of --host <host>, --thread <id>, --drop and --parent.', 2);
      if (parent) {
        if (from !== undefined) fail('--parent changes nothing, so it takes no --from.', 2);
        return show(launchParent(context, name), (found) => found.parent ?? 'no parent');
      }
      // Named, not read from this process's thread or session, so a missing caller fails instead of matching no start.
      const run = from ?? fail("ledger task reserve --host, --thread and --drop need --from <thread>@<environment>, the parent run's thread.", 2);
      if (host !== undefined) return show(reserveLaunch(context, name, { host, from: run }), childReservationText);
      if (thread !== undefined) return show(recordLaunch(context, name, { thread, from: run }), ({ recorded }) => (recorded ? `recorded ${thread}` : 'not recorded'));
      show(dropLaunch(context, name, { from: run }), ({ dropped }) => (dropped ? 'dropped' : 'not dropped'));
    });
  taskGroup
    .command('claim')
    .description(
      'Mark an active task as worked on by this session: a "- claim:" line under ## Location. A claim with no activity for "claimExpiryMinutes" in ~/.claude/ledger-settings.json, 120 by default, has expired. Exits 3, with nothing changed, while another session holds a live claim.',
    )
    .argument('[slug]', CLAIMED_SLUG)
    .addOption(sessionOption())
    .option('--take-over', 'take the claim over from the session that holds it')
    .option('--from <id>', 'take the claim over from session <id> only, live or expired, as a session does from the one it continues after a /clear')
    .option('--json', JSON_HELP)
    .action((slug: string | undefined, { session, takeOver = false, from }: { session?: string; takeOver?: boolean; from?: string }) =>
      show(claimTask(context, slug, requiredSession(session), { takeOver, from }), claimResultText),
    );
  taskGroup
    .command('touch')
    .description("Mark this session's live claim on a task active now, once it was last marked 15 minutes ago or more. Any other claim, or none, stays as it is.")
    .argument('[slug]', CLAIMED_SLUG)
    .addOption(sessionOption())
    .option('--all', 'mark every live claim of this session on an active task of this repo; prints one touched <slug> line each')
    .option('--json', JSON_HELP)
    .action((slug: string | undefined, { session, all = false }: ClaimsOptions) => {
      if (all) return printAll('touched', touchAll(context, sessionForAll(slug, session)));
      show(touchTask(context, slug, requiredSession(session)), (result) => (result.touched ? `touched ${result.slug}` : ''));
    });
  taskGroup
    .command('release')
    .description("Remove this session's claim on a task, live or expired. Any other claim, or none, stays as it is.")
    .argument('[slug]', CLAIMED_SLUG)
    .addOption(sessionOption())
    .option('--all', 'remove every claim of this session, live or expired, from the active tasks of this repo; prints one released <slug> line each')
    .option('--json', JSON_HELP)
    .action((slug: string | undefined, { session, all = false }: ClaimsOptions) => {
      if (all) return printAll('released', releaseAll(context, sessionForAll(slug, session)));
      show(releaseTask(context, slug, requiredSession(session)), (result) => (result.released ? `released ${result.slug}` : 'not held by this session'));
    });
  taskGroup
    .command('park')
    .description('Mark a task parked: a "- status: parked <date> — <reason>" line under ## Location. Its claim is removed.')
    .argument('<slug>', 'the task in this repo, or <slug>@<path> for the repo at <path>')
    .requiredOption('--reason <text>', 'why the task waits')
    .option('--json', JSON_HELP)
    .action((slug: string, { reason }: { reason: string }) => show(parkTask(context, slug, reason), parkText));
  taskGroup
    .command('unpark')
    .description('Remove the parked status from a task.')
    .argument('<slug>', 'the task in this repo, or <slug>@<path> for the repo at <path>')
    .option('--json', JSON_HELP)
    .action((slug: string) => show(unparkTask(context, slug), unparkText));
  taskGroup
    .command('block')
    .description('Mark a task blocked: a "- status: blocked <date> — <what it waits for>" line under ## Location. Its claim stays.')
    .argument('<slug>', 'the task in this repo, or <slug>@<path> for the repo at <path>')
    .requiredOption('--on <text>', 'what the task waits for: an operator answer or another task')
    .option('--json', JSON_HELP)
    .action((slug: string, { on }: { on: string }) => show(blockTask(context, slug, on), blockText));
  taskGroup
    .command('unblock')
    .description('Remove the blocked status from a task.')
    .argument('<slug>', 'the task in this repo, or <slug>@<path> for the repo at <path>')
    .option('--json', JSON_HELP)
    .action((slug: string) => show(unblockTask(context, slug), unblockText));
  taskGroup
    .command('move')
    .description(
      'Hand an active task to another machine: push its branch to origin, then name that machine as its host with a "- moved:" line under ## Location, and leave a note. Run it on the machine the task is on; its worktree must have no uncommitted or untracked files. Then ledger go <slug> on the other machine makes the worktree there from the pushed branch and takes the claim over.',
    )
    .argument('<slug>', 'the task in this repo, or <slug>@<path> for the repo at <path>')
    .option('--to <host>', 'the host label of the other machine, as ledger hosts lists it; needed unless --request names it')
    .option(
      '--request <id>',
      'move only for the move request <id> in the store: one for this task and this machine that ledger serve here claimed as delivering. It moves the task to the machine the request names, which --to, when given, must match; <slug>@<key> also names the task by its repo key. It runs at most once for an id: a run that finds a move begun with no outcome written moves nothing, and fails as unknown. A request past its deadline, a task another session than --session holds live, and any other refusal of the move write the result refused with the reason; a move writes moved, or unsynced when the store did not sync it. A result that cannot be pushed now waits in the store clone for the next sync. Nothing is moved while this machine writes no mailbox records. The prompt hook runs it for a delivered move line',
    )
    .option('--session <id>', 'with --request: the session that runs it, whose own live claim does not refuse the move; by default the one CLAUDE_CODE_SESSION_ID names')
    .option('--json', JSON_HELP)
    .action((slug: string, { to, request, session }: { to?: string; request?: string; session?: string }) => {
      if (request !== undefined) return show(moveByRequest(context, slug, request, { to, session }), moveByRequestText);
      show(moveTask(context, slug, to ?? fail(`Name the machine to move ${slug} to: --to <host>.`)), moveText);
    });
  taskGroup
    .command('edit')
    .description('Change the goal or the kind of a task that is not retired. A value the task has already writes nothing.')
    .argument('<slug>', 'the task in this repo, or <slug>@<path> for the repo at <path>')
    .option('--goal <text>', 'the new text of ## Goal: one paragraph, the problem, then what done looks like')
    .option('--kind <kind>', `the new kind for the "- kind:" line: ${KINDS}; refused when the task is at a stage that kind does not have`)
    .option('--json', JSON_HELP)
    .action((slug: string, options: EditOptions) => show(editTask(context, slug, options), editText));
  taskGroup
    .command('pr')
    .description(
      'Record the PR of an active or waiting task: a "- pr:" line under ## Location. The task moves to its pr stage and becomes waiting: a "- status: waiting <date>" line. A code task cannot become waiting without it. Then its worktree is shed, as ledger worktrees shed does: its git-ignored build folders, and the packages that come back on the next ledger go, are deleted; a folder that cannot be deleted is a warning.',
    )
    .argument('<url>', 'the PR as https://github.com/<owner>/<repo>/pull/<number>')
    .option('--task <slug>', 'the task in this repo, or <slug>@<path> for the repo at <path>; by default the task of the worktree you are in')
    .option('--json', JSON_HELP)
    .action((url: string, { task }: { task?: string }) => written(recordPr(context, task, url), recordPrText));
  taskGroup
    .command('auto-pr', { hidden: true })
    .description(
      'Record the open PR gh lists for the branch of the task in a worktree, as ledger task pr does, unless the task has a PR recorded already. Claude Code runs it at the end of a turn that opened a PR. Prints a line only when it recorded one.',
    )
    .argument('[worktree]', 'the linked worktree of the task; by default the one you are in')
    .option('--json', JSON_HELP)
    .action((worktree: string | undefined) => {
      const folder = worktree === undefined ? checkoutRoot(cwd) : path.resolve(cwd, worktree);
      const recorded = folder === undefined ? undefined : recordOpenedPr(context, folder);
      if (recorded === undefined) return show({ recorded: false }, () => '');
      written({ recorded: true, ...recorded, message: recordPrText(recorded) }, ({ message }) => message);
    });
  const meterGroup = taskGroup
    .command('meter', { hidden: true })
    .description(
      "Add an event to the meter of a task: the log of dated events kept apart from its record, from which a report counts the task's time, cost and operator questions. Hooks run it, so it exits 0 for any command line it takes. Where it adds nothing it says why on stderr, or as {\"ok\":false,...} with --json; run without --task outside a task worktree, it says why only with --json.",
    );
  const addedNothing = (reason: string): void => console.error(`ledger task meter added nothing: ${reason}`);
  const meter = (name: string | undefined, made: () => MeterEvent): void => {
    try {
      const event = made();
      // Opened before the lookup, which takes any failure for a folder without a task, so a store that cannot open says why.
      const { store } = context;
      const target = meterTarget(context, name);
      if ('problem' in target) {
        const { problem, ...fields } = target;
        if (json) printJson(fields, problem);
        else if (name !== undefined) addedNothing(problem);
      } else show(addMeterEvent(store, target.task, event), meteredText);
    } catch (error) {
      if (json) printJson({}, messageOf(error));
      else addedNothing(messageOf(error));
    }
  };
  for (const [kind, what] of [
    ['question', 'a question the operator was asked'],
    ['clear-point', 'a clear point the operator was offered'],
  ] as const) {
    meterGroup
      .command(kind)
      .description(`Add ${what}, at the time it was asked, with the time the operator answered once that is known. Told again, it is added once.`)
      .requiredOption('--asked <time>', 'when it was asked, such as 2026-11-20T12:00:00Z')
      .option('--answered <time>', 'when the operator answered')
      .option('--session <id>', 'the session that asked; by default the one CLAUDE_CODE_SESSION_ID names')
      .option('--task <slug>', 'the task in this repo, or <slug>@<path> for the repo at <path>; by default the task of the worktree you are in')
      .option('--json', JSON_HELP)
      .action(({ task, ...asked }: Asked & { task?: string }) => meter(task, () => askedEvent(kind, asked)));
  }
  meterGroup
    .command('session')
    .description("Add the session as one of the task's, so a report counts its cost and time for the task though it started in another folder. Told again, it is added once.")
    .option('--at <time>', 'when the session worked in the task, such as 2026-11-20T12:00:00Z; by default now')
    .option('--session <id>', 'the session; by default the one CLAUDE_CODE_SESSION_ID names')
    .option('--task <slug>', 'the task in this repo, or <slug>@<path> for the repo at <path>; by default the task of the worktree you are in')
    .option('--json', JSON_HELP)
    .action(({ task, ...options }: SessionOptions & { task?: string }) => meter(task, () => sessionEvent(options)));
  const questionGroup = taskGroup
    .command('question', { hidden: true })
    .description(
      'Mark that the session waits on the operator\'s answer to a question box: a "- question: open since <time>" line under ## Location, which ledger list --json gives as "questionOpen". A claim by another session, a release by the claiming session, a park and done drop it. Hooks run it, so it exits 0 for any command line it takes, and it changes nothing on a task another session claims. Where it changes nothing it says why on stderr, or as {"ok":false,...} with --json; run without --task outside a task worktree, it says why only with --json.',
    );
  const changedNothing = (reason: string): void => console.error(`ledger task question changed nothing: ${reason}`);
  const question = (name: string | undefined, session: string | undefined, at: () => string | undefined): void => {
    try {
      const by = requiredSession(session);
      const since = at();
      const target = meterTarget(context, name);
      if ('problem' in target) {
        const { problem, ...fields } = target;
        if (json) printJson(fields, problem);
        else if (name !== undefined) changedNothing(problem);
      } else show(markQuestion(context, target.task, by, since), questionText);
    } catch (error) {
      if (json) printJson({}, messageOf(error));
      else changedNothing(messageOf(error));
    }
  };
  const SESSION_HELP = 'the session whose question box it is; by default the one CLAUDE_CODE_SESSION_ID names';
  const TASK_HELP = 'the task in this repo, or <slug>@<path> for the repo at <path>; by default the task of the worktree you are in';
  questionGroup
    .command('open')
    .description('Mark a question open. A question open already keeps the time it was first marked.')
    .option('--at <time>', 'when the question box showed, such as 2026-11-20T12:00:00Z; by default now')
    .option('--session <id>', SESSION_HELP)
    .option('--task <slug>', TASK_HELP)
    .option('--json', JSON_HELP)
    .action(({ at, session, task }: { at?: string; session?: string; task?: string }) => question(task, session, () => openedAt(at)));
  questionGroup
    .command('close')
    .description('Drop the mark of an open question. With none, it changes nothing.')
    .option('--session <id>', SESSION_HELP)
    .option('--task <slug>', TASK_HELP)
    .option('--json', JSON_HELP)
    .action(({ session, task }: { session?: string; task?: string }) => question(task, session, () => undefined));
  taskGroup
    .command('title', { hidden: true })
    .description(
      'Print the title of a T3 thread: the slug of the one live task whose ledger records the thread and its environment. With --json it also gives the tasks below it that the thread waits on. It prints nothing, or "slug": null with --json, when no live task or more than one records them. It fails while a record below that task cannot be read, as a wait is then not known, and while no task records them and any live record cannot be read, as that record may. It reads the active and backlog tasks from the store alone: no sync, no git call per task, no archive. Hooks run it to rename the thread.',
    )
    .requiredOption('--thread <thread>', 'the T3 thread id, as a ledger records it in "- thread:"')
    .requiredOption('--environment <environment>', 'the T3 environment of the machine the thread runs on, as a ledger records it in "- environment:"')
    .option('--json', 'print one JSON object: {"ok":true,"slug":"<slug>","title":"<title>","waits":[{"thread","task","reason"},...]} or {"ok":true,"slug":null}; when it fails, {"ok":false,"error":"..."} and exit 1')
    .action(({ thread, environment }: { thread: string; environment: string }) => show(threadTitled(paths, given, thread, environment), (titled) => (titled.slug === null ? '' : titled.title)));
  taskGroup
    .command('waiting', { hidden: true })
    .description(
      'Print one line for each open child of a parent task: "⏳ waiting for <thread>/<task> doing <reason>" for each task below it that its thread waits on, as ledger list shows them, and "⏳ waiting for <task> to start" for each that its thread launched or reserved a start of and that has not claimed its task yet. A child that is done, parked, retired or not started gets none, and with no open child it prints nothing. It fails while a record below the parent cannot be read. Before each turn end with a child open, the parent\'s agent runs it with --save and ends its reply with the lines.',
    )
    .argument('[parent]', 'the parent task in this repo, <slug>@<path> for the repo at <path>, or <slug>@<key> for the repo of that key; by default the task of the worktree you are in')
    .option('--save', 'with at least one line, also make the lines, joined by "; ", the next step of the parent, as ledger notes next does; with none, write nothing')
    .option('--json', 'print one JSON object: {"ok":true,"slug":"<parent>","waits":[{"thread","task","reason"},...],"starting":["<task>",...]}, with "saved": true or false under --save; when it fails, {"ok":false,"error":"..."} and exit 1')
    .action((name: string | undefined, { save = false }: { save?: boolean }) => {
      const { parent, ...waiting } = parentWaiting(context, name);
      const lines = openChildLines(waiting);
      if (save && lines.length > 0) warn(writeTaskChange(context, parent, setNext(lines.join('; '))).warnings);
      show(save ? { ...waiting, saved: lines.length > 0 } : waiting, () => lines.join('\n'));
    });
  taskGroup
    .command('done')
    .description(
      'Mark a task done: a "- status: done <date>" line under ## Location. A task with no PR becomes done at once, as the operator answered "Goal met"; a task with a PR only once gh says the PR is merged.',
    )
    .argument('[slug]', ACTIVE_SLUG)
    .option('--json', JSON_HELP)
    .action((slug: string | undefined) => show(doneTask(context, slug), doneText));
  taskGroup
    .command('retire')
    .description(
      "Archive a task's ledger and evidence, remove its worktree or backlog ledger, mark it retired in its parent, and delete its merged branch and its Xcode build folders. Once the active ledger is deleted, it prints settle-thread <id> for the T3 thread the task ran in, and queues that thread, with its T3 environment, in ~/.claude/ledger-t3-settle/, where the ledger-t3 hooks settle it. A thread that another active task of the repo runs in is left active, with a line in ~/.claude/ledger-t3.log. --dry-run queues nothing. Exits 6, with nothing changed, when a person must act first: one of the checks that --dry-run lists stops it, such as uncommitted changes or an unmerged branch; two tasks share the slug or the worktree; the worktree is the main checkout; or --repo names an active task, or a short label that more than one repo has. It exits 6 too when a person must act before the backlog ledger can be deleted, as when its record hides Markdown from before records; then the archive copy is already written, and the message names what to fix before running it again. Any other refusal exits 1, such as a slug no task has.",
    )
    .argument('[slug]', "the task in this repo, or in the repo --repo names; by default the task of the worktree you are in")
    .option('--repo <repo>', 'retire a backlog task of that repo from any folder, also when no checkout of it is on this machine: its key, such as github.com/me/app, an alias, or its short label, such as me/app')
    .option('--dry-run', 'print what would be checked and done; it fetches the default branch from origin, and changes nothing else')
    .option('--force', 'retire it anyway with uncommitted changes, an unmerged branch or active children')
    .option('--json', JSON_HELP)
    .action((slug: string | undefined, { repo, dryRun = false, force = false }: { repo?: string; dryRun?: boolean; force?: boolean }) => {
      const silent = { line: () => {}, warn: () => {} };
      show(json ? retireTask(context, slug, { repo, dryRun, force }, silent) : retireTask(context, slug, { repo, dryRun, force }), retireText);
    });
  taskGroup
    .command('abandon')
    .description(
      'Retire a task that is no longer needed, with nothing merged: as retire does, but an unmerged branch does not stop it and is kept. Its first step adds the note "<date> abandoned: <reason>" to the ## Notes of the live ledger, which is then archived. Like retire, it queues the T3 thread the task ran in to be settled, and prints settle-thread <id>. It exits 6 or 1 as retire does. A refusal before that step changes nothing. A failure after it, such as an archive copy that cannot be written, leaves the note in the live ledger, and the message says the archive copy may exist already; running abandon again adds no second note.',
    )
    .argument('[slug]', 'the task in this repo; by default the task of the worktree you are in')
    .requiredOption('--reason <text>', 'one line: why the task is no longer needed')
    .option('--dry-run', 'print what would be checked and done; it fetches the default branch from origin, and changes nothing else')
    .option('--force', 'abandon it anyway with uncommitted changes or active children')
    .option('--json', JSON_HELP)
    .action((slug: string | undefined, { reason, dryRun = false, force = false }: { reason: string; dryRun?: boolean; force?: boolean }) => {
      const silent = { line: () => {}, warn: () => {} };
      show(json ? abandonTask(context, slug, { reason, dryRun, force }, silent) : abandonTask(context, slug, { reason, dryRun, force }), retireText);
    });
  taskGroup
    .command('discard')
    .description(
      'Delete a backlog ledger of this repo without archiving it: one whose slug was retired already, which a stuck sync brought back, or an empty one. It never deletes an archive copy. Exits 6, with nothing deleted, while a backlog ledger hides Markdown from before records, and 1 for anything else.',
    )
    .argument('<slug>', 'the task in this repo')
    .option('--dry-run', 'print what would be deleted, and delete nothing')
    .option('--json', JSON_HELP)
    .action((slug: string, { dryRun = false }: { dryRun?: boolean }) => show(discardTask(context, slug, { dryRun }), discardedText));
  showCommand(taskGroup.command('show'));
  listCommand(taskGroup.command('list'));
  taskGroup
    .command('archive')
    .description("List this repo's archived ledgers, newest first.")
    .argument('[term]', 'keep only the ledgers that contain this text, in any case')
    .option('--all', 'list the archive of every repo')
    .addOption(labelFilter('ledgers'))
    .option('--json', JSON_HELP)
    .action((term: string | undefined, { all = false, label = [] }: { all?: boolean } & LabelOption) => {
      const labels = labelsOf(label);
      const found = archive(context, term ?? '', all);
      const shown = { ...found, rows: found.rows.filter(({ task }) => hasLabels(task.ledger.location.labels, labels)) };
      if (json) printJson(archiveFields(shown));
      else if (shown.rows.length === 0 && labels.length > 0) console.log(noneCarry(labels, 'archived ledger'));
      else console.log(archiveView(shown.rows, shown.repo, shown.term, `${paths.tilde(shown.folder)}/`, painter()));
    });
  taskGroup
    .command('gate')
    .description('Print the question to ask the operator at a gate, as one AskUserQuestion question in JSON: the recommended action first, Close last. The pr gate may also list actions to run first in autonomy.run, and when it runs them all it prints no question. The finalize gate prints a list of one or two questions, as its Retire or Keep question has no Close.')
    .argument('<name>', `the gate: ${ALL_GATE_NAMES.join(', ')}`)
    .argument('[slug]', 'the task the question names; by default the task of the worktree you are in')
    .addOption(new Option('--lesson <text>', 'a lesson for the retro gate, as "<label> — <description>"; repeat for up to three').argParser(repeated))
    .action((name: string, slug: string | undefined, { lesson: lessons }: { lesson?: string[] }) => {
      if (lessons !== undefined && name !== RETRO_GATE) fail(`Only the retro gate takes --lesson, not the ${name} gate.`);
      const currentSlug = (): string | undefined => slug ?? currentTask(context.store, cwd)?.slug;
      const question =
        name === FINALIZE_GATE
          ? finalizeQuestion(context, slug)
          : name === PLAN_GATE
            ? planQuestion(context, slug)
            : name === PR_GATE
              ? prQuestion(context, slug)
              : name === RETRO_GATE
                ? retroQuestion(lessons ?? [], currentSlug())
                : gateQuestion(name, currentSlug());
      print(JSON.stringify(question, null, 2));
    });

  const notesGroup = program
    .command('notes')
    .description(
      "Write a task's ledger: one item per command, or several items in one ledger notes batch. Each command checks its items and the whole ledger, and writes nothing when any is wrong; after a write, it warns of what ledger notes check finds.",
    )
    .addHelpText(
      'after',
      [
        '',
        'Examples:',
        '  ledger notes plan add "write the tests" --owner opus-implementer',
        '  ledger notes step 1 --status done --note "reviewed"',
        '  ledger notes decide "Keep files" --because "they are simple" --tag observed',
        '  ledger notes question "Which port?" --blocks 2',
        '  ledger notes report --step 2 --file .claude/evidence/red.txt',
        '  ledger notes stage review fail --back build',
        '  ledger notes remove decision 2 --dry-run',
        '  ledger notes next "Review step 2 with reviewer" --task fix-login',
        `  echo '[["step", "2", "--status", "green"], ["next", "Review step 2"]]' | ledger notes batch`,
      ].join('\n'),
    );
  /** A notes command with the options every one takes. */
  const notesCommand = (parent: Command, name: string, description: string): Command =>
    parent
      .command(name)
      .description(description)
      .option('--task <slug>', 'the task in this repo, or <slug>@<path> for the repo at <path>; by default the task of the worktree you are in')
      .option('--json', JSON_HELP);
  const tagOption = (what: string): Option => new Option('--tag <tag>', `how the ${what} is known`).choices(TAGS);
  /** Prints a write: its warnings, on stderr or in the JSON, then the result. */
  const written = <T extends { warnings: string[] }>(result: T, view: (result: T) => string): void => {
    warn(result.warnings);
    show(result, view);
  };
  type TaskOption = { task?: string };
  type ChangeOptions = TaskOption & { dryRun?: boolean };
  /** What a notes command does with its change: write it alone, or make it an item of a batch. */
  type UseChange = <T extends object>(change: Change<T>, view: (done: T & { slug: string }) => string, options: ChangeOptions) => void;

  /**
   * The notes commands a batch can hold, defined once for `ledger notes <command>` and for an item of `ledger notes
   * batch`, so that both parse their words alike. `command` makes each command under its parent. `afterNote` defines
   * the commands that the help lists after note but a batch cannot hold, such as label.
   */
  const defineChanges = (
    parent: Command,
    command: (parent: Command, name: string, description: string) => Command,
    use: UseChange,
    afterNote: (parent: Command) => void = () => {},
  ): void => {
    const planGroup = parent.command('plan').description('Add a step to the plan, set its summary, or approve the plan.');
    command(planGroup, 'add', 'Add a step to the end of the plan, numbered after the highest step, with status todo.')
      .argument('<step>', 'what the step does')
      .requiredOption('--owner <agent>', 'the agent that does the step')
      .option('--note <text>', 'one line for the note column')
      .action((step: string, options: TaskOption & { owner: string; note?: string }) => use(addStep(step, options.owner, options.note), addStepText, options));
    command(planGroup, 'summary', 'Set the summary the plan gate asks about, in place of any earlier one: one line of at most two sentences.')
      .argument('<text>', 'what the plan does, in at most two sentences')
      .action((text: string, options: TaskOption) => use(setPlanSummary(text), setPlanSummaryText, options));
    command(planGroup, 'approve', 'Mark the plan approved today, in place of any earlier date.').action((options: TaskOption) => use(approvePlan(), approvePlanText, options));
    command(parent, 'step', 'Set the status of a plan step, or replace its note, or both.')
      .argument('<n>', 'the number of the step')
      .option('--status <status>', 'the new status, such as done')
      .option('--note <text>', 'one line for the note column, in place of the one there; "" clears it')
      .action((n: string, options: TaskOption & { status?: string; note?: string }) => use(setStep(positive(n, 'The step'), options), setStepText, options));
    command(parent, 'decide', 'Add a decision, dated today, with its reason and how it is known.')
      .argument('<text>', 'the decision')
      .requiredOption('--because <reason>', 'why it was decided')
      .addOption(tagOption('decision').makeOptionMandatory())
      .action((text: string, options: TaskOption & { because: string; tag: Tag }) => use(addDecision(text, options.because, options.tag), addDecisionText, options));
    command(parent, 'constraint', 'Add a constraint that was found, with where it was found.')
      .argument('<text>', 'the constraint')
      .requiredOption('--source <where>', 'the file, report or person it comes from')
      .addOption(tagOption('constraint'))
      .action((text: string, options: TaskOption & { source: string; tag?: Tag }) => use(addConstraint(text, options.source, options.tag), addConstraintText, options));
    command(parent, 'question', 'Add an open question and print its number, or with --resolve mark one resolved. A question is numbered by its place in the list.')
      .argument('[text]', 'the question')
      .option('--blocks <n>', 'the plan step that waits for the answer')
      .option('--resolve <id>', 'the number of the question to mark resolved')
      .action((text: string | undefined, options: TaskOption & { blocks?: string; resolve?: string }) => {
        const { blocks, resolve } = options;
        if (resolve === undefined) return use(addQuestion(text ?? '', blocks === undefined ? undefined : positive(blocks, '--blocks')), addQuestionText, options);
        if (text !== undefined || blocks !== undefined) fail('--resolve takes no question text and no --blocks.');
        use(resolveQuestion(positive(resolve, '--resolve')), resolveQuestionText, options);
      });
    command(parent, 'report', "Record the report of a plan step as the path of its file, in place of an earlier one; or set the task's report to its parent.")
      .option('--step <n>', 'the plan step the report is for; needs --file')
      .option('--file <path>', 'the report file; the ledger keeps its path, relative to the worktree when inside it')
      .option('--parent <text>', 'the report to the parent task, which replaces the whole ## Report')
      .action((options: TaskOption & { step?: string; file?: string; parent?: string }) => {
        const { step, file, parent: report } = options;
        if (report !== undefined) {
          if (step !== undefined || file !== undefined) fail('--parent takes no --step and no --file.');
          return use(reportToParent(report), reportToParentText, options);
        }
        if (step === undefined || file === undefined) fail('ledger notes report needs --step <n> with --file <path>, or --parent <text>.');
        use(reportStep(cwd, positive(step, '--step'), file), reportStepText, options);
      });
    command(parent, 'note', 'Add a general note.')
      .argument('<text>', 'the note')
      .action((text: string, options: TaskOption) => use(addNote(text), addNoteText, options));
    afterNote(parent);
    command(
      parent,
      'autonomy',
      `Set how far the agent goes at the pr gate without asking, once verify and review have passed (review alone for a docs task): ${AUTONOMY_LEVEL_NAMES}. ask, the level of a task with none, removes the line. Change it only when the operator asks.`,
    )
      .argument('<level>', 'ask: ask before the commit; commit: commit, then ask; push: commit and push, then ask; pr: commit, push and open the PR')
      .action((level: string, options: TaskOption) => use(setAutonomy(level), setAutonomyText, options));
    command(parent, 'next', 'Set the next step, in place of the one there.')
      .argument('<text>', 'exactly one action, with the agent and effort to use')
      .action((text: string, options: TaskOption) => use(setNext(text), setNextText, options));
    command(
      parent,
      'remove',
      'Remove one step, decision, constraint, question or note. n is its place in its section as ledger show lists it, counting from 1. A step\'s n is its # number, and the other steps are not renumbered. The questions after a removed one are renumbered. A step with a report, or with an open question that blocks it, is refused. A note is one line of the notes; a line that is a copied heading is refused.',
    )
      .addArgument(new Argument('<kind>', 'what to remove').choices(REMOVABLE))
      .argument('<n>', 'its number')
      .option('--dry-run', 'print what would be removed, and write nothing')
      .action((kind: Removable, n: string, options: ChangeOptions) => use(removeItem(kind, positive(n, 'The number'), options), removeItemText, options));
  };
  const defineLabels = (parent: Command): void => {
    const labelGroup = parent
      .command('label')
      .description('Add labels to a task or remove them. A label is 1 to 40 lowercase letters, digits, dots, underscores and hyphens; ledger list --label <label> lists the tasks that carry it.');
    notesCommand(labelGroup, 'add', 'Add each label the task lacks, after its others, and to each live descendant task that lacks it. A label no task had before gets the palette colour the fewest labels have, and keeps it.')
      .argument('<labels...>', 'the labels, such as sdk-59; uppercase is lowered')
      .action((labels: string[], { task }: TaskOption) => written(addLabels(context, task, labels), (done) => addLabelsText(context, done)));
    notesCommand(labelGroup, 'remove', 'Remove each label from the task and from each live descendant task that has it. A label the task lacks fails, and then none is removed anywhere.')
      .argument('<labels...>', 'the labels')
      .action((labels: string[], { task }: TaskOption) => written(removeLabels(context, task, labels), (done) => removeLabelsText(context, done)));
  };
  defineChanges(notesGroup, notesCommand, (change, view, { task, dryRun }) => written(dryRun ? previewChange(context, task, change) : writeChange(context, task, change), view), defineLabels);
  const kindStages = Object.entries(STAGES)
    .map(([kind, stages]) => `${kind}: ${stages.join(', ')}`)
    .join('; ');
  notesCommand(
    notesGroup,
    'stage',
    `Record the outcome of the stage the task is at, and add a dated line to the notes. A task goes through the stages of its kind in order (${kindStages}); a task with no kind is code. Pass moves it to the next stage, or to finished after the last. Fail keeps it at the stage, or with --back returns it to an earlier one. A later stage is reached only by passing or skipping each one before it.`,
  )
    .argument('<stage>', 'the stage the task is at')
    .argument('[outcome]', 'pass or fail')
    .option('--back <stage>', 'with fail, the earlier stage to go back to')
    .option('--skip <reason>', 'in place of an outcome: pass the stage without doing its work, and why')
    .option('--step <n>', 'with pass or --skip, the plan step to mark: red after red, green after build, reviewed after review, done after any other stage')
    .option('--runs <n>', 'with review pass or fail, how many implementer runs led to this review since the one before; 1 by default. Each review pass or fail is logged with its time, its verdict and this count')
    .option('--split', 'with review pass or fail, those runs were planned parts of a split task, not retries')
    .action((stage: string, outcome: string | undefined, { back, skip, step, runs, split, task }: TaskOption & { back?: string; skip?: string; step?: string; runs?: string; split?: boolean }) =>
      written(
        recordStage(context, task, stage, {
          outcome,
          back,
          skip,
          step: step === undefined ? undefined : positive(step, '--step'),
          runs: runs === undefined ? undefined : positive(runs, '--runs'),
          split,
        }),
        recordStageText,
      ),
    );
  notesCommand(
    notesGroup,
    'check',
    `Check the ledger and change nothing: the record reads back the same from its Markdown, the goal is not empty, each open question and step report names a step of the plan, the kind and stage are known, the autonomy is a level, and the ledger is at most ${count(LEDGER_SIZE_LIMIT)} characters. Prints ok, or each problem on a line and exits 1.`,
  ).action(({ task }: TaskOption) => {
    const checked = checkTask(context, task);
    const { problems } = checked;
    if (problems.length > 0) exitCode = 1;
    if (json) printJson(checked, problems.length > 0 ? problems.join('\n') : undefined);
    else print(problems.length > 0 ? problems.join('\n') : 'ok');
  });

  /** An item of ledger notes batch: its words parsed as ledger notes parses them, without --task and --json, which go on the batch. */
  const batchItem = (words: string[]): BatchItem => {
    let said: Change<Said> | undefined;
    const parser = new Command('notes')
      .exitOverride()
      .helpOption(false)
      .helpCommand(false)
      .configureOutput({ writeOut: () => {}, writeErr: () => {}, outputError: () => {} })
      .hook('preAction', (_, item) => {
        const { task, json, dryRun } = item.opts<ChangeOptions & { json?: boolean }>();
        if (task !== undefined || json) fail('--task and --json go on ledger notes batch, not on an item.', 2);
        if (dryRun) fail('--dry-run cannot go in a batch, which writes. Run ledger notes remove --dry-run on its own.', 2);
      });
    defineChanges(parser, notesCommand, (change, view) => {
      said = saidChange(change, view);
    });
    const named = commandsNamed(parser, words);
    const command = named.map((each) => each.name()).join(' ') || words[0];
    const prepare = (): Change<Said> => {
      if (named.length === 0 && notesGroup.commands.some((each) => each.name() === command)) fail(`ledger notes ${command} cannot go in a batch. Run it on its own.`, 2);
      try {
        parser.parse(words, { from: 'user' });
      } catch (error) {
        if (!(error instanceof CommanderError)) throw error;
        const group = named.at(-1);
        if (error.code === 'commander.help' && group !== undefined) fail(`${command} needs one of its commands: ${group.commands.map((each) => each.name()).join(', ')}.`, 2);
        fail(error.message.replace(/^error: /, ''), 2);
      }
      return said ?? fail(`${command} is not a notes command.`, 2);
    };
    return { command, prepare };
  };
  notesCommand(
    notesGroup,
    'batch',
    'Write several notes items at once, with one check of the whole ledger: read a JSON array on stdin, each item the words of a notes command after ledger notes. The items are made in order, each after the ones before. One that is refused, or fails, writes nothing. A batch can hold plan, step, decide, constraint, question, report, note, autonomy, next and remove, without --task, --json or --dry-run.',
  )
    .addHelpText('after', ['', 'Example:', `  ledger notes batch <<'EOF'`, '  [["step", "2", "--status", "green"], ["decide", "Keep files", "--because", "they are simple", "--tag", "observed"], ["next", "Review step 2 with reviewer"]]', '  EOF'].join('\n'))
    .action(({ task }: TaskOption) => {
      // Reading a terminal would wait, with no prompt, for input the agent never types.
      if (stdinTty) fail(`ledger notes batch reads its items on stdin, and stdin is a terminal. Pipe a JSON array in, such as: echo '[["next", "Review step 2"]]' | ledger notes batch`, 2);
      const { lines, ...done } = notesBatch(context, task, stdin(), batchItem);
      written(done, () => lines.join('\n'));
    });

  const parentSlug = 'the parent task in this repo, <slug>@<path> for the repo at <path>, or <slug>@<key> for the repo of that key, such as epic@github.com/acme/api';
  const childSlug = 'the child task, as <slug>, <slug>@<path> or <slug>@<key>';
  const changeChildren = (slug: string, action: ParentAction, child?: string): void => {
    const change = changeParent(context, slug, action, child);
    const noneToStart = (from: string, blocked: Blocked[]): string =>
      blocked.length === 0 ? `No child task of ${from} is left in the backlog.` : [`No child task of ${from} can start yet:`, ...waitingLines(cwd, blocked).map((line) => `  ${line}`)].join('\n');
    if (!json && change.action === 'next' && change.chain.length === 0) console.error(noneToStart(change.parent.slug, change.blocked ?? []));
    if (!json && change.action === 'ready') {
      for (const line of runningLines(cwd, change.running)) console.error(line);
      if (change.ready.length === 0) console.error(noneToStart(change.parent.slug, change.blocked));
    }
    show(change, (done) => parentChangeText(context, done));
  };
  const treeGroup = program
    .command('tree')
    .description('Show a parent task and the status of each child task, or change its children.')
    .addHelpText(
      'after',
      [
        '',
        'Examples:',
        '  ledger tree show epic                 show epic and its children',
        '  ledger tree show epic --json          the same, as one JSON object',
        '  ledger tree add epic fix-login        make fix-login a child of epic',
        '  ledger tree add epic part@../lib      make part, in the repo at ../lib, a child of epic',
        '  ledger tree remove epic part@../lib',
        '  ledger tree start epic fix-login      mark fix-login (started <date>) under ## Children',
        '  ledger tree order epic api fix-login  start api first, then fix-login',
        '  ledger tree depends fix-login api     fix-login starts only once api is retired',
        '  ledger tree depends fix-login         fix-login waits for no task',
        '  ledger tree next epic                 print the chain from epic to the child task that starts next',
        '  ledger tree ready epic                print the chain from epic to each child task that can start now',
        '  ledger tree run epic --json           record this T3 thread on epic, and give the child tasks to start now',
        '',
        'A child task added with add goes after the others. The child that starts next is the first, in that order,',
        'that is still in the backlog and waits for no task that is not retired yet.',
      ].join('\n'),
    );
  treeGroup
    .command('show')
    .description('Show a parent task and the status of each child task. A slug that names no task fails with the code no-such-task.')
    .argument('<slug>', parentSlug)
    .addOption(labelFilter('child tasks'))
    .option('--json', JSON_HELP)
    .action((slug: string, { label = [] }: LabelOption) => {
      const labels = labelsOf(label);
      const { task, main: repo, children, progress, waits } = parent(context, slug);
      const shown = children.filter((child) => hasLabels(child.labels, labels));
      if (json) printJson({ slug: task.slug, main: repo, goal: task.ledger.goal, ...(progress === undefined ? {} : { progress }), children: shown });
      else console.log(shown.length === 0 && labels.length > 0 ? noneCarry(labels, `child task of ${task.slug}`) : parentView(task, repo, shown, painter(), progress, waits));
    });
  const childChanges = [
    ['add', 'Make <child> a child task of <slug>, in the ledgers of both. <child> gets each label of <slug> it lacks, after its own.'],
    ['remove', 'Remove <child> from the children of <slug>, in the ledgers of both.'],
    ['start', 'Mark <child> "(started <date>)" on its line under ## Children of <slug>.'],
  ] as const;
  for (const [action, description] of childChanges) {
    treeGroup
      .command(action)
      .description(description)
      .argument('<slug>', parentSlug)
      .argument('<child>', childSlug)
      .option('--json', JSON_HELP)
      .action((slug: string, child: string) => changeChildren(slug, action, child));
  }
  treeGroup
    .command('order')
    .description('Set the order the child tasks of <slug> start in: name each of them once, first to last.')
    .argument('<slug>', parentSlug)
    .argument('<child...>', 'each child task, as <slug>, <slug>@<path> or <slug>@<key>; a retired child is left out')
    .option('--json', JSON_HELP)
    .action((slug: string, children: string[]) => show(orderChildren(context, slug, children), (done) => orderText(context, done)));
  treeGroup
    .command('depends')
    .description('Set the tasks <child> waits for: it starts only once each of them is retired. Name none to clear the list.')
    .argument('<child>', 'the task that waits, as <slug>, <slug>@<path> or <slug>@<key>')
    .argument('[task...]', 'a task in the repo of <child>, <slug>@<path> for the repo at <path>, or <slug>@<address> for a repo by its address, such as api@github.com/acme/api')
    .option('--json', JSON_HELP)
    .action((child: string, tasks: string[]) => show(setDependencies(context, child, tasks), (done) => dependsText(context, done)));
  treeGroup
    .command('next')
    .description(
      'Print the chain from <slug> to the child task that starts next, such as "epic part": the first, by order, still in the backlog and waiting for no task that is not retired. Nothing when none is left; when every such child waits, stderr says what each waits for.',
    )
    .argument('<slug>', parentSlug)
    .option('--json', JSON_HELP)
    .action((slug: string) => changeChildren(slug, 'next'));
  treeGroup
    .command('ready')
    .description(
      'Print the chain from <slug> to each child task that can start now, one per line, by order: each still in the backlog and waiting for no task that is not retired. On stderr, each child already started is running; when none can start, stderr says what each child waits for.',
    )
    .argument('<slug>', parentSlug)
    .option('--json', JSON_HELP)
    .action((slug: string) => changeChildren(slug, 'ready'));
  treeGroup
    .command('run')
    .description(
      'Run the child tasks of <slug> from this thread. In a T3 thread it records the thread, its T3 environment and the main checkout under ## Location of <slug>, so that a retired child wakes this thread. It prints the children running, those started and not done, and the ready children to start, as tree ready finds them, by order: as many as "fleetParallel" in ~/.claude/ledger-settings.json leaves room for beside those running, 2 without it. A task with no child task fails with the code not-a-parent, and a slug that names no task fails with the code no-such-task.',
    )
    .argument('<slug>', parentSlug)
    .option('--json', JSON_HELP)
    .action((slug: string) =>
      show(realMains(treeRun(context, slug)), ({ limit, running, start }) =>
        [`running ${running.length === 0 ? 'none' : running.join(' ')} (limit ${limit})`, ...start.map(({ slug: child, key }) => `start   ${child}@${key}`)].join('\n'),
      ),
    );

  const storeGroup = program.command('store').description('Change where the ledgers are kept, in files, in SQLite or in a private git repository, and sync that repository.');
  storeGroup
    .command('migrate')
    .description(
      'Move the backlog ledgers, the archive with its evidence, and the repo aliases from one storage to the storage --to names. It copies everything, reads every copy back, and then sets "storage" in ~/.claude/ledger-settings.json. Exits 6, with nothing copied, when the source has an alias file it cannot read, which may leave an empty SQLite target, or when the target already has a name to copy, has an alias that names another key or that it cannot take, or git storage will not commit the copy until a person acts. A move into or out of git storage commits and pushes; a failed push is reported, and ledger store sync pushes later. It copies the fleet settings only in root mode, and only into a storage that has none; --fleet-only copies them alone later, and exits 6 without root mode. With --repo-ids instead, it files the ledgers kept under the folder name of a repo under its address, once; it exits 1 when it leaves one, and 6 when one it leaves fits more than one checkout or repo, for a person to pick. With --records instead, it rewrites each backlog and archive ledger still kept as Markdown as a task record, once; a line that fits no field of the record goes to its general notes, and a task kept both as a record and as Markdown stays, with exit 6, for a person to merge. With --active instead, it moves the .claude/ledger.md of each linked worktree into an active record for that worktree, once, and deletes the file; .claude/evidence/ stays. Exits 6, with that ledger left as it is, when a person must act on it first, as when its slug or worktree is taken or its heading names no slug. With --pending instead, it lists what --repo-ids, --active and --records would move, in the order they run, and changes nothing.',
    )
    .addOption(new Option('--to <storage>', 'the storage to move the ledgers to').choices(STORAGES))
    .addOption(new Option('--from <storage>', 'the storage to move the ledgers from; by default the one "storage" names, and when that is --to, the other of file and sqlite').choices(STORAGES))
    .addOption(
      new Option('--repo-ids', "file each ledger kept under a repo's folder name under the repo's address, or its path without a remote, and keep the folder name as an alias; a finished task whose repo folder is gone or unknown stays as it is and does not make it exit 1").conflicts(['to', 'from']),
    )
    .addOption(new Option('--records', 'rewrite each backlog and archive ledger kept as Markdown as a task record').conflicts(['to', 'from', 'repoIds']))
    .addOption(new Option('--active', 'move the .claude/ledger.md of each linked worktree into an active record').conflicts(['to', 'from', 'repoIds', 'records']))
    .addOption(
      new Option('--fleet-only', 'copy the fleet settings alone, no ledger, and leave "storage" as it is: the copy a migrate without root mode left out. Needs root mode').conflicts(['repoIds', 'records', 'active']),
    )
    .addOption(new Option('--remove-source', 'remove what was copied from the other storage, after the check').conflicts(['repoIds', 'records', 'active']))
    .option('--dry-run', 'print what would be copied, moved, switched and removed, and change nothing')
    .addOption(
      new Option('--pending', 'list each task --repo-ids, --active and --records would move, or would leave and why').conflicts(['to', 'from', 'repoIds', 'records', 'active', 'fleetOnly', 'removeSource', 'dryRun']),
    )
    .option('--json', 'with --pending, print one JSON object: {"moves":[{"kind","from","to","auto","reason","accepted"},...]}; "accepted" is true for a task left that needs nobody')
    .addHelpText(
      'after',
      [
        '',
        'Examples:',
        '  ledger store migrate --to sqlite --dry-run      show what moving to SQLite would copy',
        '  ledger store migrate --to sqlite                copy to SQLite and use it; the files stay',
        '  ledger store migrate --to file --remove-source  copy back to files, then empty the database',
        '  ledger store migrate --to git                   copy into the clone ledger store sync init made, commit and push',
        '  ledger store migrate --from git --to file       copy from git storage back to files',
        '  ledger store migrate --repo-ids --dry-run       show which ledgers would move to their repo address',
        '  ledger store migrate --records --dry-run        show which ledgers would become task records, and their lines left to notes',
        '  ledger store migrate --active --dry-run         show which .claude/ledger.md files would move into active records',
        '  ledger store migrate --pending                  show what each of the three moves above would do',
      ].join('\n'),
    )
    .action(
      ({
        to,
        from,
        repoIds = false,
        records = false,
        active = false,
        fleetOnly = false,
        removeSource = false,
        dryRun = false,
        pending = false,
      }: {
        to?: Storage;
        from?: Storage;
        repoIds?: boolean;
        records?: boolean;
        active?: boolean;
        fleetOnly?: boolean;
        removeSource?: boolean;
        dryRun?: boolean;
        pending?: boolean;
      }) => {
        if (json && !pending) fail('ledger store migrate takes --json only with --pending.');
        if (pending || repoIds || records || active) {
          // A dry run reads the store as it is: on SQLite it makes no database and adds no table; on git it repairs no hook
          // and commits and pushes nothing.
          const readOnly = dryRun || pending;
          const storage = readStorage(paths.home);
          const dryStore = readOnly && given === undefined && (storage !== 'sqlite' || exists(sqliteFile(paths.home))) ? openStore(paths, storage, { readOnly: true }) : undefined;
          const store = readOnly ? (given ?? dryStore) : context.store;
          try {
            if (pending) {
              const moves = pendingMoves(store, { cwd, home: paths.home });
              print(json ? JSON.stringify({ moves }, null, 2) : pendingText(moves));
              return;
            }
            if (records) {
              // Each conflict it leaves is a task kept two ways, for a person to merge.
              if (migrateRecords(store, { dryRun }, print) > 0) exitCode = NEEDS_OPERATOR;
            } else {
              const { left, forOperator } = active ? migrateActive(store, { dryRun, cwd, home: paths.home }, print) : migrateRepoIds(store, { dryRun, home: paths.home }, print);
              if (left > 0) exitCode = forOperator > 0 ? NEEDS_OPERATOR : 1;
            }
          } finally {
            dryStore?.close?.();
          }
          return;
        }
        migrateStorage(
          paths,
          to ?? fail('ledger store migrate needs --to <storage> (with --fleet-only too), --repo-ids to file the ledgers under repo addresses, --records to make them task records, or --active to move .claude/ledger.md files into the store.'),
          { from, removeSource, dryRun, fleetOnly },
          print,
        );
      },
    );
  storeGroup
    .command('repair')
    .description(
      'Find the active tasks whose recorded folder is gone, and the repo keys whose remote was renamed, and print the command that fixes each; it searches the disk only with --search, and only in the folders named. With a task, point it at the folder it moved to, or mark it lost. With --remote, file every task of an old repo key under the key of this repo. Exits 1 when it finds a problem, or leaves one, and 6 when a person must act first: two active records share the slug, an alias of the old key holds a live task with the slug of one of this repo, or git storage will not commit the moves of --remote.',
    )
    .argument('[slug]', 'the task to repair, or <slug>@<path> for the repo at <path>')
    .addOption(new Option('--search <folder...>', `look in these folders, ${SEARCH_DEPTH} levels down, for a checkout on the branch of each task whose folder is gone`))
    .addOption(new Option('--to <folder>', "point <slug> at <folder>, a checkout on its branch, and run git worktree repair there").conflicts('search'))
    .addOption(new Option('--lost', 'mark <slug> lost: its folder is gone for good').conflicts(['to', 'search']))
    .addOption(new Option('--remote <old-key>', 'file every task of the repo key <old-key> under the key of this repo, and keep <old-key> as its alias').conflicts(['to', 'lost', 'search']))
    .option('--dry-run', 'print what --to, --lost or --remote would change, and change nothing')
    .addHelpText(
      'after',
      [
        '',
        'Examples:',
        '  ledger store repair                                   list the problems and the command for each',
        '  ledger store repair --search ~/repos ~/issues         also look there for each folder that is gone',
        '  ledger store repair fix-login --to ../wt/fix-login    point fix-login at the folder it moved to',
        '  ledger store repair fix-login@../lib --lost           mark the task fix-login of the repo at ../lib lost',
        '  ledger store repair --remote github.com/me/old --dry-run',
        '                                                        show which tasks of the old key would move to this repo',
      ].join('\n'),
    )
    .action((slug: string | undefined, options: { to?: string; lost?: boolean; remote?: string; search?: string[]; dryRun?: boolean }) => {
      const repair = { ...options, lost: options.lost ?? false, dryRun: options.dryRun ?? false };
      // Every check reads a read-only store, so the report, a dry run and a refusal make no SQLite database, repair no
      // git hook, and commit nothing.
      let reading: LedgerStore | undefined;
      const repairContext: RepairContext = {
        paths,
        cwd,
        get store() {
          reading ??= given ?? openToRead(paths, readStorage(paths.home));
          return reading;
        },
        writable: () => context.store,
      };
      try {
        if (repairStore(repairContext, slug, repair, print) > 0) exitCode = 1;
      } finally {
        if (reading !== given) reading?.close?.();
      }
    });
  const sync = storeGroup
    .command('sync')
    .description(
      'Push the ledgers of git storage to their private GitHub repository, and pull those of your other machines: it commits, pulls with a rebase, checks that only ledgers and no secret-like text go out, and pushes. With nothing pushed, it exits 6 when a check or the pull stops it for a person to act on, and 1 when a retry may work, as after a network error.',
    )
    .option('--quiet', 'print nothing, and only record a problem in ~/.claude/ledger-data.status.json; for the push after each command')
    .addHelpText(
      'after',
      [
        '',
        'Examples:',
        '  ledger store sync init https://github.com/<you>/ledgers.git   set up git storage from an empty private repository',
        '  ledger store sync                                              commit, pull and push now',
      ].join('\n'),
    )
    .action(({ quiet = false }: { quiet?: boolean }) => {
      if (!quiet) return syncLedgers(paths, print);
      try {
        syncInBackground(paths);
      } catch (error) {
        exitCode = error instanceof Failure && error.exitCode === NEEDS_OPERATOR ? NEEDS_OPERATOR : 1;
      }
    });
  sync
    .command('init')
    .description(
      'Set up git storage: check with gh that the GitHub repository is private, and clone it to ~/.claude/ledger-data. An empty repository gets a .ledger-data marker and a .gitignore, pushed at once; a repository another machine set up is used as it is; the clone gets a pre-push hook of its own that blocks secret-like text; any other repository is refused. The storage setting stays as it is: ledger store migrate --to git switches it.',
    )
    .argument('<url>', 'the private repository, as https://github.com/<owner>/<repo>.git or git@github.com:<owner>/<repo>.git')
    .action((url: string) => initSync(paths, url, print));
  storeGroup
    .command('pull')
    .description(
      "Bring the ledgers of git storage up to date with their private GitHub repository: it fetches, and rebases the commits made here onto what it fetched. It pushes nothing and commits no ledger changed here; ledger store sync does both. After a rebase it may add one commit that puts archived ledgers back as the repository has them. When the pull cannot complete, it leaves the clone as it was; it exits 6 when a person must act, such as on a conflict, and 1 when a later pull may work, such as on a network failure. With file or SQLite storage, it does nothing.",
    )
    .option('--quiet', 'print nothing when the pull succeeds')
    .option('--json', 'print one JSON object: {"ok":true,"changed":<whether the pull brought anything>} or {"ok":false,"error":"..."}')
    .action(({ quiet = false }: { quiet?: boolean }) => {
      const changed = pullLedgers(paths, json || quiet ? () => {} : print);
      if (json) printJson({ changed });
    });

  const writersRule = `It acts only with git storage, and only while the mailbox writers are on: "mailboxWriters" true turns them on and false turns them off; without that setting, they are on once every host record in the store names a ledger commit that contains ${MAILBOX_FLOOR.slice(0, 7)}`;
  const mailbox = program
    .command('mailbox', { hidden: true })
    .description('The store mailbox of LLP 0004, which ledger serve and the prompt hook run.');
  mailbox
    .command('pickup')
    .description(
      `Carry out each start, send or move request for this machine that has no final result yet, as of the last pull: check it; for a start, add its project to T3 and open its thread at most once; for a send, deliver its message at most once in each attempt, and try a refused one again, up to 3 attempts; for a move, push a delivering claim, then deliver its move line once to the task's thread, or to a new thread in its project when the task has none or T3 does not know it. Then write and push its result; a move's outcome is written by ledger task move --request. ${writersRule}. Otherwise it writes, starts and sends nothing, and says why. ledger serve runs it after each pull.`,
    )
    .option('--json', 'print one JSON object: {"ok":true,"picked":[...]}, each with "id", "from", "text", and "wrote" and "published", or "left"')
    .action(() => {
      const starts = pickUpStarts(context, { t3: t3Client });
      if (!Array.isArray(starts)) {
        const none = `No request was picked up: ${starts.kind === 'off' ? offReason(starts) : 'only git storage has a mailbox'}.`;
        return json ? printJson({ picked: [], none }) : print(none);
      }
      const sends = pickUpSends(context, { t3: t3Client });
      const moves = pickUpMoves(context, { t3: t3Client });
      const picked = [...starts, ...(Array.isArray(sends) ? sends : []), ...(Array.isArray(moves) ? moves : [])];
      if (json) printJson({ picked });
      else picked.forEach(({ text }) => print(text));
    });
  mailbox
    .command('report')
    .description(
      `Report on each request this machine sent: push again each one whose push may not have landed; report its outcome once, when its target's result is final or 3 minutes past its deadline, to the thread that asked, by a send on this machine, or else as a note in the task's ledger or a record in this machine's messages folder; correct a late claim once; then remove the requests, results, launch logs, receipts and records this machine is done with. ${writersRule}. Otherwise it writes, sends and removes nothing, and says why. ledger serve runs it after each pickup.`,
    )
    .option('--json', 'print one JSON object: {"ok":true,"lines":[...]}, a line for each thing it did or could not do; where the writers are off or the storage is not git, "none" says so')
    .action(() => {
      const off = noMailboxWriter(context);
      if (off !== undefined) {
        const none = `No request was reported on: ${off.kind === 'off' ? offReason(off) : 'only git storage has a mailbox'}.`;
        return json ? printJson({ lines: [], none }) : print(none);
      }
      const now = runClock().now();
      const lines = [...republishRequests(context), ...reportRequests(context, now, { t3: t3Client }), ...tidyMailbox(context, now)];
      if (json) printJson({ lines });
      else lines.forEach((line) => print(line));
    });
  mailbox
    .command('receive')
    .description(
      'Mark a mailbox send as received on this machine, with an empty file in ~/.claude/ledger-mailbox/received named by its id, and say whether it was new or seen before. The prompt hook runs it for a prompt whose last line is #mailbox:<id>, and drops the prompt when the send was seen. Exits 0 for new and for seen; exits 1 when the id is no send id (send- and 20 lowercase hex digits), when ledger-mailbox or received is a link or no folder, or when the mark cannot be written.',
    )
    .argument('<id>', 'the send id of the #mailbox: line')
    .option('--json', 'print one JSON object: {"ok":true,"id":"...","receipt":"new"} or "seen", or {"ok":false,"error":"..."}')
    .action((id: string) => {
      const receipt = receiveMailboxMessage(home, id);
      if (json) printJson({ id, receipt });
      else print(receipt === 'new' ? `Mailbox message ${id} is new on this machine.` : `Mailbox message ${id} was seen before on this machine.`);
    });

  const worktrees = program
    .command('worktrees')
    .description("Show each linked worktree of this repo with its size, last commit, uncommitted files, ledger and PR, largest first; or prune its build folders.");
  worktrees
    .command('table', { isDefault: true, hidden: true })
    .addOption(labelOption('keep only the worktrees whose task carries this label; repeat it to keep those whose task carries each label named'))
    .option('--json', JSON_HELP)
    .action(({ label = [] }: LabelOption) => {
      const labels = labelsOf(label);
      show(listWorktrees(context, labels), (list) => (list.worktrees.length === 0 && labels.length > 0 ? noneCarry(labels, 'worktree task') : worktreesView(list, painter())));
    });
  worktrees
    .command('prune')
    .description(
      'Delete the git-ignored build folders (.build, .expo-prebuild, .cache, build, .DerivedData) of a linked worktree and its Xcode build folder in .claude/worktrees/.build of the main checkout, those of 0.05 GB or more. Nothing else in .claude, and nothing in node_modules or Pods, is deleted.',
    )
    .argument('[name]', 'the linked worktree, by its folder name')
    .option('--all', 'prune every linked worktree')
    .option('--dry-run', 'only list the folders')
    .option('--json', JSON_HELP)
    .action((name: string | undefined, { all = false, dryRun = false }: { all?: boolean; dryRun?: boolean }) => {
      const run = pruneWorktrees(context, name, { all, dryRun });
      if (!json) return printPruned(pruneReport(run));
      const fields = run.worktrees.map(prunedFields);
      const problems = fields.flatMap(({ error, failures }) => [...(error === undefined ? [] : [error]), ...failures]);
      if (problems.length > 0) exitCode = 1;
      printJson({ all, dryRun, worktrees: fields }, problems.length > 0 ? problems.join('\n') : undefined);
    });
  worktrees
    .command('shed')
    .description(
      "Free the disk of a linked worktree while its PR waits: delete what prune deletes, and its git-ignored ios/Pods; when a lockfile at its root picks an install, also its root node_modules, and in a workspace the node_modules of each package. Then mark it with .claude/packages-shed. Nothing in .claude, no other node_modules or Pods, and no folder git does not ignore, is deleted. The packages come back on the next ledger go, cloned from the main checkout or installed; an ios/Pods it cannot clone comes back on the next Pods install. ledger task pr runs it.",
    )
    .argument('[name]', 'the linked worktree, by its folder name; by default the one you are in')
    .option('--dry-run', 'only list the folders')
    .option('--json', JSON_HELP)
    .action((name: string | undefined, { dryRun = false }: { dryRun?: boolean }) => {
      const run = shedWorktree(context, worktreeNamed(cwd, name), dryRun);
      if (!json) return printPruned(shedReport(run));
      const fields = prunedFields(run);
      const problems = [...(fields.error === undefined ? [] : [fields.error]), ...fields.failures];
      if (problems.length > 0) exitCode = 1;
      printJson({ dryRun, ...fields }, problems.length > 0 ? problems.join('\n') : undefined);
    });
  worktrees
    .command('prune-orphans')
    .description('Delete the Xcode build folders in .claude/worktrees/.build whose worktree git no longer lists. The main checkout keeps its folder, .main.')
    .option('--dry-run', 'only list the folders')
    .action(({ dryRun = false }: { dryRun?: boolean }) => printPruned(pruneOrphans(context, dryRun)));
  worktrees
    .command('auto-clean', { hidden: true })
    .description(
      'Delete, in the background, the build folders of the finished task of a worktree, as auto-prune does, and the orphan Xcode build folders of every repo the store knows with a checkout here, as prune-orphans does; and start clean-scratch in a process of its own. Claude Code runs it at each clear point. Prints one line on what it freed and what clean-scratch freed since the last auto-clean, or nothing.',
    )
    .option('--session <id>', 'the session whose folder to keep; by default CLAUDE_CODE_SESSION_ID')
    .option('--worktree <path>', 'the linked worktree whose task, when finished, has its build folders pruned')
    .option('--json', JSON_HELP)
    .action(({ session, worktree }: { session?: string; worktree?: string }) =>
      show(autoClean(context, knownSession(session), worktree === undefined ? undefined : path.resolve(cwd, worktree)), (result) => result.message ?? ''),
    );
  worktrees
    .command('clean-scratch', { hidden: true })
    .description(
      'Delete each Claude Code session folder in /tmp/claude-<uid> (LEDGER_SCRATCH_ROOT) whose newest file is 7 days old, but those of the session and of a session with a live claim, and keep what that freed for the next auto-clean to name. auto-clean runs it in a process of its own; while one runs, another does nothing. Prints nothing.',
    )
    .option('--session <id>', 'the session whose folder to keep; by default CLAUDE_CODE_SESSION_ID')
    .action(({ session }: { session?: string }) => cleanScratch(context, knownSession(session)));
  worktrees
    .command('daily-clean', { hidden: true })
    .description(
      'Delete the orphan Xcode build folders, as prune-orphans does, of every repo the store knows, of the repo of each T3 Code worktree and of the one that holds a folder, and the old session folders, as clean-scratch does. The session start hook runs it in the background once a day, and a later session start names what it freed. Prints nothing.',
    )
    .option('--session <id>', 'the session whose folder to keep; by default CLAUDE_CODE_SESSION_ID')
    .option('--folder <path>', 'a folder whose repo is cleaned too; by default the one you are in')
    .action(({ session, folder = cwd }: { session?: string; folder?: string }) => dailyClean(context, knownSession(session), path.resolve(cwd, folder)));
  worktrees
    .command('auto-prune', { hidden: true })
    .description(
      `Prune the build folders of a finished task's linked worktree once, in the background, and mark it with .claude/build-folders-pruned; a task whose plan is reopened loses the mark. Prints a line only when it did something; a folder with no ledger of its own is outcome no-ledger.`,
    )
    .argument('[worktree]', 'the linked worktree of the task; by default the one you are in')
    .option('--json', JSON_HELP)
    .action((worktree: string | undefined) => {
      // Claude Code runs this at every turn end, also in a session that has no ledger; that is no failure.
      const folder = worktree === undefined ? currentTask(context.store, cwd)?.worktree : path.resolve(cwd, worktree);
      if (folder === undefined) return show({ outcome: 'no-ledger', folder: cwd, finished: false }, () => '');
      show(autoPrune(context, folder), (result) => result.message ?? '');
    });

  goCommand(program.command('go'));
  listCommand(program.command('list'));
  showCommand(program.command('show'));
  program
    .command('link')
    .description(
      'Print a task as a Markdown link, [<slug>](<url>), to the task page of ledger serve, which the URL opens on the task graph of its repo with the task picked. It finds the task as ledger show does, active, backlog or archived, and fails as it does. The URL starts with "linkBase" in ~/.claude/ledger-settings.json, which ledger serve install sets. Without it, the URL starts with the hub address of the one host record that has one, which ledger serve install --tailscale writes on the record of the Mac the other machines reach. With neither, it exits 3; with two host records that have a hub address, it fails and names both. With an address to link to, ledger list, ledger show and the SessionStart report write each task name as such a link too.',
    )
    .argument('<task>', 'the task: <slug> in this repo, <slug>@<path> in the repo at <path>, or <slug>@<repo> for a repo key, alias or label')
    .option('--url', 'print only the URL')
    .option('--json', 'print one JSON object: {"ok":true,"slug":...,"repo":...,"url":...,"markdown":...}')
    .action((name: string, { url: urlOnly = false }: { url?: boolean }) => {
      const base =
        resolveLinkBase(home, context.store.hosts) ??
        fail(
          `No "linkBase" in ${shownSettingsFile(home)} and no host record with a hub address, so a task has no address to link to. Run ledger serve install, which sets "linkBase", or ledger serve install --tailscale on the Mac the other machines reach, or set "linkBase" to the address ledger serve is reached at, such as "http://localhost:${DEFAULT_PORT}".`,
          3,
        );
      const { slug, repo } = linkTarget(context.store, linkedLedger(context, name));
      const link = { slug, repo, url: taskLink(base, repo, slug), markdown: markdownTaskLink(base, repo, slug) };
      show(link, ({ url, markdown }) => (urlOnly ? url : markdown));
    });
  const dispatch = program.command('dispatch').description('Choose a machine for a backlog task or for quick work.');
  dispatch
    .command('pick')
    .description(
      "Pick a machine using its disk space and live T3 activity. A machine whose T3 has no project for the task's repo can be the pick, with a setup that makes the project there first; docs/usage.md says when.",
    )
    .argument('[slug]', 'the task, or <slug>@<key> to name its repo by its key as ledger go does, with no pull or clone: with no checkout here, it picks no machine when the key has a live task of that slug not active on another machine, else tries a folder of that name; for a parent, the child task that ledger go would start')
    .option('--quick', 'pick for quick work: a small change with no task, in the repo of the checkout')
    .option('--repo <path>', 'a folder in the checkout of the task, or of the quick work')
    .option('--move', 'pick for ledger task move: for an active task on this machine, given as ledger task move takes it, or one a move already handed to another machine, which "movedTo" names')
    .option('--json', JSON_HELP)
    .action((name: string | undefined, { repo, quick = false, move = false }: { repo?: string; quick?: boolean; move?: boolean }) => {
      if (name !== undefined && quick) fail('ledger dispatch pick takes a slug or --quick, not both.', 2);
      if (name === undefined && !quick) fail('ledger dispatch pick needs a slug, or --quick for quick work with no task.', 2);
      if (quick && move) fail('ledger dispatch pick --move picks for a task, not for quick work.', 2);
      const noPick = (reason: string) => (json ? console.log(JSON.stringify({ ok: true, pick: null, reason })) : print(reason));
      const reading = (store ??= openToRead(paths, readStorage(home)));
      const showPick = <T extends (PickMachineResult & { account?: AccountChoice }) | NoMachine>(result: T) =>
        show(result, (shown) =>
          [
            ...(shown.pick === null
              ? [shown.reason]
              : [
                  `Pick: ${shown.pick.host}${shown.pick.here ? '' : ` (in the T3 project at ${shown.pick.setup.workspaceRoot}${shown.pick.setup.clone ? ', cloned there first' : ''})`}`,
                  ...(shown.account === undefined ? [] : [`Account: ${choiceText(shown.account)}`]),
                  ...(shown.askReason === undefined ? [] : [shown.askReason]),
                ]),
            ...shown.excluded.map(({ host, reason }) => `${host}: ${reason}`),
            ...shown.overridable.map(({ pick: { host }, reason }) => `${host}: ${reason} (advice: naming ${host} overrides it)`),
          ].join('\n'),
        );
      // LLP 0004 "Machine": every input comes from the store, T3 and this machine's host record, never from the cwd.
      const pickFor = (key: string, aliases: readonly string[], noRemote: boolean, of?: { task: Task; tasks: Task[] }) => {
        const now = runClock().now();
        const settings = readDispatchSettings(home, reading?.fleet);
        const thisHost = reading?.host ?? readHost(home);
        const records = reading?.hosts.list() ?? [];
        const keys = [key, ...aliases];
        const thisRecord = records.find((record) => record.host === thisHost);
        const { requires, badRequires, labels = [] } = of?.task.ledger.location ?? {};
        const child = of === undefined || reading === undefined ? undefined : childOf(reading, of.task, storedRepoOf(of.tasks));
        const result = machineFor({
          thisHost,
          repoKey: key,
          aliases,
          noRemote,
          records,
          settings,
          live: readLiveData(home, now),
          readings: readT3Readings(home),
          ...(reading === undefined ? {} : { activeClaims: liveClaimsByHost(reading, claimClock(home)) }),
          ...(child === undefined ? {} : { childOf: child }),
          now,
          heavy: isHeavyTask({ repoKeys: keys, labels }, settings, thisRecord === undefined ? undefined : checkoutNamedBy(thisRecord, keys)),
          requires,
          badRequires,
        });
        const account = result.pick === null ? undefined : pickAccountForHost(settings, result.pick, accountSourceHere(home, now));
        return account === undefined ? result : { ...result, account };
      };
      if (name === undefined) {
        const folder = repo === undefined ? cwd : path.resolve(cwd, repo);
        const main = mainCheckout(folder);
        if (main === undefined) return noPick(`${folder} is not in a git repository, so it has no repo to pick a machine for.`);
        const repoAliases = reading?.aliases.read() ?? new Map<string, string>();
        const found = repoKey(main);
        const key = repoAliases.get(found) ?? found;
        // repoKey gives the path of the checkout only when no remote names the repo.
        return showPick({ ...pickFor(key, keyAndAliases(repoAliases, key), found === main), quick: { main, key } });
      }
      const { slug, atRepo } = slugAndRepo(name, repo);
      const unknown = `No task ledger has the slug ${slug}.`;
      if (!store) return noPick(unknown);
      if (move) {
        const target = moveTarget({ paths, cwd: repo === undefined ? cwd : path.resolve(cwd, repo), store }, name);
        if ('reason' in target) return noPick(target.reason);
        const { task, ref, tasks, movedTo } = target;
        const key = keyOf(task);
        return showPick({ ...pickFor(key, task.repoKeys, storedRepo(store, tasks, key).noRemote, { task, tasks }), task: { slug: ref.slug, main: ref.main, key }, ...(movedTo === undefined ? {} : { movedTo }) });
      }
      let named: GoRepo | undefined;
      try {
        named = atRepo === undefined ? undefined : goRepo({ paths, cwd, store }, slug, atRepo, { asKey: true, readOnly: true });
      } catch (error) {
        if (error instanceof NoCheckoutHere) return noPick(error.message);
        throw error;
      }
      const ref = named === undefined ? taskRef(repo === undefined ? cwd : path.resolve(cwd, repo), slug, store) : { slug, main: named.main };
      const tasks = findTasks(store);
      const { picked, live } = goTarget({ paths, cwd, store }, tasks, ref, named?.key);
      if (live === undefined && findNamedOfOneRepo(tasks, picked).length === 0) return noPick(unknown);
      // A retired task has no live ledger, so its archive copy answers with its status.
      const task = live ?? theTask(tasks, picked);
      if (task.status !== 'backlog') return noPick(`${task.slug} is ${task.status}, not in the backlog`);
      const { start, parent } = task.ledger.location;
      // A launch of a child notes it in this parent, as `ledger notes note --task` names it, so tree run does not start it again.
      const of = { task: { slug: picked.slug, main: picked.main, key: keyOf(task) }, ...(parent === undefined ? {} : { parent: `${parent.slug}@${parent.main ?? picked.main}` }) };
      // As `ledger tree run` reads them: a start under way, or a launch its parent noted, has its own thread on the way. The
      // task comes with the no-pick, so that the operator's --on of it can look for the thread of that launch.
      const underWay = (reason: string) => show({ pick: null, reason, underWay: true, ...of }, () => reason);
      const now = runClock().now();
      if (start !== undefined && holdsTask(start, startResult(context, start), now)) return underWay(`${task.slug} has a start under way on ${start.host}, so no machine is picked for another start.`);
      if (isLaunchNoted(tasks, task, picked.main, now)) {
        return underWay(`${task.slug} was launched in a thread of its own less than an hour ago, as its parent notes, and that thread has not claimed it yet, so no machine is picked for another start.`);
      }
      showPick({ ...pickFor(keyOf(task), task.repoKeys, storedRepo(store, tasks, keyOf(task)).noRemote, { task, tasks }), ...of });
    });
  dispatch
    .command('account')
    .description(
      'Pick the Claude account a new thread on a machine runs on, from its pool in dispatch.accounts (LLP 0007). On this machine the usage file ranks the pool entries that are Claude instances of its T3. Another machine picks its own as its ledger serve starts the thread; a launch there that no ledger picks for runs on the first of its pool. The ledger-t3 add-on runs it before each launch.',
    )
    .argument('[host]', 'the machine of the launch; this machine when not given')
    .option('--json', 'print one JSON object: {"ok":true,"host":...,"account":...}; "account" is as ledger dispatch pick gives it, and is absent with no pool of two or more for a Claude dispatch.model, when a launch runs on dispatch.provider')
    .action((named: string | undefined) => {
      const reading = (store ??= openToRead(paths, readStorage(home)));
      const thisHost = reading?.host ?? readHost(home);
      const host = named ?? thisHost ?? fail('This machine has no host label, so name the machine: ledger dispatch account <host>.', 2);
      const settings = readDispatchSettings(home, reading?.fleet);
      const account = pickAccountForHost(settings, { host, here: host === thisHost }, accountSourceHere(home, runClock().now()));
      show({ host, ...(account === undefined ? {} : { account }) }, () => {
        if (account === undefined) return `No pool of Claude accounts for ${host}: a launch there runs on ${settings.provider}.`;
        const fallback = 'deferred' in account ? `; a launch there that no ledger picks for runs on ${accountText(account.fallback)}` : '';
        return `Account: ${choiceText(account)}${fallback}`;
      });
    });
  dispatch
    .command('live', { hidden: true })
    .description('Write ~/.claude/ledger-live.json from what T3 knows of the linked machines. The go hook runs it before each /ledger:go.')
    .argument('<snapshot>', 'JSON {"here":<environment id>,"environments":{<id>:{"reachable":...,"busy":...,"projects":[{"id":...,"repoKey":...}]}}}; a project may also have "title", "faviconPath" and "projectIcon": {"kind":"lucide"|"emoji"|"monogram"} with "name", "emoji", "text" or "color", which a setup copies')
    .option('--json', JSON_HELP)
    .action((snapshot: string) => {
      const file = writeLiveData(home, snapshot, runClock().now());
      show({ file }, () => `Wrote ${file}`);
    });
  const hosts = program
    .command('hosts')
    .description(
      "List what each machine last recorded of itself, one line a machine: its chip, performance cores and memory, its T3 environment, free disk space, live claims, repos, and how long ago it wrote. A machine writes its record when a Claude Code session starts there, and only when one of those changed, free space by 5 GB or more, or a day passed. With git storage the list holds every machine whose record the last pull brought; other storage holds only this machine's. ledger hosts remove <name> removes the record of a machine that is gone. Marks each machine that new tasks skip (ledger hosts disable) as disabled, unless the dispatch settings break a rule.",
    )
    .option('--json', 'print one JSON object: {"ok":true,"hosts":[...]}, each record with "ageSeconds", the whole seconds since it was written, and "disabled":true for a machine that new tasks skip')
    .action(() => {
      const opened = given === undefined ? openToRead(paths, readStorage(paths.home)) : undefined;
      const reading = given ?? opened;
      const readDispatchHosts = (): Record<string, DispatchHost> => {
        try {
          return readDispatchSettings(home, reading?.fleet).hosts;
        } catch (error) {
          // The list is how the operator looks at the machines, so settings that break a rule only hide the disabled marks.
          if (error instanceof Failure) return {};
          throw error;
        }
      };
      try {
        const dispatchHosts = readDispatchHosts();
        show({ hosts: listedHosts(reading?.hosts.list() ?? [], runClock().now(), dispatchHosts) }, ({ hosts }) => hostsText(hosts, reading?.host));
      } finally {
        opened?.close?.();
      }
    });
  hosts
    .command('remove')
    .description("Remove the record of another machine, such as one that is retired or renamed. A host label of this machine is refused: its next session start would write the record again.")
    .argument('<name>', 'the host label, as ledger hosts lists it')
    .option('--json', 'print one JSON object: {"ok":true,"removed":"<name>"} or {"ok":false,"error":"..."}')
    .action((name: string) => {
      if (ownHosts(home).has(name)) fail(`${name} is a host label of this machine, and its next session start would write the record again. Remove only the record of another machine.`);
      const { hosts: records } = context.store;
      if (records.read(name) === undefined) fail(`There is no record of the host ${name}. ledger hosts lists each host with a record.`);
      records.remove(name);
      show({ removed: name }, () => `Removed the record of the host ${name}.`);
    });
  hosts
    .command('short-name')
    .description(
      'Show, set or clear the short name of this machine, such as MiniM4, which a view of the machines shows in place of its host label. Sets "shortName" in ~/.claude/ledger-settings.json and in the record of this machine, which other machines get with their next sync. Run it on the machine it names.',
    )
    .argument('[name]', '1 to 16 letters, digits, dots, hyphens and underscores, starting with a letter or digit; without it, prints the short name')
    .option('--clear', 'remove the short name, so views show the host label')
    .option('--json', 'print one JSON object: {"ok":true,"shortName":"<name>"}, without "shortName" for none; a set or --clear adds "changed":true|false')
    .action((name: string | undefined, { clear = false }: { clear?: boolean }) => {
      if (name !== undefined && clear) fail('Give a name or --clear, not both.');
      if (name === undefined && !clear) {
        const shortName = readShortName(home);
        return show(shortName === undefined ? {} : { shortName }, () =>
          shortName === undefined ? 'This machine has no short name. Set one with ledger hosts short-name <name>.' : `The short name of this machine is ${shortName}.`,
        );
      }
      const shortName = name === undefined ? undefined : checkedShortName(name);
      const changed = setShortName(home, shortName);
      setThisHostShortName(context.store, home, shortName);
      if (shortName === undefined) {
        return show({ changed }, () => (changed ? 'Cleared the short name of this machine.' : 'This machine had no short name, so nothing changed.'));
      }
      show({ shortName, changed }, () => (changed ? `Set the short name of this machine to ${shortName}.` : `The short name of this machine is already ${shortName}, so nothing changed.`));
    });
  hosts
    .command('checkout')
    .description(
      "Show or set this machine's checkout of a repo, the one folder that ledger go, a start and an arrival use for it here. A session that starts in another checkout of the repo leaves it as it is. Sets it in the record of this machine, which other machines get with their next sync. Run it on the machine it names.",
    )
    .argument('<repo>', 'the repo, by its key, an old key, the last part of its key or its label, as --repo names it')
    .argument('[path]', 'the main checkout of the repo on this machine; without it, prints the checkout')
    .option('--json', 'print one JSON object: {"ok":true,"repo":"<key>","checkout":"<path>"}, without "checkout" for none; a set adds "changed":true|false')
    .action((repo: string, folder: string | undefined) => {
      const { store } = context;
      const key = oneRepoNamed(store, repo, repo) ?? fail(`${repo} names no repo: no key, alias, label or last segment of a key is ${repo}, ignoring case. ${knownReposText(store)}`);
      if (folder === undefined) {
        const checkout = recordedCheckout(store, keyAndAliases(store.aliases.read(), key));
        return show({ repo: key, ...(checkout === undefined ? {} : { checkout }) }, () =>
          checkout === undefined ? `This machine has no known checkout of ${key}. Set one with ledger hosts checkout ${key} <path>.` : `This machine's checkout of ${key} is ${checkout}.`,
        );
      }
      const main = path.resolve(cwd, underHome(folder, home));
      if (!isCheckoutOf(main, [key])) fail(`${main} is no main checkout of ${key}, so it cannot be this machine's checkout of it.`);
      const host = store.host ?? fail('This machine has no host label, so it has no record to name a checkout in. Set "host" in ~/.claude/ledger-settings.json to lowercase letters, digits and hyphens, such as "work-laptop".');
      const before = store.hosts.read(host)?.repos;
      const changed = before === undefined || !Object.hasOwn(before, key) || before[key] !== main;
      addRepoToThisHost(store, home, findTasks(store), [key, main]);
      show({ repo: key, checkout: main, changed }, () => (changed ? `This machine's checkout of ${key} is ${main} now.` : `This machine's checkout of ${key} is already ${main}, so nothing changed.`));
    });
  const needsRootForFleet = (now: Date): void => {
    if (!rootState(home, now).on) needsOperator('Changing fleet settings needs root mode. Ask the operator to run `ledger root on` in a terminal, then run this again.');
  };
  const changeFleetSettings = (change: (dispatch: Record<string, unknown>) => Record<string, unknown>): Record<string, unknown> => {
    const now = runClock().now();
    needsRootForFleet(now);
    return changeFleet(home, context.store.fleet, now, change);
  };
  /** The dispatch.hosts entry of `name` in effect, once root mode is on and `name` is a host with a record or an entry there. */
  const switchedHost = (name: string): DispatchHost | undefined => {
    needsRootForFleet(runClock().now());
    const { hosts: dispatchHosts } = readDispatchSettings(home, context.store.fleet);
    const entry = Object.hasOwn(dispatchHosts, name) ? dispatchHosts[name] : undefined;
    if (entry === undefined && context.store.hosts.read(name) === undefined) fail(`There is no host ${name}: it has no record and no entry in dispatch.hosts. ledger hosts lists each host with a record.`);
    return entry;
  };
  const switchHelp = 'Tasks already running there are unaffected. Writes dispatch.hosts in the fleet settings, so every machine sees it, and needs root mode, which only the operator switches on with `ledger root on`.';
  hosts
    .command('disable')
    .description(
      `Keep new tasks off a machine: ledger dispatch pick leaves it out, and starts a task there only when the operator names it. This machine may be disabled too; it is then picked only when no other machine can take the task, with a question. ${switchHelp}`,
    )
    .argument('<name>', 'the host label, as ledger hosts lists it, or a host in dispatch.hosts')
    .option('--json', 'print one JSON object: {"ok":true,"disabled":"<name>","changed":true|false}, changed false when it was disabled already, or {"ok":false,"error":"..."}')
    .action((name: string) => {
      if (switchedHost(name)?.disabled === true) return show({ disabled: name, changed: false }, () => `${name} is already disabled, so nothing changed.`);
      changeFleetSettings((current) => withSetting(current, `hosts.${name}.disabled`, true));
      show({ disabled: name, changed: true }, () => `Disabled ${name}: dispatch starts no new task there until ledger hosts enable ${name}. Tasks running there go on.`);
    });
  hosts
    .command('enable')
    .description(`Let new tasks start on a machine again after ledger hosts disable. Removes the disabled setting of the machine, and its whole dispatch.hosts entry when nothing else is in it. ${switchHelp}`)
    .argument('<name>', 'the host label, as ledger hosts lists it, or a host in dispatch.hosts')
    .option('--json', 'print one JSON object: {"ok":true,"enabled":"<name>","changed":true|false}, changed false when it had no disabled setting, or {"ok":false,"error":"..."}')
    .action((name: string) => {
      const disabled = switchedHost(name)?.disabled;
      if (disabled === undefined) return show({ enabled: name, changed: false }, () => `${name} was not disabled, so nothing changed.`);
      changeFleetSettings((current) => withoutDisabled(current, name));
      show({ enabled: name, changed: true }, () => (disabled ? `Enabled ${name}: dispatch may pick it for new tasks again.` : `${name} was not disabled; removed its "disabled": false.`));
    });
  const fleetGroup = program
    .command('fleet')
    .description(
      'Show or change the dispatch settings every machine shares: whether a task starts on another machine without asking, the model and provider of the thread it starts, each machine under hosts with its runtimeMode, capacity, away hours and whether it is disabled, and which repos are heavy. They are kept in the ledger store, so git storage syncs them to every machine; "dispatch" in ~/.claude/ledger-settings.json counts only while the store holds none. Change them only when the operator asks.',
    );
  fleetGroup
    .command('show')
    .description('Print the dispatch settings in effect, with defaults filled in, and where they come from: the ledger store, the local settings file, or the defaults.')
    .option('--json', 'print one JSON object: {"ok":true,"source":"store"|"local file"|"defaults","location":...,"writtenAt":...,"dispatch":{...}}; "location" is absent for the defaults, and "writtenAt" is there for the store alone')
    .action(() => {
      store ??= openToRead(paths, readStorage(home));
      show(shownFleet(dispatchOrigin(home, store?.fleet)), (shown) => fleetText(shown, shownSettingsFile(home)));
    });
  const fleetChange = 'Needs root mode, which only the operator switches on with `ledger root on`. Change a setting only when the operator asks.';
  fleetGroup
    .command('set')
    .description(
      `Set one dispatch setting in the ledger store, starting from the settings there, else from "dispatch" in the local settings file. The whole result must pass the dispatch rules, or nothing is written. ${fleetChange}`,
    )
    .argument('<key>', `the setting, a dotted path under dispatch, with or without "dispatch." first: ${SETTABLE}`)
    .argument('<value>', `the value as JSON, such as true, 4, '"claude-opus-5-5"' or '[{"days":["mon"],"from":"07:00","to":"17:00"}]'`)
    .option('--json', 'print one JSON object: {"ok":true,"set":"<key>","dispatch":{...}}, the dispatch settings as the store now holds them')
    .action((given: string, value: string) => {
      const key = settingKey(given);
      const dispatch = changeFleetSettings((current) => withSetting(current, key, settingValue(value)));
      show({ set: key, dispatch }, () => `Set dispatch.${key} in the fleet settings of the ledger store.`);
    });
  fleetGroup
    .command('unset')
    .description(`Remove one dispatch setting from the ledger store, starting where set starts. The whole result must pass the dispatch rules, or nothing is written. ${fleetChange}`)
    .argument('<key>', `the setting, a dotted path under dispatch, with or without "dispatch." first: ${SETTABLE}`)
    .option('--json', 'print one JSON object: {"ok":true,"unset":"<key>","dispatch":{...}}, the dispatch settings as the store now holds them')
    .action((given: string) => {
      const key = settingKey(given);
      const dispatch = changeFleetSettings((current) => withoutSetting(current, key));
      show({ unset: key, dispatch }, () => `Removed dispatch.${key} from the fleet settings of the ledger store.`);
    });
  program
    .command('drift')
    .description(
      "Print where this Mac differs from the Claude policy of this checkout, one issue a line, and nothing when it does not: allow rules and hooks missing from ~/.claude/settings.json, policy keys not applied, a machine kind not set, agent hooks not linked on an agent Mac or still run on another, a permission mode set here, local allow rules the policy could hold, and how far this checkout is behind the origin ref it last fetched. It never fetches and always exits 0; when it cannot check, it prints one line that starts with drift check failed:.",
    )
    .action(() => {
      for (const line of driftLines(paths.home, LEDGER_REPO)) runConsole().log(line);
    });
  program
    .command('report')
    .description(
      "Measure how work was routed over a window of time, by default the last 7 days: subagent runs and cached re-read tokens per agent and model, cached re-read tokens per accepted step, review rejection rates, the cost and time per task and per lane, and the usage pace. Each number names its source: this machine's ledger review events when the window holds any, else the subagent transcripts under ~/.claude/projects. Cost is in USD from the token usage of each Claude message in the window, at fixed prices per model; a model with no price has its tokens counted and no cost. A task's sessions are those its meter names and the main sessions run in its worktree that no meter names, each with its subagents. Agent time is a main session's time in the window less its operator wait: from each AskUserQuestion call to its answer, and from the end of a turn to the next message the operator typed. Questions and clear points come from the task's meter, else questions are its AskUserQuestion calls and clear points unknown. A lane is an agent and model: the runs of the orchestrator are its main sessions. Codex runs leave no Claude transcript and are not counted.",
    )
    .option('--since <date>', 'the first day of the window, YYYY-MM-DD, local time; by default 7 days before its end. A subagent run is in the window when its .meta.json file was modified in it, a review event when its time is')
    .option('--until <date>', 'the last day of the window, YYYY-MM-DD, local time, included; by default the window ends now')
    .option(
      '--json',
      'print one JSON object: {"ok":true,"window":{...},"agents":[...],"cachedReadsPerAcceptedStep":{...},"rejections":{...},"tasks":[...],"lanes":[...],"unpricedModels":[...],"pace":{...}}. An accepted step is an approval after implementer work. "rejections" holds overall, single, split, retry and singleOver100Turns, each with its "source"; retry is null from transcripts, and singleOver100Turns always comes from transcripts. Each of "tasks" has slug, repo, costUsd, unpricedTokens, agentMs, operatorWaitMs, questions, clearPoints, null when unknown, and source: {"sessions","questions"}, each "meter", "meter+worktree" when sessions the meter does not name in the worktree of the task count too, or "transcripts". Each of "lanes" has agent, model, runs, costUsd, unpricedTokens and timeMs. "pace" is what hooks/usage-pace.sh --json prints, or null when it cannot run',
    )
    .action(({ since, until }: { since?: string; until?: string }) => {
      const window = reportWindow(runClock().now(), since, until);
      const pace = readPace(runEnv().LEDGER_USAGE_PACE_SCRIPT ?? path.join(LEDGER_REPO, 'hooks/usage-pace.sh'), runEnv());
      const opened = store === undefined ? openToRead(paths, readStorage(paths.home)) : undefined;
      const reading = store ?? opened;
      try {
        const ownHosts = reading?.ownHosts ?? new Set(reading?.host === undefined ? [] : [reading.host]);
        show(routingReport({ projects: path.join(paths.home, '.claude/projects'), store: reading, ownHosts, window, pace }), reportText);
      } finally {
        opened?.close?.();
      }
    });
  const modelsGroup = program
    .command('models')
    .description(
      'List the models of tools/models.json, check the agents, rules and notes of the ledger repo against it, and change both together (LLP 0006). Works on the ledger repo that holds the working folder, or the one --root names; one without tools/models.json exits 2. The deployed copies change only at the next deploy.',
    );
  const modelsCommand = (parent: Command, name: string, description: string, jsonHelp: string): Command =>
    parent
      .command(name)
      .description(description)
      .option('--root <dir>', 'the ledger repo to work on; by default the git checkout that holds the working folder')
      .option('--json', jsonHelp);
  const printDrift = (drift: Drift[]): void => {
    if (drift.length > 0) exitCode = 1;
    if (json) printJson({ drift }, drift.length > 0 ? driftText(drift) : undefined);
    else print(drift.length > 0 ? driftText(drift) : 'ok');
  };
  modelsCommand(
    modelsGroup,
    'list',
    'Print each current model, in registry order: its name, id, provider, price in USD per million tokens, and the agents whose model or engines name it.',
    'print one JSON object: {"ok":true,"models":[{"name","id","provider","status","price","agents"}]}; "price" is {"input","output","cacheRead"} or null, and a retired model has "replacedBy", a name or null',
  )
    .option('--retired', 'add the retired models, and what replaced each')
    .action(({ root, retired = false }: { root?: string; retired?: boolean }) => show({ models: listModels(readRegistry(modelsRoot(cwd, root)), retired) }, ({ models }) => modelsText(models)));
  modelsCommand(
    modelsGroup,
    'check',
    "Check the markdown against tools/models.json: each agent's file, frontmatter model and effort; each Codex wrapper's -m engines and description prefix; the rank table between the models:rank marker lines in notes/model-routing.md; the needs tags; and no retired model name or id in agents/, rules/ or notes/, but for notes/model-routing-rationale.md. Prints ok, or each drift as file:line: reason, and exits 1.",
    'print one JSON object: {"ok":true,"drift":[]}, or {"ok":false,"error":"...","drift":[{"file","line","reason"}]} with exit 1; "line" is absent where what is missing has no line',
  ).action(async ({ root }: { root?: string }) => printDrift(await checkModels(modelsRoot(cwd, root))));
  const updateGroup = modelsGroup
    .command('update')
    .description(
      'Change tools/models.json and rewrite the agents, rules and notes to match it: frontmatter, -m flags, the rank table, and the names a change moves. The new registry must load, or nothing is written. Then it runs ledger models check and exits with its code. Bad input exits 2.',
    );
  const updateCommand = (name: string, description: string): Command =>
    modelsCommand(
      updateGroup,
      name,
      description,
      'print one JSON object: {"ok":true,"changed":[files],"drift":[]}, or with --dry-run {"ok":true,"dryRun":true,"changed":[files],"diff":"..."}; drift after the change gives {"ok":false,...} and exit 1',
    ).option('--dry-run', 'print a unified diff of every file it would change, the registry too, and write nothing');
  const runUpdate = async (root: string | undefined, dryRun: boolean | undefined, change: ModelsChange): Promise<void> => {
    const result = await updateModels(modelsRoot(cwd, root), change, { dryRun: dryRun === true, today: runClock().today() });
    const drift = result.dryRun ? [] : result.drift;
    if (drift.length > 0) exitCode = 1;
    if (json) printJson(result, drift.length > 0 ? driftText(drift) : undefined);
    else print(updateText(result));
  };
  type UpdateOptions = { root?: string; dryRun?: boolean };
  updateCommand('add', 'Add a current model, after --after or last of the current models, and render its rank row when it has --rank.')
    .argument('<name>', 'the short name, which needs tags and deploy --models use, such as opus-5.5')
    .requiredOption('--id <id>', 'the id the provider takes, such as claude-opus-5-5')
    .requiredOption('--provider <provider>', 'anthropic, openai or google')
    .option('--price <input,output,cacheRead>', 'USD per million tokens, such as 4,20,0.2; none for a model on a plan')
    .option('--requires <tools>', 'the tools it needs, such as codex or antigravity,t3')
    .option('--rank <cost,intelligence,taste>', 'its rank table row, such as 5,9,9; a taste of - shows —')
    .option('--note <text>', 'the note of its rank row')
    .option('--rank-needs <names>', 'needs tags of its rank row beyond its own name, such as t3')
    .option('--after <name>', 'the model it follows in the registry, and so in the rank table')
    .action((name: string, { root, dryRun, ...rest }: UpdateOptions & { id: string; provider: string; price?: string; requires?: string; rank?: string; note?: string; rankNeeds?: string; after?: string }) =>
      runUpdate(root, dryRun, { kind: 'add', name, ...rest }),
    );
  updateCommand('price', "Set a current model's price, and the date of the prices.")
    .argument('<name>', 'the current model')
    .requiredOption('--price <input,output,cacheRead>', 'USD per million tokens, such as 4,20,0.2')
    .option('--as-of <date>', 'the date of the prices, YYYY-MM-DD; by default today')
    .action((name: string, { root, dryRun, price, asOf }: UpdateOptions & { price: string; asOf?: string }) => runUpdate(root, dryRun, { kind: 'price', name, price, asOf }));
  updateCommand(
    'retire',
    "Retire a current model. Its agents, engines and defaults move to the replacement, and its name and id, as whole words, become the replacement's in agents/, rules/ and notes/, but for notes/model-routing-rationale.md. Its rank row goes.",
  )
    .argument('<name>', 'the current model to retire')
    .requiredOption('--replaced-by <name>', 'the current model that takes its place')
    .action((name: string, { root, dryRun, replacedBy }: UpdateOptions & { replacedBy: string }) => runUpdate(root, dryRun, { kind: 'retire', name, replacedBy }));
  updateCommand('lane', "Change an agent's lane, and rewrite its frontmatter and, in its file only, the model or engine names the change moves.")
    .argument('<agent>', 'the agent, as agents/<agent>.md names it')
    .option('--model <name>', 'the current model its frontmatter names')
    .option('--effort <effort>', 'its frontmatter effort, such as high; none removes the effort line')
    .option('--engine <name>', 'a Codex wrapper only: the engine that takes the place of its first, in its -m flags and description prefix too')
    .action((agent: string, { root, dryRun, model, effort, engine }: UpdateOptions & { model?: string; effort?: string; engine?: string }) =>
      runUpdate(root, dryRun, { kind: 'lane', agent, model, effort, engine }),
    );
  const serveCommand = program
    .command('serve')
    .description(
      'Serve every task as JSON over HTTP on 127.0.0.1 until Ctrl-C. Each read runs ledger list or show with --no-pr-check, or ledger tree show, which never asks GitHub; no read pushes the store. GET routes: / and /index.html, the task page, built with Vite on the first request, /health, /tasks, /tasks/<repo>/<slug> with the repo key URL-encoded, /trees/<slug>, and /events, a stream of Server-Sent Events. POST /tasks/<repo>/<slug>/labels takes a JSON body such as {"add":["sdk-59"],"remove":["ios"]}, with Content-Type: application/json and an X-Ledger-Request header, and runs ledger notes label add and remove; an Origin other than http://127.0.0.1:<port> or http://localhost:<port> gets 403. A request whose Host is not 127.0.0.1:<port> or localhost:<port>, or that has a Tailscale-User-* or X-Forwarded-* header, as a proxy adds, gets 403. With "serve.hub" in ~/.claude/ledger-settings.json, as ledger serve install --tailscale sets it, the server also listens on the hub port for Tailscale Serve, on 127.0.0.1 too: "serve.hubPort", else <port>+1. There it serves only a request for the name of "serve.hub", with :<https port> where "serve.hub.httpsPort" is set, whose Tailscale-User-Login header is one of its logins, and a label edit only from the page of https://<name>, or https://<name>:<https port> where that is set. /events opens with a hello event that carries the task list and boards, the task board of each repo, then sends a snapshot event each time either changes, so a page needs no read of /tasks first. The server watches the store, runs ledger store pull every minute, and asks gh about each PR of a task that is neither done nor retired, a task on another machine too: first once the first task list loads, then every 3 minutes. From that answer each task row of /tasks, hello and snapshot gets the reviewState that ledger list --json gives, and a change of it is a snapshot. On its own it writes only for the merged PR of a waiting task on this machine: ledger notes stage pr pass while the stage is pr, then ledger task done. It prints each of those writes. With git storage, it writes the ledger commit it runs from in the record of this machine as it starts, and takes start requests from other machines while the mailbox writers are on, as ledger mailbox pickup says: at its start and after each pull it checks them, puts a mailbox field in the record of this machine once they are on and removes it once they are off or it stops, and while they are on it runs ledger mailbox pickup, which opens the thread of each request here at most once and pushes its result, and prints what that did. Every write, a label edit too, goes out as a write event. One server runs at a time: ~/.claude/ledger-server.lock holds its process id, and a second ledger serve exits 1. On macOS, ledger serve install has launchd keep it running, ledger serve uninstall stops that, and ledger serve status says how it stands.',
    )
    .option('--port <n>', 'the port to listen on', String(DEFAULT_PORT))
    .action(async ({ port }: { port: string }) => {
      if (!/^\d+$/.test(port) || Number(port) > 65_535) fail(`--port takes a whole number from 0 to 65535, not ${port}.`, 2);
      await serve({ port: Number(port), home, cwd, env: runEnv(), print, mailbox: serveMailbox(context) });
    });
  const serveAgentHost = (): ServeAgentHost => ({
    home,
    uid: process.getuid?.() ?? 0,
    platform: process.platform,
    launchctl,
    tailscale,
    checkServeHub: (address) => checkThisHostServeHub(context.store, address),
    noteServeHub: (address) => setThisHostServeHub(context.store, home, address),
    hosts: { list: () => context.store.hosts.list() },
    hubPortHolder: (port) => hubPortHolder(home, port),
    pause,
    now: Date.now,
    path: runEnv().PATH ?? '',
    ledgerRepo: LEDGER_REPO,
  });
  serveCommand
    .command('install')
    .description(
      `macOS only. Write the launch agent ~/Library/LaunchAgents/ledger.serve.plist, which runs bin/ledger serve --port <n> in the main checkout of this repo, so that it outlives any worktree, with the PATH of this shell, logs to ~/Library/Logs/ledger-serve.log and restarts it when it stops, and load it with launchctl. Sets "linkBase" in ~/.claude/ledger-settings.json to http://localhost:<n> when it is not set. With the same agent loaded already, it changes nothing. With --tailscale, this Mac becomes the hub the other devices of the tailnet reach the task page on: Tailscale Serve forwards https://<name of this Mac on the tailnet> to the hub port of the server, "serve.hubPort" in ~/.claude/ledger-settings.json, else <n>+1, which listens on 127.0.0.1 only. Tailscale Serve uses the https port --https-port gives, else the one "serve.hub" stores, else 443; on a port other than 443 the address is https://<name>:<https port>. It fails before it changes anything when tailscale is not on the PATH or not logged in, when this Mac is a tagged device, when Tailscale Funnel is on for that https port, when that https port of Tailscale Serve already forwards anywhere but to the hub port, when an earlier install set up its forward on another https port, until ledger serve uninstall turns that off, when lsof shows another program on the hub port or cannot tell, or when this Mac has no host label for a host record. Then it sets "serve.hub" there to that name, the tailnet login of this Mac's user and the https port, written only when it is not 443, so that the hub port answers that address only for the logins "serve.hub" names, and loads the agent, restarting a loaded server that does not listen on the hub port, which it opens only as it starts. It turns the forward on only once lsof shows that the one process on the hub port is the running server that ~/.claude/ledger-server.lock names; when that takes over 5 seconds, it exits 1 and leaves Tailscale Serve as it was. Then it writes the address on the host record of this Mac, so the other machines link to it, and sets "linkBase" to it when that is not set, or is https://<name> on another https port, as after a switch of port.`,
    )
    .option('--port <n>', 'the port the server listens on', String(DEFAULT_PORT))
    .option('--tailscale', 'also have Tailscale Serve forward https on the tailnet to the server, and make this Mac the hub')
    .option(
      '--https-port <n>',
      'with --tailscale, the https port of Tailscale Serve, for a Mac whose port 443 serves another app; by default the one "serve.hub" stores, else 443. To change it, run ledger serve uninstall first',
    )
    .action(({ port, tailscale: viaTailscale = false, httpsPort }: { port: string; tailscale?: boolean; httpsPort?: string }) => {
      const isPort = (text: string): boolean => /^\d+$/.test(text) && Number(text) >= 1 && Number(text) <= 65_535;
      if (!isPort(port)) fail(`--port takes a whole number from 1 to 65535, not ${port}.`, 2);
      if (httpsPort !== undefined && !viaTailscale) fail('--https-port needs --tailscale, as it is the port Tailscale Serve uses.', 2);
      if (httpsPort !== undefined && !isPort(httpsPort)) fail(`--https-port takes a whole number from 1 to 65535, not ${httpsPort}.`, 2);
      print(installServeAgent(serveAgentHost(), Number(port), { tailscale: viaTailscale, httpsPort: httpsPort === undefined ? undefined : Number(httpsPort) }));
    });
  serveCommand
    .command('uninstall')
    .description(
      'macOS only. Unload the launch agent of ledger serve install and delete its plist. Remove the hub address from the host record of this Mac. Where ledger serve install --tailscale set up Tailscale Serve, turn off its forward first, with tailscale serve --https=<https port> off for the https port install noted beside it in "serve.tailscaleServePort" of ~/.claude/ledger-settings.json, 443 for a note without one, and leave every other Serve handler and port alone. When turning the forward off fails, or that https port forwards to the server alongside other routes, it exits 1 and names what to run by hand; the server keeps running and the launch agent stays, as does the note that install set up the forward, so a rerun tries again. "linkBase" and "serve.hub" stay. With nothing installed, it changes nothing.',
    )
    .action(() => print(uninstallServeAgent(serveAgentHost())));
  serveCommand
    .command('status')
    .description(
      'Say whether the launch agent of ledger serve install is there, whether launchd has it loaded, with the process id of the server while it runs, and where task names link to: "linkBase", else the hub address of the one host record that has one. With "serve.hub" set, also its name, its logins and the hub port. Always exits 0.',
    )
    .action(() => print(serveAgentStatus(serveAgentHost())));
  program
    .command('session', { hidden: true })
    .description('Print the tasks a Claude Code session in a folder works on, as the session-start hook finds them: the worktree of each, one per line.')
    .argument('[folder]', 'the session folder; by default the one you are in')
    .option('--json', JSON_HELP)
    .action((folder: string | undefined) =>
      show(realMains(session(context.store, folder === undefined ? cwd : path.resolve(cwd, folder))), ({ ledgers }) => ledgers.flatMap(({ worktree }) => worktree ?? []).join('\n')),
    );
  program
    .command('statusline', { hidden: true })
    .description(
      'Print the task and stage of a folder for the Claude Code status line, from the store alone, then ROOT <minutes>m while ledger root is on; nothing when neither applies or on any error.',
    )
    .argument('<folder>', 'the folder of the Claude Code session')
    .action((folder: string) => {
      const root = rootSegment(rootState(paths.home, runClock().now()));
      print([statusLine(paths, path.resolve(cwd, folder), given), root].filter((part) => part !== '').join(' · '));
    });
  program
    .command('hook', { hidden: true })
    .description('Answer a Claude Code hook: read its JSON input on stdin and print the hook output. For settings.json, not for a person.')
    .addArgument(new Argument('<event>', 'the hook event').choices(HOOK_EVENTS))
    .action((event: HookEvent) => {
      // Not { ...context }, which would open the store before the hook's time limit starts.
      const hookContext: HookContext = {
        paths,
        cwd,
        ledgerBin,
        get store() {
          return context.store;
        },
      };
      try {
        stdout.write(answerHook(event, stdin(), hookContext));
      } catch (error) {
        // Exit 0 with no output: Claude Code then allows the tool call and injects nothing. Exit 2 would block the tool call.
        const message = oneLine(error instanceof Error ? error.message : String(error));
        console.error(`ledger hook ${event}: ${message}`);
        logHookFailure(paths.home, `ledger hook ${event}`, message);
      }
    });
  program
    .command('deploy')
    .description(
      'Run bin/deploy from this repo; options pass through. With --latest, and optionally --json, fast-forward the main checkout to the default branch of origin first, then deploy it without asking anything.',
    )
    .helpOption(false)
    .allowUnknownOption()
    .allowExcessArguments()
    .action(async () => {
      const args = argv.slice(argv.indexOf('deploy') + 1);
      if (!args.includes('--latest')) {
        exitCode = deploy(args);
        return;
      }
      const extra = args.filter((arg) => arg !== '--latest' && arg !== '--json');
      if (extra.length > 0) fail(`ledger deploy --latest takes only --json, not ${extra.join(' ')}.`, 2);
      const run = await deployLatest({ repo: LEDGER_REPO, json });
      stdout.write(run.stdout);
      stderr.write(run.stderr);
      exitCode = run.code;
    });
  const rootGroup = program
    .command('root')
    .description(
      "Switch the operator's override of the pre-tool-use gates on or off. While it is on, a call a gate would deny goes ahead, and the next session start lists it. Only the operator switches it on, in a terminal.",
    );
  rootGroup
    .command('on')
    .description(`Switch the override on for ${ROOT_MINUTES.default} minutes, or for --minutes. When it is on already, the new time replaces the old one.`)
    .option('--minutes <n>', `how long it stays on: a whole number from 1 to ${ROOT_MINUTES.max}`, String(ROOT_MINUTES.default))
    .action(({ minutes }: { minutes: string }) => print(rootStateText(switchRootOn(paths.home, runClock().now(), rootMinutes(minutes)))));
  rootGroup
    .command('off')
    .description('Switch the override off now. Nothing changes when it is off already.')
    .action(() => {
      switchRootOff(paths.home);
      print(rootStateText({ on: false }));
    });
  rootGroup
    .command('status')
    .description('Say whether the override is on, and for how many more minutes.')
    .action(() => print(rootStateText(rootState(paths.home, runClock().now()))));

  activity?.named(
    commandsNamed(program, argv)
      .map((command) => command.name())
      .join(' '),
  );
  try {
    await program.parseAsync(argv, { from: 'user' });
  } catch (error) {
    if (error instanceof CommanderError) {
      if (json && error.exitCode !== 0) printJson({}, error.message);
      return error.exitCode;
    }
    if (error instanceof Failure) {
      if (json) {
        const fields = error instanceof Held ? { held: error.held } : error.exitCode === NEEDS_OPERATOR ? { needsOperator: true } : {};
        printJson(error.code === undefined ? fields : { code: error.code, ...fields }, error.message);
      }
      else console.error(error.message);
      return error.exitCode;
    }
    if (!json) throw error;
    printJson({}, error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    if (given === undefined) store?.close?.();
  }
  return exitCode;
}

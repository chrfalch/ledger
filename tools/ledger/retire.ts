import { accessSync, constants, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { cleanOrphans, freedLine } from './cleanup.js';
import { markRetired, putChildReport, setLocationBullet, withoutClaim } from './edit.js';
import { fail, Failure, NEEDS_OPERATOR, needsOperator } from './failure.js';
import { folderEntries, holdsAnything, isTaken, treeEntries } from './files.js';
import { isReadableSlug, parseLedger, serializeLedger, type Child } from './format.js';
import {
  allIgnoredPaths,
  branchPrs,
  changedFiles,
  checkoutRoot,
  commitOf,
  commitsAhead,
  currentBranch,
  deleteBranchAt,
  fetchBranch,
  ghDefaultBranch,
  mainCheckout,
  mergedPrHeads,
  originHead,
  pruneWorktrees,
  removeLinkedWorktree,
} from './git.js';
import { ledgerBin, realPath, samePath } from './paths.js';
import { signalledParentThread, type T3Thread } from './parent-thread.js';
import { addOwnNotes, ownNotes, parseRecord, renderRecord, storedText } from './record.js';
import { repoKey, repoLabel } from './repo-key.js';
import { runConsole, runEnv } from './run-io.js';
import { queueSettle, traceT3 } from './settle-queue.js';
import { keyAndAliases, type Archive, type LedgerStore } from './store.js';
import { namedRepos } from './show.js';
import { asWritten, findNamed, findNamedOfOneRepo, findTasks, inRepo, isCheckoutOf, locateChild, mainNamedByParent, mainsHere, namedChildren, retiredCopyOf, sameTask, storedMainHere, storedRepoOf, storedTasks, type MainHere, type RepoOf, type Task } from './tasks.js';
import { plural } from './views.js';
import { below, comesBack, deleteInBackground, linkAboveBuildFolders, PRUNED_MARKER, removedWorktreeXcodeFolder, xcodeFolderOf } from './worktrees.js';
import { readLedger, shellWord, today, updateLedger, type Context } from './write.js';

/** bin/ledger as one shell word, so the commands that messages name can be pasted as they are. */
const ledgerCommand = shellWord(ledgerBin);

type Ref = { slug: string; main: string };

/**
 * What git and gh tell about a worktree. `ahead` is undefined when git could not count, `mergedHeads` when gh could not
 * tell. `openPr` is the number of the branch's open PR, asked for only when the branch is not merged.
 */
export type BranchState = { branch?: string; head?: string; defaultBranch: string; ahead?: number; dirty: number; untrackedPrunedMarker?: boolean; mergedHeads?: string[]; openPr?: number };

/**
 * Why the evidence cannot be archived whole. A link whose text leaves the folder dangles in the archive, where the folder
 * has another name and the worktree is gone; anything but a folder at the evidence path is never archived.
 */
export type EvidenceProblem =
  | { kind: 'evidence-link'; link: string; target: string; evidence: string; isFolder: boolean }
  | { kind: 'evidence-link-text'; link: string; target: string; evidence: string; inside: string }
  | { kind: 'evidence-link-loop'; link: string; evidence: string; holder: string }
  | { kind: 'evidence-not-folder'; evidence: string }
  | { kind: 'evidence-special'; entry: string; evidence: string }
  | { kind: 'evidence-unreadable'; entry: string; error: string };

/** `evidence` is set when the folder holds anything. */
export type WorktreeFacts = { folder: string; state: BranchState; ignored: string[]; evidence?: string; evidenceProblem?: EvidenceProblem; buildFolders: string[] };

/** The worktree `folder` of the repo at `main`, which git removed while it still lists it, with the state of its branch. */
export type RemovedWorktree = { main: string; folder: string; state: BranchState; buildFolders: string[] };

/** Everything planRetire decides on, read from disk, git and gh. `worktree` is undefined for a backlog task. */
export type RetireFacts = {
  task: Task;
  ref: Ref;
  text: string;
  worktree?: WorktreeFacts;
  tasks: Task[];
  /** The repo key the copy is archived under: the repo's key now, also for a backlog ledger still filed under an alias. */
  archiveRepo: string;
  /** The repo key of a main checkout, by which the parent and children are found. */
  repoOf: RepoOf;
  /** The checkout here for the path of a child line, which may be another machine's. */
  mainHere: MainHere;
  /** The parent the ledger names, at this machine's checkout of its repo; undefined for none, or for one whose repo has no known checkout here, which a warning names. */
  parent?: Ref;
  /** The T3 thread of the parent, which a retire wakes, also when the parent is another machine's task; none for a task with no parent signal. */
  parentThread?: T3Thread;
  /** A text of the ledger as it is archived, with this machine's paths in it; `text` is so already. */
  localize: (text: string) => string;
  /** Whether a copy or an evidence folder already uses the archive name. */
  archiveNameTaken: (name: string) => boolean;
  /**
   * A retire that stopped after git removed the worktree folder: the record names a host of this machine, the folder is
   * gone, and the archive holds the ledger. A rerun then finishes without --force; any other missing worktree needs it.
   */
  removedWorktree?: RemovedWorktree;
  /** An archive copy with the ledger's text, under any key of the repo, and whether removing the worktree would lose evidence it does not hold. */
  alreadyArchived?: { repo: string; name: string; location: string; evidenceLocation: string; losesEvidence: boolean };
  /** For a retire of a backlog task: the newest archive copy of its slug, which makes the backlog ledger a leftover copy. */
  retiredCopy?: { name: string; location: string };
  archiveLocation: (name: string) => string;
  archiveEvidenceLocation: (name: string) => string;
  today: string;
  warnings: string[];
  command: RetireCommand;
};

/**
 * What runs: a retire, of a backlog task of the repo `repo` when it names one, or an abandon (D25) with its reason.
 * Messages name it, so what they say to run again repeats it.
 */
export type RetireCommand = { verb: 'retire'; repo?: string } | { verb: 'abandon'; reason: string };

const RETIRE: RetireCommand = { verb: 'retire' };
const SLUG_PLACEHOLDER = '<slug>';

type Verb = RetireCommand['verb'];

const WORDS: Record<Verb, { capital: string; past: string; gerund: string }> = {
  retire: { capital: 'Retire', past: 'retired', gerund: 'Retiring' },
  abandon: { capital: 'Abandon', past: 'abandoned', gerund: 'Abandoning' },
};

/** `command` as a command line: bare, or for `slug`, which may be the placeholder <slug>. It repeats a reason or a repo. */
function commandLine(command: RetireCommand, slug?: string): string {
  const bare = `${ledgerCommand} task ${command.verb}`;
  if (slug === undefined) return bare;
  const word = slug === SLUG_PLACEHOLDER ? slug : shellWord(slug);
  if (command.verb === 'abandon') return `${bare} ${word} --reason ${shellWord(command.reason)}`;
  return command.repo === undefined ? `${bare} ${word}` : `${bare} ${word} --repo ${shellWord(command.repo)}`;
}

/** What to run once more: a retire in the repo finds its task again by itself; one by --repo and an abandon name it. */
const rerunLine = (command: RetireCommand, slug: string): string => commandLine(command, command.verb === 'retire' && command.repo === undefined ? undefined : slug);

/** What to run in the repo of the task: an abandon needs its reason, and so a slug before it. */
const outsideLine = (command: RetireCommand, slug: string | undefined): string => commandLine(command, command.verb === 'retire' ? undefined : (slug ?? SLUG_PLACEHOLDER));

const abandonNote = (date: string, reason: string): string => `${date} abandoned: ${reason}`;
const isAbandonNote = (note: string): boolean => /^\d{4}-\d{2}-\d{2} abandoned: /.test(note);

/** Whether the ledger's own ## Notes hold an abandon note, of any date and reason. */
const holdsAbandonNote = (text: string): boolean => ownNotes(parseRecord(text)).some(isAbandonNote);

/** `text` with `note` as the last line of its own ## Notes. */
function withAbandonNote(text: string, note: string): string {
  const record = parseRecord(text);
  addOwnNotes(record, [note]);
  return renderRecord(record);
}

/** Whether the archive copy `copy` holds `ledger` as a retire archives it. */
const holds = (copy: string, ledger: string): boolean => copy === storedText(withoutClaim(ledger));

/** Each one stops the retire unless --force is given, but the evidence ones: --force never passes them, as evidence would be lost. */
export type Blocker =
  | { kind: 'children'; names: string[] }
  | { kind: 'missing-child'; name: string }
  | { kind: 'dirty'; count: number }
  | { kind: 'ignored'; paths: string[] }
  | { kind: 'unmerged'; detached?: true }
  | { kind: 'elsewhere'; worktree?: string; lost?: string }
  | { kind: 'evidence'; name: string; copy: string; evidenceLocation: string; evidence: string }
  | { kind: 'retired-copy'; name: string; location: string }
  | EvidenceProblem;

const isForceable = ({ kind }: Blocker): boolean => kind === 'children' || kind === 'missing-child' || kind === 'dirty' || kind === 'ignored' || kind === 'unmerged' || kind === 'elsewhere';

export type RetireAction =
  /**
   * `ledger` is the ledger's text as it was read, claim included: the text the task and its children were read from.
   * The step compares it with the stored text before it writes, and adds no note when the two differ.
   */
  | { kind: 'add-note'; repo: string; name: string; place: 'active' | 'backlog'; location: string; note: string; ledger: string }
  /** An abandon of a ledger that a retire archived already, at `location`, without the note. */
  | { kind: 'unsaved-note'; slug: string; location: string }
  | { kind: 'archive'; repo: string; name: string; location: string; evidenceLocation: string; text: string; evidence?: string }
  | { kind: 'already-archived'; repo: string; name: string; location: string }
  | { kind: 'remove-worktree'; main: string; folder: string; force: boolean }
  | { kind: 'prune-worktrees'; main: string; folder: string }
  | { kind: 'remove-active'; repo: string; name: string; location: string }
  | { kind: 'remove-backlog'; repo: string; name: string; location: string }
  /** `line` is the child's line under ## Children as the parent stores it. */
  | { kind: 'mark-parent'; parent: Task; parentRef: Ref; child: Ref; childName: string; line: Pick<Child, 'slug' | 'main'> }
  | { kind: 'copy-report'; parent: Task; parentRef: Ref; heading: string; report: readonly string[]; childName: string }
  | { kind: 'delete-branch'; main: string; branch: string; head: string }
  | { kind: 'keep-branch'; branch: string; reason: string }
  | { kind: 'delete-build-folders'; folders: string[] }
  | { kind: 'hint'; text: string }
  /** What the hooks settle: the T3 Code thread that worked on the task, which no other active task of the repo names. */
  | { kind: 'settle-thread'; thread: string; environment?: string }
  /** The thread the task recorded, left active because the active task `sharedWith` of the repo records it too. */
  | { kind: 'keep-thread'; thread: string; sharedWith: string }
  /** What the agent sends the T3 thread of the parent, which takes back control and starts its next child. */
  | { kind: 'wake-parent'; thread: string; text: string };

export type RetirePlan = {
  task: Task;
  worktree?: WorktreeFacts;
  blockers: Blocker[];
  /** A blocker stops the retire: any one without --force, and an evidence blocker even with it. */
  blocked: boolean;
  warnings: string[];
  actions: RetireAction[];
  command: RetireCommand;
  repoOf: RepoOf;
  localize: (text: string) => string;
};

/** A child line names a task in the parent's repo unless it names another, at the checkout `mainHere` gives for it. */
const lineRef = (line: Child, parentMain: string, mainHere: MainHere): Ref => ({ slug: line.slug, main: line.main === undefined ? parentMain : mainHere({ slug: line.slug, main: line.main }) });

/** By disk alone: a child with no ledger anywhere is missing, whatever its line's mark says. */
function childStatus(tasks: Task[], line: Child, parent: Ref, repoOf: RepoOf, mainHere: MainHere): 'retired' | 'missing' | 'live' {
  const found = locateChild(tasks, lineRef(line, parent.main, mainHere), parent, repoOf);
  return found === undefined ? 'missing' : found.status === 'retired' ? 'retired' : 'live';
}

/** How the ledger of a task in `fromMain` names `ref`: `<slug>`, or `<slug> @ <main>` in another repo. */
const linkFrom = (fromMain: string, ref: Ref): string => (samePath(fromMain, ref.main) ? ref.slug : `${ref.slug} @ ${ref.main}`);

export const isMerged = ({ ahead, head, mergedHeads = [] }: BranchState): boolean => ahead === 0 || (head !== undefined && mergedHeads.includes(head));

function keptReason({ head, mergedHeads = [] }: BranchState): string {
  if (head === undefined) return 'it has no commits yet';
  return mergedHeads.length > 0 ? 'its merged PR ends at another commit' : 'it is not merged';
}

function archiveName(facts: RetireFacts): string {
  const { task } = facts;
  const base = `${facts.today}-${isReadableSlug(task.slug) ? task.slug : task.name}`;
  let name = base;
  for (let n = 2; facts.archiveNameTaken(name); n++) name = `${base}-${n}`;
  return name;
}

function wakeText({ thread, environment }: T3Thread, childName: string, parent: string): string {
  return `Wake the thread of ${parent}: call t3_thread_send with threadId "${thread}", ${environment === undefined ? '' : `environmentId "${environment}", `}mode "queue" and message "Child ${childName} of ${parent} was retired. Run /ledger:go ${parent}."`;
}

/**
 * How a child hands control back to its parent: a retire wakes the parent's thread. An abandon, a child with no parent
 * signal, or a parent with no thread, gets the line to continue the parent in its own session.
 */
function handBack({ parentThread: thread, command }: RetireFacts, childName: string, parent: string): RetireAction[] {
  if (thread === undefined || command.verb === 'abandon') return [{ kind: 'hint', text: `Hand back to ${parent}: continue it in its own session.` }];
  return [{ kind: 'wake-parent', thread: thread.thread, text: wakeText(thread, childName, parent) }];
}

/**
 * The parent's ## Children line, report copy and hand-back; warnings for what cannot be done. A child never finalizes its
 * parent, and hands back to it also when this machine cannot update its ledger.
 */
function parentActions(facts: RetireFacts, warnings: string[]): RetireAction[] {
  const { task, ref, tasks, repoOf, mainHere, parent: parentRef } = facts;
  const named = task.ledger.location.parent;
  if (named === undefined) return [];
  const childName = linkFrom(parentRef?.main ?? named.main ?? ref.main, ref);
  const handsBack = handBack(facts, childName, named.slug);
  if (parentRef === undefined) return handsBack;
  const shown = linkFrom(ref.main, parentRef);
  const live = findNamed(tasks, parentRef, repoOf).filter(({ place }) => place !== 'archive');
  if (live.length !== 1) {
    const found = live.length === 0 ? 'no live ledger' : `${live.length} ledgers (${live.map(({ file }) => file).join(', ')})`;
    warnings.push(`the parent ${shown} has ${found}, so no ## Children line is marked and the report is not copied.`);
    return handsBack;
  }
  const [parent] = live;
  if (parent.elsewhere) {
    warnings.push(`the parent ${shown} is active on ${parent.host ?? 'another machine'}, and this machine has only a read-only copy of its ledger, so no ## Children line is marked and the report is not copied. Do both there.`);
    return handsBack;
  }
  const actions: RetireAction[] = [];
  const line = parent.ledger.children.find((child) => sameTask(lineRef(child, parentRef.main, mainHere), ref, repoOf));
  if (line === undefined) warnings.push(`${childName} is not listed under ## Children of ${parentRef.slug} in ${parent.file}, so no line is marked retired.`);
  else if (line.mark?.kind !== 'retired') actions.push({ kind: 'mark-parent', parent, parentRef, child: ref, childName, line: { slug: line.slug, main: line.main } });
  const { report } = task.ledger;
  if (report.length === 0) warnings.push(`${task.file} has no report under ## Report, so none is copied to ${shown}.`);
  else actions.push({ kind: 'copy-report', parent, parentRef, heading: samePath(parentRef.main, ref.main) ? ref.slug : `${ref.slug}@${ref.main}`, report, childName });
  return [...actions, ...handsBack];
}

/**
 * The settle of the T3 Code thread the task records, with its environment, or its keep when another active task of the
 * repo works in it. A thread on another machine is settled too: the environment takes the settle there.
 */
function threadToSettle({ task, ref, tasks, repoOf }: RetireFacts): Extract<RetireAction, { kind: 'settle-thread' | 'keep-thread' }> | undefined {
  const { thread, environment } = task.ledger.location;
  if (thread === undefined) return undefined;
  const shared = tasks.find((other) => other.place === 'active' && other.file !== task.file && other.ledger.location.thread === thread && inRepo(other, ref.main, repoOf));
  if (shared !== undefined) return { kind: 'keep-thread', thread, sharedWith: shared.slug };
  return { kind: 'settle-thread', thread, ...(environment === undefined ? {} : { environment }) };
}

/**
 * What retiring would check and do, in order, from facts alone; it reads and writes nothing. An abandon (D25) is not
 * stopped by an unmerged branch, which it keeps; on a detached HEAD no branch keeps the commits, so they stop it too.
 * Its first step adds its note to the live ledger, which is archived with it.
 */
export function planRetire(facts: RetireFacts, { force }: { force: boolean }): RetirePlan {
  const { task, ref, text, worktree, tasks, repoOf, mainHere } = facts;
  const warnings = [...facts.warnings];
  const blockers: Blocker[] = [];
  const named = (status: ReturnType<typeof childStatus>): string[] =>
    namedChildren(task, tasks)
      .filter((line) => childStatus(tasks, line, ref, repoOf, mainHere) === status)
      .map((line) => linkFrom(ref.main, lineRef(line, ref.main, mainHere)));
  const active = named('live');
  if (active.length > 0) blockers.push({ kind: 'children', names: active });
  for (const name of named('missing')) blockers.push({ kind: 'missing-child', name });
  if (task.elsewhere && facts.removedWorktree === undefined) {
    const { lost } = task.ledger.location;
    blockers.push({ kind: 'elsewhere', ...(task.worktree === undefined ? {} : { worktree: task.worktree }), ...(lost === undefined ? {} : { lost: lost.date }) });
  }
  if (worktree !== undefined) {
    if (worktree.state.dirty > 0) blockers.push({ kind: 'dirty', count: worktree.state.dirty });
    if (worktree.ignored.length > 0) blockers.push({ kind: 'ignored', paths: worktree.ignored });
    if (!isMerged(worktree.state)) {
      if (facts.command.verb === 'retire' && task.status !== 'done') blockers.push({ kind: 'unmerged' });
      else if (worktree.state.branch === undefined) blockers.push({ kind: 'unmerged', detached: true });
    }
    if (worktree.evidenceProblem !== undefined) blockers.push(worktree.evidenceProblem);
  }
  if (facts.retiredCopy !== undefined) blockers.push({ kind: 'retired-copy', ...facts.retiredCopy });

  const actions: RetireAction[] = [];
  const archived = facts.alreadyArchived;
  const note = facts.command.verb === 'abandon' && !holdsAbandonNote(text) ? abandonNote(facts.today, facts.command.reason) : undefined;
  if (note !== undefined) {
    actions.push(
      archived === undefined
        ? { kind: 'add-note', repo: task.repo, name: task.name, place: task.place === 'backlog' ? 'backlog' : 'active', location: task.file, note, ledger: serializeLedger(task.ledger) }
        : { kind: 'unsaved-note', slug: task.slug, location: archived.location },
    );
  }
  if (archived !== undefined) {
    // A rerun after a failed worktree removal lands here. It goes on only when no evidence would be lost.
    actions.push({ kind: 'already-archived', repo: archived.repo, name: archived.name, location: archived.location });
    if (archived.losesEvidence) {
      const evidence = worktree === undefined ? 'the backlog task, which has none' : `${path.join(worktree.folder, '.claude', 'evidence')}/`;
      blockers.push({ kind: 'evidence', name: archived.name, copy: archived.location, evidenceLocation: archived.evidenceLocation, evidence });
    }
  } else {
    const name = archiveName(facts);
    actions.push({
      kind: 'archive',
      repo: facts.archiveRepo,
      name,
      location: facts.archiveLocation(name),
      evidenceLocation: facts.archiveEvidenceLocation(name),
      text: note === undefined ? text : withAbandonNote(text, note),
      ...(worktree?.evidence === undefined ? {} : { evidence: worktree.evidence }),
    });
  }
  const removal = { repo: task.repo, name: task.name, location: task.file };
  const removed = facts.removedWorktree;
  actions.push(
    ...(removed !== undefined
      ? [{ kind: 'prune-worktrees', main: removed.main, folder: removed.folder } as const]
      : worktree === undefined
      ? task.place === 'backlog'
        ? [{ kind: 'remove-backlog', ...removal } as const]
        : []
      : // The worktree first: one git cannot remove keeps the task, for a rerun to find by its active ledger.
        [{ kind: 'remove-worktree', main: ref.main, folder: worktree.folder, force } as const]),
  );
  const parent = parentActions(facts, warnings);
  const isLast = ({ kind }: RetireAction): boolean => kind === 'wake-parent' || kind === 'hint';
  actions.push(...parent.filter((action) => !isLast(action)));
  const state = worktree?.state ?? removed?.state;
  if (state?.branch !== undefined) {
    actions.push(
      isMerged(state) && state.head !== undefined
        ? { kind: 'delete-branch', main: removed?.main ?? ref.main, branch: state.branch, head: state.head }
        : { kind: 'keep-branch', branch: state.branch, reason: keptReason(state) },
    );
  }
  const buildFolders = worktree?.buildFolders ?? removed?.buildFolders ?? [];
  if (buildFolders.length > 0) actions.push({ kind: 'delete-build-folders', folders: buildFolders });
  // Last, so a retire that stops before it leaves the task for a plain rerun to find and finish.
  if (task.place === 'active') actions.push({ kind: 'remove-active', ...removal });
  const settle = threadToSettle(facts);
  if (settle !== undefined) actions.push(settle);
  actions.push(...parent.filter(isLast));

  const blocked = blockers.some((blocker) => !isForceable(blocker) || !force);
  return { task, ...(worktree === undefined ? {} : { worktree }), blockers, blocked, warnings, actions, command: facts.command, repoOf, localize: facts.localize };
}

/** The local origin/HEAD first, then what gh says; main, with a warning, when neither knows. */
function defaultBranchOf(main: string, warnings: string[], verb: Verb): string {
  const local = originHead(main)?.replace(/^origin\//, '');
  if (local) return local;
  const remote = ghDefaultBranch(main);
  if (typeof remote === 'string') return remote;
  warnings.push(`the default branch is unknown: origin/HEAD is not set and ${remote.error}. ${WORDS[verb].capital} guesses main.`);
  return 'main';
}

const PRUNED_MARKER_UNTRACKED = `?? .claude/${PRUNED_MARKER}`;

/** Untracked work must still block a non-force retire under status.showUntrackedFiles=no, while the tool's own untracked auto-prune marker must not. */
function retireChanges(folder: string): { dirty: number; untrackedPrunedMarker: boolean } {
  const entries = changedFiles(folder, '--untracked-files=all') ?? fail(`Could not read the state of ${folder}: git status failed.`);
  const kept = entries.filter((entry) => entry !== PRUNED_MARKER_UNTRACKED);
  return { dirty: kept.length, untrackedPrunedMarker: kept.length !== entries.length };
}

function stateFacts(folder: string, main: string, warnings: string[], verb: Verb): BranchState {
  const { dirty, untrackedPrunedMarker } = retireChanges(folder);
  const state = branchState(folder, main, currentBranch(folder), commitOf(folder, 'HEAD'), dirty, warnings, verb);
  return untrackedPrunedMarker ? { ...state, untrackedPrunedMarker } : state;
}

/** Retire archives this folder before it removes the worktree. */
const EVIDENCE_ENTRY = '.claude/evidence/';

/** The ignored files and folders of `folder` that `git worktree remove` deletes without --force, that do not come back on their own and that retire does not archive. */
const lostIgnored = (folder: string): string[] =>
  (allIgnoredPaths(folder) ?? fail(`Could not read the ignored files of ${folder}: git status failed.`)).filter(
    (entry) => !comesBack(entry) && !entry.startsWith(EVIDENCE_ENTRY),
  );

/** The state of `branch`, checked out at `head`, read in `folder`, a checkout of the repo at `main`, with `dirty` uncommitted changes. */
function branchState(folder: string, main: string, branch: string | undefined, head: string | undefined, dirty: number, warnings: string[], verb: Verb): BranchState {
  const defaultBranch = defaultBranchOf(main, warnings, verb);
  const fetchError = fetchBranch(main, 'origin', defaultBranch);
  if (fetchError !== undefined) warnings.push(`git fetch origin ${defaultBranch} failed, so origin/${defaultBranch} may be out of date: ${fetchError}`);
  const ahead = head === undefined ? undefined : commitsAhead(folder, `origin/${defaultBranch}`, head);
  if (ahead === undefined) warnings.push(`git could not count the commits ahead of origin/${defaultBranch}, so only a merged PR that ends at HEAD makes the branch merged.`);
  const prs = branch === undefined ? [] : mergedPrHeads(folder, branch);
  if ('error' in prs) warnings.push(`${prs.error}. Merged PRs are unknown, so only the commit count decides whether the branch is merged.`);
  const state: BranchState = {
    ...(branch === undefined ? {} : { branch }),
    ...(head === undefined ? {} : { head }),
    defaultBranch,
    ...(ahead === undefined ? {} : { ahead }),
    dirty,
    ...('error' in prs ? {} : { mergedHeads: prs }),
  };
  if (branch === undefined || isMerged(state)) return state;
  const all = branchPrs(folder, branch);
  const open = 'error' in all ? undefined : all.find(({ state: prState }) => prState === 'OPEN');
  return open === undefined ? state : { ...state, openPr: open.number };
}

/** The task: the active task of the checkout that holds cwd, else the one titled `slug` in a worktree of this repo, else in its backlog. */
function findTarget(tasks: Task[], cwd: string, main: string, slug: string | undefined, command: RetireCommand): Task {
  const nothing = `Nothing was ${WORDS[command.verb].past}.`;
  if (slug === undefined) {
    const root = checkoutRoot(cwd);
    // A lost task's old path may hold another task's worktree now.
    const own = root === undefined ? [] : tasks.filter(({ worktree, status }) => status !== 'lost' && worktree !== undefined && samePath(worktree, root));
    if (own.length > 1) needsOperator(`${own.length} active tasks name the worktree ${root}: ${own.map(({ slug }) => slug).join(', ')}. ${nothing} Give the slug of the one to ${command.verb}: ${commandLine(command, SLUG_PLACEHOLDER)}.`);
    return own[0] ?? fail(`No task ledger in or above ${cwd}. Give a slug: ${commandLine(command, SLUG_PLACEHOLDER)}.`);
  }
  const named = findNamedOfOneRepo(tasks, { slug, main });
  if (named.length === 1 && named[0].place === 'archive') fail(`${slug} is retired already: ${named[0].file}`);
  const live = named.filter(({ place }) => place !== 'archive');
  const inWorktrees = live.filter(({ place }) => place === 'active');
  const found = inWorktrees.length > 0 ? inWorktrees : live;
  if (found.length > 1) needsOperator(`Several task ledgers are named "${slug}": ${found.map(({ file }) => file).join(', ')}. ${nothing} Give each task its own slug in its ledger's title.`);
  if (found.length === 0) {
    const known = tasks.filter((task) => task.place !== 'archive' && inRepo(task, main)).map((task) => task.slug);
    fail(`No task ledger is named "${slug}" in the repo at ${main}. ${nothing} Task ledgers: ${known.join(', ') || 'none'}.`);
  }
  return found[0];
}

/**
 * Whether the text of a link `depth` folders below the evidence folder leaves it at any step. `../evidence/b` lands inside
 * today, but not in the archive, where the folder has another name; an absolute text never does.
 */
function textLeaves(target: string, depth: number): boolean {
  if (path.isAbsolute(target)) return true;
  let level = depth;
  for (const segment of target.split('/')) {
    if (segment === '..') level--;
    else if (segment !== '' && segment !== '.') level++;
    if (level < 0) return true;
  }
  return false;
}

/** Where a link really lands; for a dangling one, its text resolved from the real folder it sits in. */
function landing(link: string, realFolder: string, target: string): string {
  try {
    return realpathSync(link);
  } catch {
    return path.resolve(realFolder, target);
  }
}

/**
 * The first reason, in name order, the evidence folder cannot be archived whole: it is a symbolic link or not a folder,
 * a link in it lands on a folder that holds the link or leaves it by where it lands or by its text, an entry in it is
 * not a file, folder or link (a FIFO or socket cannot be copied), or a file in it cannot be read or a folder read or
 * searched. A missing folder has none.
 */
function evidenceProblem(evidence: string): EvidenceProblem | undefined {
  const unreadable = (entry: string, error: unknown): EvidenceProblem => ({ kind: 'evidence-unreadable', entry, error: (error as NodeJS.ErrnoException).code ?? message(error) });
  let root: string;
  try {
    const stat = lstatSync(evidence, { throwIfNoEntry: false });
    if (stat === undefined) return undefined;
    if (stat.isSymbolicLink()) return { kind: 'evidence-link', link: evidence, target: readlinkSync(evidence), evidence, isFolder: true };
    if (!stat.isDirectory()) return { kind: 'evidence-not-folder', evidence };
    root = realpathSync(evidence);
  } catch (error) {
    return unreadable(evidence, error);
  }
  const walk = (folder: string, realFolder: string, depth: number): EvidenceProblem | undefined => {
    try {
      for (const name of readdirSync(folder).sort()) {
        const entry = path.join(folder, name);
        const stat = lstatSync(entry);
        if (stat.isSymbolicLink()) {
          const target = readlinkSync(entry);
          const lands = landing(entry, realFolder, target);
          const inside = lands === root || below(root, lands) !== undefined;
          const holdsLink = lands === realFolder || below(lands, realFolder) !== undefined;
          if (!inside) return { kind: 'evidence-link', link: entry, target, evidence, isFolder: false };
          if (holdsLink) return { kind: 'evidence-link-loop', link: entry, evidence, holder: path.relative(root, lands) };
          if (textLeaves(target, depth)) return { kind: 'evidence-link-text', link: entry, target, evidence, inside: path.relative(realFolder, lands) };
        } else if (stat.isDirectory()) {
          const found = walk(entry, path.join(realFolder, name), depth + 1);
          if (found !== undefined) return found;
        } else if (!stat.isFile()) {
          return { kind: 'evidence-special', entry, evidence };
        } else {
          try {
            accessSync(entry, constants.R_OK);
          } catch (error) {
            return unreadable(entry, error);
          }
        }
      }
    } catch (error) {
      return unreadable(folder, error);
    }
    return undefined;
  };
  return walk(evidence, root, 0);
}

/** The ledger as it is archived: a retired task has no claim, whichever session held it. */

/** Reads what planRetire needs. It writes nothing; the fetch of the default branch only moves origin/<default>. */
/**
 * The worktree of `task` when a retire stopped after git removed its folder: the record names a host of this machine
 * and a worktree folder that is gone. Call it only once the archive holds the ledger. The branch is the record's, as
 * the main checkout of the task, else `main`, holds it.
 */
function removedWorktreeOf({ store }: Context, task: Task, main: string, warnings: string[], verb: Verb): RemovedWorktree | undefined {
  const { host, worktree: folder, branch } = task.ledger.location;
  if (!task.elsewhere || host === undefined || !(store.ownHosts?.has(host) ?? false) || folder === undefined || isTaken(folder)) return undefined;
  const repo = task.main ?? main;
  const xcode = removedWorktreeXcodeFolder(repo, folder);
  if (xcode?.keptBecause !== undefined) warnings.push(`the build folder ${xcode.path} is kept: ${xcode.keptBecause}.`);
  const head = branch === undefined ? undefined : commitOf(repo, `refs/heads/${branch}`);
  return {
    main: repo,
    folder,
    state: branchState(repo, repo, head === undefined ? undefined : branch, head, 0, warnings, verb),
    buildFolders: xcode === undefined || xcode.keptBecause !== undefined ? [] : [xcode.path],
  };
}

/**
 * The parent the ledger of `task`, in `main`, names, at this machine's checkout of its repo, as its parent line may hold
 * the path of the machine that wrote it (D65). With no such checkout, the path as written when the store keeps a live
 * ledger of the parent under it, as for a repo with no remote whose checkout is gone: only that ledger is updated.
 * Otherwise undefined, and a warning says why.
 */
function parentHere(store: LedgerStore, tasks: Task[], task: Task, main: string, warnings: string[]): Ref | undefined {
  const named = task.ledger.location.parent;
  if (named?.main === undefined) return named && { slug: named.slug, main };
  const stored = { slug: named.slug, main: named.main };
  try {
    return { slug: named.slug, main: storedMainHere(store, tasks, stored, [main]) };
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    if (tasks.some((other) => other.place !== 'archive' && other.slug === stored.slug && inRepo(other, stored.main))) return stored;
    warnings.push(`no ## Children line of the parent ${named.slug} is marked and the report is not copied: ${error.message}`);
    return undefined;
  }
}

/**
 * `text`, the ledger of `task`, with this machine's paths in its `- main:` and parent lines: `main`, and that of
 * `parent`, where a line names a path that is no checkout of the repo here, as another machine wrote it (D65).
 */
function localized(text: string, task: Task, main: string, parent: Ref | undefined): string {
  const { location } = parseLedger(text);
  const withMain = location.main === undefined || isCheckoutOf(location.main, task.repoKeys) ? text : (setLocationBullet(text, 'main', main) ?? text);
  const parentMain = location.parent?.main;
  return parent === undefined || parentMain === undefined || samePath(parentMain, parent.main) ? withMain : (setLocationBullet(withMain, 'parent', linkFrom(main, parent)) ?? withMain);
}

/**
 * The facts for `command` on `slug`. `text` is the live ledger without its claim, also for an abandon, whose plan adds its
 * note. It is the text the task and its children were read from, not a second read: one that differed would let the plan
 * check one ledger and archive another.
 */
export function readRetire(context: Context, slug: string | undefined, command: RetireCommand = RETIRE): RetireFacts {
  if (command.verb === 'retire' && command.repo !== undefined) return readRetireIn(context, command.repo, slug, command);
  const { cwd, store } = context;
  const main = mainCheckout(cwd) ?? fail(`${cwd} is not inside a git repository. Run ${outsideLine(command, slug)} in the repo of the task.`);
  const tasks = findTasks(store);
  const task = findTarget(tasks, cwd, main, slug, command);
  if (task.place === 'active' && !task.elsewhere && (task.main === undefined || !samePath(task.main, main))) {
    const where = task.worktree ?? 'the worktree its ledger names';
    fail(`The task ${task.slug} is active in another clone of this repo, in ${where}. ${WORDS[command.verb].capital} it from there: cd ${where} && ${commandLine(command, task.slug)}`);
  }
  const warnings: string[] = [];
  let worktree: WorktreeFacts | undefined;
  let evidence: string | undefined;
  if (task.worktree !== undefined && !task.elsewhere) {
    const folder = task.worktree;
    if (samePath(folder, main)) needsOperator(`${folder} is the main checkout, not a linked worktree. ledger task ${command.verb} removes only linked worktrees.`);
    evidence = path.join(folder, '.claude', 'evidence');
    const problem = evidenceProblem(evidence);
    const xcode = xcodeFolderOf(folder);
    if (xcode?.keptBecause !== undefined) warnings.push(`the build folder ${xcode.path} is kept: ${xcode.keptBecause}.`);
    worktree = {
      folder,
      state: stateFacts(folder, main, warnings, command.verb),
      ignored: lostIgnored(folder),
      ...(folderEntries(evidence).length > 0 ? { evidence } : {}),
      ...(problem === undefined ? {} : { evidenceProblem: problem }),
      buildFolders: xcode === undefined || xcode.keptBecause !== undefined ? [] : [xcode.path],
    };
  }
  const parent = parentHere(store, tasks, task, main, warnings);
  const thread = signalledParentThread(store, task);
  const localize = (stored: string): string => localized(stored, task, main, parent);
  const text = localize(withoutClaim(serializeLedger(task.ledger)));
  const archive = archiveFacts(store, repoKey(main), text, evidence);
  const retiredCopy = leftoverCopy(store, command, task, archive);
  const removedWorktree = archive.alreadyArchived === undefined ? undefined : removedWorktreeOf(context, task, main, warnings, command.verb);
  return {
    task,
    ref: { slug: task.slug, main },
    text,
    ...(worktree === undefined ? {} : { worktree }),
    tasks,
    repoOf: repoKey,
    mainHere: mainsHere(store, tasks, [main]),
    ...(parent === undefined ? {} : { parent }),
    ...(thread === undefined ? {} : { parentThread: thread }),
    localize,
    ...archive,
    ...(retiredCopy === undefined ? {} : { retiredCopy }),
    ...(removedWorktree === undefined ? {} : { removedWorktree }),
    today: today(),
    warnings,
    command,
  };
}

/**
 * The facts for retiring the backlog task `slug` of the repo `named`, from the store alone: no checkout of the repo needs
 * to be there, and neither git nor gh runs. Its parent and children are found by the repo keys their ledgers are under.
 */
function readRetireIn({ store }: Context, named: string, slug: string | undefined, command: RetireCommand): RetireFacts {
  const nothing = 'Nothing was retired.';
  if (slug === undefined) fail(`--repo names the repo of the task to retire, so name the task too: ${commandLine(command, SLUG_PLACEHOLDER)}`);
  const repos = namedRepos(store, named, undefined);
  const label = repoLabel(repos[0]);
  const tasks = storedTasks(store);
  const ofRepo = tasks.filter(({ repo }) => repos.includes(repo));
  if (ofRepo.length === 0) fail(`The store has no task of the repo ${named}. ${nothing}`);
  const found = ofRepo.filter((task) => task.slug === slug);
  const live = found.filter(({ place }) => place !== 'archive');
  if (live.some(({ place }) => place === 'active')) {
    needsOperator(`${slug} is an active task of ${label}, and --repo retires only a backlog task. ${nothing} If its worktree is gone, mark it lost from a checkout of its repo with ledger store repair ${shellWord(slug)} --lost.`);
  }
  if (live.length > 1) needsOperator(`Several task ledgers are named "${slug}": ${live.map(({ file }) => file).join(', ')}. ${nothing} Give each task its own slug in its ledger's title.`);
  const [task] = live;
  if (task === undefined) {
    if (found.length > 0) fail(`${slug} is retired already: ${found[0].file}`);
    const known = ofRepo.filter(({ place }) => place !== 'archive').map((each) => each.slug);
    fail(`No task ledger is named "${slug}" in the repo ${label}. ${nothing} Task ledgers: ${known.join(', ') || 'none'}.`);
  }
  const archiveRepo = task.currentRepo ?? task.repo;
  // A ledger that names no main has no folder to name it by, so its key stands in, which only its own repo has.
  const main = task.main ?? mainNamedByParent(tasks, task) ?? archiveRepo;
  const text = withoutClaim(serializeLedger(task.ledger));
  const archive = archiveFacts(store, archiveRepo, text, undefined);
  const retiredCopy = leftoverCopy(store, command, task, archive);
  const parent = task.ledger.location.parent;
  const repoOf = storedRepoOf(tasks, { main, key: archiveRepo });
  const thread = signalledParentThread(store, task, repoOf);
  return {
    task,
    ref: { slug: task.slug, main },
    text,
    tasks,
    repoOf,
    mainHere: asWritten,
    ...(parent === undefined ? {} : { parent: { slug: parent.slug, main: parent.main ?? main } }),
    ...(thread === undefined ? {} : { parentThread: thread }),
    localize: (stored) => stored,
    ...archive,
    ...(retiredCopy === undefined ? {} : { retiredCopy }),
    today: today(),
    warnings: [],
    command,
  };
}

/**
 * The archive copy that makes the backlog task of a retire a leftover copy. None when a copy holds its very text: that is
 * a retire run again after it archived the ledger, which goes on to delete it.
 */
function leftoverCopy(store: LedgerStore, command: RetireCommand, task: Task, { alreadyArchived }: ReturnType<typeof archiveFacts>): RetireFacts['retiredCopy'] {
  if (command.verb !== 'retire' || task.place !== 'backlog' || alreadyArchived !== undefined) return undefined;
  const copy = retiredCopyOf(store, task);
  return copy === undefined ? undefined : { name: copy.name, location: copy.file };
}

/**
 * Where `text` is archived under `repo`, and the copy that holds it already, if one does. That copy, and a name in use,
 * may be under any key of the repo: its key now or an old key that is an alias of it.
 */
function archiveFacts(store: LedgerStore, repo: string, text: string, evidence: string | undefined): Pick<RetireFacts, 'archiveRepo' | 'archiveNameTaken' | 'alreadyArchived' | 'archiveLocation' | 'archiveEvidenceLocation'> {
  const { archive } = store;
  const aliases = store.aliases.read();
  const keys = keyAndAliases(aliases, aliases.get(repo) ?? repo);
  const identical = keys.flatMap((key) => archive.list(key)).find((copy) => holds(copy.text, text));
  return {
    archiveRepo: repo,
    archiveNameTaken: (name) => keys.some((key) => archive.nameTaken(key, name)),
    ...(identical === undefined
      ? {}
      : {
          alreadyArchived: {
            repo: identical.repo,
            name: identical.name,
            location: identical.location,
            evidenceLocation: archive.evidenceLocation(identical.repo, identical.name),
            losesEvidence: losesEvidence(archive, identical.repo, identical.name, evidence),
          },
        }),
    archiveLocation: (name) => archive.location(repo, name),
    archiveEvidenceLocation: (name) => archive.evidenceLocation(repo, name),
  };
}

function reasonOf(blocker: Blocker): string {
  switch (blocker.kind) {
    case 'children':
      return `it has active children: ${blocker.names.join(', ')}`;
    case 'missing-child':
      return `child ${blocker.name} has no ledger anywhere`;
    case 'dirty':
      return `it has ${plural(blocker.count, 'uncommitted change')}`;
    case 'ignored': {
      const shown = blocker.paths.slice(0, 5).join(', ');
      const more = blocker.paths.length > 5 ? ` and ${blocker.paths.length - 5} more` : '';
      return `it holds ${plural(blocker.paths.length, 'ignored file or folder', 'ignored files and folders')} that would be deleted: ${shown}${more}`;
    }
    case 'unmerged':
      return blocker.detached ? 'its detached HEAD has commits that are not merged and that no branch keeps, so they would be lost' : 'its branch is not merged';
    case 'elsewhere':
      return blocker.lost === undefined
        ? `its worktree${blocker.worktree === undefined ? '' : ` ${blocker.worktree}`} is not on this machine, so the task may be live on another machine`
        : `it is marked lost since ${blocker.lost}, as its worktree is gone`;
    case 'evidence':
      return `${blocker.copy} is archived already, but its evidence differs from ${blocker.evidence}`;
    case 'retired-copy':
      return `its slug was retired already, as the archive copy ${blocker.name}, so this backlog ledger is a leftover copy`;
    case 'evidence-link':
      return blocker.isFolder
        ? `${blocker.link} is a symbolic link to ${blocker.target}, outside ${blocker.evidence}/`
        : `the symbolic link ${path.relative(blocker.evidence, blocker.link)} in ${blocker.evidence}/ points to ${blocker.target}, outside the evidence folder`;
    case 'evidence-link-text':
      return `the symbolic link ${path.relative(blocker.evidence, blocker.link)} in ${blocker.evidence}/ has the text ${blocker.target}, which steps outside the evidence folder`;
    case 'evidence-link-loop': {
      const folder = blocker.holder === '' ? 'the evidence folder itself' : `the folder ${blocker.holder}, which holds it`;
      return `the symbolic link ${path.relative(blocker.evidence, blocker.link)} in ${blocker.evidence}/ points to ${folder}, so it makes a loop`;
    }
    case 'evidence-not-folder':
      return `${blocker.evidence} is not a folder, and evidence must be a folder`;
    case 'evidence-special':
      return `${path.relative(blocker.evidence, blocker.entry)} in ${blocker.evidence}/ is not a file, a folder or a symbolic link`;
    case 'evidence-unreadable':
      return `${blocker.entry} cannot be read (${blocker.error}), so the evidence cannot be archived`;
  }
}

/** What to do about a blocker that --force does not pass. */
function remedy(blocker: Blocker, again: string, slug: string): string {
  switch (blocker.kind) {
    case 'evidence':
      return `See what is archived in ${blocker.evidenceLocation}/ with \`${ledgerCommand} show ${shellWord(blocker.name)} --evidence\`, then make the two match and run ${again} again.`;
    case 'evidence-link':
      return `Replace it with the ${blocker.isFolder ? 'folder' : 'file'} it points to, then run ${again} again.`;
    case 'evidence-link-text':
      return `The link would break in the archive. Change its text to ${blocker.inside}, then run ${again} again.`;
    case 'evidence-link-loop':
      return `Remove the link, then run ${again} again.`;
    case 'evidence-not-folder':
      return `Move it into a folder at that path, then run ${again} again.`;
    case 'evidence-special':
      return `Move it out of the evidence folder, then run ${again} again.`;
    case 'evidence-unreadable':
      return `Make it readable, then run ${again} again.`;
    case 'retired-copy':
      return `Delete it without archiving it again: ${ledgerCommand} task discard ${shellWord(slug)}`;
    default:
      return '';
  }
}

function lostWith(blockers: Blocker[]): string {
  const ignored = blockers.some(({ kind }) => kind === 'ignored');
  if (!ignored) return 'Uncommitted changes are lost with the worktree.';
  return blockers.some(({ kind }) => kind === 'dirty') ? 'Uncommitted changes and ignored files are lost with the worktree.' : 'Ignored files are lost with the worktree.';
}

/** The lines that say why the plan stops, old wording kept: the children first, as the old script checked them first. */
function refusal({ task, blockers, command }: RetirePlan, force: boolean): string {
  const lines: string[] = [];
  const not = `Not ${WORDS[command.verb].past}:`;
  for (const blocker of blockers) {
    if (blocker.kind === 'children' && !force) {
      const children = `${task.slug} has active children: ${blocker.names.join(', ')}. Retire them first, or pass --force.`;
      lines.push(command.verb === 'retire' ? children : `${not} ${children}`);
    }
    if (blocker.kind === 'missing-child' && !force) lines.push(`${not} ${reasonOf(blocker)}. Remove its line under ## Children, or pass --force.`);
  }
  for (const blocker of blockers) {
    if (blocker.kind === 'elsewhere' && !force) lines.push(`${not} ${reasonOf(blocker)}. Add --force to archive its ledger and remove it from the store; no worktree is removed.`);
  }
  const state = force ? [] : blockers.filter(({ kind }) => kind === 'dirty' || kind === 'ignored' || kind === 'unmerged');
  if (state.length > 0) lines.push(`${not} ${state.map(reasonOf).join('; ')}. Add --force to ${command.verb} it anyway. ${lostWith(state)}`);
  for (const blocker of blockers) {
    if (!isForceable(blocker)) lines.push(`${not} ${reasonOf(blocker)}. ${remedy(blocker, rerunLine(command, task.slug), task.slug)}`);
  }
  return lines.join('\n');
}

function stepText(action: RetireAction): string | string[] | undefined {
  switch (action.kind) {
    case 'add-note':
      return `add the note "${action.note}" to the ledger's ## Notes`;
    case 'unsaved-note':
      return 'add no note: a retire already archived the ledger, so the reason is not saved';
    case 'archive':
      return [`archive the ledger to ${action.location}`, ...(action.evidence === undefined ? [] : [`archive ${action.evidence}/ to ${action.evidenceLocation}/`])];
    case 'already-archived':
      return `leave the archive as it is: the ledger is archived already at ${action.location}`;
    case 'remove-worktree':
      return `remove the worktree ${action.folder}${action.force ? ' with --force' : ''}`;
    case 'prune-worktrees':
      return `prune what git keeps of the removed worktree ${action.folder}`;
    case 'remove-active':
      return `delete the active ledger ${action.location}`;
    case 'remove-backlog':
      return `delete the backlog ledger ${action.location}`;
    case 'mark-parent':
      return `mark ${action.childName} retired under ## Children of ${action.parentRef.slug} in ${action.parent.file}`;
    case 'copy-report':
      return `copy the report to ## Child reports of ${action.parentRef.slug} in ${action.parent.file}`;
    case 'delete-branch':
      return `delete the branch ${action.branch}, because it is merged`;
    case 'keep-branch':
      return `keep the branch ${action.branch}, because ${action.reason}`;
    case 'delete-build-folders':
      return `delete ${plural(action.folders.length, 'build folder')}: ${action.folders.join(', ')}`;
    case 'settle-thread':
      return `settle the T3 thread ${action.thread}`;
    case 'keep-thread':
    case 'hint':
    case 'wake-parent':
      return undefined;
  }
}

/** Whether gh knows of a merged PR of the branch, and whether one ends at its HEAD. */
export type MergedPr = 'unknown' | 'none' | 'at-head' | 'elsewhere';

function mergedPr({ head, mergedHeads }: BranchState): MergedPr {
  if (mergedHeads === undefined) return 'unknown';
  if (mergedHeads.length === 0) return 'none';
  return head !== undefined && mergedHeads.includes(head) ? 'at-head' : 'elsewhere';
}

const MERGED_PR_TEXT: Record<MergedPr, string> = {
  unknown: 'merged PRs unknown',
  none: 'no merged PR',
  'at-head': 'a merged PR ends at HEAD',
  elsewhere: 'a merged PR ends at another commit',
};

function branchLine({ branch, ahead, defaultBranch, mergedPr: pr }: NonNullable<RetireResult['worktree']>): string {
  const base = `origin/${defaultBranch}`;
  const commits = ahead === undefined ? `commits ahead of ${base} unknown` : ahead === 0 ? `no commits ahead of ${base}` : `${plural(ahead, 'commit')} ahead of ${base}`;
  return [branch ?? 'detached HEAD', commits, MERGED_PR_TEXT[pr]].join(' · ');
}

export function planView({ verb, slug, ledger, worktree, blockers, steps, hint }: RetireResult): string {
  const reasons = (forceable: boolean): string[] => blockers.filter((blocker) => blocker.forceable === forceable).map(({ reason }) => reason);
  const [forceable, never] = [reasons(true), reasons(false)];
  return [
    `${WORDS[verb].capital} ${slug} · dry run, nothing changed`,
    ...(worktree === undefined
      ? [`backlog   ${ledger}`]
      : [`worktree  ${worktree.folder}`, `branch    ${branchLine(worktree)}`, `changes   ${worktree.dirty === 0 ? 'none' : plural(worktree.dirty, 'uncommitted change')}`]),
    '',
    'Steps:',
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    ...(hint === undefined ? [] : ['', `Then it prints: ${hint}`]),
    ...(forceable.length > 0 ? ['', `${WORDS[verb].gerund} it needs --force: ${forceable.join(' and ')}.`] : []),
    ...(never.length > 0 ? ['', `It cannot be ${WORDS[verb].past}, not even with --force: ${never.join(' and ')}.`] : []),
  ].join('\n');
}

export type Output = { line: (text: string) => void; warn: (text: string) => void };

const consoleOutput: Output = { line: (text) => runConsole().log(text), warn: (text) => runConsole().error(`warning: ${text}`) };

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** `text` as one sentence that ends in a period, so the next one can follow it. */
const sentence = (text: string): string => `${text.replace(/[.\s]+$/, '')}.`;

type ArchiveCopy = { repo: string; name: string; location: string };

/**
 * Whether deleting the folder `evidence` would lose evidence that the archive copy `name` does not hold: a file it
 * lacks or holds with other bytes, or a symbolic link, unless the two match whole. Evidence the copy holds and the
 * folder lacks is lost by nothing, as when a worktree removal that failed halfway deleted it.
 */
function losesEvidence(archive: Archive, repo: string, name: string, evidence: string | undefined): boolean {
  try {
    if (evidence === undefined || !holdsAnything(evidence) || archive.evidenceState(repo, name, evidence) !== 'differs') return false;
    const archived = new Set(archive.evidenceFiles(repo, name));
    return treeEntries(evidence).some((entry) => {
      if (entry.isDirectory()) return false;
      const file = path.relative(evidence, path.join(entry.parentPath, entry.name));
      return !entry.isFile() || !archived.has(file) || archive.readEvidence(repo, name, file)?.equals(readFileSync(path.join(evidence, file))) !== true;
    });
  } catch {
    // A folder that cannot be read may hold anything.
    return true;
  }
}

/**
 * Stops the retire, before `removal` deletes the task, when the ledger no longer matches the archive copy, or its
 * evidence holds what the copy lacks: another session may have written to them since the copy was made, and that work
 * would be lost. Returns the text of the ledger, which the copy holds as a record.
 */
function stopIfChanged(context: Context, plan: RetirePlan, copy: ArchiveCopy, removal: string): string {
  const { archive } = context.store;
  const evidence = plan.worktree === undefined ? undefined : path.join(plan.worktree.folder, '.claude', 'evidence');
  let text: string | undefined;
  try {
    text = readLedger(context, plan.task);
  } catch {
    text = undefined;
  }
  const archived = archive.read(copy.repo, copy.name)?.text;
  const changed = [
    ...(text === undefined || archived === undefined || !holds(archived, plan.localize(text)) ? [`the ledger ${plan.task.file}`] : []),
    ...(losesEvidence(archive, copy.repo, copy.name, evidence) ? [`the evidence ${evidence}/`] : []),
  ];
  if (text === undefined || changed.length > 0) stopBefore(removal, changed, copy, rerunLine(plan.command, plan.task.slug));
  return text;
}

function stopBefore(removal: string, changed: string[], copy: ArchiveCopy, again: string): never {
  return fail(`Stopped before removing ${removal}: ${changed.join(' and ')} changed after the archive copy ${copy.location} was written. Nothing was removed. Run ${again} again.`);
}

/**
 * Carries out the plan in its order. A failure before the worktree or backlog ledger is removed stops the retire; after
 * that each step only warns, but for the removal of the active record. That comes last, so a retire that stops on the
 * way leaves the task for a rerun to find and finish.
 */
export function executeRetire(context: Context, plan: RetirePlan, out: Output = consoleOutput): void {
  const { store } = context;
  const again = rerunLine(plan.command, plan.task.slug);
  const [copy] = plan.actions.flatMap((action): ArchiveCopy[] =>
    action.kind === 'archive' || action.kind === 'already-archived' ? [{ repo: action.repo, name: action.name, location: action.location }] : [],
  );
  /** The ledger's text as it was checked before its worktree was removed, with the evidence that is gone now. */
  let checked: string | undefined;
  for (const action of plan.actions) {
    switch (action.kind) {
      case 'add-note': {
        const notAdded = `Could not add the note to ${action.location}`;
        let added: boolean;
        try {
          // Not updateLedger: it refuses a lost task and one on another machine, which --force lets through, and it may
          // rewrite the host line, so the ledger would no longer match its archive copy.
          added = store[action.place].update(action.repo, action.name, (text) => (text === action.ledger ? withAbandonNote(text, action.note) : undefined));
        } catch (error) {
          fail(`${notAdded}: ${sentence(message(error))} Nothing was changed. Run ${again} again.`);
        }
        if (!added) fail(`${notAdded}: the ledger changed after it was read. Nothing was changed. Run ${again} again.`);
        out.line(`added the note "${action.note}" to ${action.location}`);
        break;
      }
      case 'unsaved-note':
        out.warn(`the reason is not saved: a retire already archived ${action.slug} to ${action.location}, and an archive copy is never changed.`);
        break;
      case 'archive': {
        const evidenceCopy = `${action.evidenceLocation}/`;
        try {
          store.archive.write(action.repo, action.name, action.text, action.evidence);
          if (store.archive.read(action.repo, action.name)?.text !== storedText(action.text)) fail(`the archive copy does not match the ledger`);
        } catch (error) {
          const copies = action.evidence === undefined ? `The ledger copy ${action.location} may exist` : `The ledger copy ${action.location} and the evidence copy ${evidenceCopy} may exist`;
          fail(`Could not archive ${plan.task.slug}: ${sentence(message(error))} ${copies} already. Fix the cause, then run ${again} again.`);
        }
        out.line(`archived ${action.location}`);
        if (action.evidence !== undefined) out.line(`archived evidence ${evidenceCopy}`);
        break;
      }
      case 'already-archived':
        out.line(`already archived ${action.location}`);
        break;
      case 'remove-worktree': {
        checked = stopIfChanged(context, plan, copy, `the worktree ${action.folder}`);
        if (!action.force && plan.worktree?.state.untrackedPrunedMarker) {
          rmSync(path.join(action.folder, '.claude', PRUNED_MARKER), { force: true });
        }
        const error = removeLinkedWorktree(action.main, action.folder, action.force);
        if (error !== undefined) fail(`Could not remove the worktree ${action.folder}: ${error}\nThe ledger is archived; run ${again} again once git can remove the worktree.`);
        out.line(`removed  ${action.folder}`);
        break;
      }
      case 'prune-worktrees': {
        const error = pruneWorktrees(action.main);
        if (error !== undefined) fail(`Could not prune the removed worktree ${action.folder}: ${error}\nThe ledger is archived; run ${again} again once git -C ${shellWord(action.main)} worktree prune goes through.`);
        out.line(`pruned   ${action.folder}`);
        break;
      }
      case 'remove-active': {
        // The worktree is gone by now. A rerun finishes without --force only when the record names a host of this machine.
        const left = `The worktree is removed and the ledger archived, but the active ledger ${action.location} is left`;
        const remedy = `${WORDS[plan.command.verb].capital} it with ${commandLine(plan.command, plan.task.slug)} --force.`;
        let removed: boolean;
        try {
          removed = store.active.remove(action.repo, action.name, checked ?? stopIfChanged(context, plan, copy, `the active ledger ${action.location}`));
        } catch (error) {
          fail(`${left}: ${sentence(message(error))} ${remedy}`);
        }
        if (!removed) fail(`${left}: it changed after the archive copy ${copy.location} was written. ${remedy}`);
        out.line(`removed  ${action.location}`);
        break;
      }
      case 'remove-backlog': {
        const removal = `the backlog ledger ${action.location}`;
        const text = stopIfChanged(context, plan, copy, removal);
        let removed: boolean;
        try {
          removed = store.backlog.remove(action.repo, action.name, text);
        } catch (error) {
          const forPerson = error instanceof Failure && error.exitCode === NEEDS_OPERATOR;
          fail(`Could not delete the backlog ledger ${action.location}: ${sentence(message(error))} Its archive copy is written. Fix the cause, then run ${again} again.`, forPerson ? NEEDS_OPERATOR : undefined);
        }
        if (!removed) stopBefore(removal, [`the ledger ${plan.task.file}`], copy, again);
        out.line(`removed  ${action.location}`);
        break;
      }
      case 'mark-parent':
        try {
          const marked = updateLedger(context, action.parent, (text) => {
            const line = parseLedger(text).children.find((child) => child.slug === action.line.slug && child.main === action.line.main);
            return line === undefined || line.mark?.kind === 'retired' ? undefined : markRetired(text, line, today());
          });
          if (marked) out.line(`retired ${action.childName} in ${action.parent.file}`);
        } catch (error) {
          out.warn(`could not update ${action.parent.file} (${message(error)}); under ## Children, end the line - ${action.childName} with (retired ${today()}) by hand.`);
        }
        break;
      case 'copy-report':
        try {
          updateLedger(context, action.parent, (text) => putChildReport(text, action.heading, action.report));
          out.line(`copied the report of ${action.childName} to ${action.parent.file}`);
        } catch (error) {
          out.warn(`could not copy the report of ${action.childName} to ${action.parent.file}: ${message(error)}`);
        }
        break;
      case 'delete-branch': {
        const result = deleteBranchAt(action.main, action.branch, action.head);
        if (result === 'deleted') out.line(`deleted  branch ${action.branch}`);
        else if (result === 'moved') out.line(`kept     branch ${action.branch}, because it moved after ${plan.command.verb} checked it`);
        else if ('checkedOut' in result) out.line(`kept     branch ${action.branch}, because it is checked out in ${result.checkedOut}`);
        else out.line(`kept     branch ${action.branch}, because git could not delete it: ${result.error}`);
        break;
      }
      case 'keep-branch':
        out.line(`kept     branch ${action.branch}, because ${action.reason}`);
        break;
      case 'delete-build-folders': {
        const link = linkAboveBuildFolders(path.dirname(action.folders[0]));
        if (link !== undefined) {
          out.warn(`kept the build folders ${action.folders.join(', ')}: ${link} is a symbolic link.`);
          break;
        }
        try {
          deleteInBackground(action.folders, path.dirname(action.folders[0]));
          for (const folder of action.folders) out.line(`deleted  ${folder}`);
        } catch (error) {
          out.warn(`could not delete the build folders ${action.folders.join(', ')}: ${message(error)}`);
        }
        break;
      }
      case 'hint':
        out.line(action.text);
        break;
      case 'wake-parent':
        if (runEnv().T3CODE_THREAD_ID !== action.thread) out.line(action.text);
        break;
      case 'settle-thread':
        // The active ledger is gone by now, so a hook that settles the entry at once cannot settle a task still running.
        try {
          queueSettle(context.paths.home, action.thread, action.environment);
        } catch (error) {
          const why = `could not queue the settle of the T3 thread ${action.thread}: ${message(error)}`;
          out.warn(why);
          traceT3(context.paths.home, `The ${plan.command.verb} of ${plan.task.slug} ${why}`);
        }
        out.line(`settle-thread ${action.thread}`);
        break;
      case 'keep-thread':
        // The hooks' log is where a person looks for why a thread stayed active after its retire.
        traceT3(context.paths.home, `Kept the T3 thread ${action.thread} active after the ${plan.command.verb} of ${plan.task.slug}: the active task ${action.sharedWith} runs in it too.`);
        break;
    }
  }
}

/**
 * A retire or its dry run. `steps` are the plan's steps as the dry run prints them; `done` the lines the retire printed.
 * `archive` is where the ledger is archived; `parent` the task its Location names; `hint` the advice to hand back to that
 * parent when it has no T3 thread to wake.
 */
export type RetireResult = {
  verb: Verb;
  slug: string;
  main: string;
  place: 'active' | 'backlog';
  ledger: string;
  dryRun: boolean;
  blocked: boolean;
  needsForce: boolean;
  blockers: { kind: Blocker['kind']; reason: string; forceable: boolean }[];
  steps: string[];
  warnings: string[];
  done: string[];
  archive?: string;
  worktree?: { folder: string; branch?: string; defaultBranch: string; ahead?: number; dirty: number; mergedPr: MergedPr; merged: boolean; openPr?: number };
  parent?: Ref;
  hint?: string;
};

/** The warning for the installed ledger links that land inside `folder`, which a deploy from that worktree made; undefined for none. */
function installedLinksWarning({ paths }: Context, { main, folder }: { main: string; folder: string }, verb: Verb): string | undefined {
  const inside = `${realPath(folder)}${path.sep}`;
  const links = [path.join(paths.home, '.claude/bin/ledger'), path.join(paths.home, '.local/bin/ledger')].filter((link) => {
    try {
      return realpathSync(link).startsWith(inside);
    } catch {
      return false;
    }
  });
  if (links.length === 0) return undefined;
  const named = `${links.map(paths.tilde).join(' and ')} ${links.length === 1 ? 'points' : 'point'}`;
  return `${named} into ${folder}, which ${verb} removes, so the installed ledger command breaks. Run deploy from the main checkout to relink it: cd ${shellWord(main)} && bin/deploy`;
}

/**
 * `ledger task retire [<slug>] [--repo <repo>] [--dry-run] [--force]`. Exit 0 when retired or planned; exit 1, with
 * nothing changed, when a blocker stops it or the task cannot be found; exit 1 after the archive copy when the worktree
 * cannot be removed. With `repo`, it retires a backlog task of that repo from any folder, by the store alone.
 * Lines and warnings go to `out` as they happen, and are also in the result.
 */
export function retireTask(context: Context, slug: string | undefined, { repo, ...options }: RetireOptions & { repo?: string }, out: Output = consoleOutput): RetireResult {
  return settle(context, slug, options, repo === undefined ? RETIRE : { verb: 'retire', repo }, out);
}

/**
 * `ledger task abandon [<slug>] --reason <text> [--dry-run] [--force]`: a retire with no merge (D25). It differs from
 * a retire only in that an unmerged branch does not stop it, but on a detached HEAD, and in the note
 * "<date> abandoned: <reason>". Its first step adds the note to the live ledger's own ## Notes, unless they hold an
 * abandon note already, so the rest runs as a retire of the noted ledger, and a rerun adds none. When a retire archived
 * the ledger already, that copy stays as it is: the abandon finishes as a retire run again does and warns that the reason
 * is not saved. A reason with a line break anywhere, or with nothing but white space, fails before anything is read.
 */
export function abandonTask(context: Context, slug: string | undefined, { reason, ...options }: RetireOptions & { reason: string }, out: Output = consoleOutput): RetireResult {
  if (/[\r\n]/.test(reason)) fail('The reason to abandon a task must be one line.');
  const why = reason.trim();
  if (why === '') fail(`An abandoned task needs a reason: ${ledgerCommand} task abandon <slug> --reason <text>`);
  return settle(context, slug, options, { verb: 'abandon', reason: why }, out);
}

type RetireOptions = { dryRun: boolean; force: boolean };

function settle(context: Context, slug: string | undefined, { dryRun, force }: RetireOptions, command: RetireCommand, out: Output): RetireResult {
  const facts = readRetire(context, slug, command);
  const plan = planRetire(facts, { force });
  const done: string[] = [];
  const warnings: string[] = [];
  const recorded: Output = {
    line: (text) => (done.push(text), out.line(text)),
    warn: (text) => (warnings.push(text), out.warn(text)),
  };
  const relink = plan.actions.flatMap((action) => (action.kind === 'remove-worktree' ? (installedLinksWarning(context, action, command.verb) ?? []) : []));
  for (const warning of [...plan.warnings, ...relink]) recorded.warn(warning);
  if (!dryRun) {
    if (plan.blocked) needsOperator(refusal(plan, force));
    executeRetire(context, plan, recorded);
    const freed = freedLine({ orphans: cleanOrphans(context) });
    if (freed !== undefined) recorded.line(freed);
  }
  const { task, worktree } = plan;
  const archive = plan.actions.flatMap((action) => (action.kind === 'archive' || action.kind === 'already-archived' ? [action.location] : [])).at(0);
  const hint = plan.actions.find((action) => action.kind === 'hint')?.text;
  const { parent } = facts;
  return {
    verb: command.verb,
    slug: task.slug,
    main: facts.ref.main,
    place: task.place === 'backlog' ? 'backlog' : 'active',
    ledger: task.file,
    dryRun,
    blocked: plan.blocked,
    needsForce: plan.blockers.some(isForceable),
    blockers: plan.blockers.map((blocker) => ({ kind: blocker.kind, reason: reasonOf(blocker), forceable: isForceable(blocker) })),
    steps: plan.actions.flatMap((action) => stepText(action) ?? []),
    warnings,
    done,
    ...(archive === undefined ? {} : { archive }),
    ...(worktree === undefined
      ? {}
      : {
          worktree: {
            folder: worktree.folder,
            ...(worktree.state.branch === undefined ? {} : { branch: worktree.state.branch }),
            defaultBranch: worktree.state.defaultBranch,
            ...(worktree.state.ahead === undefined ? {} : { ahead: worktree.state.ahead }),
            dirty: worktree.state.dirty,
            mergedPr: mergedPr(worktree.state),
            merged: isMerged(worktree.state),
            ...(worktree.state.openPr === undefined ? {} : { openPr: worktree.state.openPr }),
          },
        }),
    ...(parent === undefined ? {} : { parent }),
    ...(hint === undefined ? {} : { hint }),
  };
}

/** What `ledger task retire` prints on stdout once it is done; the lines of a retire went out as it ran. */
export const retireText = (result: RetireResult): string => (result.dryRun ? planView(result) : '');

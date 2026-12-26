import { claimClock, claimLedger, inThread, otherClaim } from './claims.js';
import { setLocationBullet } from './edit.js';
import { fail, needsOperator } from './failure.js';
import { exists, isFolder } from './files.js';
import { movedText, parseLedger, type Claim, type Location, type Moved } from './format.js';
import { addWorktree, branchExists, changedFiles, checkoutWorktree, commitOf, commitsAhead, containsCommit, currentBranch, deleteBranchAt, fastForward, fetchBranch, pushBranch, removeLinkedWorktree, removeWorktree, shortCommit, worktrees } from './git.js';
import { samePath, taskWorktree } from './paths.js';
import { addOwnNotes, parseRecord, renderRecord } from './record.js';
import { badRequiresText, hostFit, requiresText } from './requires.js';
import { runClock, runConsole } from './run-io.js';
import { hostProblem, readStorage } from './settings.js';
import type { LedgerStore } from './store.js';
import { syncLedgers } from './sync.js';
import { findTasks, movedHere, namedChildren, notOnThisMachine, type Task } from './tasks.js';
import { liveTask, updateActive, type Context, type Linked } from './write.js';

/** The remote a move pushes the task branch to, and the new host fetches it from. */
const REMOTE = 'origin';

/**
 * What `ledger task move` did: `commit` is the commit of `branch` it pushed, `at` when it handed the record to `to`.
 * `unsynced` is why the store did not sync, so `to` cannot see the move until a later sync gets through. `localStore`
 * says that the store has no remote to sync, as with file or SQLite storage, so `to` sees the move only if it shares it.
 */
export type MoveResult = { slug: string; main: string; ledger: string; from: string; to: string; branch: string; commit: string; at: string; unsynced?: string; localStore?: string };

/** The host label of the host record `name` names, in any case; refused when it is this machine, or no machine has such a record. */
function newHost(store: LedgerStore, slug: string, name: string): string {
  const own = (host: string): boolean => host === store.host || (store.ownHosts?.has(host) ?? false);
  const wanted = name.toLowerCase();
  if (own(wanted)) fail(`${slug} is on ${wanted} already: that is this machine. Name another machine with --to.`);
  const others = store.hosts.list().filter(({ host }) => !own(host));
  const found = others.find(({ host }) => host === wanted);
  if (found !== undefined) return found.host;
  const known = others.length === 0 ? 'No other machine has written a host record yet; each writes one when a session starts there.' : `Known hosts: ${others.map(({ host }) => host).join(', ')}.`;
  return fail(`No machine has the host label "${name}", so ${slug} was not moved. ${known}`);
}

/**
 * Exits 6 when the host record of `host` fails a requirement of `slug` (D86), or its `- requires:` line does not read, as
 * ledger go there would refuse it after the push. A record with no Xcode list is no refusal, as the operator named the
 * host, and the pick leaves it out only as overridable; a warning says so, and ledger go there checks it.
 */
function checkRequirements(store: LedgerStore, slug: string, host: string, { requires = [], badRequires }: Pick<Location, 'requires' | 'badRequires'>): void {
  if (badRequires !== undefined) needsOperator(`${slug} was not moved: ${badRequiresText(badRequires, slug)}`);
  const fit = hostFit(requires, store.hosts.list().find((record) => record.host === host)?.xcode);
  if (fit.status === 'unmet') needsOperator(`${slug} was not moved: by its host record, ${host} does not meet what it requires (${fit.reason}). Move it to a machine that meets it, or install what it needs on ${host}.`);
  if (fit.status === 'unknown') runConsole().error(`warning: the host record of ${host} has no Xcode list, so ${requiresText(requires)}, which ${slug} requires, is not checked before the move. ledger go there checks it.`);
}

/** Why the parent task `task` does not move, for a move to `to`; undefined for a task with no child tasks. */
const parentReason = (task: Task, tasks: Task[], to: string): string | undefined =>
  namedChildren(task, tasks).length === 0
    ? undefined
    : `${task.slug} is a parent task, and a parent does not move. Its work is in its child tasks: move a child instead, with ledger task move <child> --to ${to}`;

/** Refuses a task that has no worktree on this machine to hand over, saying why. */
function checkMovable(task: Task): string {
  const { slug } = task;
  if (task.place === 'backlog') fail(`${slug} is in the backlog, so it has no worktree to move. Start it on the machine that should work on it: ledger go ${slug}`);
  if (task.elsewhere || task.worktree === undefined) fail(notOnThisMachine(task));
  if (task.status === 'parked') fail(`${slug} is parked, so it was not moved. Unpark it first: ledger task unpark ${slug}`);
  if (task.status === 'done') fail(`${slug} is done, so there is nothing to move.`);
  return task.worktree;
}

const dirtyList = (dirty: string[]): string => dirty.map((line) => `  ${line}`).join('\n');

/** Pushes `branch`, which the worktree of `slug` must have checked out with no uncommitted or untracked file; gives its commit. */
function pushTaskBranch(slug: string, worktree: string, branch: string): string {
  const dirty = changedFiles(worktree, '--untracked-files=all') ?? fail(`git cannot read the status of ${worktree}, so ${slug} was not moved.`);
  if (dirty.length > 0) fail(`The worktree ${worktree} has uncommitted or untracked files, so ${slug} was not moved. Commit or remove them, then move it again:\n${dirtyList(dirty)}`);
  const head = currentBranch(worktree) ?? fail(`HEAD is detached in ${worktree}, so ${slug} has no branch to push and was not moved. Check out the branch ${branch}, then move it again.`);
  if (head !== branch) fail(`The worktree ${worktree} is on the branch ${head}, not on ${branch}, the branch the ledger of ${slug} names, so ${slug} was not moved. Check out ${branch} there, then move it again.`);
  const commit = commitOf(worktree, 'HEAD') ?? fail(`The branch ${branch} in ${worktree} has no commit, so ${slug} was not moved.`);
  const pushError = pushBranch(worktree, REMOTE, branch);
  if (pushError !== undefined) fail(`Could not push the branch ${branch} to ${REMOTE}, so ${slug} was not moved: ${pushError}`);
  return commit;
}

/**
 * Syncs git storage now, as ledger go on the new host `to` finds the move only once the store has pushed it; why not,
 * when the sync fails. The move stands either way, and a later sync pushes it. A store with no remote syncs nothing, but
 * a machine that shares it, as on one disk, sees the move at once, so that is a note and no failure.
 */
function pushMove({ paths, store }: Context, to: string): Pick<MoveResult, 'unsynced' | 'localStore'> {
  if (readStorage(paths.home) !== 'git') return { localStore: `This ledger store has no remote to sync, so ${to} sees the move only if it shares this store.` };
  try {
    store.commit?.();
    syncLedgers(paths, () => {}, { quiet: true });
    return {};
  } catch (error) {
    return { unsynced: (error instanceof Error ? error.message : String(error)).split('\n')[0] };
  }
}

const heldElsewhere = (slug: string, host: string, { session, active }: Claim): string =>
  `${slug} was not moved: it is running on ${host}, where session ${session} holds its claim, last active at ${active}. Continue there.`;

/** The note a move leaves under ## Notes, which tells whoever reads the ledger on either machine what to do next. */
const handoverNote = (slug: string, branch: string, { from, at, commit }: Moved, to: string): string =>
  `Moved from ${from} to ${to} at ${at}; branch ${branch} pushed at ${commit}. On ${to}, run ledger go ${slug}.`;

/**
 * Hands the active task `name` to the machine `to`, as only the machine a record names may change it: pushes its branch
 * to origin, then names `to` as its host with a moved mark that `ledger go` there acts on, and syncs the store. Its
 * claim, worktree, thread and environment stay as they are until then. Every check, and the push, comes before the
 * record changes. A task moved here that ledger go has not taken up yet is handed on with no push, as its branch is on
 * origin already at the commit its moved mark names. A parent task is refused: its child tasks move one by one. With
 * `claimsOf`, a live claim of any session but `claimsOf.session` refuses the move too, checked before the push and again
 * as the record changes, so a session that takes the task while its branch is pushed keeps it.
 */
export function moveTask(context: Context, name: string, to: string, { claimsOf }: { claimsOf?: { session: string | undefined } } = {}): MoveResult {
  const { store, paths } = context;
  const { task, ref } = liveTask(context, name);
  const { slug } = task;
  const parent = parentReason(task, findTasks(store), to);
  if (parent !== undefined) fail(parent);
  const arriving = movedHere(store, task) ? task.ledger.location.moved : undefined;
  const source: { worktree: string } | { moved: Moved } = arriving === undefined ? { worktree: checkMovable(task) } : { moved: arriving };
  const from = store.host ?? fail(`${hostProblem(paths.home) ?? 'This machine has no host label.'} A move names the machine it leaves, so ${slug} was not moved.`);
  const refuseClaimed = (claim: Claim | undefined): void => {
    const live = claimsOf === undefined ? undefined : otherClaim(claim, claimsOf.session, claimClock(paths.home));
    if (live !== undefined) fail(heldElsewhere(slug, from, live));
  };
  refuseClaimed(task.ledger.location.claim);
  const host = newHost(store, slug, to);
  checkRequirements(store, slug, host, task.ledger.location);
  const branch = task.ledger.location.branch ?? fail(`${task.file} names no branch, so ${slug} has no branch to push and was not moved.`);
  const commit = 'moved' in source ? source.moved.commit : pushTaskBranch(slug, source.worktree, branch);
  const moved: Moved = { from, at: runClock().now().toISOString(), commit };
  // updateActive, as a task moved here counts as elsewhere until go makes its worktree, which updateLedger refuses.
  const noLocation = (): never => fail(`${task.file} has no ## Location section.`);
  updateActive(context, task, (text) => {
    refuseClaimed(parseLedger(text).location.claim);
    const marked = setLocationBullet(setLocationBullet(text, 'host', host) ?? noLocation(), 'moved', movedText(moved)) ?? noLocation();
    const record = parseRecord(marked);
    addOwnNotes(record, [handoverNote(slug, branch, moved, host)]);
    return renderRecord(record);
  });
  return { ...ref, ledger: task.file, from, to: host, branch, commit, at: moved.at, ...pushMove(context, host) };
}

/**
 * The task `ledger dispatch pick --move` picks a machine for: the active task `name` on this machine, or one a move
 * handed here that ledger go has not taken up, which ledger task move hands on with no push; or one a move already
 * handed to another machine, `movedTo`, as a retried start there moves nothing again; else why there is none, as for a
 * parent task.
 */
export function moveTarget(context: Context, name: string): (Linked & { tasks: Task[]; movedTo?: string }) | { reason: string } {
  const found = { ...liveTask(context, name), tasks: findTasks(context.store) };
  const { task, tasks } = found;
  const parent = parentReason(task, tasks, '<host>');
  if (parent !== undefined) return { reason: parent };
  const { moved, host } = task.ledger.location;
  if (task.place === 'backlog') return { reason: `${task.slug} is in the backlog, so it has no worktree to move. ledger dispatch pick ${task.slug} picks a machine to start it on.` };
  if (movedHere(context.store, task)) return found;
  if (moved !== undefined && host !== undefined) return { ...found, movedTo: host };
  return task.elsewhere ? { reason: notOnThisMachine(task) } : found;
}

export const moveText = ({ slug, main, from, to, branch, commit, unsynced, localStore }: MoveResult): string =>
  [
    `Moved ${slug} from ${from} to ${to}. Branch ${branch} is pushed at ${shortCommit(main, commit) ?? commit.slice(0, 7)}.`,
    ...(localStore === undefined ? [] : [localStore]),
    ...(unsynced === undefined
      ? [`On ${to}, run: ledger go ${slug}`]
      : [`The ledger store did not sync: ${unsynced}`, `${to} cannot see the move until the store syncs. Run ledger store sync here, then on ${to}, run: ledger go ${slug}`]),
  ].join('\n');

/** Deletes `branch` in `main` when it is there; best effort, because it only runs after another failure. */
function dropBranch(main: string, branch: string): void {
  const commit = commitOf(main, `refs/heads/${branch}`);
  if (commit !== undefined) deleteBranchAt(main, branch, commit);
}

/**
 * Makes the worktree `worktree` of `slug` in the checkout `main`, on `branch` as `pushed` has it. A branch of that name
 * here is used when it has no commit `pushed` lacks, and fast-forwarded to it; one with such commits is refused. Gives
 * what removes the worktree again, which a failure here runs itself.
 */
function makeWorktree(slug: string, main: string, worktree: string, branch: string, pushed: string): () => void {
  const reused = branchExists(main, branch);
  if (reused) {
    const ahead = commitsAhead(main, pushed, `refs/heads/${branch}`);
    if (ahead === undefined) fail(`git cannot compare the branch ${branch} in ${main} with ${pushed}, so ${slug} was not started here.`);
    if (ahead > 0) {
      fail(`The branch ${branch} in ${main} has commits that ${pushed} lacks, so ${slug} was not started here. Push, rebase or rename that branch, then run ledger go ${slug} again.`);
    }
  }
  // A branch that was here before stays, fast-forwarded or not, as it holds no commit the pushed one lacks.
  const undo = (): void => (reused ? void removeLinkedWorktree(main, worktree, true) : removeWorktree(main, worktree, branch));
  const made = reused ? checkoutWorktree(main, worktree, branch) : addWorktree(main, worktree, branch, pushed);
  if (made !== undefined) {
    // git can fail after it made the worktree, as when a post-checkout hook fails. With no folder, git worktree add -b can
    // still have made the branch, as it makes the branch before it checks the folder.
    if (exists(worktree)) undo();
    else if (!reused) dropBranch(main, branch);
    fail(`Could not make the worktree ${worktree}, so ${slug} was not started here: ${made}`);
  }
  const forwarded = reused ? fastForward(worktree, pushed) : undefined;
  if (forwarded !== undefined) {
    undo();
    fail(`Could not fast-forward ${branch} in ${worktree} to ${pushed}: ${forwarded}`);
  }
  return undo;
}

/** The linked worktree of `main`, at any path, that has `branch` checked out; the main checkout is never a task's worktree. */
const keptWorktree = (main: string, branch: string): string | undefined =>
  worktrees(main).find((each) => each.branch === branch && !samePath(each.path, main) && isFolder(each.path))?.path;

/**
 * Takes up `worktree`, which this machine kept when the task `slug` moved away and now comes back: it must be a worktree
 * of `main` on `branch` with no uncommitted or untracked file and no commit `pushed` lacks, and is fast-forwarded to
 * `pushed`. Any other folder there is refused.
 */
function takeUpWorktree(slug: string, main: string, worktree: string, branch: string, pushed: string): void {
  const again = `then run ledger go ${slug} again`;
  if (!worktrees(main).some((each) => each.branch === branch && samePath(each.path, worktree))) {
    fail(`The folder ${worktree} already exists and is not a worktree of ${main} on the branch ${branch}, so ${slug} cannot get its worktree there. Move it away, ${again}.`);
  }
  const dirty = changedFiles(worktree, '--untracked-files=all') ?? fail(`git cannot read the status of ${worktree}, so ${slug} was not started here.`);
  if (dirty.length > 0) fail(`The worktree ${worktree} has uncommitted or untracked files, so ${slug} was not started here. Commit, move or remove them, ${again}:\n${dirtyList(dirty)}`);
  const ahead = commitsAhead(worktree, pushed);
  if (ahead === undefined) fail(`git cannot compare the branch ${branch} in ${worktree} with ${pushed}, so ${slug} was not started here.`);
  if (ahead > 0) fail(`The branch ${branch} in ${worktree} has commits that ${pushed} lacks, so ${slug} was not started here. Push or rebase them, ${again}.`);
  const forwarded = fastForward(worktree, pushed);
  if (forwarded !== undefined) fail(`Could not fast-forward ${branch} in ${worktree} to ${pushed}, so ${slug} was not started here: ${forwarded}`);
}

/**
 * Gives `task`, which another machine moved here, its worktree in the checkout `main`, on its branch as the move pushed
 * it, fetched first; refused when the fetched branch lacks the commit the move names. A worktree of `main` on that branch,
 * which this machine kept from an earlier stay of the task, is taken up again at its path; else one is made. Then one
 * record write names the worktree, main, and the T3 thread and environment of this command, removes the moved mark, and
 * with `session` known takes over the claim, which the machine the task left kept. With no session, that claim stays. A
 * failed write removes a worktree it made.
 */
export function arriveMoved(context: Context, task: Task, main: string, session: string | undefined): { worktree: string; branch: string; tookOverFrom?: Claim } {
  const { slug, file, ledger } = task;
  const branch = ledger.location.branch ?? fail(`${file} names no branch, so ${slug} cannot get its worktree here.`);
  const fetchError = fetchBranch(main, REMOTE, branch, { prompt: false });
  if (fetchError !== undefined) fail(`Could not fetch the branch ${branch} of ${slug} from ${REMOTE} in ${main}: ${fetchError}`);
  const pushed = `${REMOTE}/${branch}`;
  const { moved } = ledger.location;
  if (moved !== undefined && !containsCommit(main, pushed, moved.commit)) {
    fail(`${pushed} does not have the commit ${moved.commit} that the move of ${slug} from ${moved.from} names, so ${slug} was not started here. Push that commit to the branch ${branch} from a machine that has it, then run ledger go ${slug} again.`);
  }
  const kept = keptWorktree(main, branch);
  const worktree = kept ?? taskWorktree(main, slug);
  const takenUp = kept !== undefined || exists(worktree);
  const holder = takenUp ? context.store.active.byWorktree(worktree) : undefined;
  if (holder !== undefined && (holder.repo !== task.repo || holder.slug !== task.name)) {
    fail(`The worktree ${worktree} on the branch ${branch} is the worktree of the task ${holder.slug}, so ${slug} was not started here. Two tasks cannot share a worktree.`);
  }
  if (takenUp) takeUpWorktree(slug, main, worktree, branch, pushed);
  const undo = takenUp ? undefined : makeWorktree(slug, main, worktree, branch, pushed);
  // The thread and environment named the machine the task left; inThread names this one's, when it runs in T3.
  const bullets: [string, string | undefined][] = [['worktree', worktree], ['main', main], ['moved', undefined], ['thread', undefined], ['environment', undefined]];
  const arrived = (text: string): string => bullets.reduce((each, [name, value]) => setLocationBullet(each, name, value) ?? fail(`${file} has no ## Location section.`), text);
  try {
    if (session === undefined) {
      updateActive(context, task, (text) => inThread(arrived(text)));
      return { worktree, branch };
    }
    const { tookOverFrom } = claimLedger(context, task, session, { takeOver: true }, arrived);
    return { worktree, branch, ...(tookOverFrom === undefined ? {} : { tookOverFrom }) };
  } catch (error) {
    undo?.();
    throw error;
  }
}

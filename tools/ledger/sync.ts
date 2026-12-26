import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { taskOfClonePath } from './activity-log.js';
import {
  ancestry,
  ASK_THE_OPERATOR,
  branchOf,
  checkFinished,
  clearLeftoverRebase,
  clearStatus,
  clonePaths,
  cloneGit,
  cloneProblem,
  clearsByItself,
  commitChanges,
  committingGit,
  conflictedFiles,
  countOf,
  GITIGNORE,
  type GitRun,
  HOST_TRAILER,
  installGitignore,
  installHook,
  isAncestor,
  isKnownFormat,
  isLabelFile,
  isMeterLog,
  MARKER,
  METER,
  markerFormat,
  markerText,
  must,
  NETWORK_TIMEOUT_MS,
  notLedgers,
  nulSeparated,
  readStatus,
  recordProblem,
  redacted,
  refExists,
  remoteGit,
  repairHook,
  restoreFromHead,
  setUpClone,
  shownPaths,
  SyncProblem,
  takeSyncNumber,
  thisHostOf,
  unique,
  unsafeChanges,
  unsafeEntries,
  withCloneLock,
} from './clone.js';
import { fail, Failure, NEEDS_OPERATOR, needsOperator } from './failure.js';
import { isFolder, isTaken, writeAtomic } from './files.js';
import { checkedFleetSettings, FLEET_FILE, fleetSettingsJson, later, type FleetSettings } from './fleet.js';
import { gh } from './git.js';
import { earlier, labelColourJson, parseLabelColour, type LabelColour } from './labels.js';
import { withLockIfFree } from './lock.js';
import { realPath, type LedgerPaths } from './paths.js';
import { mergeCreated, mergeRecords } from './record-merge.js';
import { parseRecord, readRecordJson, readStoredRecord, recordJson, renderRecord, validateRecord, type TaskRecord } from './record.js';
import { runActivity, runClock } from './run-io.js';
import { ADDED_LINES_LOG, CHANGED_PATHS_LOG, MESSAGES_LOG, messageLocations, secretLocations } from './secret-scan.js';
import { isHostLabel, ownHosts, readStorage, validHost } from './settings.js';
import { readable } from './store.js';
import { newestCopyFirst, revivedCopy } from './tasks.js';
import { plural } from './views.js';

type Line = (text: string) => void;

const OWNER = '[A-Za-z0-9][A-Za-z0-9-]{0,38}';
const NAME = '[A-Za-z0-9_.-]+';
const GITHUB_URL = new RegExp(`^(?:https://(?:[A-Za-z0-9._~-]+(?::[^@/?#\\s:]+)?@)?github\\.com/|ssh://git@github\\.com/|git@github\\.com:)(${OWNER})/(${NAME})$`);

/**
 * github.com/<owner>/<repo> of a plain github.com URL: https, with a user name and password at most, or ssh as the user
 * git. Undefined for any other URL, also for one with a port, a query, a fragment or a path past the repository.
 */
export function githubRepo(url: string): string | undefined {
  const [, owner, name] = GITHUB_URL.exec(url) ?? [];
  const repo = name?.replace(/\.git$/, '');
  return owner === undefined || repo === undefined || /^\.*$/.test(repo) ? undefined : `github.com/${owner}/${repo}`;
}

const STOPPED = 'ledger store sync init stopped, and changed nothing';

type RepoView = { visibility?: unknown; isEmpty?: unknown };

let ghWaitMs = 30_000;

/** For tests only: how long the privacy check waits for gh. A module the tests preload calls it. */
export function limitGhWaitForTests(ms: number): void {
  ghWaitMs = ms;
}

/**
 * Why gh does not confirm that a repository is private, as the end of a sentence, redacted, and the exit code: a gh that
 * failed for a reason a retry may clear exits 1, anything else needs the operator.
 */
type NotPrivate = { reason: string; exitCode: number };

/** The `fields` gh gives for `repo`, or why gh gave none. */
function viewRepo(paths: LedgerPaths, repo: string, fields: string, deadline?: number): { view: RepoView } | NotPrivate {
  // At least 1 ms: a timeout of 0 is none.
  const timeoutMs = deadline === undefined ? ghWaitMs : Math.max(1, Math.min(ghWaitMs, deadline - Date.now()));
  const answer = gh(paths.home, ['repo', 'view', repo, '--json', fields], { timeoutMs });
  if (!answer.ok) {
    const reason = redacted(`it asks gh whether ${repo} is private, and ${answer.error}. Install gh and run gh auth login, then try again.`);
    return { reason, exitCode: answer.unusable === undefined ? 1 : NEEDS_OPERATOR };
  }
  try {
    const view: unknown = JSON.parse(answer.stdout);
    return { view: typeof view === 'object' && view !== null ? view : {} };
  } catch {
    // Not JSON: the same as an answer without the fields.
    return { view: {} };
  }
}

/** Why `visibility` is not that of a private repository; undefined when it is. */
function notPrivateBecause(repo: string, { visibility }: RepoView): NotPrivate | undefined {
  if (visibility === 'PRIVATE') return undefined;
  const is = typeof visibility === 'string' ? visibility : 'of a visibility gh did not name';
  return { reason: redacted(`${repo} is ${is}, not PRIVATE. Ledgers hold notes about your work, so git storage pushes only to a private repository.`), exitCode: NEEDS_OPERATOR };
}

/** Why gh does not confirm that `repo` is private; undefined when it does. */
function notPrivate(paths: LedgerPaths, repo: string, deadline?: number): NotPrivate | undefined {
  const answer = viewRepo(paths, repo, 'visibility', deadline);
  return 'reason' in answer ? answer : notPrivateBecause(repo, answer.view);
}

/** Kept in the clone's own git config: when gh last said which repository is private. */
const CHECKED = 'ledger.checkedPrivate';
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Asks gh whether `repo` is still private; with `daily`, only when no check said so in the last day, or a later check
 * said it is not.
 */
function checkPrivate(paths: LedgerPaths, clone: string, repo: string, daily: boolean, deadline?: number): void {
  const { notPrivate: marker } = clonePaths(paths);
  const [at, checked] = cloneGit(clone, ['config', '--get', CHECKED], { deadline }).stdout.trim().split(' ');
  // The marker also covers an earlier check that git could not remove from the clone config.
  if (daily && checked === repo && runClock().now().getTime() - Number(at) < DAY_MS && !isTaken(marker)) return;
  // Written before gh is asked, so an answer that it is not private is never lost to a write that fails after it.
  let asking: string;
  try {
    asking = mark(marker, repo);
  } catch (error) {
    throw new SyncProblem(
      'private',
      redacted(`Nothing was pulled or pushed: ledger could not write ${paths.tilde(marker)}, which keeps later syncs from pushing should gh say ${repo} is not private, so it did not ask gh: ${(error as Error).message}`),
    );
  }
  const unconfirmed = notPrivate(paths, repo, deadline);
  if (unconfirmed === undefined) {
    return withCloneLock(
      clone,
      () => {
        must(cloneGit(clone, ['config', CHECKED, `${runClock().now().getTime()} ${repo}`], { deadline }));
        // Another text is from a check that started later, whose answer this older one must not undo.
        if (isTaken(marker) && readFileSync(marker, 'utf8') === asking) rmSync(marker, { force: true });
      },
      { waitMs: waitUntil(deadline) },
    );
  }
  try {
    mark(marker, repo);
  } catch {
    // Harmless: the marker written before gh was asked still blocks the cache.
  }
  const forget = (): GitRun => cloneGit(clone, ['config', '--unset-all', CHECKED]);
  let forgot: GitRun;
  try {
    forgot = withCloneLock(clone, forget);
  } catch {
    // Without the lock all the same: a background sync would otherwise trust the earlier check for up to a day.
    forgot = forget();
  }
  const kept = cloneGit(clone, ['config', '--get-all', CHECKED]).ok ? `\nGit could not remove the earlier check that it is private from the git config of ${paths.tilde(clone)}: ${forgot.stderr}` : '';
  throw new SyncProblem('private', `Nothing was pulled or pushed: ${unconfirmed.reason}${kept}`, unconfirmed.exitCode);
}

/** Writes the not-private marker with a text no other check writes, and gives that text. */
function mark(marker: string, repo: string): string {
  const text = `${JSON.stringify({ repo, at: runClock().now().toISOString(), check: randomUUID() })}\n`;
  writeAtomic(marker, text);
  return text;
}

type Remote = { url: string; shown: string; repo: string };

let testRemote: string | undefined;

/**
 * For tests only: the one local bare repository that a URL rewrite may send the checked URL to. A module the tests
 * preload calls it; no argument or environment variable of ledger reaches it.
 */
export function allowRemoteForTests(bare: string): void {
  testRemote = bare;
}

/**
 * The URLs git fetches `url` from and pushes it to, as it rewrites them: by the longest url.<base>.insteadOf prefix, and
 * for a push by the longest pushInsteadOf prefix first.
 */
function rewrites(clone: string, url: string, deadline?: number): string[] {
  // "url.<base>.insteadof\n<prefix>", NUL-separated; exit 1 when there is none.
  const entries = nulSeparated(cloneGit(clone, ['config', '-z', '--get-regexp', '^url\\..*\\.(push)?insteadof$'], { deadline }).stdout).map((entry) => {
    const [key, prefix = ''] = entry.split(/\n(.*)/s);
    const push = key.endsWith('.pushinsteadof');
    return { push, base: key.slice('url.'.length, key.length - (push ? '.pushinsteadof' : '.insteadof').length), prefix };
  });
  const rewrite = (push: boolean): string | undefined => {
    // A stable sort, so of two prefixes as long, the first in the config wins, as in git.
    const [longest] = entries.filter((entry) => entry.push === push && url.startsWith(entry.prefix)).sort((a, b) => b.prefix.length - a.prefix.length);
    return longest && `${longest.base}${url.slice(longest.prefix.length)}`;
  };
  const fetched = rewrite(false) ?? url;
  return [fetched, rewrite(true) ?? fetched];
}

/**
 * The URL of origin, which every sync fetches from and pushes to by itself, so a pushurl is never used. Git may still
 * rewrite it with url.<base>.insteadOf or pushInsteadOf; a rewrite to anything but the same GitHub repository stops
 * the sync.
 */
function checkedRemote(clone: string, deadline?: number): Remote {
  const url = cloneGit(clone, ['config', '--get', 'remote.origin.url'], { deadline }).stdout.trim();
  const shown = redacted(url);
  const repo = githubRepo(url);
  if (repo === undefined) {
    throw new SyncProblem('private', `The origin of ${clone} is ${shown || 'not set'}, not a plain github.com URL, so nothing was pulled or pushed. Only for GitHub can gh check that the repository is private.`);
  }
  for (const resolved of rewrites(clone, url, deadline)) {
    const same = resolved === url || githubRepo(resolved)?.toLowerCase() === repo.toLowerCase() || (testRemote !== undefined && resolved === testRemote);
    if (!same) {
      throw new SyncProblem(
        'private',
        `Your git config rewrites ${shown} to ${redacted(resolved)} with url.<base>.insteadOf or pushInsteadOf, so nothing was pulled or pushed: git storage talks only to the repository gh checked. Remove that rewrite, then run ledger store sync.`,
      );
    }
  }
  return { url, shown, repo };
}

/**
 * `ledger store sync init <url>`: checks with gh that the GitHub repository is private, and clones it to ~/.claude/ledger-data.
 * An empty repository, one with no refs at all, gets the marker and the .gitignore, pushed at once; a repository with
 * the marker and nothing ledger would not write is used as it is; any other repository is refused, and its clone
 * removed. Only one init runs at a time. The storage setting stays as it is.
 */
export function initSync(paths: LedgerPaths, url: string, line: Line): void {
  const repo =
    githubRepo(url) ??
    fail(
      `${STOPPED}: ${redacted(url)} is not a plain github.com URL, such as https://github.com/<owner>/<repo>.git or git@github.com:<owner>/<repo>.git. Only for GitHub can gh check that the repository is private.`,
    );
  const { clone, init } = clonePaths(paths);
  mkdirSync(path.dirname(clone), { recursive: true });
  const ran = withLockIfFree(init, () => initLocked(paths, url, repo, line), { keepWhileRunning: true });
  if (ran === 'busy') fail(`${STOPPED}: another ledger store sync init is running. Let it finish, and run ledger store sync init again if it fails.`);
}

function initLocked(paths: LedgerPaths, url: string, repo: string, line: Line): void {
  const answer = viewRepo(paths, repo, 'visibility,isEmpty');
  const unconfirmed = 'reason' in answer ? answer : notPrivateBecause(repo, answer.view);
  if (unconfirmed !== undefined) fail(`${STOPPED}: ${unconfirmed.reason}`, unconfirmed.exitCode);
  const { isEmpty } = 'view' in answer ? answer.view : {};
  if (typeof isEmpty !== 'boolean') fail(`${STOPPED}: gh did not say whether ${redacted(repo)} is empty. Update gh, then try again.`);
  const { clone } = clonePaths(paths);
  if (isTaken(clone)) return checkExisting(paths, url, line);
  const [shown, where] = [redacted(url), paths.tilde(clone)];
  const listed = remoteGitOutsideRepositories(['ls-remote', url]);
  if (!listed.ok) fail(`${STOPPED}: git ls-remote of ${shown} failed: ${listed.stderr}`);
  // Nothing is checked out before its tree is checked.
  const cloned = remoteGitOutsideRepositories(['clone', '--quiet', '--no-checkout', '--', url, clone]);
  if (!cloned.ok) {
    rmSync(clone, { recursive: true, force: true });
    fail(`${STOPPED}: git clone of ${shown} failed: ${cloned.stderr}`);
  }
  let empty: boolean;
  try {
    checkedRemote(clone);
    empty = listed.stdout.trim() === '' && cloneGit(clone, ['for-each-ref', '--count=1']).stdout.trim() === '';
    if (empty !== isEmpty) {
      const [says, finds] = isEmpty ? ['empty', 'commits'] : ['not empty', 'no commits'];
      fail(`${STOPPED}: gh says ${redacted(repo)} is ${says}, but git finds ${finds} at ${shown}. Check that the URL names the repository you mean, then try again.`);
    }
    if (empty) writeLayout(clone);
    else checkOut(clone, shown);
    // git clone copies a template that the git config names, and with it a .git/hooks that may be a symbolic link.
    const problem = cloneProblem(clone);
    if (problem !== undefined) fail(`${STOPPED}: ${where} is a clone of ${shown}, but ${problem}.`);
    withCloneLock(clone, () => {
      installHook(clone, thisHostOf(paths.home));
      must(cloneGit(clone, ['config', CHECKED, `${runClock().now().getTime()} ${repo}`]));
      if (empty) commitChanges(clone, { message: 'Set up git storage for ledgers' });
    });
  } catch (error) {
    rmSync(clone, { recursive: true, force: true });
    throw error;
  }
  if (!empty) return line(`Set up git storage in ${where} from ${shown}.`);
  try {
    syncLedgers(paths, () => {}, { daily: true });
  } catch (error) {
    fail(`Set up git storage in ${where}, but its first push to ${shown} failed: ${(error as Error).message}\nRun ledger store sync to push it.`, error instanceof Failure ? error.exitCode : 1);
  }
  cloneGit(clone, ['branch', '--quiet', '--set-upstream-to=origin/main']);
  line(`Set up git storage in ${where} and pushed its layout to ${shown}.`);
  line('ledger store migrate --to git copies your ledgers into it and switches to git storage.');
}

/**
 * git that talks to the remote from an empty folder outside every repository, so that only the global and system git
 * config apply, as in the clone that checkedRemote checks; the config of a repository such as ~/.claude cannot rewrite
 * the URL.
 */
function remoteGitOutsideRepositories(args: string[]): GitRun {
  const folder = realpathSync(mkdtempSync(path.join(tmpdir(), 'ledger-sync-init-')));
  try {
    return remoteGit(folder, args, { env: { GIT_CEILING_DIRECTORIES: path.dirname(folder) } });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** An empty repository on branch main, with what ledger store sync init writes; a path that is there already throws. */
function writeLayout(clone: string): void {
  must(cloneGit(clone, ['symbolic-ref', 'HEAD', 'refs/heads/main']));
  for (const folder of ['backlog', 'active', 'archive']) mkdirSync(path.join(clone, folder));
  writeFileSync(path.join(clone, MARKER), markerText(), { flag: 'wx' });
  writeFileSync(path.join(clone, '.gitignore'), GITIGNORE, { flag: 'wx' });
}

/**
 * Checks out the default branch of a repository that is not empty, once it holds only ledgers and the marker, and makes
 * the backlog, active and archive folders, which git does not keep while they hold no ledger.
 */
function checkOut(clone: string, shown: string): void {
  const noMarker = `${STOPPED} on the remote: ${shown} has commits but no ${MARKER} file at the root of its default branch, so it holds no ledgers. Use an empty private repository, or one that ledger store sync init set up.`;
  if (!refExists(clone, `HEAD:${MARKER}`)) fail(noMarker);
  const unsafe = unique([...unsafeEntries(clone, 'HEAD'), ...unsafeChanges(clone, ['HEAD'])]);
  if (unsafe.length > 0) needsOperator(`${STOPPED}: the history of ${shown} holds ${shownPaths(unsafe)}. Ledger checks out only ledgers and its marker, as plain files: no symbolic link, executable file or other path.`);
  must(cloneGit(clone, ['reset', '--quiet', '--hard', 'HEAD']));
  if (!isKnownFormat(markerFormat(clone))) fail(`${STOPPED} on the remote: the ${MARKER} file of ${shown} names a format this ledger does not know. Update ledger, then try again.`);
  for (const folder of ['backlog', 'active', 'archive']) mkdirSync(path.join(clone, folder), { recursive: true });
}

/** A second init on the clone of the same URL only writes the pre-push hook again; anything else at the clone's place is refused. */
function checkExisting(paths: LedgerPaths, url: string, line: Line): void {
  const { clone } = clonePaths(paths);
  const [where, shown] = [paths.tilde(clone), redacted(url)];
  const top = isFolder(path.join(clone, '.git')) ? cloneGit(clone, ['rev-parse', '--show-toplevel']) : undefined;
  if (top !== undefined && !top.ok) fail(`${STOPPED}: git could not read ${where}: ${top.stderr || 'no error text'}`);
  const isClone = top?.stdout.trim() === realPath(clone);
  const origin = isClone ? cloneGit(clone, ['config', '--get', 'remote.origin.url']) : undefined;
  // git config --get exits 1, silently, for a key that is not set; it exits 1 with an error, or another code, when it
  // cannot read the config.
  const unset = origin?.status === 1 && origin.stderr.trim() === '';
  if (origin !== undefined && !origin.ok && !unset) fail(`${STOPPED}: git could not read the origin of ${where}: ${origin.stderr || 'no error text'}`);
  const configured = origin?.ok ? origin.stdout.trim() : '';
  if (configured !== url) {
    const what = configured === '' ? 'is not a clone of it' : `is a clone of ${redacted(configured)}`;
    needsOperator(`${STOPPED}: ${where} already exists and ${what}, not of ${shown}. Move ${where} away, or run ledger store sync init with the URL it was set up with.`);
  }
  const problem = cloneProblem(clone);
  if (problem !== undefined) fail(`${STOPPED}: ${where} is a clone of ${shown}, but ${problem}.`);
  repairHook(clone, thisHostOf(paths.home));
  line(`Git storage in ${where} is already set up for ${shown}; nothing changed.`);
}

export type SyncOptions = {
  /** Ask gh whether the repository is private only when no check said so in the last day, as a background sync does. */
  daily?: boolean;
  /** Print no warning, as for `ledger store sync --quiet`. */
  quiet?: boolean;
  /** A time from Date.now() by which the sync ends, its waits for locks and gh included, as a start's reservation needs. */
  deadline?: number;
};

/** How long a lock may be waited for by `deadline`; undefined, the default wait, without one. */
const waitUntil = (deadline: number | undefined): number | undefined => (deadline === undefined ? undefined : Math.max(0, deadline - Date.now()));

/**
 * `ledger store sync`: checks that origin is the private GitHub repository it was, commits the ledgers, pulls with a rebase,
 * checks the commits to push, and pushes them. A problem is recorded in ~/.claude/ledger-data.status.json and thrown; a
 * sync that gets through removes that file, unless a sync that started later wrote it.
 */
export function syncLedgers(paths: LedgerPaths, line: Line, { daily = false, quiet = false, deadline }: SyncOptions = {}): void {
  const clone = setUpClone(paths);
  const number = takeSyncNumber(paths, { waitMs: waitUntil(deadline) });
  try {
    const remote = checkedRemote(clone, deadline);
    checkPrivate(paths, clone, remote.repo, daily, deadline);
    repairHook(clone, thisHostOf(paths.home));
    syncClone({ clone, where: paths.tilde(clone), remote, line, host: validHost(paths.home), ownHosts: ownHosts(paths.home), warn: quiet ? () => {} : undefined }, deadline);
    clearStatus(paths, number);
  } catch (error) {
    if (error instanceof Failure) recordProblem(paths, error instanceof SyncProblem ? error : new SyncProblem('git', error.message), number, { waitMs: waitUntil(deadline) });
    throw error;
  }
}

/**
 * `ledger store sync --quiet`, which a command that wrote starts in the background. One runs at a time: one that starts
 * while another runs leaves a note and exits at once, and the running one syncs once more for it, also after a sync
 * that failed. It throws when its last sync failed.
 */
export function syncInBackground(paths: LedgerPaths): void {
  setUpClone(paths);
  const { background, pending } = clonePaths(paths);
  writeFileSync(pending, '');
  let failure: { error: unknown } | undefined;
  while (isTaken(pending)) {
    const ran = withLockIfFree(
      background,
      () => {
        rmSync(pending, { force: true });
        try {
          syncLedgers(paths, () => {}, { daily: true, quiet: true });
          failure = undefined;
        } catch (error) {
          failure = { error };
        }
      },
      { keepWhileRunning: true },
    );
    if (ran === 'busy') break;
  }
  if (failure !== undefined) throw failure.error;
}

/**
 * `host` is this machine's host label, and `ownHosts` the labels it stamped before: a sync commits no change of an
 * active record that names another host. `warn` says that such a change was put back, or that a lock a stopped git left
 * was removed; on stderr by default.
 */
type Sync = { clone: string; where: string; remote: Remote; line: Line; host: string | undefined; ownHosts: ReadonlySet<string>; warn?: Line };

/** Two syncs that start together push the same commits; one more try covers a remote that moved in between. */
const PUSH_TRIES = 3;

function syncClone(sync: Sync, deadline?: number): void {
  const { clone, remote, line, host, warn } = sync;
  const locked = <T>(work: () => T): T => withCloneLock(clone, work, { waitMs: waitUntil(deadline) });
  // Under the lock, so no other sync leaves unfinished work between the check and the write of the .gitignore.
  locked(() => {
    checkFinished(clone, deadline, warn);
    installGitignore(clone);
  });
  const branch = branchOf(clone, deadline);
  const upstream = `refs/remotes/origin/${branch}`;
  // Before the fetch, so the ledgers are committed here even when the remote cannot be reached.
  locked(() => commitChanges(clone, { host, ownHosts: sync.ownHosts, warn, deadline }));
  for (let tries = 1; ; tries++) {
    // The network runs outside the lock, in the download of the fetch and in the push, so a slow remote holds up no write.
    const { base, head, count } = withFetched(sync, upstream, deadline, (base) => {
      commitChanges(clone, { host, ownHosts: sync.ownHosts, warn, deadline });
      rebaseOnto(sync, { upstream, incoming: base }, deadline);
      return { base, ...checkedOutgoing(sync, base, branch) };
    });
    if (count === 0) return line(`Nothing to push: ${remote.shown} has every ledger commit.`);
    const pushed = remoteGit(clone, ['push', '--quiet', '--no-follow-tags', remote.url, `${head}:refs/heads/${branch}`], { deadline });
    if (pushed.ok) {
      // The default wait, past the deadline too: the push landed, so giving up here would report a sync that worked as failed.
      withCloneLock(clone, () => moveForward(clone, upstream, head));
      return line(`Pushed ${plural(count, 'commit')} to ${remote.shown}.`);
    }
    const now = withFetched(sync, upstream, deadline, (tip) => tip);
    if (now !== '' && isAncestor(clone, head, now)) return line(`Nothing to push: ${remote.shown} has every ledger commit.`);
    if (now === base || tries === PUSH_TRIES) {
      throw new SyncProblem('push', `git push to ${remote.shown} failed, so the ledger commits stay in ${sync.where}, not pushed.\n${pushed.stderr}`);
    }
  }
}

/**
 * `pushed`: the remote holds `commit`, at `tip`, which is `commit` itself or, after a push whose reply was lost, a
 * later commit another writer pushed on it. `moved`: the remote moved on from `base` to `tip` and holds no `commit`.
 * `rejected`: the remote, or this clone's pre-push hook, refused the push and the remote is still at `base`. `unknown`:
 * the push failed, and may have landed or land yet.
 */
export type TipPush = { kind: 'pushed'; tip: string } | { kind: 'moved'; tip: string } | { kind: 'rejected'; reason: string } | { kind: 'unknown'; reason: string };

/** A push that git, the remote or this clone's pre-push hook refused, as git's stderr shows it. */
const REFUSED = /^\s*! \[(?:rejected|remote rejected)\]|^ledger pre-push:/m;

/**
 * The remote of git storage for a commit that must land as made or not at all, as a mailbox record must (LLP 0004 "At
 * most once per start id"), checked once as a sync checks it. Each call ends by `deadline`, its lock waits included.
 * `fetch` fetches the remote's branch (withFetched) and gives its tip, '' when the remote has none. `push` pushes
 * `commit`, which its caller built on `base`, the tip `fetch` gave: a plain push, which the remote takes only as a
 * fast-forward, with no lock held through it, so writes here go on meanwhile; nothing in the clone changes but its
 * remote-tracking ref.
 */
export function remoteTip(paths: LedgerPaths, deadline: number): { fetch: () => string; push: (commit: string, base: string) => TipPush } {
  const clone = setUpClone(paths);
  const remote = checkedRemote(clone, deadline);
  checkPrivate(paths, clone, remote.repo, true, deadline);
  const sync: Sync = { clone, where: paths.tilde(clone), remote, line: () => {}, host: validHost(paths.home), ownHosts: ownHosts(paths.home) };
  const branch = branchOf(clone, deadline);
  const upstream = `refs/remotes/origin/${branch}`;
  const fetched = (): string => withFetched(sync, upstream, deadline, (tip) => tip);
  const push = (commit: string, base: string): TipPush => {
    checkedOutgoing(sync, base, branch, commit);
    const pushed = remoteGit(clone, ['push', '--quiet', '--no-follow-tags', remote.url, `${commit}:refs/heads/${branch}`], { deadline });
    if (pushed.ok) {
      try {
        withCloneLock(clone, () => moveForward(clone, upstream, commit), { waitMs: waitUntil(deadline) });
      } catch (error) {
        // The push landed; the next fetch moves the ref all the same.
        if (!(error instanceof Failure)) throw error;
      }
      return { kind: 'pushed', tip: commit };
    }
    let now: string;
    try {
      now = fetched();
    } catch (error) {
      if (!(error instanceof Failure)) throw error;
      return { kind: 'unknown', reason: `git push to ${remote.shown} failed, and the remote could not be read after it: ${error.message.split('\n')[0]}` };
    }
    if (now === '') return { kind: 'unknown', reason: `git push to ${remote.shown} failed, and the branch is gone from it since, so whether it took the push is not known` };
    const holds = ancestry(clone, commit, now, deadline);
    if (typeof holds === 'object') return { kind: 'unknown', reason: `git push to ${remote.shown} failed, and git could not tell whether the remote took it: ${holds.stderr || 'no error text'}` };
    if (holds) return { kind: 'pushed', tip: now };
    if (now !== base) return { kind: 'moved', tip: now };
    // A remote seen unchanged may yet take a push that timed out or lost its connection; only a refusal is final.
    if (REFUSED.test(pushed.stderr)) return { kind: 'rejected', reason: `${remote.shown} refused the push: ${pushed.stderr.trim().split('\n')[0]}` };
    return { kind: 'unknown', reason: `git push to ${remote.shown} failed, and may land all the same: ${pushed.stderr.split('\n')[0] || 'no error text'}` };
  };
  return { fetch: fetched, push };
}

/**
 * Moves `ref` to `commit` when that is a step forward: a fetch while the push ran may have moved it past `commit`
 * already. Call it under the clone lock.
 */
function moveForward(clone: string, ref: string, commit: string): void {
  const now = cloneGit(clone, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).stdout.trim();
  if (now === '' || isAncestor(clone, now, commit)) cloneGit(clone, ['update-ref', ref, commit, now]);
}

/** Commits by branch name. */
type Tips = ReadonlyMap<string, string>;

const TRACKING = 'refs/remotes/origin/';

/** Refs of one linked worktree, which git keeps in that worktree's folder alone. */
const DOWNLOADED = 'refs/worktree/heads/';

/** The commit of each ref under `prefix`, by its name without it; a symbolic ref, as origin/HEAD, names no branch of the remote. */
function tipsUnder(clone: string, prefix: string, deadline?: number, gitDir?: string): Tips {
  const listed = must(cloneGit(clone, [...(gitDir === undefined ? [] : [`--git-dir=${gitDir}`]), 'for-each-ref', '--format=%(objectname) %(refname) %(symref)', prefix], { deadline }));
  return new Map(
    listed.split('\n').flatMap((line) => {
      const [commit, ref, symbolic] = line.split(' ');
      return ref === undefined || symbolic !== '' ? [] : [[ref.slice(prefix.length), commit] as const];
    }),
  );
}

const sameTips = (a: Tips, b: Tips): boolean => a.size === b.size && [...a].every(([branch, commit]) => b.get(branch) === commit);

const DOWNLOAD_FOLDER = 'ledger-fetch-';

/** Longer than the network calls of a download may take together, so an older folder was left by a process that was stopped. */
const DOWNLOAD_STALE_MS = 4 * NETWORK_TIMEOUT_MS;

/**
 * Runs `work` with a new git folder in the clone's .git/worktrees, which shares the clone's objects and config and keeps
 * refs and lock files of its own, and removes it after. It names no worktree, so git worktree list leaves it out, and it
 * is locked, so git worktree prune leaves it alone.
 */
function withDownloadFolder<T>(clone: string, work: (gitDir: string) => T): T {
  const worktrees = path.join(clone, '.git', 'worktrees');
  mkdirSync(worktrees, { recursive: true });
  for (const name of readdirSync(worktrees).filter((each) => each.startsWith(DOWNLOAD_FOLDER))) {
    const left = path.join(worktrees, name);
    const stat = lstatSync(left, { throwIfNoEntry: false });
    if (stat !== undefined && Date.now() - stat.mtimeMs > DOWNLOAD_STALE_MS) rmSync(left, { recursive: true, force: true });
  }
  const gitDir = mkdtempSync(path.join(worktrees, DOWNLOAD_FOLDER));
  try {
    writeFileSync(path.join(gitDir, 'locked'), 'ledger downloads into this folder\n');
    writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    // No branch of the clone, which git would then hold as checked out here.
    writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/worktree/none\n');
    // Where a clone keeps its refs in reftables, git asks for the folder of these.
    if (isTaken(path.join(clone, '.git', 'reftable'))) for (const name of ['refs', 'reftable']) mkdirSync(path.join(gitDir, name));
    return work(gitDir);
  } finally {
    rmSync(gitDir, { recursive: true, force: true });
  }
}

/** What the remote holds: the tip of each of its branches, or with `only`, of the clone's branch alone, as git could not fetch them all. */
type Download = { tips: Tips; only: boolean };

/**
 * Downloads every branch of the checked URL into the objects of the clone, and gives their tips. It moves no ref of the
 * clone and leaves no lock file where checkFinished looks for one, so it needs no clone lock. When git cannot fetch them
 * all, it fetches the branch of `upstream` alone.
 */
function download({ clone, where, remote }: Sync, upstream: string, deadline?: number): Download {
  return withDownloadFolder(clone, (gitDir) => {
    const name = upstream.slice(TRACKING.length);
    // No maintenance, which would take lock files of the clone; the next commit does it, under the clone lock.
    const fetchInto = (branch: string): GitRun =>
      remoteGit(
        clone,
        [`--git-dir=${gitDir}`, '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', remote.url, `+refs/heads/${branch}:${DOWNLOADED}${branch}`],
        { deadline },
      );
    const fetched = fetchInto('*');
    if (!fetched.ok) {
      const unreachable = (): SyncProblem =>
        new SyncProblem(
          fetched.timedOut ? 'timeout' : 'network',
          `Could not reach ${remote.shown}, so nothing was pulled or pushed; the ledger commits stay in ${where}.\n${fetched.stderr.split('\n')[0] || 'no error text'}`,
        );
      if (fetched.timedOut) throw unreachable();
      if (!fetchInto(name).ok) {
        // Exit 2 is git's own answer that the remote has no such ref, whatever the locale.
        if (remoteGit(clone, ['ls-remote', '--exit-code', remote.url, `refs/heads/${name}`], { deadline }).status === 2) throw noBranch({ where, remote }, name, fetched.stderr.split('\n')[0]);
        throw unreachable();
      }
    }
    return { tips: tipsUnder(clone, DOWNLOADED, deadline, gitDir), only: !fetched.ok };
  });
}

/** The remote has no branch `name`, and its other branches could not all be fetched, for `reason`. */
const noBranch = ({ where, remote }: Pick<Sync, 'where' | 'remote'>, name: string, reason: string): SyncProblem =>
  new SyncProblem(
    'incoming',
    [
      `${remote.shown} has no branch ${name}, which this clone pushes to, and the fetch of its other branches failed, so nothing was pulled or pushed; the ledger commits stay in ${where}.`,
      `If another branch there lost commits, as after a force-push: run git fetch --force origin in ${where}, then ledger store sync, which pushes ${name} again.`,
      reason,
    ]
      .filter(Boolean)
      .join('\n'),
  );

/**
 * Moves refs/remotes/origin/ from `known`, what it holds now, to what `download` found, and gives the commit `upstream`
 * then names, or '' when the remote has no such branch. Every later step uses that commit, never the ref, which a person
 * may move. A branch moves only forward: when the remote moved another branch back, that ref stays as it was, and when it
 * moved the branch of `upstream` back, as a force-push that removed commits does, this stops. Call it under the clone lock.
 */
function moveTracking({ clone, where, remote }: Sync, upstream: string, { tips, only }: Download, known: Tips, deadline?: number): string {
  const name = upstream.slice(TRACKING.length);
  const gone = only ? [] : [...known.keys()].filter((branch) => !tips.has(branch));
  const changed = [...tips].filter(([branch, commit]) => known.get(branch) !== commit);
  // By the commits, not by the text of git, which the locale changes.
  const moves = changed.map(([branch, commit]) => {
    const from = known.get(branch);
    return { branch, commit, from, forward: from === undefined || ancestry(clone, from, commit, deadline) };
  });
  const forward = moves.filter((move) => move.forward === true);
  const update = (lines: string[]): GitRun => cloneGit(clone, ['update-ref', '--stdin'], { input: lines.map((line) => `${line}\n`).join(''), deadline });
  const updateLine = ({ branch, commit, from }: (typeof moves)[number]): string => ['update', `${TRACKING}${branch}`, commit, ...(from === undefined ? [] : [from])].join(' ');
  // Removed first, as a branch a/b can only follow a branch a that is gone.
  if (gone.length > 0) must(update(gone.map((branch) => `delete ${TRACKING}${branch} ${known.get(branch)}`)));
  if (forward.length > 0) {
    const moved = update(forward.map(updateLine));
    const own = forward.find(({ branch }) => branch === name);
    // One branch git cannot store here, as a second spelling of a name on a volume that ignores case, must not keep back the others' one that counts.
    if (!moved.ok && (moved.timedOut || own === undefined || forward.length === 1)) must(moved);
    if (!moved.ok && own !== undefined) must(update([updateLine(own)]));
  }
  const kept = moves.find(({ branch }) => branch === name)?.forward ?? true;
  if (typeof kept === 'object') {
    throw new SyncProblem(
      kept.timedOut ? 'timeout' : 'git',
      `Could not check whether ${remote.shown} lost commits this clone fetched before, so nothing was pulled or pushed.\n${kept.stderr || 'no error text'}`,
    );
  }
  if (!kept) {
    const tracking = upstream.replace(/^refs\/remotes\//, '');
    throw new SyncProblem(
      'incoming',
      [
        `${remote.shown} lost commits that this clone fetched before, as after a force-push, so nothing was pulled or pushed.`,
        `To push the lost commits back: run git fetch --force origin in ${where}, then ledger store sync.`,
        `If they were removed on purpose, for example to take a secret out of the history: run git fetch --force origin, then git reset --hard ${tracking} in ${where}. That drops every commit and change there that ${remote.shown} lacks, also ledger changes not pushed yet.`,
      ].join('\n'),
    );
  }
  const back = moves.filter((move) => move.forward !== true).map(({ branch }) => branch);
  if (!tips.has(name) && back.length > 0) throw noBranch({ where, remote }, name, `The remote moved back ${shownPaths(back)}.`);
  return trackedTip({ clone, where }, upstream, deadline);
}

/** The commit `ref` names, or '' when there is no such ref. */
function trackedTip({ clone, where }: Pick<Sync, 'clone' | 'where'>, ref: string, deadline?: number): string {
  const unreadable = (read: GitRun): SyncProblem => new SyncProblem(read.timedOut ? 'timeout' : 'git', `git could not read ${ref} in ${where}: ${read.stderr.split('\n')[0] || 'no error text'}`);
  // With --quiet, exit 1 with no words is git's only answer for a ref that does not exist. A ref whose commit is
  // missing gives that answer too once peeled, so the ref is read first, and only then its commit.
  const named = cloneGit(clone, ['rev-parse', '--verify', '--quiet', ref], { deadline });
  if (named.status === 1 && named.stderr === '') return '';
  if (!named.ok) throw unreadable(named);
  const commit = cloneGit(clone, ['rev-parse', '--verify', '--quiet', `${named.stdout.trim()}^{commit}`], { deadline });
  if (!commit.ok) throw unreadable(commit.stderr === '' ? { ...commit, stderr: `it names ${named.stdout.trim()}, which is no commit this clone holds` } : commit);
  return commit.stdout.trim();
}

/** How often a download is made again because another fetch or push moved the remote-tracking refs during it. */
const DOWNLOAD_TRIES = 3;

/**
 * Fetches every branch of the remote into refs/remotes/origin/, and runs `work` with the commit `upstream` then names
 * (moveTracking), under the same hold of the clone lock, so no other fetch moves the refs in between. The network part
 * runs before the lock is taken, as writes wait for that lock and a remote may be slow or hang.
 *
 * Another process may move those refs meanwhile, and what was downloaded may then be older than they are, which would
 * look as if the remote had lost commits. So a download counts only while the refs are as they were before it started,
 * or already as it found the remote; else it is made again. After DOWNLOAD_TRIES the lock is held for the download too.
 */
function withFetched<T>(sync: Sync, upstream: string, deadline: number | undefined, work: (incoming: string) => T): T {
  const { clone } = sync;
  const locked = <R>(run: () => R): R => withCloneLock(clone, run, { waitMs: waitUntil(deadline) });
  for (let tries = 1; tries <= DOWNLOAD_TRIES; tries++) {
    const before = tipsUnder(clone, TRACKING, deadline);
    const got = download(sync, upstream, deadline);
    const done = locked(() => {
      const known = tipsUnder(clone, TRACKING, deadline);
      return sameTips(known, before) || sameTips(known, got.tips) ? { value: work(moveTracking(sync, upstream, got, known, deadline)) } : undefined;
    });
    if (done !== undefined) return done.value;
  }
  return locked(() => work(moveTracking(sync, upstream, download(sync, upstream, deadline), tipsUnder(clone, TRACKING, deadline), deadline)));
}

/**
 * Of the time a pull has, what it keeps to undo its rebase, with git rebase --abort or with the reset keepRemoteMoves
 * makes, so a pull that runs out of time is still undone.
 */
const ABORT_MS = 500;

/** The deadline of a step of a pull that may need undoing: ABORT_MS before `deadline`. */
const undoableBy = (deadline?: number): number | undefined => (deadline === undefined ? undefined : deadline - ABORT_MS);

const isTimeout = (error: unknown): boolean => error instanceof SyncProblem && error.problem === 'timeout';

const undoneInTime = ({ shown }: Remote): SyncProblem => new SyncProblem('timeout', `The pull from ${shown} ran out of time, so it was undone; the next sync pulls again.`);

/**
 * Rebases the commits made here onto `incoming`, the commit the fetch found, once every commit it brings holds only
 * ledgers as plain files; with no commit made here, it moves the branch forward to `incoming` without a rebase. A
 * rebase that stops on conflicts it has a rule for goes on with the resolution of each (resolveConflicts). A rebase that
 * stops otherwise or runs out of time is aborted, so the clone is left as it was, with every commit made here; so is
 * one in which a git call that settles a conflict fails, as no file is settled by a side git could not read. Every
 * step of the rebase ends by undoableBy, so the abort has its own time. When the abort fails, the rebase left is
 * cleared if it holds no work, and is otherwise a problem a person must fix. When the remote has nothing new, there is
 * nothing to rebase, and a merge stays a merge; otherwise a merge made here stops it, as a rebase would drop it.
 */
function rebaseOnto({ clone, where, remote, ownHosts: own }: Sync, { upstream, incoming }: { upstream: string; incoming: string }, deadline?: number): void {
  if (incoming === '' || isAncestor(clone, incoming, 'HEAD', deadline)) return;
  // "<commit> <parent>...", one line for each commit made here.
  const made = must(cloneGit(clone, ['rev-list', '--parents', 'HEAD', '--not', incoming], { deadline })).split('\n').filter(Boolean);
  if (made.some((line) => line.split(' ').length > 2)) {
    throw new SyncProblem(
      'conflict',
      `The commits not pushed yet in ${where} hold a merge commit, which the pull from ${remote.shown} would drop with its rebase, so nothing was pulled or pushed.\nRewrite them without a merge there, for example with git rebase ${upstream.replace(/^refs\/remotes\//, '')}, then run ledger store sync.\n${ASK_THE_OPERATOR}`,
    );
  }
  const unsafe = unique([...unsafeEntries(clone, incoming, deadline), ...unsafeChanges(clone, [incoming, '--not', 'HEAD'], deadline)]);
  if (unsafe.length > 0) {
    throw new SyncProblem(
      'incoming',
      `The commits to pull from ${remote.shown} hold ${shownPaths(unsafe)}, which ledger never checks out, so nothing was pulled or pushed.\nOnly ledgers and the marker, as plain files, belong there: remove the rest from the repository, then run ledger store sync.`,
    );
  }
  if (made.length === 0) {
    const before = activityHead(clone, deadline);
    // Nothing needs a rebase, whose state a git stopped by the deadline leaves half written.
    const forwarded = cloneGit(clone, ['merge', '--quiet', '--ff-only', '--no-autostash', '--no-verify-signatures', incoming], { deadline });
    if (forwarded.ok) return notePulled(clone, { before, incoming, own }, deadline);
    if (forwarded.timedOut) throw new SyncProblem('timeout', `The pull from ${remote.shown} ran out of time; the next sync pulls again.`);
    throw new SyncProblem('conflict', `The pull from ${remote.shown} failed, so nothing was pushed.\n${forwarded.stderr}\n${ASK_THE_OPERATOR}`);
  }
  const rebaseDeadline = undoableBy(deadline);
  const conflictsOf = (run: GitRun): string[] => (run.ok || run.timedOut ? [] : conflictedFiles(clone, rebaseDeadline));
  const before = must(cloneGit(clone, ['rev-parse', 'HEAD'], { deadline })).trim();
  // Without renames, an edit of a backlog ledger that the remote moved to active/ or archive/ is a conflict on the
  // backlog path, which resolveConflicts settles, instead of an edit git carries into the moved ledger.
  let rebased = committingGit(clone, ['rebase', '--quiet', '--merge', '-X', 'no-renames', '--no-autostash', incoming], rebaseDeadline);
  let conflicted: string[] = [];
  let deletions: string[] = [];
  let clashes: string[] = [];
  let stopped: unknown;
  try {
    conflicted = conflictsOf(rebased);
    while (!rebased.ok && resolveConflicts(clone, conflicted, incoming, rebaseDeadline)) {
      // A commit that held nothing but what the other machine's side won is empty now, and is dropped.
      rebased = committingGit(clone, ['rebase', holdsStagedChanges(clone, rebaseDeadline) ? '--continue' : '--skip'], rebaseDeadline);
      conflicted = conflictsOf(rebased);
    }
    if (!rebased.ok && !rebased.timedOut) {
      deletions = deletionSteps(clone, conflicted, rebaseDeadline);
      clashes = recordClashes(clone, conflicted, rebaseDeadline);
    }
  } catch (error) {
    stopped = error;
  }
  if (stopped === undefined && rebased.ok) {
    keepRemoteMoves({ clone, where, remote }, { upstream, incoming }, before, deadline);
    return notePulled(clone, { before, incoming, own }, deadline);
  }
  cloneGit(clone, ['rebase', '--abort'], { deadline });
  clearLeftoverRebase(clone, deadline);
  if (rebased.timedOut || isTimeout(stopped)) throw undoneInTime(remote);
  // Had the abort left a rebase behind, clearLeftoverRebase would have thrown for a person: the pull is undone, so a retry may work.
  if (stopped !== undefined) throw stoppedSettling(remote, stopped);
  if (conflicted.length === 0) throw new SyncProblem('git', `The pull from ${remote.shown} failed, so it was undone and nothing was pushed; the next sync pulls again.\n${rebased.stderr.trimEnd()}`);
  throw handMerge({ where, remote }, upstream, { conflicted, deletions, clashes, stale: staleRecords(clone, before, { before, incoming }, deadline) });
}

/** HEAD, for notePulled to diff against once the pull is made; undefined while no activity is logged, or when git fails. */
function activityHead(clone: string, deadline?: number): string | undefined {
  if (runActivity() === undefined) return undefined;
  const head = cloneGit(clone, ['rev-parse', 'HEAD'], { deadline });
  return head.ok ? head.stdout.trim() : undefined;
}

/**
 * A pull to `incoming`, the commit fetched, from `before`, HEAD before it; `own` holds the host labels of this machine.
 * `before` is undefined while no activity is logged.
 */
type Pull = { before: string | undefined; incoming: string; own: ReadonlySet<string> };

/**
 * Notes for the activity log each task whose ledger the pull changed, from `before` to HEAD now: the commits made here
 * are on both sides, so only what the pull brought counts. Each names the machine of its change, as pulledHosts gives
 * it. Without `before`, and when the diff fails, it notes nothing, as the pull went through all the same.
 */
function notePulled(clone: string, { before, incoming, own }: Pull, deadline?: number): void {
  const activity = runActivity();
  if (activity === undefined || before === undefined) return;
  const changed = cloneGit(clone, ['diff', '--name-only', '-z', '--no-renames', before, 'HEAD', '--', 'backlog', 'active', 'archive'], { deadline });
  if (!changed.ok) return;
  const files = nulSeparated(changed.stdout);
  if (files.length === 0) return;
  // HEAD holds a copy the pull added or changed, and `before` one it removed.
  const slugs = ledgerSlugsIn(
    clone,
    files.filter((file) => file.startsWith('archive/')),
    ['HEAD', before],
    deadline,
  );
  const hosts = pulledHosts(clone, { before, incoming, own }, deadline);
  for (const file of files) {
    const task = taskOfClonePath(file, (copy) => slugs.get(copy));
    if (task !== undefined) activity.note({ ...task, source: 'sync', host: hosts.get(file) });
  }
}

/** The most time the activity log's reads of archive copies and of the hosts of pulled commits takes from a pull, as the log is no part of the pull. */
const COPY_READ_MS = 2000;

/**
 * The host label of the machine that changed each ledger file the pull brought, by one git log: the one the HOST_TRAILER
 * of the newest commit that changed it names, of those `incoming` holds and `before` lacks. So a commit made here, or
 * one a rebase made of it, never counts. A file whose commit names none, one that is no host label or one of `own`,
 * gets undefined; every file does when git fails.
 */
function pulledHosts(clone: string, { before, incoming, own }: Pull & { before: string }, deadline?: number): Map<string, string | undefined> {
  const hosts = new Map<string, string | undefined>();
  const format = `--format=%x01%(trailers:key=${HOST_TRAILER},valueonly,separator=%x2C)`;
  const log = cloneGit(
    clone,
    ['log', '--no-show-signature', '--topo-order', '--no-renames', '-z', '--name-only', format, incoming, '--not', before, '--', 'backlog', 'active', 'archive'],
    { deadline, timeoutMs: COPY_READ_MS },
  );
  if (!log.ok) return hosts;
  // Each commit is "\x01<trailer values>\0" and then, for one that changed a file, "\n" and each path it changed with "\0" after it.
  for (const commit of log.stdout.split('\x01').slice(1)) {
    const [named, ...changed] = commit.split('\0');
    const host = isHostLabel(named) && !own.has(named) ? named : undefined;
    for (const file of changed.map((each) => each.replace(/^\n/, ''))) if (file !== '' && !hosts.has(file)) hosts.set(file, host);
  }
  return hosts;
}

/**
 * The slug the ledger of each of `copies` names, as the first of `commits` that holds the copy has it: all read by one
 * `git cat-file --batch`. A copy that cannot be read, or whose ledger names no slug, is left out, so the log names it by
 * its file name; a git that fails or runs out of time leaves out the copies it did not give.
 */
function ledgerSlugsIn(clone: string, copies: string[], commits: string[], deadline?: number): Map<string, string> {
  const slugs = new Map<string, string>();
  // The batch takes one object name a line.
  const asked = copies.filter((copy) => !copy.includes('\n')).flatMap((copy) => commits.map((commit) => ({ copy, name: `${commit}:${copy}` })));
  if (asked.length === 0) return slugs;
  const read = cloneGit(clone, ['cat-file', '--batch'], { input: asked.map(({ name }) => `${name}\n`).join(''), timeoutMs: COPY_READ_MS, deadline });
  // The batch gives each object's size in bytes. cloneGit decodes its output as UTF-8, so a copy that is no UTF-8 would
  // shift every size after it: then every copy is named by its file name.
  if (read.stdout.includes('\uFFFD')) return slugs;
  const out = Buffer.from(read.stdout, 'utf8');
  const found = new Set<string>();
  let at = 0;
  for (const { copy } of asked) {
    const end = out.indexOf(0x0a, at);
    if (end < 0) break;
    // "<name> missing" for a copy the commit does not hold; no content follows it.
    const [, type, size] = /^[0-9a-f]+ (\S+) (\d+)$/.exec(out.subarray(at, end).toString('utf8')) ?? [];
    at = end + 1;
    if (size === undefined) continue;
    const content = out.subarray(at, at + Number(size));
    at += Number(size) + 1;
    if (out[at - 1] !== 0x0a) break;
    if (type !== 'blob' || found.has(copy)) continue;
    found.add(copy);
    try {
      const slug = recordIn(content.toString('utf8'), copy)?.slug;
      if (slug) slugs.set(copy, slug);
    } catch {
      // The pull is made: a copy that cannot be read is named by its file name.
    }
  }
  return slugs;
}

/**
 * The problem of a pull that `stopped`, the error thrown while it settled a conflict, after the pull was undone: for a
 * person only when that error was, as a retry may otherwise work.
 */
export function stoppedSettling({ shown }: Pick<Remote, 'shown'>, stopped: unknown): SyncProblem {
  const undone = `The pull from ${shown} stopped while it settled a conflict, so it was undone and nothing was pushed`;
  if (stopped instanceof Failure && stopped.exitCode === NEEDS_OPERATOR) return new SyncProblem('conflict', `${undone}.\n${messageOf(stopped)}\n${ASK_THE_OPERATOR}`);
  return new SyncProblem('git', `${undone}; the next sync pulls again.\n${messageOf(stopped)}`);
}

/**
 * What stops a pull for a person: `conflicted`, the files the rebase stopped on, with `deletions`, the steps for those
 * one side deleted, and `clashes`, the lines that name the fields of a task record both sides changed; and `stale`, the
 * records the rebase replays with no conflict that would bring back a deleted ledger.
 */
type Stop = { conflicted?: string[]; deletions?: string[]; clashes?: string[]; stale: StaleRecords };

/**
 * The problem of a pull that stopped for a person: nothing pushed, and the steps to merge by hand. The deletions of stale
 * records the person keeps are committed before the rebase by hand, so a sync between two steps finds the records again
 * and stops; one after that rebase pushes what the person chose. The rebase reapplies cherry-picks, as git would skip
 * the commit of a deletion the remote made as well, yet replay the earlier commit that added the record.
 */
function handMerge({ where, remote }: Pick<Sync, 'where' | 'remote'>, upstream: string, { conflicted = [], deletions = [], clashes = [], stale }: Stop): SyncProblem {
  const onto = upstream.replace(/^refs\/remotes\//, '');
  const steps = [
    `cd ${where}`,
    ...(stale.files.length === 0
      ? [`git rebase -X no-renames ${onto}`]
      : ['git rm each file below whose deletion you keep', 'git commit if anything is staged', `git rebase --reapply-cherry-picks -X no-renames ${onto}`]),
    ...(conflicted.length === 0 ? [] : ['fix each file', 'git add it', 'git rebase --continue']),
  ];
  return new SyncProblem(
    'conflict',
    [
      `The pull from ${remote.shown} has a conflict with the ledger commits made here, in ${shownPaths([...conflicted, ...stale.files])}, so nothing was pushed.`,
      ...clashes,
      `The commits made here stay in ${where}. To merge by hand: ${steps.join('; ')}. Then run ledger store sync.`,
      ...deletions,
      ...stale.steps,
      ASK_THE_OPERATOR,
    ].join('\n'),
  );
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const LITERAL_PATHS = { GIT_LITERAL_PATHSPECS: '1' };

const BACKLOG_LEDGER = /^backlog\/([^/]+)\/([^/]+)\.(?:json|md)$/;

/** The object of each stage, of 1 to 3, the index holds for each path a stopped rebase left unmerged. */
function unmergedStages(clone: string, deadline?: number): Map<string, Map<string, string>> {
  const stages = new Map<string, Map<string, string>>();
  // "<mode> <object> <stage>\t<path>" each.
  for (const entry of nulSeparated(must(cloneGit(clone, ['ls-files', '--unmerged', '-z'], { deadline })))) {
    const tab = entry.indexOf('\t');
    const [, object, stage] = entry.slice(0, tab).split(' ');
    const file = entry.slice(tab + 1);
    stages.set(file, (stages.get(file) ?? new Map<string, string>()).set(stage, object));
  }
  return stages;
}

/**
 * Stages a resolution of each of `conflicted`, the paths a rebase stopped on, by the rule of its kind of file. False,
 * with nothing staged, when any of them has no such rule; then the rebase is aborted as for any other conflict. In a
 * rebase, stage 2 is the remote's side with the commits replayed so far, and stage 3 the commit replayed now.
 * - A label file keeps the registry entry of the machine that first used the label (D53), so two machines that first
 *   used one label at once never leave a conflict for a person.
 * - The fleet settings keep the side written later (D75), whole, and the remote's side when both were written at once.
 *   Settings that pass the dispatch rules win over a side that removed them, and a removal wins over a side that holds
 *   anything else; when both sides hold something else, the conflict is for a person.
 * - A meter log keeps every line of both sides once, the remote's first: a log only grows, so neither side drops a line.
 * - An archive copy both sides changed from the one they shared keeps the remote's bytes: an archive copy never changes.
 *   Two copies that each side added under one name are a conflict for a person.
 * - A backlog ledger edited here that `onto`, the remote's commit, deleted because the task moved on there (movedOnRemote)
 *   stays deleted, and the edit made here is dropped: the task was started or retired there, so the edit came from a
 *   stale copy. A hand merge that kept the file is what brought a retired task back as a backlog copy.
 * - A task record both sides changed is merged field by field (recordResolution), unless both changed a field in ways no
 *   rule of mergeRecords settles.
 * A git call that fails throws, so no file is settled by a side git could not read.
 */
function resolveConflicts(clone: string, conflicted: string[], onto: string, deadline?: number): boolean {
  if (conflicted.length === 0) return false;
  const stages = unmergedStages(clone, deadline);
  const steps: (() => void)[] = [];
  for (const file of conflicted) {
    const sides = stages.get(file) ?? new Map<string, string>();
    const step = resolution(clone, file, sides, onto, deadline) ?? recordResolution(clone, file, sides, deadline);
    if (step === undefined) return false;
    steps.push(step);
  }
  for (const step of steps) step();
  return true;
}

function resolution(clone: string, file: string, stages: ReadonlyMap<string, string>, onto: string, deadline?: number): (() => void) | undefined {
  const git = (args: string[]): string => must(cloneGit(clone, args, { env: LITERAL_PATHS, deadline }));
  if (isLabelFile(file)) {
    const sideOf = (stage: '2' | '3'): LabelColour | undefined => (stages.has(stage) ? parseLabelColour(git(['show', `:${stage}:${file}`])) : undefined);
    const [ours, theirs] = [sideOf('2'), sideOf('3')];
    const entry = ours === undefined || theirs === undefined ? (ours ?? theirs) : earlier(ours, theirs);
    if (entry === undefined) return undefined;
    return () => {
      writeAtomic(path.join(clone, file), labelColourJson(entry));
      git(['add', '--', file]);
    };
  }
  if (file === FLEET_FILE) {
    const sideOf = (stage: '2' | '3'): FleetSettings | undefined => (stages.has(stage) ? checkedFleetSettings(git(['show', `:${stage}:${file}`])) : undefined);
    const [remote, local] = [sideOf('2'), sideOf('3')];
    const kept = remote === undefined || local === undefined ? (remote ?? local) : later(remote, local);
    if (kept === undefined) {
      const removed = !stages.has('2') || !stages.has('3');
      return removed ? () => void git(['rm', '--quiet', '--force', '--', file]) : undefined;
    }
    return () => {
      writeAtomic(path.join(clone, file), fleetSettingsJson(kept));
      git(['add', '--', file]);
    };
  }
  if (isMeterLog(file)) {
    const sides = (['2', '3'] as const).filter((stage) => stages.has(stage));
    if (sides.length === 0) return undefined;
    const lines = new Set(sides.flatMap((stage) => git(['show', `:${stage}:${file}`]).split('\n')).filter((line) => line !== ''));
    return () => {
      writeAtomic(path.join(clone, file), [...lines].map((line) => `${line}\n`).join(''));
      git(['add', '--', file]);
    };
  }
  if (file.startsWith('archive/')) {
    if (!stages.has('1') || !stages.has('2')) return undefined;
    return () => {
      git(['checkout', '--ours', '--', file]);
      git(['add', '--', file]);
    };
  }
  const [, repo, slug] = BACKLOG_LEDGER.exec(file) ?? [];
  if (slug === undefined || stages.has('2') || !stages.has('3')) return undefined;
  const notes = recordIn(git(['show', `:3:${file}`]), file)?.notes;
  if (notes === undefined || !movedOnRemote(clone, onto, { file, repo, slug, notes }, deadline)) return undefined;
  return () => void git(['rm', '--quiet', '--force', '--', file]);
}

const TASK_RECORD = /^(?:backlog|active)\/.+\.json$/;

/**
 * The task record `file` as both sides changed it, merged (mergeRecords) to the JSON to stage, or the problem that keeps
 * it from merging: the fields both changed in ways no rule settles, or a merge that is no valid record. Undefined for any
 * other file, and for a record of which a side is no valid record.
 */
function mergedRecord(clone: string, file: string, stages: ReadonlyMap<string, string>, deadline?: number): { json: string } | { problem: string } | undefined {
  if (!TASK_RECORD.test(file) || !['1', '2', '3'].every((stage) => stages.has(stage))) return undefined;
  const texts = ['1', '2', '3'].map((stage) => must(cloneGit(clone, ['show', `:${stage}:${file}`], { env: LITERAL_PATHS, deadline })));
  const [base, remote, local] = texts.map((json) => readable(() => readStoredRecord(json, file)));
  if (base === undefined || remote === undefined || local === undefined) return undefined;
  const merged = mergeRecords(base.record, remote.record, local.record);
  if (!merged.ok) return { problem: `${merged.fields.join(', ')} changed on both machines` };
  try {
    return { json: recordJson(validateRecord(merged.record), mergeCreated(base.created, remote.created, local.created)) };
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    return { problem: `the merged record is not valid: ${error.message.split('\n')[0]}` };
  }
}

/** Stages the merge of the task record `file` both sides changed, when it has one (mergedRecord). */
function recordResolution(clone: string, file: string, stages: ReadonlyMap<string, string>, deadline?: number): (() => void) | undefined {
  const merged = mergedRecord(clone, file, stages, deadline);
  if (merged === undefined || !('json' in merged)) return undefined;
  return () => {
    writeAtomic(path.join(clone, file), merged.json);
    must(cloneGit(clone, ['add', '--', file], { env: LITERAL_PATHS, deadline }));
  };
}

/** A line for each of `conflicted`, the paths a rebase stopped on, that is a task record both sides changed and that does not merge, saying why. */
function recordClashes(clone: string, conflicted: string[], deadline?: number): string[] {
  const stages = unmergedStages(clone, deadline);
  return conflicted.flatMap((file) => {
    const merged = mergedRecord(clone, file, stages.get(file) ?? new Map(), deadline);
    return merged !== undefined && 'problem' in merged ? [`${file}: ${merged.problem}`] : [];
  });
}

/** The record in `text`, the content of the ledger file `file`; undefined when it cannot be read. */
const recordIn = (text: string, file: string): TaskRecord | undefined => (file.endsWith('.json') ? readable(() => readRecordJson(text, file)) : parseRecord(text));

type BacklogLedger = { file: string; repo: string; slug: string; notes: readonly string[] };

/**
 * Whether `onto`, the remote's commit, lacks the backlog ledger `file` as its task moved on there: it holds the active
 * ledger of `slug` in the repo folder `repo`, or an archive copy of it there newer than each copy the ledger's `notes` say
 * it revived, which `onto` may no longer hold. Only the remote's commit tells, as a commit made here that the rebase
 * replayed already may hold an active ledger of its own.
 */
function movedOnRemote(clone: string, onto: string, { file, repo, slug, notes }: BacklogLedger, deadline?: number): boolean {
  const git = (args: string[]): string => must(cloneGit(clone, args, { env: LITERAL_PATHS, deadline }));
  // "<mode> <type> <object>\t<path>" each.
  const held = new Map(nulSeparated(git(['ls-tree', '-r', '-z', onto, '--', file, `active/${repo}`, `archive/${repo}`])).map((entry) => [entry.slice(entry.indexOf('\t') + 1), entry.slice(0, entry.indexOf('\t')).split(' ')[2]]));
  if (held.has(file)) return false;
  if (held.has(`active/${repo}/${slug}.json`)) return true;
  const revived = notes.flatMap((note) => revivedCopy(note) ?? []);
  const isLater = (name: string): boolean => revived.every((copy) => newestCopyFirst({ name }, { name: copy }) < 0);
  // No name tells a copy's slug: an old copy is named after its branch, and <date>-kid-2 is a copy of kid or of kid-2.
  // Newest first, as the copy that moved the task on is most likely a recent one.
  const copies = [...held]
    .flatMap(([copy, object]) => {
      const name = /^archive\/[^/]+\/([^/]+)\.(?:json|md)$/.exec(copy)?.[1];
      return name !== undefined && isLater(name) ? [{ copy, name, object }] : [];
    })
    .sort(newestCopyFirst);
  // A task discarded there is in no copy, so all are read, on every pull until a person resolves the conflict.
  for (let at = 0; at < copies.length; at += COPIES_A_READ) {
    const some = copies.slice(at, at + COPIES_A_READ);
    const texts = blobTexts(clone, some.map(({ object }) => object), deadline);
    if (some.some(({ copy }, index) => recordIn(texts[index], copy)?.slug === slug)) return true;
  }
  return false;
}

/** How many archive copies movedOnRemote reads with one git call. */
const COPIES_A_READ = 500;

/** The text of each of the blobs `objects`, in their order, read by one `git cat-file --batch`. A blob git cannot read throws. */
function blobTexts(clone: string, objects: string[], deadline?: number): string[] {
  const out = must(cloneGit(clone, ['cat-file', '--batch'], { input: objects.map((object) => `${object}\n`).join(''), deadline }));
  // The batch gives each size in bytes. cloneGit decodes its output as UTF-8, so a blob that is no UTF-8 would shift
  // every size after it: then each blob is read by a call of its own.
  if (out.includes('\uFFFD')) return objects.map((object) => must(cloneGit(clone, ['cat-file', 'blob', object], { deadline })));
  const bytes = Buffer.from(out, 'utf8');
  let at = 0;
  return objects.map((object) => {
    // "<object> blob <size>\n<content>\n", or "<object> missing\n".
    const end = bytes.indexOf(0x0a, at);
    const header = end < 0 ? '' : bytes.toString('utf8', at, end);
    const size = header.startsWith(`${object} blob `) ? Number(header.slice(`${object} blob `.length)) : NaN;
    const text = bytes.subarray(end + 1, end + 1 + size);
    if (!Number.isInteger(size) || text.length !== size) throw new SyncProblem('git', `git failed in the clone: it could not read the blob ${object}: ${header || 'no answer'}`);
    at = end + 1 + size + 1;
    return text.toString('utf8');
  });
}

/** Of the diff a hand merge shows the operator, the lines after the first hunk header, at most this many. */
const SHOWN_DIFF_LINES = 40;

/**
 * For each of `conflicted` that is a backlog ledger one side deleted and the other edited: the steps that keep it
 * deleted, so the stale ledger does not come back, and the edit the deletion drops, to make again with ledger commands.
 */
function deletionSteps(clone: string, conflicted: string[], deadline?: number): string[] {
  const stages = unmergedStages(clone, deadline);
  return conflicted.flatMap((file) => {
    const sides = stages.get(file);
    if (!BACKLOG_LEDGER.test(file) || sides === undefined || sides.has('2') === sides.has('3')) return [];
    const [edited, side, other] = sides.has('2') ? [sides.get('2'), 'on the remote', 'here'] : [sides.get('3'), 'here', 'on the remote'];
    return keptDeletion(clone, file, { base: sides.get('1'), edited, side, other }, deadline);
  });
}

type Deletion = { base?: string; edited?: string; side: string; other: string; markdown?: string };

/**
 * The steps that keep the backlog ledger `file` deleted, as it was on the `other` side, and the edit made on `side` that
 * the deletion drops: the diff of the object `edited` from the object `base`. With `markdown`, the `other` side deleted
 * that Markdown ledger, which a write on `side` turned into `file`.
 */
function keptDeletion(clone: string, file: string, { base, edited, side, other, markdown }: Deletion, deadline?: number): string[] {
  const diff = base === undefined || edited === undefined ? [] : must(cloneGit(clone, ['diff', '--no-color', '--no-ext-diff', base, edited], { deadline })).split('\n');
  const hunks = diff.slice(Math.max(0, diff.findIndex((line) => line.startsWith('@@')))).filter((line) => line !== '');
  const more = hunks.length > SHOWN_DIFF_LINES ? [`... ${hunks.length - SHOWN_DIFF_LINES} more lines`] : [];
  const deleted = markdown === undefined ? `${file} was deleted ${other} and edited ${side}` : `${markdown} was deleted ${other}, and a write ${side} turned it into ${file}`;
  return [
    `${deleted}. Keep the deletion: git rm ${file}. The edit made ${side}, to make again with ledger commands on the task where it is now:`,
    ...hunks.slice(0, SHOWN_DIFF_LINES),
    ...more,
  ];
}

/** Whether the index differs from HEAD: git diff --quiet exits 1 when it does, and with another code when it fails. */
function holdsStagedChanges(clone: string, deadline?: number): boolean {
  const diff = cloneGit(clone, ['diff', '--cached', '--quiet'], { deadline });
  if (diff.status !== 1) must(diff);
  return diff.status === 1;
}

type Pulled = { upstream: string; incoming: string };

/**
 * Keeps, after a rebase, what the remote holds that a replayed commit changed without a conflict: its archive copies, in
 * a commit of their own (keepArchiveCopies), and its deletions of Markdown ledgers, which a stale record on the rebased
 * branch would undo, so such a record stops the pull for a person. When git fails at that or runs out of time, or the
 * pull stops for a person, the branch goes back to `before`, the commits made here before the pull, so it holds no
 * half-made commit and the next sync rebases, and keeps them, again.
 */
function keepRemoteMoves(sync: Pick<Sync, 'clone' | 'where' | 'remote'>, pulled: Pulled, before: string, deadline?: number): void {
  const { clone, where, remote } = sync;
  const keepBy = undoableBy(deadline);
  try {
    const stale = staleRecords(clone, 'HEAD', { before, incoming: pulled.incoming }, keepBy);
    if (stale.files.length > 0) throw handMerge({ where, remote }, pulled.upstream, { stale });
    keepArchiveCopies(clone, pulled.incoming, keepBy);
  } catch (error) {
    const reset = cloneGit(clone, ['reset', '--quiet', '--hard', before], { deadline });
    if (!reset.ok) {
      throw new SyncProblem(
        'conflict',
        [
          `The pull from ${remote.shown} failed to keep the remote's archive copies and deletions, and then to go back to the commits made here, so nothing was pushed.`,
          messageOf(error),
          `The reset failed too: ${reset.stderr || 'no error text'}`,
          `To go back to them by hand: cd ${where}; git reset --hard ${before}. Then run ledger store sync.`,
          ASK_THE_OPERATOR,
        ].join('\n'),
      );
    }
    if (isTimeout(error)) throw undoneInTime(remote);
    // A conflict is the steps to merge by hand for the stale records; git itself fails with another problem.
    if (error instanceof SyncProblem && error.problem === 'conflict') throw error;
    throw new SyncProblem('git', `The pull from ${remote.shown} was undone, as keeping the remote's archive copies and deletions failed, so nothing was pushed; the next sync pulls again.\n${messageOf(error)}`);
  }
}

/**
 * Puts back each archive copy the remote holds that a replayed commit changed, in a commit of its own, so the push never
 * changes one. A copy a replayed commit deleted stays deleted.
 */
function keepArchiveCopies(clone: string, incoming: string, deadline?: number): void {
  const changed = nulSeparated(must(cloneGit(clone, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=M', incoming, 'HEAD', '--', 'archive'], { deadline })));
  if (changed.length === 0) return;
  must(cloneGit(clone, ['checkout', incoming, '--', ...changed], { env: LITERAL_PATHS, deadline }));
  must(committingGit(clone, ['commit', '--quiet', '--no-verify', '-m', 'Keep the archive copies as the remote has them'], deadline));
}

/** Stale records, by their paths, and the steps that keep the deletion of each. */
type StaleRecords = { files: string[]; steps: string[] };

/**
 * Each record <slug>.json that `branch` adds of a backlog ledger <slug>.md the remote deleted, whether the task moved on
 * there or was discarded: a write here made it of the Markdown, and a rebase replays it as a new file, with no conflict,
 * so it would bring the ledger back. Additions and deletions count from the fork of `before`, the branch before the
 * pull, and `incoming`, the remote's commit. `branch` is what a push would send: after a rebase, the rebased branch, as the rebase skips a
 * commit made here whose change the remote made too, such as the record's deletion, yet replays the commit that added
 * it; else `before`.
 */
function staleRecords(clone: string, branch: string, { before, incoming }: { before: string; incoming: string }, deadline?: number): StaleRecords {
  const git = (args: string[], input?: string): string => must(cloneGit(clone, args, { env: LITERAL_PATHS, input, deadline }));
  const forked = cloneGit(clone, ['merge-base', before, incoming], { deadline });
  // git merge-base exits 1 for histories with no commit in common, which share no ledger to keep deleted.
  if (forked.status === 1) return { files: [], steps: [] };
  const fork = must(forked).trim();
  const changed = (filter: 'A' | 'D', to: string): string[] => nulSeparated(git(['diff', '--name-only', '-z', '--no-renames', `--diff-filter=${filter}`, fork, to, '--', 'backlog']));
  const [addedHere, addedThere] = [new Set(changed('A', branch)), new Set(changed('A', incoming))];
  const stale = changed('D', incoming)
    .map((markdown) => ({ markdown, file: markdown.replace(/\.md$/, '.json') }))
    .filter(({ markdown, file }) => file !== markdown && addedHere.has(file) && !addedThere.has(file));
  // Both sides as the Markdown a record renders to, so the diff shows the edit, not the change from Markdown to a record.
  const markdownBlob = (record: TaskRecord): string => git(['hash-object', '-w', '--stdin'], renderRecord(record)).trim();
  return {
    files: stale.map(({ file }) => file),
    steps: stale.flatMap(({ markdown, file }) => {
      const record = recordIn(git(['show', `${branch}:${file}`]), file);
      const base = markdownBlob(parseRecord(git(['show', `${fork}:${markdown}`])));
      return keptDeletion(clone, file, { base, edited: record === undefined ? undefined : markdownBlob(record), side: 'here', other: 'on the remote', markdown }, deadline);
    }),
  };
}

/**
 * The commits to push to `branch`: those `head`, HEAD by default, has and `base`, what the fetch found on that branch, does not. They must
 * change only allowlisted paths, each to a plain file, and add no secret-like text, in a file, a file name or a message.
 */
function checkedOutgoing({ clone, where }: Sync, base: string, branch: string, head = must(cloneGit(clone, ['rev-parse', 'HEAD'])).trim()): { head: string; count: number } {
  const range = base === '' ? [head] : [head, '--not', base];
  const count = countOf(clone, range);
  if (count === 0) return { head, count };
  const unsafe = unsafeChanges(clone, range);
  const rewrite = `Rewrite the commits not pushed yet in ${where}, for example with git reset --soft origin/${branch} and a new commit, then run ledger store sync.`;
  if (unsafe.length > 0) throw new SyncProblem('allowlist', `${notLedgers(unsafe)} They are in commits not pushed yet, so nothing was pushed.\n${rewrite}`);
  const changed = nulSeparated(must(cloneGit(clone, [...CHANGED_PATHS_LOG, ...range])));
  const hits = [...secretLocations(must(cloneGit(clone, [...ADDED_LINES_LOG, ...range])), changed), ...messageLocations(must(cloneGit(clone, [...MESSAGES_LOG, ...range])))];
  if (hits.length > 0) {
    throw new SyncProblem(
      'secret',
      ['The commits not pushed yet add secret-like text, so nothing was pushed. It is here:', ...hits.sort().map((hit) => `  ${hit}`), `Remove the text from each ledger or message. ${rewrite}`].join('\n'),
    );
  }
  return { head, count };
}

/**
 * For the session-start hook: fetches and rebases by `deadline`, every git step included, the abort of a rebase that
 * ran out of time too, and prints nothing but the line for a git lock file it removed. A problem a person must fix, such as a conflict, is recorded; an unreachable
 * remote or a pull that ran out of time is not, as the next sync tries again. Never throws.
 */
export function pullForSession(paths: LedgerPaths, deadline: number): void {
  const left = (): number => Math.max(0, deadline - Date.now());
  let number: number | undefined;
  try {
    if (readStorage(paths.home) !== 'git') return;
    const { clone } = clonePaths(paths);
    if (cloneProblem(clone, deadline) !== undefined) return;
    number = takeSyncNumber(paths, { waitMs: left() });
    const sync: Sync = { clone, where: paths.tilde(clone), remote: checkedRemote(clone, deadline), line: () => {}, host: validHost(paths.home), ownHosts: ownHosts(paths.home) };
    const upstream = withCloneLock(
      clone,
      () => {
        checkFinished(clone, deadline);
        const upstream = `refs/remotes/origin/${branchOf(clone, deadline)}`;
        installHook(clone, sync, deadline);
        installGitignore(clone);
        return upstream;
      },
      { waitMs: left() },
    );
    withFetched(sync, upstream, deadline, (incoming) => {
      commitChanges(clone, { deadline, host: sync.host, ownHosts: sync.ownHosts });
      rebaseOnto(sync, { upstream, incoming }, deadline);
    });
  } catch (error) {
    if (number !== undefined && error instanceof SyncProblem && !clearsByItself(error)) recordProblem(paths, error, number, { waitMs: left() });
  }
}

/**
 * The text of `file`, a path in the clone, as the remote's branch held it at the last fetch; undefined when it held no
 * such file, or the clone cannot say.
 */
export function fetchedText(paths: LedgerPaths, file: string): string | undefined {
  const { clone } = clonePaths(paths);
  const branch = cloneGit(clone, ['symbolic-ref', '--quiet', '--short', 'HEAD']).stdout.trim();
  const shown = branch === '' ? undefined : cloneGit(clone, ['show', `refs/remotes/origin/${branch}:${path.relative(clone, file)}`]);
  return shown?.ok ? shown.stdout : undefined;
}

// Longer than the session start's few seconds, as a miss is worth the wait, but bounded so a slow remote cannot hang the command.
const PULL_AFTER_MISS_MS = 15_000;

/**
 * For a command that found no task with the slug it was given: pulls git storage as pullForSession does, so a task
 * another machine pushed since the session started can be found on a second look. Never throws; prints only
 * pullForSession's stale-lock line, to stderr.
 */
export function pullAfterMiss(paths: LedgerPaths): void {
  pullForSession(paths, Date.now() + PULL_AFTER_MISS_MS);
}

/** The folder in the clone's git folder that holds the meter logs keepingUncommittedMeter sets aside, by their path in the clone. */
const SET_ASIDE_METER = 'ledger-meter-pending';

// A plain file only: one read through a symbolic link would be written back, and pushed, as a log.
const isPlainFile = (file: string): boolean => lstatSync(file, { throwIfNoEntry: false })?.isFile() ?? false;

const linesOf = (file: string): string[] => (isPlainFile(file) ? readFileSync(file, 'utf8').split('\n').filter((line) => line !== '') : []);

/** Each plain file in `folder` and the folders in it, by its path from `folder`; a symbolic link is never followed. */
function plainFilesIn(folder: string, under = ''): string[] {
  if (!(lstatSync(path.join(folder, under), { throwIfNoEntry: false })?.isDirectory() ?? false)) return [];
  return readdirSync(path.join(folder, under), { withFileTypes: true }).flatMap((entry) => {
    const file = path.posix.join(under, entry.name);
    if (entry.isDirectory()) return plainFilesIn(folder, file);
    return entry.isFile() ? [file] : [];
  });
}

/**
 * Writes each meter log set aside in `setAside` back to the clone, as the lines the log there holds and after them each
 * set-aside line they lack, and then removes `setAside`. Running it again after a kill midway adds no line twice.
 */
function takeBackSetAside(clone: string, setAside: string): void {
  for (const file of plainFilesIn(setAside).filter(isMeterLog)) {
    const log = path.join(clone, file);
    mkdirSync(path.dirname(log), { recursive: true });
    writeAtomic(log, [...new Set([...linesOf(log), ...linesOf(path.join(setAside, file))])].map((line) => `${line}\n`).join(''));
  }
  rmSync(setAside, { recursive: true, force: true });
}

/**
 * Runs `pull` with each meter log on disk that differs from HEAD put back as HEAD has it, and then writes each with the
 * lines `pull` left there and after them each line it held before that they lack, still uncommitted. git refuses to
 * rebase or merge over an uncommitted file, and the reset of a pull that stops would drop it, while a question and a
 * clear point wait uncommitted for the next commit (addMeterEvent). A log only grows, so keeping every line loses no event.
 * The logs wait in the git folder rather than in memory, so a pull that is killed midway leaves them for the next one.
 */
function keepingUncommittedMeter<T>(clone: string, pull: () => T): T {
  const setAside = path.join(must(cloneGit(clone, ['rev-parse', '--absolute-git-dir'])).trim(), SET_ASIDE_METER);
  takeBackSetAside(clone, setAside);
  // Porcelain v1 with -z: "XY <path>"; --ignored, as a .gitignore from before meter logs hides them.
  const entries = nulSeparated(must(cloneGit(clone, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', '--ignored', '--', METER])));
  const files = unique(entries.map((entry) => entry.slice(3))).filter((file) => isMeterLog(file) && isPlainFile(path.join(clone, file)));
  if (files.length === 0) return pull();
  for (const file of files) {
    mkdirSync(path.dirname(path.join(setAside, file)), { recursive: true });
    writeAtomic(path.join(setAside, file), readFileSync(path.join(clone, file), 'utf8'));
  }
  restoreFromHead(clone, files);
  try {
    return pull();
  } finally {
    takeBackSetAside(clone, setAside);
  }
}

/**
 * `ledger store pull`: fetches and rebases the clone's branch, as pullForSession does, but pushes nothing and commits
 * no ledger written here, so one not committed yet stays so; the only commit it may add is keepRemoteMoves' commit that
 * puts archive copies back as the remote has them. git refuses a pull that would overwrite an uncommitted ledger, and a
 * pull that stops leaves the branch and the files as they were and throws; a meter log not committed yet takes in the
 * lines the pull brings instead (keepingUncommittedMeter). Gives whether the branch moved; storage other than git has
 * nothing to pull.
 */
export function pullLedgers(paths: LedgerPaths, line: Line): boolean {
  const storage = readStorage(paths.home);
  if (storage !== 'git') {
    line(`The ledgers are kept in ${storage} storage, which does not sync, so there is nothing to pull.`);
    return false;
  }
  const clone = setUpClone(paths);
  const sync: Sync = { clone, where: paths.tilde(clone), remote: checkedRemote(clone), line, host: validHost(paths.home), ownHosts: ownHosts(paths.home) };
  const head = (): string => must(cloneGit(clone, ['rev-parse', 'HEAD'])).trim();
  const upstream = withCloneLock(clone, () => {
    checkFinished(clone);
    return `refs/remotes/origin/${branchOf(clone)}`;
  });
  const changed = withFetched(sync, upstream, undefined, (incoming) => {
    checkFinished(clone);
    const before = head();
    keepingUncommittedMeter(clone, () => rebaseOnto(sync, { upstream, incoming }));
    return head() !== before;
  });
  line(changed ? `Pulled the ledger commits of ${sync.remote.shown}.` : `Nothing to pull: ${sync.where} has every ledger commit of ${sync.remote.shown}.`);
  return changed;
}

/** The line a session start shows when the last sync of git storage stopped; undefined when there is nothing to say. */
export function syncNotice(paths: LedgerPaths): string | undefined {
  try {
    if (readStorage(paths.home) !== 'git') return undefined;
  } catch {
    return undefined;
  }
  const status = readStatus(paths);
  if (status === undefined) return undefined;
  const summary = status.message.split('\n')[0].replace(/:$/, '.');
  return `Ledger sync needs attention: ${summary} Run \`ledger store sync\` in a terminal to see the details and push the ledgers.`;
}

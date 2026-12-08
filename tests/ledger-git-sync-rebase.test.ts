import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Failure } from '../tools/ledger/failure.js';
import { meterLogEvents, type MeterEvent } from '../tools/ledger/meter-log.js';
import { readRecordJson } from '../tools/ledger/record.js';
import { stoppedSettling } from '../tools/ledger/sync.js';
import type { Ran } from './ledger-core-fixtures.js';
import { git, ok } from './ledger-core-fixtures.js';
import { answerGh, APP, failed, gitRan, hookContext, ledgerOk, machine, needsOperator, plainClone, pushFrom, remote, remoteFiles, remoteHead, remoteLedger, remoteText, run, setUp, today, type Machine } from './ledger-git-fixtures.js';

/**
 * Machine B cloned the remote, then A pushed the ledger `later`. B fetched it, as a pull that was stopped after its
 * fetch had, but its branch still points at its old tip.
 */
type Behind = { a: Machine; b: Machine; branch: string; origin: string; tip: string };

function behindOrigin(t: TestContext): Behind {
  const bare = remote(t);
  const a = machine(t, bare);
  setUp(a);
  ledgerOk(a, 'task', 'new', 'first', '--goal', 'First.');
  ledgerOk(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  setUp(b);
  ledgerOk(a, 'task', 'new', 'later', '--goal', 'Comes later.');
  ledgerOk(a, 'store', 'sync');
  git(b.h, b.clone, 'fetch', '--quiet', bare, '+refs/heads/*:refs/remotes/origin/*');
  const branch = git(b.h, b.clone, 'symbolic-ref', '--short', 'HEAD');
  const origin = remoteHead(bare);
  assert.equal(git(b.h, b.clone, 'rev-parse', `origin/${branch}`), origin);
  return { a, b, branch, origin, tip: git(b.h, b.clone, 'rev-parse', 'HEAD') };
}

const rebaseMerge = (m: Machine): string => path.join(m.clone, '.git/rebase-merge');

/** What a rebase that git stopped while it wrote its state leaves: `.git/rebase-merge` holding `files`. */
function leaveRebase(m: Machine, files: Record<string, string>): void {
  mkdirSync(rebaseMerge(m));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(rebaseMerge(m), name), text);
}

function trackedLedger(m: Machine, slug: string): string {
  const ledger = git(m.h, m.clone, 'ls-files', '--', 'backlog', 'active')
    .split('\n')
    .find((file) => file.endsWith(`/${slug}.json`)) ?? '';
  assert.match(ledger, /^backlog\//, `${slug} is not a backlog ledger`);
  return ledger;
}

const unpushedCount = (s: Behind): number => Number(git(s.b.h, s.b.clone, 'rev-list', '--count', 'HEAD', '--not', s.origin));

const started = (s: Behind, origHead = s.tip): Record<string, string> => ({
  'head-name': `refs/heads/${s.branch}\n`,
  onto: `${s.origin}\n`,
  'orig-head': `${origHead}\n`,
});

const LEFTOVERS: [what: string, files: (s: Behind) => Record<string, string>][] = [
  ['an empty rebase-merge', () => ({})],
  ['only onto', (s) => ({ onto: `${s.origin}\n` })],
  ['only head-name', (s) => ({ 'head-name': `refs/heads/${s.branch}\n` })],
  ['head-name, onto and orig-head but no todo', (s) => started(s)],
  [
    'every file, with a todo of nothing to apply',
    (s) => ({ ...started(s), 'git-rebase-todo': 'noop\n', 'git-rebase-todo.backup': 'noop\n', interactive: '', quiet: '', msgnum: '0', end: '0' }),
  ],
];

function assertPulled(s: Behind): void {
  assert.equal(existsSync(rebaseMerge(s.b)), false, 'the leftover rebase is still there');
  assert.equal(git(s.b.h, s.b.clone, 'symbolic-ref', '--short', 'HEAD'), s.branch);
  assert.equal(git(s.b.h, s.b.clone, 'rev-parse', 'HEAD'), s.origin);
  assert.equal(git(s.b.h, s.b.clone, 'status', '--porcelain'), '');
  assert.match(ledgerOk(s.b, 'show', 'later', '--repo', 'app'), /Comes later\./);
}

const ASKS_THE_OPERATOR = /An agent does not run these git steps: it asks the operator to run them in a terminal\./;

/**
 * A sync that must not throw the leftover in `state` away: it stops, keeps it, pushes nothing, asks the operator, and
 * does not say to abort it. Only a rebase that got partway has something git rebase --continue would finish.
 */
function assertRefused(s: Behind, ran: Ran, { partway, state = rebaseMerge(s.b) }: { partway: boolean; state?: string }): string {
  const output = needsOperator(ran);
  assert.ok(existsSync(state), 'the leftover rebase was removed');
  assert.equal(remoteHead(s.b.bare), s.origin, 'the sync pushed');
  assert.match(output, ASKS_THE_OPERATOR);
  assert.doesNotMatch(output, /git failed/);
  // git rebase --abort fails on such a leftover, so telling the operator to run it leads nowhere.
  assert.doesNotMatch(output, /git rebase --abort|abort it there/);
  if (partway) assert.match(output, /git rebase --continue/);
  else assert.doesNotMatch(output, /--continue/);
  return output;
}

// ----------------------------------------------------------------------------------------------------- leftover cleared

for (const [what, files] of LEFTOVERS) {
  test(`ledger store sync clears a leftover rebase with ${what} when nothing is unpushed, and pulls`, (t) => {
    const s = behindOrigin(t);
    assert.equal(unpushedCount(s), 0);
    leaveRebase(s.b, files(s));

    ledgerOk(s.b, 'store', 'sync');

    assertPulled(s);
  });
}

// The pull of session-start clears a leftover by the same check as ledger store sync, so one shape shows it is called.
const [sessionWhat, sessionFiles] = LEFTOVERS[LEFTOVERS.length - 1];
test(`the session-start pull clears a leftover rebase with ${sessionWhat} when nothing is unpushed, and pulls`, (t) => {
  const s = behindOrigin(t);
  leaveRebase(s.b, sessionFiles(s));

  hookContext(s.b);

  assertPulled(s);
});

// A rebase starts only for commits made here, so a rebase that git was stopped in always has a commit not pushed yet.
const UNPUSHED_LEFTOVERS: [what: string, files: (s: Behind, mine: string) => Record<string, string>][] = [
  ['an empty rebase-merge', () => ({})],
  ['orig-head at the branch tip', (s, mine) => started(s, mine)],
];

for (const [what, files] of UNPUSHED_LEFTOVERS) {
  test(`ledger store sync clears a leftover rebase with ${what} while a ledger commit is not pushed, then pushes the commit`, (t) => {
    const s = behindOrigin(t);
    ledgerOk(s.b, 'task', 'new', 'mine', '--goal', 'Made on B.');
    assert.equal(unpushedCount(s), 1);
    const mine = git(s.b.h, s.b.clone, 'rev-parse', 'HEAD');
    leaveRebase(s.b, files(s, mine));

    ledgerOk(s.b, 'store', 'sync');

    assert.equal(existsSync(rebaseMerge(s.b)), false, 'the leftover rebase is still there');
    assert.equal(git(s.b.h, s.b.clone, 'symbolic-ref', '--short', 'HEAD'), s.branch);
    assert.equal(git(s.b.h, s.b.clone, 'status', '--porcelain'), '');
    assert.equal(git(s.b.h, s.b.clone, 'rev-parse', 'HEAD'), remoteHead(s.b.bare));
    assert.equal(git(s.b.h, s.b.clone, 'rev-parse', `${remoteHead(s.b.bare)}^`), s.origin);
    assert.ok(remoteFiles(s.b.bare).some((name) => name.endsWith('/mine.json')), 'the commit made on B is not on the remote');
    assert.match(ledgerOk(s.b, 'show', 'mine', '--repo', 'app'), /Made on B\./);
    assert.match(ledgerOk(s.b, 'show', 'later', '--repo', 'app'), /Comes later\./);
  });
}

// ----------------------------------------------------------------------------------------------------- leftover refused

test('ledger store sync keeps a leftover rebase that started from another commit than the branch tip, without saying to continue it', (t) => {
  const s = behindOrigin(t);
  ledgerOk(s.b, 'task', 'new', 'mine', '--goal', 'Made on B.');
  leaveRebase(s.b, started(s));

  const output = assertRefused(s, run(s.b, ['store', 'sync']), { partway: false });

  assert.match(output, /moved since the rebase started/);
});

test('ledger store sync keeps a leftover rebase of another branch than the one checked out, without saying to continue it', (t) => {
  const s = behindOrigin(t);
  leaveRebase(s.b, { 'head-name': 'refs/heads/other\n' });

  assertRefused(s, run(s.b, ['store', 'sync']), { partway: false });
});

test('ledger store sync keeps what git am left in .git/rebase-apply, and asks the operator without a git error', (t) => {
  const s = behindOrigin(t);
  const state = path.join(s.b.clone, '.git/rebase-apply');
  mkdirSync(state);
  writeFileSync(path.join(state, 'applying'), '');

  const output = assertRefused(s, run(s.b, ['store', 'sync']), { partway: false, state });

  assert.match(output, /git am/);
});

test('ledger store sync keeps a rebase that got partway, with HEAD detached, and names the branch', (t) => {
  const s = behindOrigin(t);
  ledgerOk(s.b, 'task', 'new', 'mine', '--goal', 'Made on B.');
  const mine = git(s.b.h, s.b.clone, 'rev-parse', 'HEAD');
  git(s.b.h, s.b.clone, 'checkout', '--quiet', '--detach', s.origin);
  git(s.b.h, s.b.clone, 'cherry-pick', mine);
  leaveRebase(s.b, { ...started(s, mine), done: `pick ${mine} Update ledgers\n`, 'git-rebase-todo': '', msgnum: '1', end: '1' });

  const output = assertRefused(s, run(s.b, ['store', 'sync']), { partway: true });

  assert.match(output, /partway/);
  assert.match(output, new RegExp(String.raw`\b${s.branch}\b`));
});

test('ledger store sync keeps a leftover rebase that stopped at a commit', (t) => {
  const s = behindOrigin(t);
  leaveRebase(s.b, { ...started(s), 'stopped-sha': `${s.tip}\n` });

  assertRefused(s, run(s.b, ['store', 'sync']), { partway: true });
});

test('ledger store sync keeps a leftover rebase that rebased a commit, with HEAD on the branch', (t) => {
  const s = behindOrigin(t);
  ledgerOk(s.b, 'task', 'new', 'mine', '--goal', 'Made on B.');
  const mine = git(s.b.h, s.b.clone, 'rev-parse', 'HEAD');
  leaveRebase(s.b, { ...started(s, mine), done: `pick ${mine} Update ledgers\n` });

  const output = assertRefused(s, run(s.b, ['store', 'sync']), { partway: true });

  assert.match(output, /partway/);
});

test('ledger store sync keeps a leftover rebase with a conflict in the index, without saying to continue it', (t) => {
  const s = behindOrigin(t);
  const ledger = trackedLedger(s.b, 'first');
  const blob = git(s.b.h, s.b.clone, 'rev-parse', `HEAD:${ledger}`);
  const index = spawnSync('git', ['-C', s.b.clone, 'update-index', '--index-info'], {
    encoding: 'utf8',
    input: [`0 ${'0'.repeat(40)}\t${ledger}`, ...[1, 2, 3].map((stage) => `100644 ${blob} ${stage}\t${ledger}`)].join('\n') + '\n',
  });
  assert.equal(index.status, 0, index.stderr);
  assert.match(git(s.b.h, s.b.clone, 'diff', '--name-only', '--diff-filter=U'), new RegExp(ledger));
  leaveRebase(s.b, started(s));

  const output = assertRefused(s, run(s.b, ['store', 'sync']), { partway: false });

  assert.match(output, /conflict/);
});

// A stuck clone keeps taking the writes of ledger commands, and git rebase --quit leaves the working tree as it is.
test('ledger store sync clears a leftover rebase while a ledger has uncommitted changes, then commits and pushes them', (t) => {
  const s = behindOrigin(t);
  const ledger = trackedLedger(s.b, 'first');
  const file = path.join(s.b.clone, ledger);
  writeFileSync(file, readFileSync(file, 'utf8').replace('First.', 'Changed on B.'));
  assert.equal(unpushedCount(s), 0);
  leaveRebase(s.b, {});

  ledgerOk(s.b, 'store', 'sync');

  assert.equal(existsSync(rebaseMerge(s.b)), false, 'the leftover rebase is still there');
  assert.equal(git(s.b.h, s.b.clone, 'symbolic-ref', '--short', 'HEAD'), s.branch);
  assert.equal(git(s.b.h, s.b.clone, 'status', '--porcelain'), '');
  assert.equal(git(s.b.h, s.b.clone, 'rev-parse', 'HEAD'), remoteHead(s.b.bare));
  assert.match(remoteText(s.b.bare, ledger), /Changed on B\./);
  assert.ok(remoteFiles(s.b.bare).some((name) => name.endsWith('/later.json')), 'the ledger A pushed is gone from the remote');
  assert.match(ledgerOk(s.b, 'show', 'later', '--repo', 'app'), /Comes later\./);
});

// --------------------------------------------------------------------------------------------------------- fast-forward

/** A pre-rebase hook in the folder core.hooksPath of the clone names, which notes in `marker` that it ran. */
function preRebaseHook(m: Machine, exit: 0 | 1): string {
  const marker = path.join(m.h, 'pre-rebase-ran');
  const hook = path.join(m.clone, '.git/hooks/pre-rebase');
  writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\nexit ${exit}\n`);
  chmodSync(hook, 0o755);
  return marker;
}

test('ledger store sync fast-forwards when nothing is unpushed, without starting a rebase', (t) => {
  const s = behindOrigin(t);
  assert.equal(unpushedCount(s), 0);
  const marker = preRebaseHook(s.b, 1);

  ledgerOk(s.b, 'store', 'sync');

  assert.equal(existsSync(marker), false, 'a rebase was started');
  assertPulled(s);
});

test('the session-start pull fast-forwards when nothing is unpushed, without starting a rebase', (t) => {
  const s = behindOrigin(t);
  const marker = preRebaseHook(s.b, 1);

  hookContext(s.b);

  assert.equal(existsSync(marker), false, 'a rebase was started');
  assertPulled(s);
});

test('the pre-rebase hook of the clone runs when ledger store sync rebases a commit not pushed yet', (t) => {
  const s = behindOrigin(t);
  ledgerOk(s.b, 'task', 'new', 'mine', '--goal', 'Made on B.');
  assert.equal(unpushedCount(s), 1);
  const marker = preRebaseHook(s.b, 0);

  ledgerOk(s.b, 'store', 'sync');

  assert.ok(existsSync(marker), 'the hook did not run, so the tests that it does not run prove nothing');
  assert.equal(git(s.b.h, s.b.clone, 'rev-parse', `${remoteHead(s.b.bare)}^`), s.origin);
});

// The apply backend does not run post-commit, so a post-commit hook that sees .git/rebase-merge proves the merge backend.
test('ledger store sync rebases with the merge backend when the clone sets rebase.backend to apply', (t) => {
  const s = behindOrigin(t);
  ledgerOk(s.b, 'task', 'new', 'mine', '--goal', 'Made on B.');
  git(s.b.h, s.b.clone, 'config', 'rebase.backend', 'apply');
  const marker = path.join(s.b.h, 'merge-backend-ran');
  const hook = path.join(s.b.clone, '.git/hooks/post-commit');
  writeFileSync(hook, `#!/bin/sh\n[ -d "$(git rev-parse --git-dir)/rebase-merge" ] && touch "${marker}"\nexit 0\n`);
  chmodSync(hook, 0o755);

  ledgerOk(s.b, 'store', 'sync');

  assert.ok(existsSync(marker), 'the rebase did not use the merge backend');
  assert.equal(existsSync(path.join(s.b.clone, '.git/rebase-apply')), false);
  assert.equal(git(s.b.h, s.b.clone, 'rev-parse', `${remoteHead(s.b.bare)}^`), s.origin);
  assert.ok(remoteFiles(s.b.bare).some((name) => name.endsWith('/mine.json')), 'the commit made on B is not on the remote');
});

// --------------------------------------------------------------------------------------------- a stale copy of a moved ledger

/**
 * Machine A made the parent par with the backlog child kid and pushed them; B cloned the remote after. A sync of A that
 * gets stuck keeps kid in the backlog of A's clone while B moves it on.
 */
function parentAndChild(t: TestContext): { a: Machine; b: Machine; bare: string } {
  const bare = remote(t);
  const a = machine(t, bare);
  setUp(a);
  ledgerOk(a, 'task', 'new', 'par', '--goal', 'Parent.');
  ledgerOk(a, 'task', 'new', 'kid', '--goal', 'Child.');
  ledgerOk(a, 'tree', 'add', 'par', 'kid');
  ledgerOk(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  setUp(b);
  return { a, b, bare };
}

/** B starts kid; with `rewrite`, it adds so much to kid's ledger that git no longer sees the archive copy as the backlog ledger renamed. */
function startOnB(b: Machine, { rewrite = false } = {}): void {
  ledgerOk(b, 'go', 'kid');
  if (!rewrite) return;
  const worktree = path.join(b.app, '.claude/worktrees/kid');
  for (let step = 1; step <= 12; step += 1) {
    ok(run(b, ['notes', 'plan', 'add', `Step ${step}: a fairly long piece of work, number ${step}, with plenty of words to change the text a lot`, '--owner', 'opus-implementer'], { cwd: worktree }));
  }
  ok(run(b, ['notes', 'plan', 'summary', 'A long summary sentence that makes the ledger differ much more from its backlog original.'], { cwd: worktree }));
}

const backlogKid = `backlog/${APP}/kid.json`;
const archivedKid = (): string => `archive/${APP}/${today()}-kid.json`;
const activeKid = `active/${APP}/kid.json`;

/** How git sees what happened to the backlog ledger kid between what A last pushed and the remote now: renamed, or deleted. */
function kidSeenByGit(a: Machine): string {
  const pushedByA = git(a.h, a.clone, 'rev-parse', 'HEAD');
  return git(path.dirname(a.bare), a.bare, 'diff', '-M', '--name-status', pushedByA, 'refs/heads/main', '--', backlogKid, `archive/${APP}`, `active/${APP}`);
}

/** A, still holding its stale backlog kid, adds a label to par, which the label cascade writes into kid too, then syncs. */
function cascadeAndSyncOnA(a: Machine): Ran {
  ledgerOk(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  assert.match(readFileSync(path.join(a.clone, backlogKid), 'utf8'), /extra/, 'the cascade did not reach the stale backlog kid, so this proves nothing');
  return run(a, ['store', 'sync']);
}

function assertSyncedWithoutKid(a: Machine, ran: Ran): void {
  assert.equal(ran.status, 0, `the sync failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.doesNotMatch(`${ran.stdout}${ran.stderr}`, /conflict|nothing was pushed/);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(a.bare), 'A did not push');
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
  assert.equal(existsSync(path.join(a.clone, backlogKid)), false, 'the stale backlog kid is still in the clone of A');
  assert.ok(!remoteFiles(a.bare).includes(backlogKid), 'the stale backlog kid is on the remote again');
  assert.match(remoteLedger(a.bare, `backlog/${APP}/par.json`), /^- labels: .*\bextra\b/m, "A's label on par was lost");
}

test('ledger store sync drops an edit to a backlog ledger that another machine retired meanwhile, and keeps the edit that caused it', (t) => {
  const { a, b } = parentAndChild(t);
  startOnB(b, { rewrite: true });
  ledgerOk(b, 'task', 'retire', 'kid', '--force');
  ledgerOk(b, 'store', 'sync');
  const archived = remoteText(b.bare, archivedKid());
  assert.match(kidSeenByGit(a), new RegExp(`^D\\t${backlogKid}$`, 'm'), 'git sees a rename, which the rename test covers');

  assertSyncedWithoutKid(a, cascadeAndSyncOnA(a));

  assert.equal(remoteText(a.bare, archivedKid()), archived, 'the archive copy changed');
});

test('ledger store sync drops an edit to a backlog ledger that another machine started meanwhile, and leaves its active ledger as it is', (t) => {
  const { a, b } = parentAndChild(t);
  startOnB(b);
  ledgerOk(b, 'store', 'sync');
  const active = remoteText(b.bare, activeKid);

  assertSyncedWithoutKid(a, cascadeAndSyncOnA(a));

  assert.equal(remoteText(a.bare, activeKid), active, 'the active ledger changed');
});

test('ledger store sync never writes an edit to a retired backlog ledger into its archive copy, when git sees the archive copy as the ledger renamed', (t) => {
  const { a, b } = parentAndChild(t);
  startOnB(b);
  ledgerOk(b, 'task', 'retire', 'kid', '--force');
  ledgerOk(b, 'store', 'sync');
  const archived = remoteText(b.bare, archivedKid());
  assert.match(kidSeenByGit(a), new RegExp(`^R\\d*\\t${backlogKid}\\t${archivedKid()}$`, 'm'), 'git sees no rename, so this proves nothing');

  assertSyncedWithoutKid(a, cascadeAndSyncOnA(a));

  assert.equal(remoteText(a.bare, archivedKid()), archived, 'the archive copy changed');
  const remoteBytes = gitRan(path.dirname(a.bare), a.bare, 'show', `refs/heads/main:${archivedKid()}`).stdout;
  assert.equal(readFileSync(path.join(a.clone, archivedKid()), 'utf8'), remoteBytes, 'the archive copy in the clone of A differs from the remote');
});

test('ledger store sync still pushes an edit to a backlog ledger no other machine moved, with what the other machine pushed', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(b, 'task', 'new', 'other', '--goal', 'Made on B.');
  ledgerOk(b, 'store', 'sync');

  ledgerOk(a, 'task', 'park', 'kid', '--reason', 'waits for design');
  ledgerOk(a, 'store', 'sync');

  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare));
  assert.match(remoteLedger(bare, backlogKid), /^- status: parked .* — waits for design$/m);
  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/other.json`), 'what B pushed is gone from the remote');
  assert.match(ledgerOk(a, 'show', 'other', '--repo', 'app'), /Made on B\./);
});

/**
 * A sync of A stopped on the conflict in `conflicted`, with the rebase aborted: nothing pushed, the commits made here kept,
 * and the steps to merge by hand. Gives the output.
 */
function assertAborted(a: Machine, ran: Ran, pushed: string, head: string, conflicted: string): string {
  const output = needsOperator(ran);
  assert.match(output, /has a conflict with the ledger commits made here/);
  assert.ok(output.includes(conflicted), `the message does not name ${conflicted}:\n${output}`);
  assert.match(output, ASKS_THE_OPERATOR);
  assert.equal(remoteHead(a.bare), pushed, 'the sync pushed');
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), head, 'the commits made here moved');
  assert.equal(existsSync(path.join(a.clone, '.git/rebase-merge')), false, 'the rebase was left half done');
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
  return output;
}

/** A sync that stops on a backlog ledger one side deleted says to keep the deletion and shows the edit it drops. */
function assertKeepDeletion(output: string, dropped: RegExp): void {
  assert.ok(output.includes(`git rm ${backlogKid}`), `the message does not say to keep the deletion:\n${output}`);
  assert.match(output, dropped);
}

test('ledger store sync stops when another machine edited a backlog ledger that was started here, says to keep the deletion, and shows their edit', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(b, 'notes', 'label', 'add', 'extra', '--task', 'par');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'go', 'kid');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);

  assertKeepDeletion(output, /^\+\s*"extra"/m);
});

test('ledger store sync stops when another machine discarded a backlog ledger edited here, says to keep the deletion, and shows the edit made here', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(b, 'task', 'discard', 'kid');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);

  assertKeepDeletion(output, /^\+\s*"extra"/m);
});

test('ledger store sync stops when the remote deleted a backlog ledger edited here and holds a copy of it only under another repo key', (t) => {
  const { a, bare } = parentAndChild(t);
  const other = plainClone(a);
  const moved = `archive/${encodeURIComponent('github.com/someone/else')}/2026-11-02-kid.json`;
  mkdirSync(path.join(other, path.dirname(moved)), { recursive: true });
  writeFileSync(path.join(other, moved), readFileSync(path.join(other, backlogKid), 'utf8'));
  rmSync(path.join(other, backlogKid));
  pushFrom(a, other, 'Move kid to another repo');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);
});

test('ledger store sync stops when both machines edited the same backlog ledger', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(b, 'task', 'park', 'kid', '--reason', 'parked on B');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'task', 'park', 'kid', '--reason', 'parked on A');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);
  assert.ok(output.includes(`${backlogKid}: status changed on both machines`), `the message does not name the field:\n${output}`);
});

test('ledger store sync stops, and writes no record, when the edits of both machines merge to a record that is not valid', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(a, 'notes', 'question', 'Which?', '--task', 'kid');
  ledgerOk(a, 'notes', 'question', 'Why?', '--task', 'kid');
  ledgerOk(a, 'store', 'sync');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(b, 'notes', 'remove', 'question', '2', '--task', 'kid');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'notes', 'question', 'When?', '--task', 'kid');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);
  assert.ok(output.includes(`${backlogKid}: the merged record is not valid: Not a task record: questions does not read back the same`), `the message does not say why the merge is not valid:\n${output}`);
});

test('ledger store sync merges a parent ledger in which each machine retired a different child and copied its report', (t) => {
  const bare = remote(t);
  const a = machine(t, bare);
  setUp(a);
  ledgerOk(a, 'task', 'new', 'par', '--goal', 'Parent.');
  for (const kid of ['kid', 'kid2']) {
    ledgerOk(a, 'task', 'new', kid, '--goal', 'Child.');
    ledgerOk(a, 'tree', 'add', 'par', kid);
    ledgerOk(a, 'notes', 'report', '--parent', `Report of ${kid}.`, '--task', kid);
  }
  ledgerOk(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  setUp(b);
  ledgerOk(b, 'task', 'retire', 'kid');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(a, 'task', 'retire', 'kid2');

  const ran = run(a, ['store', 'sync']);

  assert.equal(ran.status, 0, `the sync failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare), 'A did not push');
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
  const par = readRecordJson(remoteText(bare, `backlog/${APP}/par.json`), 'par.json');
  assert.deepEqual(par.children.map(({ slug, mark }) => [slug, mark?.kind]), [['kid', 'retired'], ['kid2', 'retired']]);
  for (const kid of ['kid', 'kid2']) assert.ok(par.notes.join('\n').includes(`### ${kid}\nReport of ${kid}.`), `the notes lack the report of ${kid}:\n${par.notes.join('\n')}`);
});

test('ledger store sync merges a ledger to which two commits made here each added a note, after the note the other machine added', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(b, 'notes', 'note', 'From B.', '--task', 'par');
  ledgerOk(b, 'store', 'sync');
  const synced = git(a.h, a.clone, 'rev-parse', 'HEAD');
  ledgerOk(a, 'notes', 'note', 'From A, first.', '--task', 'par');
  ledgerOk(a, 'notes', 'note', 'From A, second.', '--task', 'par');
  assert.equal(git(a.h, a.clone, 'rev-list', '--count', `${synced}..HEAD`), '2', 'A did not add the notes in two commits');

  const ran = run(a, ['store', 'sync']);

  assert.equal(ran.status, 0, `the sync failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare), 'A did not push');
  const notes = readRecordJson(remoteText(bare, `backlog/${APP}/par.json`), 'par.json').notes.join('\n');
  const places = ['From B.', 'From A, first.', 'From A, second.'].map((note) => notes.indexOf(note));
  assert.ok(places.every((place, i) => place !== -1 && (i === 0 || place > places[i - 1])), `the notes do not hold each note, the remote's first:\n${notes}`);
});

const meterKid = `meter/${APP}/kid.jsonl`;
const ASKED = ['2030-06-15T10:00:00.000Z', '2030-06-15T11:00:00.000Z'].map((at) => ({ kind: 'question', at }));

/**
 * Syncs A after B pushed, and gives the events of the meter log of kid as the remote holds it. It checks the lines
 * too, as meterLogEvents reads a line held twice as one event.
 */
function syncedMeter({ a, bare }: { a: Machine; bare: string }): MeterEvent[] {
  const ran = run(a, ['store', 'sync']);
  assert.equal(ran.status, 0, `the sync failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare), 'A did not push');
  const lines = remoteText(bare, meterKid).split('\n').filter((line) => line !== '');
  const events = meterLogEvents(lines);
  assert.equal(new Set(lines).size, lines.length, `the meter log holds a line twice:\n${lines.join('\n')}`);
  assert.equal(lines.length, events.length, `the meter log holds a line for no event of its own:\n${lines.join('\n')}`);
  return events;
}

test('ledger store sync keeps each event both machines appended to the meter log of one task, once, and leaves the ledger as it was', (t) => {
  const { a, b, bare } = parentAndChild(t);
  const kid = remoteText(bare, backlogKid);
  ledgerOk(b, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T11:00:00Z');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(a, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T10:00:00Z');
  ledgerOk(a, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T11:00:00Z');

  assert.deepEqual(syncedMeter({ a, bare }), ASKED);
  assert.equal(remoteText(bare, backlogKid), kid);
});

test('ledger store sync keeps the meter events appended here to a backlog task the other machine retired, and its archive copy as that machine made it', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(b, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T11:00:00Z');
  ledgerOk(b, 'task', 'retire', 'kid');
  ledgerOk(b, 'store', 'sync');
  const archived = remoteText(bare, archivedKid());
  ledgerOk(a, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T10:00:00Z');

  assert.deepEqual(syncedMeter({ a, bare }), ASKED);
  assert.equal(remoteText(bare, archivedKid()), archived);
  assert.equal(remoteFiles(bare).includes(backlogKid), false);
});

test('ledger store sync keeps the meter events appended here to a backlog task the other machine started', (t) => {
  const { a, b, bare } = parentAndChild(t);
  startOnB(b);
  ledgerOk(b, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T11:00:00Z');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(a, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T10:00:00Z');

  assert.deepEqual(syncedMeter({ a, bare }), ASKED);
  assert.ok(remoteFiles(bare).includes(activeKid));
});

test('ledger store sync keeps each meter event both machines appended to a retired task, while the archive copy both changed keeps the remote bytes', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(a, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T10:00:00Z');
  ledgerOk(a, 'task', 'retire', 'kid');
  ledgerOk(a, 'store', 'sync');
  ledgerOk(b, 'store', 'sync');
  const changeOn = (m: Machine, by: string, at: string): void => {
    const copy = path.join(m.clone, archivedKid());
    writeFileSync(copy, readFileSync(copy, 'utf8').replace('"Child."', `"Changed on ${by}."`));
    appendFileSync(path.join(m.clone, meterKid), `${JSON.stringify({ kind: 'question', at })}\n`);
  };
  changeOn(b, 'B', '2030-06-15T11:00:00.000Z');
  ledgerOk(b, 'store', 'sync');
  const archived = remoteText(bare, archivedKid());
  assert.match(archived, /Changed on B\./, 'B pushed no change of the archive copy, so the sync of A merges none');
  changeOn(a, 'A', '2030-06-15T12:00:00.000Z');

  assert.deepEqual(syncedMeter({ a, bare }), [...ASKED, { kind: 'question', at: '2030-06-15T12:00:00.000Z' }]);
  assert.equal(remoteText(bare, archivedKid()), archived, 'the archive copy changed here won over the remote one');
});

for (const [what, unpushed] of [
  ['with nothing else to push, so the pull is a fast-forward', false],
  ['beside a commit not pushed yet, so the pull rebases it', true],
] as const) {
  test(`ledger store pull keeps a question added here and not committed yet, still uncommitted, when the other machine appended to its meter log, ${what}`, (t) => {
    const { a, b, bare } = parentAndChild(t);
    ledgerOk(b, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T11:00:00Z');
    ledgerOk(b, 'store', 'sync');
    if (unpushed) ledgerOk(a, 'notes', 'note', 'From A.', '--task', 'par');
    const head = git(a.h, a.clone, 'rev-parse', 'HEAD');
    ledgerOk(a, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T10:00:00Z');
    assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), head, 'the question made a commit of its own');

    const ran = run(a, ['store', 'pull']);

    assert.equal(ran.status, 0, `the pull failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
    assert.equal(git(a.h, a.clone, 'merge-base', '--is-ancestor', remoteHead(bare), 'HEAD'), '', 'A did not pull');
    assert.equal(git(a.h, a.clone, 'status', '--porcelain', '--', 'meter'), `M ${meterKid}`, 'the pull committed the question, or dropped it');
    assert.deepEqual(meterLogEvents(readFileSync(path.join(a.clone, meterKid), 'utf8').split('\n')), ASKED);
    assert.deepEqual(syncedMeter({ a, bare }), ASKED);
  });
}

test('ledger store pull that fails leaves a question added here and not committed yet as it was', (t) => {
  const { a, b } = parentAndChild(t);
  ledgerOk(b, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T11:00:00Z');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(a, 'notes', 'note', 'From A.', '--task', 'par');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');
  ledgerOk(a, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T10:00:00Z');
  const pending = readFileSync(path.join(a.clone, meterKid), 'utf8');
  // A ledger left uncommitted beside the question makes git refuse the rebase.
  appendFileSync(path.join(a.clone, `backlog/${APP}/par.json`), '\n');

  const ran = run(a, ['store', 'pull']);

  assert.notEqual(ran.status, 0, `the pull did not fail; stdout:\n${ran.stdout}`);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(path.join(a.clone, meterKid), 'utf8'), pending);
});

/** Where a pull sets aside the uncommitted lines of a meter log, so that a pull killed midway loses none. */
const setAsideFolder = (m: Machine): string => path.join(m.clone, '.git', 'ledger-meter-pending');
const questionLine = (at: string): string => `${JSON.stringify({ kind: 'question', at })}\n`;

test('ledger store pull keeps the set-aside lines of a pull that was killed, after the lines it pulls and without the ones it holds, uncommitted, and removes them', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(b, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T11:00:00Z');
  ledgerOk(b, 'store', 'sync');
  const pushed = `${remoteText(bare, meterKid)}\n`;
  const setAside = path.join(setAsideFolder(a), meterKid);
  mkdirSync(path.dirname(setAside), { recursive: true });
  writeFileSync(setAside, questionLine('2030-06-15T10:00:00.000Z') + pushed);

  const ran = run(a, ['store', 'pull']);

  assert.equal(ran.status, 0, `the pull failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(readFileSync(path.join(a.clone, meterKid), 'utf8'), pushed + questionLine('2030-06-15T10:00:00.000Z'));
  assert.equal(git(a.h, a.clone, 'status', '--porcelain', '--', 'meter'), `M ${meterKid}`, 'the pull committed the set-aside lines');
  assert.equal(existsSync(setAsideFolder(a)), false, 'the set-aside lines are still there');
});

test('ledger store pull holds the uncommitted lines of a meter log in a file of the git folder while it pulls, and removes it after', (t) => {
  const { a, b } = parentAndChild(t);
  ledgerOk(b, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T11:00:00Z');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(a, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T10:00:00Z');
  const pending = readFileSync(path.join(a.clone, meterKid), 'utf8');
  const seen = path.join(a.h, 'seen-while-pulling');
  stubGit(a, ['--ff-only'], `cp -R ${JSON.stringify(setAsideFolder(a))} ${JSON.stringify(seen)}`);

  const ran = run(a, ['store', 'pull']);

  assert.equal(ran.status, 0, `the pull failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(readFileSync(path.join(seen, meterKid), 'utf8'), pending);
  assert.equal(existsSync(setAsideFolder(a)), false, 'the set-aside lines are still there');
});

test('ledger store pull neither reads nor follows a set-aside file that is a symbolic link, and removes the link', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(b, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T11:00:00Z');
  ledgerOk(b, 'store', 'sync');
  const outside = path.join(a.h, 'outside.jsonl');
  writeFileSync(outside, questionLine('2030-06-15T09:00:00.000Z'));
  const setAside = path.join(setAsideFolder(a), meterKid);
  mkdirSync(path.dirname(setAside), { recursive: true });
  symlinkSync(outside, setAside);

  const ran = run(a, ['store', 'pull']);

  assert.equal(ran.status, 0, `the pull failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(readFileSync(path.join(a.clone, meterKid), 'utf8'), `${remoteText(bare, meterKid)}\n`);
  assert.equal(readFileSync(outside, 'utf8'), questionLine('2030-06-15T09:00:00.000Z'));
  assert.equal(existsSync(setAsideFolder(a)), false, 'the link is still there');
});

test('ledger store pull leaves a meter log that is a symbolic link, and the file it leads to, as they were, beside a question it sets aside', (t) => {
  const { a, b } = parentAndChild(t);
  ledgerOk(b, 'task', 'meter', 'question', '--task', 'par', '--asked', '2030-06-15T11:00:00Z');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(a, 'task', 'meter', 'question', '--task', 'par', '--asked', '2030-06-15T10:00:00Z');
  const outside = path.join(a.h, 'outside.jsonl');
  writeFileSync(outside, questionLine('2030-06-15T09:00:00.000Z'));
  symlinkSync(outside, path.join(a.clone, meterKid));

  const ran = run(a, ['store', 'pull']);

  assert.equal(ran.status, 0, `the pull failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(readlinkSync(path.join(a.clone, meterKid)), outside);
  assert.equal(readFileSync(outside, 'utf8'), questionLine('2030-06-15T09:00:00.000Z'));
  assert.deepEqual(meterLogEvents(readFileSync(path.join(a.clone, `meter/${APP}/par.jsonl`), 'utf8').split('\n')), ASKED);
});

test('ledger store sync stops when both machines archived a different copy under one archive name', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(b, 'task', 'retire', 'kid');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'notes', 'note', 'Retired on A.', '--task', 'kid');
  ledgerOk(a, 'task', 'retire', 'kid');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  assertAborted(a, run(a, ['store', 'sync']), pushed, head, archivedKid());
});

/** A git in front of the real one on the PATH of `m`'s ledger commands, which runs `instead` for each git command whose arguments contain one of `on`. */
function stubGit(m: Machine, on: string[], instead: string): void {
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const file = path.join(m.h, 'stub-bin/git');
  writeFileSync(file, `#!/bin/sh\ncase "$*" in ${on.map((each) => `*${JSON.stringify(each)}*`).join('|')}) ${instead};; esac\nexec ${JSON.stringify(real)} "$@"\n`);
  chmodSync(file, 0o755);
}

/** Fails each git command whose arguments contain one of `failOn`, with the exit code of a git that dies, as one that fails in the middle of a sync does. */
const failingGit = (m: Machine, ...failOn: string[]): void => stubGit(m, failOn, 'echo "injected failure" >&2; exit 128');

/** Each git command whose arguments contain `stallOn` creates `ran`, then runs until it is stopped, as a git that hangs does. */
const stallingGit = (m: Machine, stallOn: string, ran: string): void => stubGit(m, [stallOn], `touch ${JSON.stringify(ran)}; exec sleep 60`);

/** A sync that git failed while it settled a conflict, after it undid the pull: exit 1, as the next sync pulls again, and no question for the operator. */
function assertPullUndone(ran: Ran): void {
  const output = failed(ran);
  assert.match(output, /injected failure/);
  assert.match(output, /undone.*the next sync pulls again/);
  assert.doesNotMatch(output, ASKS_THE_OPERATOR);
}

test('ledger store sync aborts the rebase when git fails while it settles a conflict, keeps the commits made here, and exits 1', (t) => {
  const { a, b, bare } = parentAndChild(t);
  startOnB(b, { rewrite: true });
  ledgerOk(b, 'task', 'retire', 'kid', '--force');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');
  failingGit(a, ' rm --quiet --force ');

  assertPullUndone(run(a, ['store', 'sync']));

  assert.equal(remoteHead(bare), pushed, 'the sync pushed');
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), head, 'the commits made here moved');
  assert.equal(existsSync(path.join(a.clone, '.git/rebase-merge')), false, 'the rebase was left half done');
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
});

test('ledger store sync leaves the branch whole, pushes nothing and exits 1 when git fails while it puts back an archive copy, and the next sync pushes', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(a, 'task', 'retire', 'kid');
  ledgerOk(a, 'store', 'sync');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(b, 'task', 'new', 'other', '--goal', 'Made on B.');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  const file = path.join(a.clone, archivedKid());
  writeFileSync(file, readFileSync(file, 'utf8').replace('"Child."', '"Changed on A."'));
  failingGit(a, 'Keep the archive copies');

  const output = failed(run(a, ['store', 'sync']));

  assert.match(output, /injected failure/);
  assert.doesNotMatch(output, ASKS_THE_OPERATOR);
  assert.equal(remoteHead(bare), pushed, 'the sync pushed');
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '', 'the put-back was left half done');
  assert.equal(existsSync(path.join(a.clone, '.git/rebase-merge')), false);
  rmSync(path.join(a.h, 'stub-bin/git'));
  ledgerOk(a, 'store', 'sync');
  assert.equal(remoteText(bare, archivedKid()).includes('Changed on A.'), false, 'the next sync pushed the changed archive copy');
});

test('ledger store sync puts back an archive copy that a commit made here changed, when it rebases', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(a, 'task', 'retire', 'kid');
  ledgerOk(a, 'store', 'sync');
  const archived = remoteText(bare, archivedKid());
  ledgerOk(b, 'store', 'sync');
  ledgerOk(b, 'task', 'new', 'other', '--goal', 'Made on B.');
  ledgerOk(b, 'store', 'sync');
  const file = path.join(a.clone, archivedKid());
  writeFileSync(file, readFileSync(file, 'utf8').replace('"Child."', '"Changed on A."'));

  ledgerOk(a, 'store', 'sync');

  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare));
  assert.equal(remoteText(bare, archivedKid()), archived, 'the archive copy changed');
  assert.ok(remoteFiles(bare).includes(`backlog/${APP}/other.json`), 'what B pushed is gone from the remote');
});

/** A sync of A that git stopped: nothing pushed, and the branch at `head`, the commits made here, with no rebase or change left. */
function assertUndone(a: Machine, pushed: string, head: string): void {
  assert.equal(remoteHead(a.bare), pushed, 'the sync pushed');
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), head, 'the branch is not at the commits made here');
  assert.equal(existsSync(rebaseMerge(a)), false, 'the rebase was left half done');
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
}

/** B started kid and pushed; A, with its stale backlog kid, added a label to par, which the cascade wrote into kid too. */
function staleEditOnA(t: TestContext): { a: Machine; pushed: string; head: string } {
  const { a, b, bare } = parentAndChild(t);
  startOnB(b);
  ledgerOk(b, 'store', 'sync');
  ledgerOk(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  return { a, pushed: remoteHead(bare), head: git(a.h, a.clone, 'rev-parse', 'HEAD') };
}

test('ledger store sync stops when the remote deleted a backlog ledger edited here, and only a commit made here holds its active ledger', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(b, 'task', 'discard', 'kid');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  const backlog = path.join(a.clone, backlogKid);
  mkdirSync(path.join(a.clone, path.dirname(activeKid)), { recursive: true });
  writeFileSync(path.join(a.clone, activeKid), readFileSync(backlog, 'utf8'));
  git(a.h, a.clone, 'add', '--', activeKid);
  git(a.h, a.clone, 'commit', '--quiet', '-m', 'Add an active ledger of kid');
  writeFileSync(backlog, readFileSync(backlog, 'utf8').replace('"Child."', '"Edited on A."'));
  git(a.h, a.clone, 'commit', '--quiet', '-am', 'Edit the backlog ledger of kid');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);
});

test('ledger store sync stops when another machine discarded a revived backlog ledger edited here, though an archive copy it revived exists', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(a, 'task', 'retire', 'kid');
  ledgerOk(a, 'task', 'new', 'kid', '--revive', '--goal', 'Again.');
  ledgerOk(a, 'store', 'sync');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(b, 'task', 'discard', 'kid');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'notes', 'note', 'Worth keeping.', '--task', 'kid');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);

  assertKeepDeletion(output, /Worth keeping\./);
});

test('ledger store sync drops an edit to a revived backlog ledger that another machine retired again', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(a, 'task', 'retire', 'kid');
  ledgerOk(a, 'task', 'new', 'kid', '--revive', '--goal', 'Again.');
  ledgerOk(a, 'store', 'sync');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(b, 'task', 'retire', 'kid');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(a, 'notes', 'note', 'Worth keeping.', '--task', 'kid');

  const ran = run(a, ['store', 'sync']);

  assert.equal(ran.status, 0, `the sync failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare));
  assert.equal(existsSync(path.join(a.clone, backlogKid)), false, 'the stale backlog kid is still in the clone of A');
  assert.ok(!remoteFiles(bare).includes(backlogKid), 'the stale backlog kid is on the remote again');
});

test('ledger store sync stops when another machine discarded a revived backlog ledger edited here and deleted the archive copy it revived, and only an older copy is left', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(a, 'task', 'retire', 'kid');
  const older = `archive/${APP}/2026-10-01-kid.json`;
  writeFileSync(path.join(a.clone, older), readFileSync(path.join(a.clone, archivedKid()), 'utf8'));
  git(a.h, a.clone, 'add', '--', older);
  git(a.h, a.clone, 'commit', '--quiet', '-m', 'Add an older archive copy of kid');
  ledgerOk(a, 'task', 'new', 'kid', '--revive', '--goal', 'Again.');
  ledgerOk(a, 'store', 'sync');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(b, 'task', 'discard', 'kid');
  // ledger task discard never deletes an archive copy, so a person did.
  rmSync(path.join(b.clone, archivedKid()));
  ledgerOk(b, 'store', 'sync');
  assert.deepEqual(remoteFiles(bare).filter((file) => file.includes('kid')), [older], 'B left more than the older archive copy of kid, so this proves nothing');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'notes', 'note', 'Worth keeping.', '--task', 'kid');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);

  assertKeepDeletion(output, /Worth keeping\./);
});

test('ledger store sync drops an edit to a backlog ledger that the remote retired as an archive copy named after its branch', (t) => {
  const { a } = parentAndChild(t);
  const other = plainClone(a);
  const named = `archive/${APP}/2026-10-21-feature-kid.json`;
  mkdirSync(path.join(other, path.dirname(named)), { recursive: true });
  writeFileSync(path.join(other, named), readFileSync(path.join(other, backlogKid), 'utf8'));
  rmSync(path.join(other, backlogKid));
  pushFrom(a, other, 'Retire kid as a copy named after its branch');

  assertSyncedWithoutKid(a, cascadeAndSyncOnA(a));
});

const backlogMarkdown = (slug: string): string => `backlog/${APP}/${slug}.md`;
const backlogRecord = (slug: string): string => `backlog/${APP}/${slug}.json`;

/** The backlog ledgers `slugs` kept as Markdown, as before task records, on the remote and in the clones of A and B. */
function asMarkdown(a: Machine, b: Machine, ...slugs: string[]): void {
  const other = plainClone(a, 'markdown');
  for (const slug of slugs) {
    writeFileSync(path.join(other, backlogMarkdown(slug)), remoteLedger(a.bare, backlogRecord(slug)));
    rmSync(path.join(other, backlogRecord(slug)));
  }
  pushFrom(a, other, 'Keep the backlog ledgers as Markdown');
  ledgerOk(a, 'store', 'sync');
  ledgerOk(b, 'store', 'sync');
  for (const slug of slugs) {
    assert.ok(existsSync(path.join(a.clone, backlogMarkdown(slug))) && !existsSync(path.join(a.clone, backlogRecord(slug))), `A holds no Markdown ${slug}, so this proves nothing`);
  }
}

// Whether the task moved on there or was discarded, the record a write here made of the Markdown would bring it back.
for (const [what, command] of [
  ['retired', 'retire'],
  ['discarded, never archived,', 'discard'],
] as const) {
  test(`ledger store sync stops when another machine ${what} a backlog ledger that a write here turned from Markdown into a record, says to keep the deletion, and shows the edit`, (t) => {
    const { a, b, bare } = parentAndChild(t);
    asMarkdown(a, b, 'kid');
    ledgerOk(b, 'task', command, 'kid');
    ledgerOk(b, 'store', 'sync');
    const pushed = remoteHead(bare);
    ledgerOk(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
    const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

    const output = assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);

    assertKeepDeletion(output, /^\+- labels: .*\bextra\b/m);
  });
}

test('ledger store sync stops, and keeps the decision made here, when another machine discarded a Markdown ledger filed under the slug of an archived task', (t) => {
  const { a, b, bare } = parentAndChild(t);
  const other = plainClone(a, 'keep');
  const unrelated = `archive/${APP}/2026-10-01-kid.json`;
  mkdirSync(path.join(other, path.dirname(unrelated)), { recursive: true });
  writeFileSync(path.join(other, unrelated), readFileSync(path.join(other, backlogKid), 'utf8'));
  writeFileSync(path.join(other, backlogMarkdown('kid')), remoteLedger(a.bare, backlogKid).replace(/^# Task ledger — kid$/m, '# Task ledger — keep'));
  rmSync(path.join(other, backlogKid));
  pushFrom(a, other, 'File the task keep as kid.md, beside an archive copy of kid');
  ledgerOk(a, 'store', 'sync');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(b, 'task', 'discard', 'keep');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'notes', 'decide', 'Keep files', '--because', 'they are simple', '--tag', 'observed', '--task', 'keep');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);

  assertKeepDeletion(output, /^\+.*Keep files/m);
  assert.match(readFileSync(path.join(a.clone, backlogKid), 'utf8'), /Keep files/, 'the decision made here is gone');
});

/** The line of a hand merge that gives the steps to run, in order. */
const handMergeSteps = (output: string): string => output.split('\n').find((line) => line.includes('To merge by hand:')) ?? '';

function assertInOrder(steps: string, order: string[]): void {
  const at = order.map((step) => steps.indexOf(step));
  assert.ok(at.every((index, nth) => index >= 0 && (nth === 0 || index > at[nth - 1])), `the steps do not ${order.join(', then ')}:\n${steps}`);
}

/** B retired kid and discarded kid2, which A kept as Markdown and edited through a label on par; A's sync stopped. Gives its output. */
function twoStaleRecords(t: TestContext): { a: Machine; bare: string; output: string } {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(a, 'task', 'new', 'kid2', '--goal', 'Second child.');
  ledgerOk(a, 'tree', 'add', 'par', 'kid2');
  ledgerOk(a, 'store', 'sync');
  asMarkdown(a, b, 'kid', 'kid2');
  ledgerOk(b, 'task', 'retire', 'kid');
  ledgerOk(b, 'task', 'discard', 'kid2');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');
  const output = assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);
  for (const file of [backlogKid, backlogRecord('kid2')]) assert.ok(output.includes(`git rm ${file}`), `the message does not say to keep the deletion of ${file}:\n${output}`);
  return { a, bare, output };
}

/** The rebase by hand of the steps for a record a write here made of Markdown that the remote deleted. */
const REBASE_BY_HAND = ['rebase', '--reapply-cherry-picks', '-X', 'no-renames', 'origin/main'];

/** A sync between two hand-merge steps, as a write starts one in the background: whether it pushes or stops, none of `dropped` may reach the remote. */
function syncBetweenSteps(a: Machine, dropped: string[]): void {
  run(a, ['store', 'sync', '--quiet']);
  for (const file of dropped) assert.ok(!remoteFiles(a.bare).includes(file), `a sync between the hand-merge steps pushed ${file}`);
}

/**
 * Follows the hand-merge steps of `output`, with a sync between every two of them: keeps the deletion of `dropped` and
 * every other record, and settles each conflict of the rebase by hand in `conflicted` with the side replayed. Then A has
 * pushed, and none of `dropped` is on the remote.
 */
function followHandMerge(a: Machine, output: string, { dropped, conflicted = [] }: { dropped: string[]; conflicted?: string[] }): void {
  const settle = conflicted.length === 0 ? [] : ['fix each file', 'git add it', 'git rebase --continue'];
  assertInOrder(handMergeSteps(output), ['git rm each file below whose deletion you keep', 'git commit if anything is staged', `git ${REBASE_BY_HAND.join(' ')}`, ...settle, 'ledger store sync']);
  const between = (): void => syncBetweenSteps(a, dropped);
  between();
  for (const file of dropped) {
    git(a.h, a.clone, 'rm', '--quiet', file);
    between();
  }
  if (gitRan(a.h, a.clone, 'diff', '--cached', '--quiet').status !== 0) git(a.h, a.clone, 'commit', '--quiet', '-m', 'Keep the deletions');
  between();
  for (let rebase = gitRan(a.h, a.clone, ...REBASE_BY_HAND); rebase.status !== 0; rebase = gitRan(a.h, a.clone, '-c', 'core.editor=true', 'rebase', '--continue')) {
    assert.ok(conflicted.length > 0, `the rebase by hand stopped:\n${rebase.stdout}${rebase.stderr}`);
    between();
    for (const file of conflicted) git(a.h, a.clone, 'checkout', '--theirs', '--', file);
    between();
    git(a.h, a.clone, 'add', '--', ...conflicted);
    between();
  }
  between();
  ledgerOk(a, 'store', 'sync');

  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(a.bare), 'A did not push');
  for (const file of dropped) assert.ok(!remoteFiles(a.bare).includes(file), `${file} is on the remote again`);
}

test('ledger store sync names each backlog ledger a write here turned from Markdown into a record that another machine deleted, and its steps, followed with a sync between any two, push neither', (t) => {
  const { a, bare, output } = twoStaleRecords(t);
  assert.doesNotMatch(handMergeSteps(output), /rebase --continue/, 'the steps are those of a rebase that stopped, which this one does not');

  followHandMerge(a, output, { dropped: [backlogKid, backlogRecord('kid2')] });

  for (const file of [backlogMarkdown('kid'), backlogMarkdown('kid2')]) assert.ok(!remoteFiles(bare).includes(file), `${file} is on the remote again`);
  assert.match(remoteLedger(bare, backlogRecord('par')), /^- labels: .*\bextra\b/m, "A's label on par was lost");
});

test('ledger store sync gives steps that keep a record a write here made of Markdown that another machine deleted, and, followed with a sync between any two, push only that record', (t) => {
  const { a, bare, output } = twoStaleRecords(t);

  followHandMerge(a, output, { dropped: [backlogKid] });

  assert.match(remoteLedger(bare, backlogRecord('kid2')), /^- labels: .*\bextra\b/m, 'the record of kid2 kept here was not pushed');
});

// git rebase skips a commit made here whose change the remote made already, though a commit before it brings the file back.
test('ledger store sync never pushes a record a write here made of Markdown, when the remote made the same record and deleted it in a commit of its own, and the steps are followed with a sync between any two', (t) => {
  const { a, b, bare } = parentAndChild(t);
  asMarkdown(a, b, 'kid');
  ledgerOk(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  const other = plainClone(a, 'same-record');
  rmSync(path.join(other, backlogMarkdown('kid')));
  writeFileSync(path.join(other, backlogKid), readFileSync(path.join(a.clone, backlogKid)));
  pushFrom(a, other, 'Turn kid into the record A made of it');
  rmSync(path.join(other, backlogKid));
  pushFrom(a, other, 'Delete the record of kid');
  const pushed = remoteHead(bare);
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');
  const output = assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);

  followHandMerge(a, output, { dropped: [backlogKid] });

  assert.match(remoteLedger(bare, backlogRecord('par')), /^- labels: .*\bextra\b/m, "A's label on par was lost");
});

test('ledger store sync that stops at a conflict also names a record a write here made of Markdown that another machine deleted, and its steps, followed with a sync between any two, do not push it', (t) => {
  const { a, b, bare } = parentAndChild(t);
  asMarkdown(a, b, 'kid');
  ledgerOk(b, 'task', 'retire', 'kid');
  ledgerOk(b, 'task', 'park', 'par', '--reason', 'parked on B');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  ledgerOk(a, 'task', 'park', 'par', '--reason', 'parked on A');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogRecord('par'));

  assertKeepDeletion(output, /^\+- labels: .*\bextra\b/m);
  followHandMerge(a, output, { dropped: [backlogKid], conflicted: [backlogRecord('par')] });
});

test('ledger store sync stops when another machine discarded a revived Markdown ledger that a write here turned into a record, says to keep the deletion, and shows the edit', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(a, 'task', 'retire', 'kid');
  ledgerOk(a, 'task', 'new', 'kid', '--revive', '--goal', 'Again.');
  ledgerOk(a, 'store', 'sync');
  asMarkdown(a, b, 'kid');
  ledgerOk(b, 'task', 'discard', 'kid');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  ledgerOk(a, 'notes', 'note', 'Worth keeping.', '--task', 'kid');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  const output = assertAborted(a, run(a, ['store', 'sync']), pushed, head, backlogKid);

  assertKeepDeletion(output, /Worth keeping\./);
});

test('ledger store sync aborts the rebase, and takes no side, when git fails to read one side of a label conflict, and exits 1', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(a, 'task', 'new', 'on-a', '--goal', 'On A.', '--label', 'shared');
  ledgerOk(b, 'task', 'new', 'on-b', '--goal', 'On B.', '--label', 'shared');
  ledgerOk(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');
  failingGit(a, 'show :3:labels/');

  assertPullUndone(run(a, ['store', 'sync']));

  assertUndone(a, pushed, head);
});

test('ledger store sync aborts the rebase when git fails to tell whether a settled commit still changes anything, and exits 1', (t) => {
  const { a, pushed, head } = staleEditOnA(t);
  failingGit(a, 'diff --cached --quiet');

  assertPullUndone(run(a, ['store', 'sync']));

  assertUndone(a, pushed, head);
});

test('ledger store sync aborts the rebase when git rebase --continue or --skip fails after a conflict was settled, and exits 1', (t) => {
  const { a, pushed, head } = staleEditOnA(t);
  failingGit(a, 'rebase --continue', 'rebase --skip');

  assertPullUndone(run(a, ['store', 'sync']));

  assertUndone(a, pushed, head);
});

test('a pull undone after settling a conflict stopped asks the operator only when what stopped it needs a person', () => {
  const remote = { shown: 'github.com/me/ledgers' };

  const forPerson = stoppedSettling(remote, new Failure('Two machines wrote one label.', 6));
  const forRetry = stoppedSettling(remote, new Failure('git failed in the clone: injected failure'));

  assert.equal(forPerson.exitCode, 6);
  assert.match(forPerson.message, /undone[\s\S]*Two machines wrote one label\./);
  assert.match(forPerson.message, ASKS_THE_OPERATOR);
  assert.equal(forRetry.exitCode, 1);
  assert.match(forRetry.message, /undone.*the next sync pulls again[\s\S]*injected failure/);
  assert.doesNotMatch(forRetry.message, ASKS_THE_OPERATOR);
});

test('the session-start pull keeps the time to abort the rebase when settling a conflict runs out of time', (t) => {
  const { a, pushed, head } = staleEditOnA(t);
  const stalled = path.join(a.h, 'stalled');
  stallingGit(a, 'ls-files --unmerged', stalled);

  hookContext(a);

  assert.ok(existsSync(stalled), 'the pull settled no conflict, so this proves nothing');
  assertUndone(a, pushed, head);
  assert.equal(existsSync(a.status), false, 'running out of time was recorded as a problem to fix');
});

test('ledger store sync gives the rebase of the hand-merge steps with -X no-renames', (t) => {
  const { a, b } = parentAndChild(t);
  ledgerOk(b, 'task', 'park', 'kid', '--reason', 'parked on B');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(a, 'task', 'park', 'kid', '--reason', 'parked on A');

  assert.match(needsOperator(run(a, ['store', 'sync'])), /; git rebase -X no-renames origin\/main; /);
});

/** A retired kid and synced; B then pushed a new task, and A changed kid's archive copy in a commit of its own. */
function archiveChangedOnA(t: TestContext): { a: Machine; pushed: string; head: string } {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(a, 'task', 'retire', 'kid');
  ledgerOk(a, 'store', 'sync');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(b, 'task', 'new', 'other', '--goal', 'Made on B.');
  ledgerOk(b, 'store', 'sync');
  const file = path.join(a.clone, archivedKid());
  writeFileSync(file, readFileSync(file, 'utf8').replace('"Child."', '"Changed on A."'));
  git(a.h, a.clone, 'commit', '--quiet', '-am', 'Change an archive copy');
  return { a, pushed: remoteHead(bare), head: git(a.h, a.clone, 'rev-parse', 'HEAD') };
}

const PUT_BACK_STEPS: [step: string, failOn: (incoming: string) => string][] = [
  ['lists the archive copies to put back', () => '--diff-filter=M'],
  ['checks them out', (incoming) => `checkout ${incoming} -- `],
  ['commits them', () => 'Keep the archive copies'],
];

for (const [step, failOn] of PUT_BACK_STEPS) {
  test(`ledger store sync goes back to the commits made here, pushes nothing, and exits 1 for a retry, when git fails as it ${step}`, (t) => {
    const { a, pushed, head } = archiveChangedOnA(t);
    failingGit(a, failOn(pushed));

    const output = failed(run(a, ['store', 'sync']));

    assert.match(output, /injected failure/);
    assert.doesNotMatch(output, ASKS_THE_OPERATOR);
    assertUndone(a, pushed, head);
  });
}

test('ledger store sync names the reset to run by hand when it can neither put back the archive copies nor go back to the commits made here', (t) => {
  const { a, pushed, head } = archiveChangedOnA(t);
  failingGit(a, 'Keep the archive copies', `reset --quiet --hard ${head}`);

  const output = needsOperator(run(a, ['store', 'sync']));

  assert.ok(output.includes(`git reset --hard ${head}`), `the message names no reset to ${head}:\n${output}`);
  assert.match(output, ASKS_THE_OPERATOR);
  assert.equal(remoteHead(a.bare), pushed, 'the sync pushed');
});

test('the session-start pull that runs out of time while it puts back an archive copy goes back to the commits made here, and records no problem', (t) => {
  const { a, pushed, head } = archiveChangedOnA(t);
  const stalled = path.join(a.h, 'stalled');
  stallingGit(a, 'Keep the archive copies', stalled);

  hookContext(a);

  assert.ok(existsSync(stalled), 'the pull put back no archive copy, so this proves nothing');
  assertUndone(a, pushed, head);
  assert.equal(existsSync(a.status), false, 'running out of time was recorded as a problem to fix');
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type TestContext } from 'node:test';
import { meterLogEvents, type MeterEvent } from '../tools/ledger/meter-log.js';
import type { Ran } from './ledger-core-fixtures.js';
import { git, ok, shortLimits } from './ledger-core-fixtures.js';
import { answerGh, APP, failed, gitRan, hookContextHere, ledgerOkHere, machine, needsOperator, plainClone, pushFrom, quietEnv, remote, remoteFiles, remoteHead, remoteLedger, remoteText, runHere, setUpHere, today, type Machine } from './ledger-git-fixtures.js';

/**
 * Machine B cloned the remote, then A pushed the ledger `later`. B fetched it, as a pull that was stopped after its
 * fetch had, but its branch still points at its old tip.
 */
export type Behind = { a: Machine; b: Machine; branch: string; origin: string; tip: string };

export async function behindOrigin(t: TestContext): Promise<Behind> {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  await ledgerOkHere(a, 'task', 'new', 'later', '--goal', 'Comes later.');
  await ledgerOkHere(a, 'store', 'sync');
  git(b.h, b.clone, 'fetch', '--quiet', bare, '+refs/heads/*:refs/remotes/origin/*');
  const branch = git(b.h, b.clone, 'symbolic-ref', '--short', 'HEAD');
  const origin = remoteHead(bare);
  assert.equal(git(b.h, b.clone, 'rev-parse', `origin/${branch}`), origin);
  return { a, b, branch, origin, tip: git(b.h, b.clone, 'rev-parse', 'HEAD') };
}

export const rebaseMerge = (m: Machine): string => path.join(m.clone, '.git/rebase-merge');

/** What a rebase that git stopped while it wrote its state leaves: `.git/rebase-merge` holding `files`. */
export function leaveRebase(m: Machine, files: Record<string, string>): void {
  mkdirSync(rebaseMerge(m));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(rebaseMerge(m), name), text);
}

export const unpushedCount = (s: Behind): number => Number(git(s.b.h, s.b.clone, 'rev-list', '--count', 'HEAD', '--not', s.origin));

export const started = (s: Behind, origHead = s.tip): Record<string, string> => ({
  'head-name': `refs/heads/${s.branch}\n`,
  onto: `${s.origin}\n`,
  'orig-head': `${origHead}\n`,
});

export async function assertPulled(s: Behind): Promise<void> {
  assert.equal(existsSync(rebaseMerge(s.b)), false, 'the leftover rebase is still there');
  assert.equal(git(s.b.h, s.b.clone, 'symbolic-ref', '--short', 'HEAD'), s.branch);
  assert.equal(git(s.b.h, s.b.clone, 'rev-parse', 'HEAD'), s.origin);
  assert.equal(git(s.b.h, s.b.clone, 'status', '--porcelain'), '');
  assert.match(await ledgerOkHere(s.b, 'show', 'later', '--repo', 'app'), /Comes later\./);
}

export const ASKS_THE_OPERATOR = /An agent does not run these git steps: it asks the operator to run them in a terminal\./;

/**
 * A sync that must not throw the leftover in `state` away: it stops, keeps it, pushes nothing, asks the operator, and
 * does not say to abort it. Only a rebase that got partway has something git rebase --continue would finish.
 */
export function assertRefused(s: Behind, ran: Ran, { partway, state = rebaseMerge(s.b) }: { partway: boolean; state?: string }): string {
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

// --------------------------------------------------------------------------------------------- a stale copy of a moved ledger

/**
 * Machine A made the parent par with the backlog child kid and pushed them; B cloned the remote after. A sync of A that
 * gets stuck keeps kid in the backlog of A's clone while B moves it on.
 */
export async function parentAndChild(t: TestContext): Promise<{ a: Machine; b: Machine; bare: string }> {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'par', '--goal', 'Parent.');
  await ledgerOkHere(a, 'task', 'new', 'kid', '--goal', 'Child.');
  await ledgerOkHere(a, 'tree', 'add', 'par', 'kid');
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  return { a, b, bare };
}

/** B starts kid; with `rewrite`, it adds so much to kid's ledger that git no longer sees the archive copy as the backlog ledger renamed. */
export async function startOnB(b: Machine, { rewrite = false } = {}): Promise<void> {
  await ledgerOkHere(b, 'go', 'kid');
  if (!rewrite) return;
  const worktree = path.join(b.app, '.claude/worktrees/kid');
  for (let step = 1; step <= 12; step += 1) {
    ok(await runHere(b, ['notes', 'plan', 'add', `Step ${step}: a fairly long piece of work, number ${step}, with plenty of words to change the text a lot`, '--owner', 'opus-implementer'], { cwd: worktree }));
  }
  ok(await runHere(b, ['notes', 'plan', 'summary', 'A long summary sentence that makes the ledger differ much more from its backlog original.'], { cwd: worktree }));
}

export const backlogKid = `backlog/${APP}/kid.json`;

export const archivedKid = (): string => `archive/${APP}/${today()}-kid.json`;

export const activeKid = `active/${APP}/kid.json`;

/** A, still holding its stale backlog kid, adds a label to par, which the label cascade writes into kid too, then syncs. */
export async function cascadeAndSyncOnA(a: Machine): Promise<Ran> {
  await ledgerOkHere(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  assert.match(readFileSync(path.join(a.clone, backlogKid), 'utf8'), /extra/, 'the cascade did not reach the stale backlog kid, so this proves nothing');
  return await runHere(a, ['store', 'sync']);
}

export function assertSyncedWithoutKid(a: Machine, ran: Ran): void {
  assert.equal(ran.status, 0, `the sync failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.doesNotMatch(`${ran.stdout}${ran.stderr}`, /conflict|nothing was pushed/);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(a.bare), 'A did not push');
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
  assert.equal(existsSync(path.join(a.clone, backlogKid)), false, 'the stale backlog kid is still in the clone of A');
  assert.ok(!remoteFiles(a.bare).includes(backlogKid), 'the stale backlog kid is on the remote again');
  assert.match(remoteLedger(a.bare, `backlog/${APP}/par.json`), /^- labels: .*\bextra\b/m, "A's label on par was lost");
}

/**
 * A sync of A stopped on the conflict in `conflicted`, with the rebase aborted: nothing pushed, the commits made here kept,
 * and the steps to merge by hand. Gives the output.
 */
export function assertAborted(a: Machine, ran: Ran, pushed: string, head: string, conflicted: string): string {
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
export function assertKeepDeletion(output: string, dropped: RegExp): void {
  assert.ok(output.includes(`git rm ${backlogKid}`), `the message does not say to keep the deletion:\n${output}`);
  assert.match(output, dropped);
}

export const meterKid = `meter/${APP}/kid.jsonl`;

export const ASKED = ['2030-06-15T10:00:00.000Z', '2030-06-15T11:00:00.000Z'].map((at) => ({ kind: 'question', at }));

/**
 * Syncs A after B pushed, and gives the events of the meter log of kid as the remote holds it. It checks the lines
 * too, as meterLogEvents reads a line held twice as one event.
 */
export async function syncedMeter({ a, bare }: { a: Machine; bare: string }): Promise<MeterEvent[]> {
  const ran = await runHere(a, ['store', 'sync']);
  assert.equal(ran.status, 0, `the sync failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(bare), 'A did not push');
  const lines = remoteText(bare, meterKid).split('\n').filter((line) => line !== '');
  const events = meterLogEvents(lines);
  assert.equal(new Set(lines).size, lines.length, `the meter log holds a line twice:\n${lines.join('\n')}`);
  assert.equal(lines.length, events.length, `the meter log holds a line for no event of its own:\n${lines.join('\n')}`);
  return events;
}

/** A git in front of the real one on the PATH of `m`'s ledger commands, which runs `instead` for each git command whose arguments contain one of `on`. */
export function stubGit(m: Machine, on: string[], instead: string): void {
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const file = path.join(m.h, 'stub-bin/git');
  writeFileSync(file, `#!/bin/sh\ncase "$*" in ${on.map((each) => `*${JSON.stringify(each)}*`).join('|')}) ${instead};; esac\nexec ${JSON.stringify(real)} "$@"\n`);
  chmodSync(file, 0o755);
}

/** Fails each git command whose arguments contain one of `failOn`, with the exit code of a git that dies, as one that fails in the middle of a sync does. */
export const failingGit = (m: Machine, ...failOn: string[]): void => stubGit(m, failOn, 'echo "injected failure" >&2; exit 128');

/** Each git command whose arguments contain `stallOn` creates `ran`, then runs until it is stopped, as a git that hangs does. */
export const stallingGit = (m: Machine, stallOn: string, ran: string): void => stubGit(m, [stallOn], `touch ${JSON.stringify(ran)}; exec sleep 60`);

/**
 * The session start of `m`, under a hook limit shorter than the 5 s of use, as a stalled git only has to use it up.
 * At any limit the hook keeps 600 ms after the pull (hooks.ts) and the pull 500 ms to undo its rebase (sync.ts), so 3 s
 * leaves the steps before the stall about 1.9 s.
 */
export const sessionStartOutOfTime = (m: Machine): Promise<string> => hookContextHere(m, m.h, { ...quietEnv(m), ...shortLimits({ hookMs: 3000 }) });

/** A sync that git failed while it settled a conflict, after it undid the pull: exit 1, as the next sync pulls again, and no question for the operator. */
export function assertPullUndone(ran: Ran): void {
  const output = failed(ran);
  assert.match(output, /injected failure/);
  assert.match(output, /undone.*the next sync pulls again/);
  assert.doesNotMatch(output, ASKS_THE_OPERATOR);
}

/** A sync of A that git stopped: nothing pushed, and the branch at `head`, the commits made here, with no rebase or change left. */
export function assertUndone(a: Machine, pushed: string, head: string): void {
  assert.equal(remoteHead(a.bare), pushed, 'the sync pushed');
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), head, 'the branch is not at the commits made here');
  assert.equal(existsSync(rebaseMerge(a)), false, 'the rebase was left half done');
  assert.equal(git(a.h, a.clone, 'status', '--porcelain'), '');
}

/** B started kid and pushed; A, with its stale backlog kid, added a label to par, which the cascade wrote into kid too. */
export async function staleEditOnA(t: TestContext): Promise<{ a: Machine; pushed: string; head: string }> {
  const { a, b, bare } = await parentAndChild(t);
  await startOnB(b);
  await ledgerOkHere(b, 'store', 'sync');
  await ledgerOkHere(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  return { a, pushed: remoteHead(bare), head: git(a.h, a.clone, 'rev-parse', 'HEAD') };
}

export const backlogMarkdown = (slug: string): string => `backlog/${APP}/${slug}.md`;

export const backlogRecord = (slug: string): string => `backlog/${APP}/${slug}.json`;

/** The backlog ledgers `slugs` kept as Markdown, as before task records, on the remote and in the clones of A and B. */
export async function asMarkdown(a: Machine, b: Machine, ...slugs: string[]): Promise<void> {
  const other = plainClone(a, 'markdown');
  for (const slug of slugs) {
    writeFileSync(path.join(other, backlogMarkdown(slug)), remoteLedger(a.bare, backlogRecord(slug)));
    rmSync(path.join(other, backlogRecord(slug)));
  }
  pushFrom(a, other, 'Keep the backlog ledgers as Markdown');
  await ledgerOkHere(a, 'store', 'sync');
  await ledgerOkHere(b, 'store', 'sync');
  for (const slug of slugs) {
    assert.ok(existsSync(path.join(a.clone, backlogMarkdown(slug))) && !existsSync(path.join(a.clone, backlogRecord(slug))), `A holds no Markdown ${slug}, so this proves nothing`);
  }
}

/** The line of a hand merge that gives the steps to run, in order. */
export const handMergeSteps = (output: string): string => output.split('\n').find((line) => line.includes('To merge by hand:')) ?? '';

function assertInOrder(steps: string, order: string[]): void {
  const at = order.map((step) => steps.indexOf(step));
  assert.ok(at.every((index, nth) => index >= 0 && (nth === 0 || index > at[nth - 1])), `the steps do not ${order.join(', then ')}:\n${steps}`);
}

/** The rebase by hand of the steps for a record a write here made of Markdown that the remote deleted. */
const REBASE_BY_HAND = ['rebase', '--reapply-cherry-picks', '-X', 'no-renames', 'origin/main'];

/** A sync between two hand-merge steps, as a write starts one in the background: whether it pushes or stops, none of `dropped` may reach the remote. */
async function syncBetweenSteps(a: Machine, dropped: string[]): Promise<void> {
  await runHere(a, ['store', 'sync', '--quiet']);
  for (const file of dropped) assert.ok(!remoteFiles(a.bare).includes(file), `a sync between the hand-merge steps pushed ${file}`);
}

/**
 * Follows the hand-merge steps of `output`, with a sync between every two of them: keeps the deletion of `dropped` and
 * every other record, and settles each conflict of the rebase by hand in `conflicted` with the side replayed. Then A has
 * pushed, and none of `dropped` is on the remote.
 */
export async function followHandMerge(a: Machine, output: string, { dropped, conflicted = [] }: { dropped: string[]; conflicted?: string[] }): Promise<void> {
  const settle = conflicted.length === 0 ? [] : ['fix each file', 'git add it', 'git rebase --continue'];
  assertInOrder(handMergeSteps(output), ['git rm each file below whose deletion you keep', 'git commit if anything is staged', `git ${REBASE_BY_HAND.join(' ')}`, ...settle, 'ledger store sync']);
  const between = (): Promise<void> => syncBetweenSteps(a, dropped);
  await between();
  for (const file of dropped) {
    git(a.h, a.clone, 'rm', '--quiet', file);
    await between();
  }
  if (gitRan(a.h, a.clone, 'diff', '--cached', '--quiet').status !== 0) git(a.h, a.clone, 'commit', '--quiet', '-m', 'Keep the deletions');
  await between();
  for (let rebase = gitRan(a.h, a.clone, ...REBASE_BY_HAND); rebase.status !== 0; rebase = gitRan(a.h, a.clone, '-c', 'core.editor=true', 'rebase', '--continue')) {
    assert.ok(conflicted.length > 0, `the rebase by hand stopped:\n${rebase.stdout}${rebase.stderr}`);
    await between();
    for (const file of conflicted) git(a.h, a.clone, 'checkout', '--theirs', '--', file);
    await between();
    git(a.h, a.clone, 'add', '--', ...conflicted);
    await between();
  }
  await between();
  await ledgerOkHere(a, 'store', 'sync');

  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), remoteHead(a.bare), 'A did not push');
  for (const file of dropped) assert.ok(!remoteFiles(a.bare).includes(file), `${file} is on the remote again`);
}

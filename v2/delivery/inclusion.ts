// @ref LLP 0009#retiring-a-squashed-child-branch
// @ref LLP 0009#finishing-a-single-pr-run-across-machines
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { ConfirmedMerge, InclusionProof } from './retirement.js';

export type InclusionRequest = Readonly<{
  /** Root of a standalone or bare repository that already holds the objects. Nothing is fetched. */
  repo: string;
  childRef: string;
  proof: InclusionProof;
  /** The caller's forge-confirmed merge. Git cannot show that a squash or rebase came from this head. */
  merge: Pick<ConfirmedMerge, 'reviewedIntegrationHeadSha' | 'mergeCommitSha' | 'method' | 'destinationBranch'>;
}>;

export type InclusionFailure =
  | 'invalid-input' | 'invalid-repository' | 'shallow-repository' | 'merge-head-mismatch'
  | 'child-ref-missing' | 'child-tip-mismatch' | 'recovery-ref-missing' | 'recovery-ref-mismatch'
  | 'destination-ref-missing' | 'commit-missing' | 'child-not-included' | 'merge-not-proven'
  | 'refs-changed' | 'git-uncertain';

export type InclusionResult =
  | Readonly<{ ok: true; destinationTipSha: string }>
  | Readonly<{ ok: false; reason: InclusionFailure }>;

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

class Refusal extends Error {
  constructor(readonly reason: InclusionFailure) { super(reason); }
}

function need(ok: unknown, reason: InclusionFailure): asserts ok {
  if (!ok) throw new Refusal(reason);
}

function run(repo: string, args: readonly string[]) {
  // Inherit no GIT_* variables. Replacement objects, grafts and the commit graph
  // cannot alter ancestry, and a missing object never triggers a fetch.
  const result = spawnSync('git', ['-C', repo, '--no-optional-locks', '--no-replace-objects',
    '-c', 'core.commitGraph=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
    env: {
      PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_GRAFT_FILE: '/dev/null',
      GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
    },
    encoding: 'utf8', timeout: 30_000,
  });
  need(!result.error && result.status !== null, 'git-uncertain');
  return { status: result.status, out: result.stdout.trim() };
}

function read(repo: string, ...args: string[]) {
  const { status, out } = run(repo, args);
  need(status === 0, 'git-uncertain');
  return out;
}

// Exact spelling and direct target only. A plain lookup would follow symbolic
// refs and, on a case-insensitive filesystem, accept another branch's spelling.
function refTip(repo: string, ref: string, missing: InclusionFailure) {
  const rows = read(repo, 'for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', ref)
    .split('\n').map((line) => line.split('\0'));
  const row = rows.find(([name]) => name === ref);
  need(row?.[1] && !row[2], missing);
  return row[1];
}

function isAncestor(repo: string, ancestor: string, descendant: string) {
  const { status } = run(repo, ['merge-base', '--is-ancestor', ancestor, descendant]);
  need(status === 0 || status === 1, 'git-uncertain');
  return status === 0;
}

/**
 * Proves, without writing anything, that the child branch still points at its
 * landed commit, that the retained reviewed head contains it, and that the
 * confirmed merge commit is on the destination. It says nothing about dirty
 * files, other worktrees or consent, and authorises no deletion. Refs can move
 * after it returns, so deletion still needs a conditional ref update.
 */
export function verifyChildInclusion({ repo, childRef, proof, merge }: InclusionRequest): InclusionResult {
  try {
    const { landedSha, reviewedIntegrationHeadSha: head, recoveryRef } = proof;
    const { mergeCommitSha, method, destinationBranch } = merge;
    need([landedSha, head, mergeCommitSha].every((sha) => oid.test(sha)), 'invalid-input');
    need(['squash', 'merge', 'rebase'].includes(method), 'invalid-input');
    need(childRef.startsWith('refs/heads/') && recoveryRef.startsWith('refs/ledger/recovery/') &&
      /^refs\/(heads|remotes)\//.test(destinationBranch) && childRef !== destinationBranch, 'invalid-input');
    need(head === merge.reviewedIntegrationHeadSha, 'merge-head-mismatch');

    let root: string;
    try { root = realpathSync(repo); } catch { throw new Refusal('invalid-repository'); }
    const gitDir = run(root, ['rev-parse', '--absolute-git-dir']);
    need(gitDir.status === 0 && [root, join(root, '.git')].includes(gitDir.out), 'invalid-repository');
    need(read(root, 'rev-parse', '--is-shallow-repository') === 'false', 'shallow-repository');
    for (const ref of [childRef, recoveryRef, destinationBranch]) {
      need(run(root, ['check-ref-format', ref]).status === 0, 'invalid-input');
    }

    const refs = () => [
      refTip(root, childRef, 'child-ref-missing'),
      refTip(root, recoveryRef, 'recovery-ref-missing'),
      refTip(root, destinationBranch, 'destination-ref-missing'),
    ] as const;
    const before = refs();
    const [childTip, retained, destinationTipSha] = before;
    need(childTip === landedSha, 'child-tip-mismatch');
    need(retained === head, 'recovery-ref-mismatch');
    for (const sha of [landedSha, head, mergeCommitSha, destinationTipSha]) {
      const type = run(root, ['cat-file', '-t', sha]);
      need(type.status === 0 && type.out === 'commit', 'commit-missing');
    }

    need(isAncestor(root, landedSha, head), 'child-not-included');
    need(isAncestor(root, mergeCommitSha, destinationTipSha), 'merge-not-proven');
    if (method === 'merge') {
      const [, , ...merged] = read(root, 'rev-list', '--parents', '-n', '1', mergeCommitSha).split(' ');
      need(merged.includes(head), 'merge-not-proven');
    }
    // A squash creates a commit after review, so one already in the head is the wrong record.
    if (method === 'squash') need(!isAncestor(root, mergeCommitSha, head), 'merge-not-proven');

    need(refs().every((tip, i) => tip === before[i]), 'refs-changed');
    return { ok: true, destinationTipSha };
  } catch (error) {
    return { ok: false, reason: error instanceof Refusal ? error.reason : 'git-uncertain' };
  }
}

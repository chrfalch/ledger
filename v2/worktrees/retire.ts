import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { listBuilds } from './operator.js'
import { git, locate, publish, withExistingWorktree, type Task } from './worker.js'

// Local rehearsal only. The operator boundary must supply verified consent.
// Keep the Git branch even after retiring the checkout.
function plan(task: Task) {
  const {identity,repo,file} = locate(task, false)
  const {path} = identity
  if (git(path, 'status', '--porcelain', '--ignored', '-uall', '--ignore-submodules=none'))
    throw Error('Preserve dirty, untracked or ignored files before retiring')
  if (git(path, 'ls-files', '-v', '-z').split('\0').some(row => row && !row.startsWith('H ')))
    throw Error('Cannot verify hidden index changes')
  const gitDir = git(path, 'rev-parse', '--absolute-git-dir')
  if (lstatSync(join(gitDir, 'locked'), {throwIfNoEntry: false}))
    throw Error('Retention override: worktree locked')
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START', 'index.lock'])
    if (lstatSync(join(gitDir, name), {throwIfNoEntry: false})) throw Error('Git operation in progress')
  if (git(path, 'ls-files', '--stage', '-z').split('\0').some(row => row.startsWith('160000 ')))
    throw Error('Cannot verify submodule contents')
  if (task.layout === 'v1') {
    if (listBuilds(task).length) throw Error('Resolve build outputs first')
    const ref = 'refs/heads/' + identity.branch
    if (git(repo, 'ls-remote', '--refs', 'origin', ref) !== identity.sha + '\t' + ref)
      throw Error('Remote pin unconfirmed')
  }
  // A restored checkout at the same path and SHA carries a new approval record.
  const generation = createHash('sha256').update(readFileSync(file)).digest('hex')
  const preview = { ...identity, repo, gitDir, generation, remote: task.layout === 'v1' ? 'origin' : undefined, action: 'remove-checkout-keep-branch' as const }
  const digest = createHash('sha256').update(JSON.stringify(preview)).digest('hex')
  return { ...preview, digest }
}

export function previewRetirement(task: Task) {
  return withExistingWorktree(task, () => {
    const preview = plan(task)
    // Allocation is advisory. Shared blocks and snapshots may reduce the gain.
    const kb = execFileSync('du', ['-sk', preview.path], {encoding: 'utf8'}).split(/\s+/)[0]
    const estimatedBytes = Number(kb) * 1024
    if (!Number.isSafeInteger(estimatedBytes) || estimatedBytes < 0) throw Error('Invalid checkout size')
    return {...preview, estimatedBytes}
  })
}

export function retireCheckout(task: Task, verifyApproval: (digest: string) => boolean) {
  return withExistingWorktree(task, () => {
    const before = plan(task)
    if (verifyApproval(before.digest) !== true) throw Error('Operator approval required for this plan')
    const loc = locate(task, false)
    if (plan(task).digest !== before.digest || git(before.path, 'rev-parse', 'HEAD') !== task.sha ||
        git(before.path, 'symbolic-ref', 'HEAD') !== 'refs/heads/' + before.branch)
      throw Error('Checkout changed')
    // Persist the recovery pin before removal. If interrupted, open verifies
    // the existing checkout or reconstructs it from the retained branch.
    if (task.layout === 'v1') publish(loc, {
      identity: loc.identity, gitDir: before.gitDir, preparing: true, retained: true,
      lastApproval: {digest: before.digest, sha: before.sha, at: new Date().toISOString()}
    })
    git(before.repo, 'worktree', 'remove', before.path)
    if (task.layout !== 'v1') unlinkSync(loc.file)
    return before
  })
}

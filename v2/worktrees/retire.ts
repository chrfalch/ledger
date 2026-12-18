import { createHash } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { git, locate, publish, withExistingWorktree, type Task } from './worker.js'

// Local rehearsal only. The operator boundary must supply verified consent.
// Keep the Git branch even after retiring the checkout.
function plan(task: Task) {
  const {identity,repo} = locate(task, false)
  const {path} = identity
  if (git(path, 'status', '--porcelain', '--ignored', '-uall', '--ignore-submodules=none'))
    throw Error('Preserve dirty, untracked or ignored files before retiring')
  if (git(path, 'ls-files', '-v', '-z').split('\0').some(row => row && !row.startsWith('H ')))
    throw Error('Cannot verify hidden index changes')
  const gitDir = git(path, 'rev-parse', '--absolute-git-dir')
  const preview = { ...identity, repo, gitDir, action: 'remove-checkout-keep-branch' as const }
  const digest = createHash('sha256').update(JSON.stringify(preview)).digest('hex')
  return { ...preview, digest }
}

export function previewRetirement(task: Task) {
  return withExistingWorktree(task, () => plan(task))
}

export function retireCheckout(task: Task, verifyApproval: (digest: string) => boolean) {
  return withExistingWorktree(task, () => {
    const before = plan(task)
    if (verifyApproval(before.digest) !== true) throw Error('Operator approval required for this plan')
    const loc = locate(task, false)
    if (plan(task).digest !== before.digest || git(before.path, 'rev-parse', 'HEAD') !== task.sha ||
        git(before.path, 'symbolic-ref', 'HEAD') !== 'refs/heads/' + before.branch)
      throw Error('Checkout changed')
    git(before.repo, 'worktree', 'remove', before.path)
    if (task.layout === 'v1') publish(loc, {identity: loc.identity, preparing: true, retained: true})
    else unlinkSync(loc.file)
    return before
  })
}

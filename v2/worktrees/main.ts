import { realpathSync } from 'node:fs'
import { advancePin, git, withExistingWorktree, withWorktree, type Task } from './worker.js'
import { build, clean, listBuilds } from './operator.js'
import { previewRetirement, retireCheckout } from './retire.js'

async function main() {
  const [kind, repo, slug, owner, sha, action, ...args] = process.argv.slice(2)
  if (!['quick', 'task'].includes(kind) || !slug || !owner || !sha || !action)
    throw Error('Usage: (quick|task) REPO SLUG OWNER SHA ACTION [ARGS...]')
  const task: Task = { repo: realpathSync(repo), id: kind === 'quick' ? 'quick-' + slug : slug, owner, sha, layout: 'v1' }
  function count(n: number) { if (args.length !== n) throw Error('Wrong argument count') }
  switch (action) {
    case 'open': count(0); return withWorktree(task, s => s)
    case 'advance': count(1); return advancePin(task, args[0])
    case 'status': count(0); return withExistingWorktree(task, s => ({ ...s, builds: listBuilds(task) }))
    case 'build':
      if (args.length < 2) throw Error('Expected project directory and tool')
      return build(task, args[0], args[1], args.slice(2))
    case 'clean': count(2); return clean(task, args[0], args[1])
    case 'preview': case 'retire': {
      count(action === 'preview' ? 0 : 1)
      const plan = await previewRetirement(task)
      if (listBuilds(task).length) throw Error('Resolve build outputs first')
      if (action === 'preview') return plan
      if (args[0] !== plan.digest) throw Error('Operator approval required')
      const ref = 'refs/heads/' + plan.branch
      if (git(task.repo, 'ls-remote', '--exit-code', 'origin', ref) !== sha + '\t' + ref)
        throw Error('Remote pin unconfirmed')
      return retireCheckout(task, digest => digest === plan.digest && !listBuilds(task).length)
    }
    default: throw Error('Unknown worktree action')
  }
}
main().then(result => console.log(JSON.stringify(result))).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})

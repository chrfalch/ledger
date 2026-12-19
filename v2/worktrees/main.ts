import { realpathSync } from 'node:fs'
import { advancePin, withExistingWorktree, withWorktree, type Task } from './worker.js'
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
    case 'preview': count(0); return previewRetirement(task)
    case 'retire':
      if (args.length !== 2 || args[1] !== '--writers-stopped')
        throw Error('Expected approved digest and --writers-stopped')
      return retireCheckout(task, digest => digest === args[0])
    default: throw Error('Unknown worktree action')
  }
}
main().then(result => console.log(JSON.stringify(result))).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})

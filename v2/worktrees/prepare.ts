import { mkdirSync, realpathSync } from 'node:fs'
import { git, type Task } from './worker.js'

// For trusted local lab sources only. The approval comes from outside the task.
export function prepareLocalClone(task: Task, source: string,
  approve: (request: Readonly<Task & { source: string }>) => boolean) {
  const request = Object.freeze({ ...task, source: realpathSync(source) })
  if (approve(request) !== true) throw Error('Local clone not approved')
  const {repo, sha} = request
  if (git(request.source, 'rev-parse', '--show-toplevel') !== request.source ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) ||
      git(request.source, 'rev-parse', '--verify', sha + '^{commit}') !== sha)
    throw Error('Invalid local repository or pin')
  // Never modify a pre-existing destination. Leave interrupted setup for inspection.
  mkdirSync(repo, {mode: 0o700})
  git(repo, 'init', '-q', '-b', 'main', '--object-format=' + (sha.length === 64 ? 'sha256' : 'sha1'))
  git(repo, '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
    'fetch', '--no-tags', '--no-recurse-submodules', '--', request.source, sha)
  git(repo, 'checkout', '--detach', sha)
  if (git(repo, 'rev-parse', 'HEAD') !== sha || git(repo, 'remote')) throw Error('Unexpected clone state')
}

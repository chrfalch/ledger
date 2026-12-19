import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { hostname } from 'node:os'
import { git, inspect, locate, publish, withExistingWorktree, withWorktree, type Task } from './worker.js'
import { ensureLocalWorktreeExclude, hasTrackedWorkspace } from './prepare.js'

type Target = { machine: string; repo: string; owner: string }
type Transfer = { id: string; sha: string; branch: string; source: string; target: Target; digest: string }
function digest(file: string) {
  if (!lstatSync(file).isFile()) throw Error('unsafe bundle')
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

// Trusted fixture transport only. The adapter must fence external processes
// independently. Exclusive callback ownership covers cooperating writers.
export function fenceForTransfer(task: Task, destination: Target,
  stopped: (source: Readonly<ReturnType<typeof inspect>>) => boolean) {
  const target = { ...destination }
  if (!target.machine.trim() || !target.owner.trim() || !isAbsolute(target.repo) ||
    resolve(target.repo) !== target.repo) throw Error('invalid destination')
  return withExistingWorktree(task, source => {
    const loc = locate(task, false)
    if (source.dirty) throw Error('commit local changes before transfer')
    if (stopped(Object.freeze(source)) !== true) throw Error('old writer not fenced')
    const bundle = loc.file + '.' + randomUUID() + '.bundle'
    const ref = 'refs/heads/' + source.branch
    git(loc.repo, 'bundle', 'create', bundle, ref)
    if (git(loc.repo, 'bundle', 'list-heads', bundle) !== source.sha + ' ' + ref ||
      inspect(loc).dirty) throw Error('checkout changed during transfer')
    const ticket: Transfer = { id: task.id, sha: source.sha, branch: source.branch,
      source: source.machine, target, digest: digest(bundle) }
    // The caller can recover a lost reply from this retained record. Never
    // expose a ticket to the receiver before the source has been fenced.
    publish(loc, { identity: loc.identity, gitDir: git(source.path, 'rev-parse', '--absolute-git-dir'),
      transferredTo: { ticket, bundle } })
    return { ticket, bundle }
  })
}

// The ticket comes from the trusted source over a separate authenticated
// channel. A hash protects the bundle against corruption, not impersonation.
// An existing or partially populated destination requires reconciliation.
export function receiveTransfer(ticket: Transfer, bundle: string, expected: Task) {
  const { target, id, sha, branch } = ticket
  if (hostname() !== target.machine || target.owner !== expected.owner || expected.repo !== target.repo ||
    expected.sha !== sha || expected.id !== id || !isAbsolute(expected.repo) ||
    !/^[a-zA-Z0-9_-]+$/.test(id) || branch !== 'ledger/' + id.toLowerCase() ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw Error('unexpected transfer')
  if (digest(bundle) !== ticket.digest) throw Error('bundle digest mismatch')
  const {repo} = expected
  mkdirSync(repo, {mode: 0o700})
  git(repo, 'init', '-q', '-b', 'main', '--object-format=' + (sha.length === 64 ? 'sha256' : 'sha1'))
  git(repo, 'bundle', 'verify', realpathSync(bundle))
  git(repo, 'bundle', 'unbundle', realpathSync(bundle))
  if (git(repo, 'rev-parse', '--verify', sha + '^{commit}') !== sha) throw Error('Unexpected transfer state')
  if (hasTrackedWorkspace(repo, sha)) throw Error('Tracked workspace path at pin')
  git(repo, 'checkout', '--detach', sha)
  ensureLocalWorktreeExclude(repo, sha)
  return withWorktree(expected, s => s)
}

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { advancePin, git, withWorktree } from './worker.js'
import { fenceForTransfer, receiveTransfer } from './handoff.js'

export async function trialSource(dir: string, machine: string, repo: string) {
  mkdirSync(dir, {mode: 0o700})
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.name', 'Fixture')
  git(dir, 'config', 'user.email', 'fixture@example.invalid')
  writeFileSync(join(dir, '.gitignore'), '/.ledger-worktrees/\n')
  git(dir, 'add', '.gitignore')
  git(dir, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base')
  const task = {repo: dir, id: 'trial', owner: 'source', sha: git(dir, 'rev-parse', 'HEAD')}
  const head = await withWorktree(task, ({path}) => {
    writeFileSync(join(path, 'note.txt'), 'committed locally\n')
    git(path, 'add', 'note.txt')
    git(path, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'local change')
    return git(path, 'rev-parse', 'HEAD')
  })
  // All fixture subprocesses ran synchronously and exited.
  const transfer = await fenceForTransfer(advancePin(task, head), {machine, repo, owner: 'target'}, () => true)
  copyFileSync(transfer.bundle, join(dir, 'task.bundle'))
  return transfer.ticket
}

const [action, file, arg, repo] = process.argv.slice(2)
if (action === 'source') console.log(JSON.stringify(await trialSource(file, arg, repo)))
if (action === 'target') {
  const ticket = JSON.parse(readFileSync(file, 'utf8'))
  const result = await receiveTransfer(ticket, arg, {id:'trial', owner:'target', sha:ticket.sha, repo:ticket.target.repo})
  if (result.dirty || readFileSync(join(result.path, 'note.txt'), 'utf8') !== 'committed locally\n') throw Error('transfer failed')
  console.log(JSON.stringify(result))
}

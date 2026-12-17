import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { advancePin, git, status, withWorktree } from './worker.js'
import { fenceForTransfer, receiveTransfer } from './handoff.js'
import { trialSource } from './handoff-trial.js'

test('local commits travel, fenced source cannot restart or advance, replay cannot replace target', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ledger-transfer-'))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const repo = join(root, 'source')
  const ticket = await trialSource(repo, hostname(), join(root, 'target'))
  const source = {repo, owner:'source', id:ticket.id, sha:ticket.sha}
  const target = {...source, repo:ticket.target.repo, owner:'target'}
  const bundle = join(repo, 'task.bundle')
  const record = JSON.parse(readFileSync(join(repo,'.ledger-worktrees','.state','trial.json'), 'utf8'))
  assert.deepEqual(record.transferredTo.ticket, ticket)
  assert.throws(() => status(source), /transferred/)
  assert.throws(() => advancePin(source, source.sha), /transferred/)
  await assert.rejects(withWorktree(source, () => assert.fail()), /transferred/)
  assert.throws(() => receiveTransfer(ticket, bundle, {...target, owner:'other'}), /unexpected/)
  assert.throws(() => receiveTransfer({...ticket, target:{...ticket.target, machine:'other'}}, bundle, target), /unexpected/)
  appendFileSync(bundle, 'corrupted')
  assert.throws(() => receiveTransfer(ticket, bundle, target), /digest/)
  assert.equal(existsSync(target.repo), false)
  const resumed = await receiveTransfer(ticket, record.transferredTo.bundle, target)
  assert.equal(resumed.dirty, false)
  assert.equal(readFileSync(join(resumed.path,'note.txt'),'utf8'), 'committed locally\n')
  assert.throws(() => receiveTransfer(ticket, record.transferredTo.bundle, target), /EEXIST/)
  assert.deepEqual(status(target), resumed)
})

test('refuse competing, unconfirmed or dirty writer without losing work', async t => {
  const repo = mkdtempSync(join(tmpdir(), 'ledger-dirty-'))
  t.after(() => rmSync(repo, {recursive:true, force:true}))
  git(repo,'init','-q','-b','main')
  writeFileSync(join(repo,'.gitignore'),'/.ledger-worktrees/\n')
  git(repo,'add','.gitignore')
  git(repo,'-c','user.email=test@example.invalid','-c','user.name=fixture','-c','commit.gpgsign=false','commit','-qm','base')
  const task = {repo, owner:'source', id:'trial', sha:git(repo,'rev-parse','HEAD')}
  const target = {machine:hostname(), repo:join(repo,'target'), owner:'target'}
  await withWorktree(task, async () => {
    await assert.rejects(fenceForTransfer(task,target,()=>true), /writer lock/)
  })
  await assert.rejects(fenceForTransfer(task,target,()=>false), /not fenced/)
  const draft = join(status(task).path, 'draft')
  writeFileSync(draft,'preserve')
  await assert.rejects(fenceForTransfer(task,target,()=>true), /commit local changes/)
  assert.equal(status(task).dirty, true)
  assert.equal(readFileSync(draft,'utf8'),'preserve')
})

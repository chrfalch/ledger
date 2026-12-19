import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync, realpathSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { git, withWorktree } from './worker.js'
import { receivePatch } from './receive.js'

test('receipt is pinned to the checkout, exact transfer, paths and staged result', async t => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'receive-')))
  t.after(() => rmSync(repo, {recursive:true, force:true}))
  git(repo, 'init', '-q')
  writeFileSync(join(repo,'.gitignore'), '/.ledger-worktrees/\n')
  git(repo,'add','.')
  git(repo,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','base')
  const task = {repo, id:'review', owner:'parent', sha:git(repo,'rev-parse','HEAD')}
  const path = await withWorktree(task, s => s.path)
  writeFileSync(join(repo,'feature'), 'new\n')
  git(repo,'add','feature')
  const patch = Buffer.from(git(repo,'diff','--cached','--binary')+'\n')
  const digest = createHash('sha256').update(patch).digest('hex')
  const apply = () => receivePatch(task,digest,['feature'],patch)
  await assert.rejects(receivePatch(task,digest,['feature'],patch.subarray(1)), /transfer/)
  await assert.rejects(receivePatch(task,digest,['other'],patch), /Unexpected/)
  await assert.rejects(receivePatch({...task,owner:'other'},digest,['feature'],patch))
  await assert.rejects(receivePatch({...task,sha:'0'.repeat(40)},digest,['feature'],patch))
  const executable = Buffer.from(patch.toString().replace('100644', '100755'))
  await assert.rejects(receivePatch(task,createHash('sha256').update(executable).digest('hex'),
    ['feature'],executable), /Unexpected/)
  assert.equal(git(path,'status','--porcelain'), '')
  writeFileSync(join(path,'local'),'keep')
  await assert.rejects(apply(), /Dirty target/)
  assert.equal(readFileSync(join(path,'local'),'utf8'),'keep')
  rmSync(join(path,'local'))
  assert.equal((await apply()).status,'staged')
  assert.equal((await apply()).status,'already-staged')
  writeFileSync(join(path,'feature'),'local')
  await assert.rejects(apply())
  assert.equal(readFileSync(join(path,'feature'),'utf8'),'local')
})

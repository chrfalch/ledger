import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PlanningStore } from '../core/planning.js'
import { startFixtureServer } from '../server/server.js'
import { git, withWorktree } from './worker.js'
import { reportWorktree } from './report.js'
import { previewRetirement, retireCheckout } from './retire.js'

test('observe a real checkout in its space and recheck retirement consent and files', async t => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-report-')))
  t.after(() => rmSync(repo, {recursive:true, force:true}))
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, '.gitignore'), '/.ledger-worktrees/\n.env\n')
  git(repo, 'add', '.gitignore')
  git(repo, '-c', 'user.name=Demo', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base')
  const task = {repo, owner:'demo', id:'one', sha:git(repo, 'rev-parse', 'HEAD')}
  const checkout = await withWorktree(task, s => s)
  const reports = join(repo, 'reports')
  const store = PlanningStore.memory()
  t.after(() => store.close())
  store.apply({action:'create-space', spaceId:'s', operation:'s', title:'Space'})
  store.createAndPlace({action:'create', id:'one', operation:'create', title:'Test', kind:'task'}, 's', 'place')
  const {server,url} = await startFixtureServer(store, '.', 0, undefined, undefined, undefined, undefined, reports)
  t.after(() => { server.close() })
  const read = (id='one') => fetch(url + '/api/spaces/s/items/' + id + '/worktree')
  assert.equal(await (await read()).json(), null)
  const report = reportWorktree(reports, 's', task)
  assert.ok(report.bytes > 0)
  assert.deepEqual(await (await read()).json(), report)
  assert.equal((await read('other')).status, 404)
  const preview = await previewRetirement(task)
  await assert.rejects(retireCheckout(task, () => false), /approval/)
  for (const file of ['.env', 'notes']) {
    const path = join(checkout.path, file)
    writeFileSync(path, 'keep')
    await assert.rejects(retireCheckout(task, digest => digest === preview.digest), /Preserve/)
    assert.ok(existsSync(path))
    unlinkSync(path)
  }
  await retireCheckout(task, digest => digest === preview.digest)
  assert.ok(!existsSync(checkout.path))
  assert.equal(git(repo, 'rev-parse', checkout.branch), task.sha)
})

import { prepareLocalClone } from './prepare.js'

test('clone only the approved local pin into a fresh destination', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'local-prepare-')))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  git(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, '.gitignore'), '/.ledger-worktrees/\n')
  git(dir, 'add', '.gitignore')
  git(dir, '-c', 'user.name=Demo', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base')
  const task = {repo:join(dir,'clone'), owner:'demo', id:'one', sha:git(dir,'rev-parse','HEAD')}
  assert.throws(() => prepareLocalClone(task, dir, () => false), /not approved/)
  assert.ok(!existsSync(task.repo))
  prepareLocalClone(task, dir, r => r.source === dir && r.sha === task.sha && r.repo === task.repo)
  assert.throws(() => prepareLocalClone(task, dir, () => true), /EEXIST/)
  assert.equal((await withWorktree(task, s => s)).dirty, false)
})

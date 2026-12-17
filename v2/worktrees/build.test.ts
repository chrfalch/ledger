import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { buildTrial, cleanupForReview, rebuildOnResume } from './build.js'
import { git, status, withWorktree } from './worker.js'

function fixture(t: TestContext) {
  const repo = mkdtempSync(join(realpathSync(tmpdir()), 'build-e5-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, '.gitignore'), '/.ledger-worktrees/\n/.build/\n')
  writeFileSync(join(repo, 'ledger-demo.ts'), 'const value: number = 21; console.log(value * 2)')
  git(repo, 'add', '.')
  git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base')
  return { repo, id: 'one', owner: 'agent', sha: git(repo, 'rev-parse', 'HEAD') }
}

test('review frees only reproducible bytes, retaining the checkout, sibling build and other ignored files', async t => {
  const task = fixture(t)
  const [a, b] = await Promise.all([buildTrial(task), buildTrial({ ...task, id: 'two' })])
  const before = status(task)
  assert.notEqual(a.path, b.path)
  assert.equal(a.path, join(before.path, '.build', 'ledger-demo.cjs'))
  assert.equal(existsSync(join(task.repo, '.build')), false)
  const run = () => execFileSync(process.execPath, [a.path], { encoding: 'utf8' }).trim()
  assert.equal(run(), '42')
  const keep = join(before.path, '.build', 'manual')
  writeFileSync(keep, 'keep')
  assert.equal((await buildTrial(task)).rebuilt, false)
  assert.equal((await cleanupForReview(task)).reclaimedBytes, a.bytes)
  assert.equal(existsSync(a.path), false)
  assert.equal((await cleanupForReview(task)).reclaimedBytes, 0)
  assert.deepEqual(status(task), before)
  assert.equal(readFileSync(keep, 'utf8'), 'keep')
  assert.ok(existsSync(b.path))
  assert.deepEqual(await rebuildOnResume(task), a)
  assert.equal(run(), '42')
})

test('refuse dirty, edited, busy and substituted outputs', async t => {
  const task = fixture(t)
  const build = await buildTrial(task)
  const draft = join(status(task).path, 'draft')
  writeFileSync(draft, 'keep')
  await assert.rejects(cleanupForReview(task), /dirty/)
  assert.ok(existsSync(build.path))
  unlinkSync(draft)
  await withWorktree(task, async () => {
    await assert.rejects(cleanupForReview(task), /writer lock/)
  })
  writeFileSync(build.path, 'edited')
  await assert.rejects(cleanupForReview(task), /changed/)
  await assert.rejects(rebuildOnResume(task), /changed/)
  assert.equal(readFileSync(build.path, 'utf8'), 'edited')
  unlinkSync(build.path)
  const source = join(task.repo, 'ledger-demo.ts')
  symlinkSync(source, build.path)
  await assert.rejects(cleanupForReview(task), /changed/)
  assert.ok(existsSync(source))
})

test('never adopt unowned ignored output or follow a symlinked build directory', async t => {
  const task = fixture(t)
  const { path } = await withWorktree(task, s => s)
  const dir = join(path, '.build')
  symlinkSync(task.repo, dir)
  await assert.rejects(buildTrial(task), /unsafe/)
  unlinkSync(dir)
  mkdirSync(dir)
  const unowned = join(dir, 'ledger-demo.cjs')
  writeFileSync(unowned, 'keep')
  await assert.rejects(buildTrial(task), /unowned/)
  await assert.rejects(cleanupForReview(task), /unowned/)
  assert.equal(readFileSync(unowned, 'utf8'), 'keep')
})

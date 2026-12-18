import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { git } from './worker.js'

function setup(t: TestContext, local = true) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'operator-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q')
  writeFileSync(join(repo, '.gitignore'), '/.claude/worktrees/\n' + (local ? '/.build/\n' : ''))
  writeFileSync(join(repo, 'gradlew'), '#!/bin/sh\necho hello > "$LEDGER_BUILD_OUTPUT/file"\n', { mode: 0o755 })
  git(repo, 'add', '.')
  git(repo, '-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'init')
  const sha = git(repo, 'rev-parse', 'HEAD')
  function cli(kind: string, ...args: string[]) {
    return JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', resolve('v2/worktrees/main.ts'),
      kind, repo, 'test', 'agent', sha, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim())
  }
  return { repo, dir, cli }
}

for (const kind of ['quick', 'task']) {
  test(kind + ' isolates builds, reuses output and binds cleanup to the latest receipt', t => {
    const { repo, cli } = setup(t, kind === 'quick')
    const { path } = cli(kind, 'open')
    const root = join(repo, '.claude/worktrees')
    assert.equal(path, join(root, kind === 'quick' ? 'quick-test' : 'test'))
    assert.throws(() => cli(kind, 'build', repo, 'gradle'), /outside checkout/)
    const first = cli(kind, 'build', '.', 'gradle')
    const next = cli(kind, 'build', '.', 'gradle')
    assert.equal(next.output, first.output)
    assert.equal(next.output, join(kind === 'quick' ? path : root, '.build', kind === 'quick' ? '' : 'test', next.name))
    assert.ok(existsSync(join(next.output, 'file')))
    assert.throws(() => cli(kind, 'clean', first.name, first.approval), /approval/)
    writeFileSync(join(path, 'draft'), 'mine')
    assert.throws(() => cli(kind, 'clean', next.name, next.approval), /dirty/)
    rmSync(join(path, 'draft'))
    assert.equal(cli(kind, 'clean', next.name, next.approval).bytes, next.bytes)
    assert.ok(!existsSync(next.output))
    const last = cli(kind, 'build', '.', 'gradle')
    writeFileSync(join(last.output, 'notes'), 'mine')
    assert.throws(() => cli(kind, 'clean', last.name, last.approval), /changed/)
    assert.throws(() => cli(kind, 'build', '.', 'gradle'), /changed/)
    assert.ok(cli(kind, 'status').builds[0].blocked)
    assert.equal(git(repo, 'status', '--porcelain'), '')
  })
}

test('refuse linked .claude and preserve existing v1 checkouts', t => {
  const { repo, dir, cli } = setup(t)
  const path = join(repo, '.claude')
  symlinkSync(dir, path)
  assert.throws(() => cli('task', 'open'), /unsafe|check-ignore/)
  rmSync(path)
  mkdirSync(join(path, 'worktrees/test'), {recursive:true})
  assert.throws(() => cli('task', 'open'), /unmanaged/)
})

test('checkout retirement requires a matching pushed pin and keeps the branch', t => {
  const { repo, dir, cli } = setup(t)
  const { path, branch } = cli('task', 'open')
  const { digest } = cli('task', 'preview')
  git(dir, 'init', '--bare', '-q', 'remote')
  git(repo, 'remote', 'add', 'origin', join(dir, 'remote'))
  assert.throws(() => cli('task', 'retire', digest))
  assert.ok(existsSync(path))
  git(repo, 'push', 'origin', branch)
  assert.throws(() => cli('task', 'retire', 'wrong'), /approval/)
  cli('task', 'retire', digest)
  assert.ok(!existsSync(path))
  assert.equal(git(repo, 'rev-parse', branch), git(repo, 'rev-parse', 'HEAD'))
  assert.equal(cli('task', 'open').path, path)
  assert.equal(git(path, 'branch', '--show-current'), branch)
})

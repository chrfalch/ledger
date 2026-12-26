import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs'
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
  let sha = git(repo, 'rev-parse', 'HEAD')
  function cli(kind: string, ...args: string[]) {
    return JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', resolve('v2/worktrees/main.ts'),
      kind, repo, 'test', 'agent', sha, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim())
  }
  function advance(path: string) {
    git(path, 'add', '.')
    git(path, '-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'local')
    sha = cli('task', 'advance', git(path, 'rev-parse', 'HEAD')).sha
    return sha
  }
  return { repo, dir, cli, advance }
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

test('a receipt left half written by an earlier build does not block the next build', t => {
  const { repo, cli } = setup(t)
  cli('task', 'open')
  const first = cli('task', 'build', '.', 'gradle')
  const state = join(repo, '.claude/worktrees/.state')
  const record = readdirSync(state).find(f => f.endsWith('.' + first.name))!
  // A build that stopped between writing its receipt and moving it into place.
  writeFileSync(join(state, record + '.tmp'), '{"half')
  const next = cli('task', 'build', '.', 'gradle')
  assert.equal(next.output, first.output)
  assert.notEqual(next.generation, first.generation)
  assert.deepEqual(cli('task', 'status').builds.map((b: { name: string }) => b.name), [first.name])
})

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
  const { repo, dir, cli, advance } = setup(t)
  const { path, branch } = cli('task', 'open')
  writeFileSync(join(path, 'result'), 'pushed work')
  const sha = advance(path)
  git(dir, 'init', '--bare', '-q', 'remote')
  git(repo, 'remote', 'add', 'origin', join(dir, 'remote'))
  assert.throws(() => cli('task', 'preview'), /Remote pin/)
  git(repo, 'push', 'origin', branch)
  const { digest, estimatedBytes } = cli('task', 'preview')
  assert.ok(estimatedBytes > 0)
  const retire = (approval = digest) => cli('task', 'retire', approval, '--writers-stopped')
  assert.throws(() => cli('task', 'retire', digest), /writers-stopped/)
  assert.throws(() => retire('wrong'), /approval/)
  const writer = join(repo, '.claude/worktrees/.state/test.lock')
  mkdirSync(writer)
  assert.throws(() => retire(), /writer lock/)
  rmSync(writer, { recursive: true })
  git(repo, 'worktree', 'lock', '--reason', 'keep for review', path)
  assert.throws(() => retire(), /Retention override/)
  git(repo, 'worktree', 'unlock', path)
  for (const file of ['draft', '.build/secret', 'gradlew']) {
    const local = join(path, file)
    if (file.startsWith('.build')) mkdirSync(join(path, '.build'))
    writeFileSync(local, 'keep')
    assert.throws(() => retire(), /Preserve/)
    assert.equal(readFileSync(local, 'utf8'), 'keep')
    if (file === 'gradlew') git(path, 'restore', 'gradlew')
    else rmSync(local)
  }
  git(repo, 'push', 'origin', '--delete', branch)
  assert.throws(() => retire(), /Remote pin/)
  assert.ok(existsSync(path))
  git(repo, 'push', 'origin', branch)
  retire()
  assert.ok(!existsSync(path))
  assert.equal(git(repo, 'rev-parse', branch), sha)
  const evidence = join(repo, '.claude/worktrees/.state/test.json')
  const approved = () => JSON.parse(readFileSync(evidence, 'utf8')).lastApproval
  assert.equal(approved().digest, digest)
  // Advance the main checkout and remote. Restoring must still use the original pin.
  git(repo, '-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'later')
  git(repo, 'push', 'origin', '--delete', branch)
  git(repo, 'push', 'origin', 'HEAD:refs/heads/' + branch)
  assert.equal(cli('task', 'open').path, path)
  assert.equal(git(path, 'branch', '--show-current'), branch)
  assert.equal(git(path, 'rev-parse', 'HEAD'), sha)
  assert.equal(readFileSync(join(path, 'result'), 'utf8'), 'pushed work')
  assert.equal(approved().sha, sha)
  assert.throws(() => cli('task', 'preview'), /Remote pin/)
  git(repo, 'push', 'origin', '--delete', branch)
  git(repo, 'push', 'origin', branch)
  assert.throws(() => retire(), /approval/)
  assert.ok(existsSync(path))
  writeFileSync(join(path, 'result'), 'unpushed work')
  const local = advance(path)
  assert.throws(() => retire(), /Remote pin/)
  assert.equal(git(path, 'rev-parse', 'HEAD'), local)
})

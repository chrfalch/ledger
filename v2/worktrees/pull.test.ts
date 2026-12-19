import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pullPatch } from './pull.js'
import { git, withWorktree } from './worker.js'

test('SSH pull checks transport completion before staging and retries exactly once', async t => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'pull-')))
  const previous = process.env.PATH
  t.after(() => {
    process.env.PATH = previous
    rmSync(repo, {recursive: true, force: true})
  })
  git(repo, 'init', '-q')
  writeFileSync(join(repo, '.gitignore'), '/.ledger-worktrees/\n')
  git(repo, 'add', '.')
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
  const task = { repo, id: 'review', owner: 'parent', sha: git(repo, 'rev-parse', 'HEAD') }
  const path = await withWorktree(task, s => s.path)
  writeFileSync(join(repo, 'feature'), 'new\n')
  git(repo, 'add', 'feature')
  const patch = git(repo, 'diff', '--cached', '--binary') + '\n'
  const digest = createHash('sha256').update(patch).digest('hex')
  writeFileSync(join(repo, 'patch'), patch)
  writeFileSync(join(repo, 'ssh'), `#!/bin/sh
set -eu
case "$*" in
  *BatchMode=yes*StrictHostKeyChecking=yes*worker*/bin/cat*) ;;
  *) exit 98 ;;
esac
case "$*" in
  *failed.patch) cat "$(dirname "$0")/patch"; exit 1 ;;
  *large.patch) head -c 4194305 /dev/zero ;;
  *short.patch) echo partial ;;
  *) cat "$(dirname "$0")/patch" ;;
esac
`, {mode: 0o700})
  process.env.PATH = repo + ':' + previous
  const pull = (file: string, host = 'worker') =>
    pullPatch(task, host, '/Users/Shared/ledger-abc/' + file, digest, ['feature'])
  await assert.rejects(pull('ok.patch', '-V'), /Invalid transfer request/)
  for (const file of ['../ok.patch', 'a;id.patch', 'a b.patch', 'x.patch\n'])
    await assert.rejects(pull(file), /Invalid transfer request/)
  await assert.rejects(pull('failed.patch'), {code: 1})
  await assert.rejects(pull('large.patch'), {code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'})
  await assert.rejects(pull('short.patch'), /Invalid transfer/)
  assert.equal(git(path, 'status', '--porcelain'), '')
  assert.equal((await pull('ok.patch')).status, 'staged')
  assert.equal((await pull('ok.patch')).status, 'already-staged')
})

import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { exportPatch } from './export.js'
import { MAX_PATCH_BYTES, receivePatch } from './receive.js'
import { git, withWorktree } from './worker.js'

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'export-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  git(root, 'init', '-q', repo)
  writeFileSync(join(repo, '.gitignore'), '/.ledger-worktrees/\n')
  writeFileSync(join(repo, 'package.json'), '{"private":true}\n')
  git(repo, 'add', '.')
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
  const base = git(repo, 'rev-parse', 'HEAD')
  const out = join(root, 'result.patch')
  return { repo, base, out, emit: (...files: string[]) => exportPatch(repo, base, out, files) }
}

test('binary addition and text edit round trip through the receiver', async t => {
  const { repo, base, out, emit } = fixture(t)
  const task = { repo, sha: base, id: 'review', owner: 'parent' }
  const target = await withWorktree(task, s => s.path)
  const bytes = Buffer.from([0, 255, 128, 10])
  writeFileSync(join(repo, 'new file'), bytes)
  writeFileSync(join(repo, 'package.json'), '{}\n')
  git(repo, 'add', 'new file', 'package.json')
  const files = ['package.json', 'new file']
  const result = emit(...files)
  const patch = readFileSync(out)
  assert.deepEqual(result, { digest: createHash('sha256').update(patch).digest('hex'),
    tree: git(repo, 'write-tree'), changed: ['new file', 'package.json'] })
  assert.throws(() => emit(...files), /EEXIST/)
  assert.deepEqual(readFileSync(out), patch)
  assert.deepEqual(await receivePatch(task, result.digest, files, patch), { status: 'staged', ...result })
  assert.deepEqual(readFileSync(join(target, 'new file')), bytes)
})

test('requires a full pin, exact scope, clean worktree and ordinary files', t => {
  const { repo, base, out, emit } = fixture(t)
  const file = 'package.json'
  assert.throws(() => emit(file), /Missing/)
  writeFileSync(join(repo, file), '{}')
  git(repo, 'add', file)
  for (const pin of ['HEAD', '0'.repeat(base.length)])
    assert.throws(() => exportPatch(repo, pin, out, [file]), /HEAD/)
  for (const files of [[], [file, file], ['../bad'], ['other'], [file, 'other']])
    assert.throws(() => emit(...files))
  writeFileSync(join(repo, file), 'unstaged')
  assert.throws(() => emit(file))
  git(repo, 'checkout', '--', file)
  symlinkSync(file, join(repo, 'link'))
  assert.throws(() => emit(file), /Untracked/)
  git(repo, 'add', 'link')
  assert.throws(() => emit(file, 'link'), /mode/)
  git(repo, 'rm', '-f', 'link')
  git(repo, 'update-index', '--chmod=+x', file)
  assert.throws(() => emit(file))
  git(repo, 'rm', '-f', file)
  assert.throws(() => emit(file), /mode/)
  assert.equal(existsSync(out), false)
})

test('oversized binary diff leaves no output', t => {
  const { repo, out, emit } = fixture(t)
  writeFileSync(join(repo, 'large'), randomBytes(MAX_PATCH_BYTES))
  git(repo, 'add', 'large')
  assert.throws(() => emit('large'), /ENOBUFS|patch size/)
  assert.equal(existsSync(out), false)
})

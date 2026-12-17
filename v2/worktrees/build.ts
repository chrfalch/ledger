// E5 trial recipe. Compile a pinned fixture without loading project plugins,
// package scripts or credentials. Never execute the compiled code here.
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { transformSync } from 'esbuild'
import { git, withExistingWorktree, withWorktree, type Task, type status } from './worker.js'

type Checkout = ReturnType<typeof status>
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const source = 'ledger-demo.ts'
const artifact = '.build/ledger-demo.cjs'

function recipe(checkout: Checkout) {
  if (checkout.dirty) throw Error('dirty worktree')
  const root = checkout.path
  const input = join(root, source)
  if (!stat(input)?.isFile() || !git(root, 'ls-files', '--', source)) throw Error('expected tracked trial source')
  if (git(root, 'ls-files', '--', artifact)) throw Error('tracked build output')
  git(root, 'check-ignore', '-q', '--', artifact)
  const { code } = transformSync(readFileSync(input), { loader: 'ts', format: 'cjs', platform: 'node' })
  const bytes = Buffer.byteLength(code)
  const digest = createHash('sha256').update(code).digest('hex')
  const path = join(root, artifact)
  const receipt = join(root, '..', '.state', basename(root) + '.' + checkout.sha + '.build.json')
  const record = JSON.stringify({ root, branch: checkout.branch, sha: checkout.sha, digest })
  const saved = stat(receipt)
  if (saved && (!saved.isFile() || readFileSync(receipt, 'utf8') !== record)) {
    throw Error('build receipt drift')
  }
  const file = stat(path)
  if (file && (!saved || !file.isFile() || file.nlink !== 1 || file.size !== bytes ||
    !readFileSync(path).equals(Buffer.from(code)))) throw Error('unowned or changed build output')
  return { path, receipt, record, saved, file, code, bytes, digest }
}

function compile(checkout: Checkout) {
  const { path, receipt, record, saved, file, code, bytes, digest } = recipe(checkout)
  // Worker verifies .build is a real directory if present before entering the lock callback.
  if (!stat(join(checkout.path, '.build'))) mkdirSync(join(checkout.path, '.build'), { mode: 0o700 })
  if (!saved) writeFileSync(receipt, record, { flag: 'wx', mode: 0o600 })
  if (!file) writeFileSync(path, code, { flag: 'wx', mode: 0o600 })
  return { path, bytes, digest, rebuilt: !file }
}

export function buildTrial(task: Task) {
  return withWorktree(task, compile)
}

export function cleanupForReview(task: Task) {
  return withExistingWorktree(task, checkout => {
    const { path, saved, file, bytes, digest } = recipe(checkout)
    if (!saved) throw Error('missing build receipt')
    if (file) unlinkSync(path)
    return { path, digest, reclaimedBytes: file ? bytes : 0 }
  })
}

export function rebuildOnResume(task: Task) {
  return withExistingWorktree(task, compile)
}

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, openSync, unlinkSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { MAX_PATCH_BYTES } from './receive.js'
import { git } from './worker.js'

export function exportPatch(repo: string, base: string, outfile: string, files: string[]) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base) || git(repo, 'rev-parse', 'HEAD') !== base)
    throw Error('Expected full HEAD SHA')
  if (git(repo, 'rev-parse', '--show-prefix')) throw Error('Repository root required')
  const remaining = new Set(files)
  if (!files.length || remaining.size !== files.length || files.some(file =>
    !/^[a-zA-Z0-9_./ -]+$/.test(file) ||
    file.split('/').some(part => !part || /^\.{1,2}$|^\.git$/i.test(part))))
    throw Error('Invalid file list')

  // Pin both validation and serialization to the same index snapshot.
  const tree = git(repo, 'write-tree')
  if (git(repo, 'ls-files', '--others', '--exclude-standard', '-z'))
    throw Error('Untracked files')
  git(repo, 'diff', '--quiet', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--')
  const diff = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none']
  const raw = git(repo, ...diff, '--raw', '-z', base, tree, '--').split('\0')
  const changed: string[] = []
  for (let i = 0; i < raw.length - 1; i += 2) {
    const file = raw[i + 1]
    if (!/^:(000000 100644 .* A|100644 100644 .* M)$/.test(raw[i]) || !remaining.delete(file))
      throw Error('Unexpected file or mode')
    changed.push(file)
  }
  if (remaining.size) throw Error('Missing staged files')

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const patch = execFileSync('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false', ...diff, '--binary', '--full-index', '--no-color',
    '--src-prefix=a/', '--dst-prefix=b/', base, tree, '--'],
    { cwd: repo, env, stdio: 'pipe', maxBuffer: MAX_PATCH_BYTES })
  if (!patch.length || patch.length > MAX_PATCH_BYTES) throw Error('Invalid patch size')
  const digest = createHash('sha256').update(patch).digest('hex')
  const fd = openSync(outfile, 'wx', 0o600)
  try {
    writeFileSync(fd, patch)
  } catch (error) {
    unlinkSync(outfile)
    throw error
  } finally { closeSync(fd) }
  return { digest, tree, changed }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, outfile, ...files] = process.argv.slice(2)
  console.log(JSON.stringify(exportPatch(process.cwd(), base, outfile, files)))
}

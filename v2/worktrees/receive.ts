import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { git, withExistingWorktree, type Task } from './worker.js'

export const MAX_PATCH_BYTES = 4 * 1024 * 1024

// The caller supplies the reviewed scope and digest separately from the bytes.
// Only stage a canonical diff derived from the isolated index.
export async function receivePatch(task: Task, digest: string, files: string[], input: Buffer) {
  const patch = Buffer.from(input)
  if (!patch.length || patch.length > MAX_PATCH_BYTES ||
      createHash('sha256').update(patch).digest('hex') !== digest) throw Error('Invalid transfer')
  const allowed = new Set(files)
  return withExistingWorktree(task, ({ path, dirty }) => {
    const temp = mkdtempSync(join(tmpdir(), 'ledger-index-'))
    try {
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
      function run(args: string[], input?: Buffer, isolated = true) {
        return execFileSync('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null',
          '-c', 'core.fsmonitor=false', ...args], { cwd: path, stdio: 'pipe', input, maxBuffer: 16 << 20,
          env: isolated ? { ...env, GIT_INDEX_FILE: join(temp, 'index') } : env })
      }
      run(['read-tree', task.sha])
      run(['apply', '--cached', '--whitespace=nowarn', '-'], patch)
      const diff = ['diff', '--cached', '--no-renames', '--no-ext-diff', '--no-textconv']
      const raw = run([...diff, '--raw', '-z', task.sha]).toString().split('\0')
      const changed: string[] = []
      for (let i = 0; i < raw.length - 1; i += 2) {
        const file = raw[i + 1]
        if (!/^:(000000 100644 .* A|100644 100644 .* M)$/.test(raw[i]) || !allowed.has(file) ||
            !/^[a-zA-Z0-9_./ -]+$/.test(file) || file.split('/').some(part => !part || /^\.{1,2}$|^\.git$/i.test(part)))
          throw Error('Unexpected file or mode')
        changed.push(file)
      }
      if (!changed.length) throw Error('Empty contribution')
      const tree = run(['write-tree']).toString().trim()
      const current = git(path, 'write-tree')
      if (current === tree) {
        if (git(path, 'ls-files', '--others', '--exclude-standard', '-z')) throw Error('Dirty target')
        git(path, 'diff', '--quiet', '--')
        return { status: 'already-staged', digest, tree, changed }
      }
      if (dirty || current !== git(path, 'rev-parse', 'HEAD^{tree}')) throw Error('Dirty target')
      for (let i = 0; i < changed.length; i++) {
        if (raw[2*i].endsWith(' A') && lstatSync(join(path, changed[i]), { throwIfNoEntry: false }))
          throw Error('Destination exists')
      }
      const canonical = run([...diff, '--binary', '--full-index', '--src-prefix=a/', '--dst-prefix=b/', task.sha])
      run(['apply', '--index', '--whitespace=nowarn', '-'], canonical, false)
      if (git(path, 'write-tree') !== tree) throw Error('Inspect staged result')
      return { status: 'staged', digest, tree, changed }
    } finally { rmSync(temp, { recursive: true, force: true }) }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [repo,id,owner,sha,digest,...files] = process.argv.slice(2)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    if ((size += chunk.length) > MAX_PATCH_BYTES) throw Error('Oversized transfer')
    chunks.push(chunk)
  }
  console.log(JSON.stringify(await receivePatch({repo,id,owner,sha}, digest, files, Buffer.concat(chunks))))
}

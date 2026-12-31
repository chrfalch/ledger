// Local operator interface for trusted repositories. No planning store dependency.
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { git, locate, status, withExistingWorktree, type Task } from './worker.js'
import { runRecipe } from './recipes.js'
import { receipt, reclaim } from './reclaim.js'

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
function directory(path: string, create: boolean) {
  if (create && !stat(path)) mkdirSync(path, { mode: 0o700 })
  if (!stat(path)?.isDirectory()) throw Error('Unsafe build directory')
  return path
}

function paths(task: Task, name: string, internal: boolean, create = false) {
  if (task.layout !== 'v1' || !/^v2-[a-f0-9-]{36}$/.test(name)) throw Error('Invalid output name')
  const { identity, file } = locate(task, false)
  const root = identity.path
  const shared = dirname(root)
  const parent = internal ? directory(join(root, '.build'), create)
    : directory(join(directory(join(shared, '.build'), create), basename(root)), create)
  const output = join(parent, name)
  const repo = internal ? root : task.repo
  const path = relative(repo, output)
  if (git(repo, 'ls-files', '--', path)) throw Error('Tracked build output')
  git(repo, 'check-ignore', '-q', '--', path + '/')
  return { output, record: file + '.' + name, root }
}

export function build(task: Task, project: string, tool: string, args: string[]) {
  return withExistingWorktree(task, checkout => {
    const cwd = realpathSync(resolve(checkout.path, project))
    if (git(cwd, 'rev-parse', '--show-toplevel') !== checkout.path) throw Error('Project outside checkout')
    // Stable per project and recipe, independent of the current commit.
    // A changed or unowned directory is never adopted for incremental builds.
    const name = 'v2-' + hash(JSON.stringify([cwd, tool, args])).slice(0, 36)
    let internal = false
    if (tool !== 'xcode') {
      try { git(checkout.path, 'check-ignore', '-q', '--', '.build/'); internal = true }
      catch (error) { if ((error as {status?: number}).status !== 1) throw error }
    }
    const { output, record } = paths(task, name, internal, true)
    if (stat(record)) {
      if (inspectBuild(task, name).output !== output) throw Error('Build location changed')
    } else mkdirSync(output, { mode: 0o700 })
    let success = false
    try {
      runRecipe(cwd, output, tool, args)
      success = true
    } finally {
      // Failed builds also consume disk. Never adopt existing output on retry.
      status(task)
      paths(task, name, internal)
      const result = { name, internal, tool, output, success, sha: task.sha, generation: randomUUID(), ...receipt(output) }
      // A new name each time: a temp file left by a build that stopped here
      // must not block the next one. listBuilds skips every .tmp file.
      const temp = record + '.' + randomUUID() + '.tmp'
      try {
        writeFileSync(temp, JSON.stringify(result), { flag: 'wx', mode: 0o600, flush: true })
        renameSync(temp, record)
      } catch (error) {
        try { unlinkSync(temp) } catch { /* Never created, or already moved. */ }
        throw error
      }
    }
    return inspectBuild(task, name)
  })
}

function inspectBuild(task: Task, name: string) {
  const { file, identity } = locate(task, false)
  if (!/^v2-[a-f0-9-]{36}$/.test(name)) throw Error('Invalid output name')
  const record = file + '.' + name
  if (!stat(record)?.isFile()) throw Error('Missing build receipt')
  const raw = readFileSync(record, 'utf8')
  const saved = JSON.parse(raw)
  const { output } = paths(task, name, saved.internal)
  if (saved.name !== name || saved.output !== output || receipt(output).digest !== saved.digest)
    throw Error('Build output changed')
  return { ...saved, approval: hash(JSON.stringify([identity, raw])) }
}

export function listBuilds(task: Task) {
  const { file } = locate(task, false)
  const prefix = basename(file) + '.v2-'
  return readdirSync(dirname(file)).filter(f => f.startsWith(prefix) && !f.endsWith('.tmp')).map(f => {
    const name = f.slice(basename(file).length + 1)
    try { return inspectBuild(task, name) }
    catch { return { name, blocked: true } }
  })
}

export function clean(task: Task, name: string, approval: string) {
  return withExistingWorktree(task, checkout => {
    if (checkout.dirty) throw Error('Preserve dirty worktree')
    const plan = inspectBuild(task, name)
    const result = reclaim(plan.output, plan.digest, () => approval === plan.approval)
    unlinkSync(locate(task, false).file + '.' + name)
    return result
  })
}

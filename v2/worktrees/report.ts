import { randomUUID } from 'node:crypto'
import { constants, lstatSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { status, type Task } from './worker.js'

// Logical bytes in the checkout, including ignored outputs. Never follow symlinks.
function size(path: string): number {
  const stat = lstatSync(path)
  if (!stat.isDirectory()) return stat.size
  return readdirSync(path).reduce((total, name) => total + size(join(path, name)), 0)
}

function project(value: unknown, space: string, id: string) {
  if (!value || typeof value !== 'object') throw Error('Invalid report')
  const r = value as Record<string, unknown>
  function field(key: string) {
    const v = r[key]
    if (typeof v !== 'string' || !v || v.length > 4096 || /[\x00-\x1f]/.test(v)) throw Error('Invalid field')
    return v
  }
  function count(key: string) {
    const v = r[key]
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw Error('Invalid count')
    return v
  }
  if (r.space !== space || r.id !== id || typeof r.dirty !== 'boolean' ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(field('sha'))) throw Error('Invalid worktree identity')
  return { machine: field('machine'), owner: field('owner'), branch: field('branch'), path: field('path'),
    sha: field('sha'), dirty: r.dirty, bytes: count('bytes'), observedAt: count('observedAt') }
}

// Trusted worker only. Root is operator-configured, never taken from a card.
export function reportWorktree(root: string, space: string, task: Task) {
  if (![space, task.id].every(s => /^[a-zA-Z0-9_-]{1,128}$/.test(s))) throw Error('Invalid target')
  const { id } = task
  const s = status(task)
  const report = project({ ...s, space, id, bytes: size(s.path), observedAt: Date.now() }, space, id)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const temp = join(root, randomUUID())
  writeFileSync(temp, JSON.stringify({ ...report, space, id }), { flag: 'wx', mode: 0o600, flush: true })
  renameSync(temp, join(root, JSON.stringify([space,id]) + '.json'))
  return report
}

export async function readWorktree(root: string, space: string, id: string) {
  const file = await open(join(root, JSON.stringify([space,id]) + '.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = await file.stat()
    if (!st.isFile() || st.size > 32768) throw Error('Invalid status')
    return project(JSON.parse(await file.readFile('utf8')), space, id)
  } finally { await file.close() }
}

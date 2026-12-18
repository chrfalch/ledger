import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { PlanningStore } from '../core/planning.js'
import { readContext } from './context.js'
import { memoryCommand, readMemory } from './memory.js'
import type { Invoke, Request, Section, Snapshot } from './types.js'

const normalize = (text: string) => text.replace(/\r\n?/g, '\n')
const render = (section: Section) => normalize(`## ${section.title}\n${section.text}\n`)

export function openContinuation(file: string): Invoke {
  return request => PlanningStore.withSnapshot(file, request.action === 'edit' || request.action === 'compact', db =>
    invokeSnapshot(db, request))
}

export function invokeSnapshot(db: DatabaseSync, request: Request) {
  const context = readContext(db, request.task)
  if (context.tasks[0] !== request.task) throw Error('Task unavailable')
  const snapshot = (): Snapshot => {
    const memory = readMemory(db, context.tasks)
    const sections = [...context.sections, ...memory.sections]
    const token = createHash('sha256').update(JSON.stringify([
      'continuation-v1', request.task, context.revision, memory.revision, context.gaps,
    ])).digest('hex')
    const used = sections.reduce((sum, section) => sum + Array.from(render(section)).length, 0)
    return { ...context, sections, token, used, limit: 16_000 }
  }
  switch (request.action) {
    case 'edit': case 'compact': case 'preview': case 'history':
      return memoryCommand(db, request, snapshot)
    case 'adaptive': case 'index': case 'section': case 'full': break
    default: throw Error('Unknown continuation action')
  }
  const { token, sections, tasks, gaps, used, limit } = snapshot()
  const common = { task: request.task, token, used, limit, overflow: used > limit, gaps }
  if (request.action === 'adaptive') {
    // A preview is for orientation only. Even an ordinary checklist can
    // contain a restriction, so account for every omitted section.
    const previewLimit = 6_000
    const mode = used <= previewLimit ? 'full' : 'selective'
    const remaining: string[] = []
    let available = previewLimit
    let text = ''
    for (const section of sections) {
      const part = render(section)
      const size = Array.from(part).length
      const primary = section.key === section.task + '/task' || section.key === section.task + '/description'
      if (mode === 'selective' && (!primary || size > available)) {
        remaining.push(section.key)
        continue
      }
      text += part
      available -= size
    }
    return { ...common, mode, text, remaining,
      complete: !remaining.length && !gaps.length && !common.overflow }
  }
  if (request.action === 'index') {
    return { ...common, tasks, sections: sections.map(section => ({
      key: section.key, task: section.task, title: section.title,
      characters: Array.from(render(section)).length, bytes: Buffer.byteLength(render(section)),
    })) }
  }
  if (request.token !== token) throw Error('Context changed. Refresh the index before continuing.')
  if (request.action === 'full') {
    if (used > limit) throw Error('Record exceeds the active budget. Read individual sections.')
    return { ...common, text: sections.map(render).join('') }
  }
  const section = sections.find(s => s.key === request.key)
  if (!section) throw Error('Section unavailable')
  return { ...common, section }
}

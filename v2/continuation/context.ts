import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { description } from '../core/description.js'
import { requirements } from '../core/requirements.js'
import type { Context, Section } from './types.js'

// The caller owns the snapshot, including any subsequent working-memory reads.
export function readContext(db: DatabaseSync, task: string, allowed: (id: string) => boolean = () => true): Context {
  const item = db.prepare("SELECT id, title, revision FROM items WHERE id = ? AND kind = 'task'")
  const parent = db.prepare('SELECT parentId FROM inline_rows WHERE childId = ?')
  // Match PlanningStore.get. Promotions have a row event instead of an item
  // creation event, and an unrelated rename must not replace either field.
  const field = db.prepare(`
    SELECT json_extract(result, ?) AS value FROM events
    WHERE item = ? AND space IS NULL AND rowId IS NULL AND dependsOn IS NULL
      AND json_extract(request, '$.action') IN (?, ?)
    ORDER BY revision DESC LIMIT 1
  `)
  const hasDetached = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'detached_rows'").get())
  const rows = db.prepare(`
    SELECT id, position, revision, title, link, completed, childId
    FROM inline_rows WHERE parentId = ?${hasDetached ? ' AND id NOT IN (SELECT rowId FROM detached_rows)' : ''} ORDER BY position
  `)
  const dependencies = db.prepare(`
    SELECT dependsOn, revision, removed FROM dependencies WHERE taskId = ? ORDER BY dependsOn
  `)

  const images = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'images'").get() && db.prepare(`
    SELECT id, revision, type, width, height, caption FROM images WHERE itemId = ? AND removed = 0 ORDER BY position
  `)

  const tasks = new Set<string>()
  const sections: Section[] = []
  const gaps = new Set<string>()
  const digest = createHash('sha256')
  let current: string | undefined = task
  while (current !== undefined) {
    const id: string = current
    const info = allowed(id) && !tasks.has(id) && item.get(id)
    if (!info) {
      gaps.add(tasks.size ? 'Ancestor guidance unavailable' : 'Task unavailable')
      break
    }
    tasks.add(id)
    function add(name: string, title: string, text: string) {
      if (text) sections.push({ key: `${id}/${name}`, task: id, title, text })
    }

    const details = field.get('$.description', id, 'set-description', 'create')?.value
    const labels = field.get('$.requirements', id, 'set-requirements', null)?.value
    const role = field.get('$.containerOnly', id, 'set-container', null)?.value
    if (role != null) add('role', 'Parent role', role ? 'Container only' : 'Independent work')
    digest.update(JSON.stringify([info, details, labels]))
    add('task', `Task ${id}`, String(info.title))
    if (details != null) {
      const { context, goal, acceptanceCriteria, links, repository, branch, pullRequest } = description(JSON.parse(String(details)))
      add('description', 'Description', [
        `Context: ${context}`, `Goal: ${goal}`, `Acceptance criteria: ${acceptanceCriteria}`,
        ...(repository ? ['Repository: ' + repository] : []),
        ...(branch ? ['Branch: ' + branch] : []),
        ...(pullRequest ? ['Pull request: ' + pullRequest] : []),
        ...links.map(link => `Link: ${link}`),
      ].join('\n'))
    }
    const pictures = images ? images.all(id) : []
    if (pictures.length) {
      digest.update(JSON.stringify(pictures))
      add('images', 'Images', pictures.map(image => `${image.id}: ${image.caption ?? 'No caption'} (${image.type}` +
        (image.width === null ? ')' : `, ${image.width}×${image.height})`)).join('\n'))
    }
    if (labels != null) add('requirements', 'Requirements', requirements(JSON.parse(String(labels))).join('\n'))

    const plan: string[] = []
    for (const row of rows.all(id)) {
      // A promoted row can itself contain the protected child's title and link.
      const child = row.childId as string | null
      if (child !== null && (!allowed(child) || !item.get(child))) {
        gaps.add('Child task unavailable')
        continue
      }
      digest.update(JSON.stringify(row))
      plan.push(`[${row.completed ? 'x' : ' '}] ${row.title}` +
        (child === null ? '' : ` (task ${child})`) + (row.link === null ? '' : ` ${row.link}`))
    }
    add('rows', 'Plan', plan.join('\n'))

    const blockers: string[] = []
    for (const edge of dependencies.all(id)) {
      const target = edge.dependsOn as string
      if (edge.removed) {
        // Bind add/remove round trips without rendering retired relationships.
        if (allowed(target)) digest.update(JSON.stringify(edge))
        continue
      }
      const dependency = allowed(target) && item.get(target)
      if (!dependency) {
        gaps.add('Dependency unavailable')
        continue
      }
      digest.update(JSON.stringify([edge, dependency]))
      blockers.push(`${target}: ${dependency.title}`)
    }
    add('dependencies', 'Dependencies', blockers.join('\n'))
    current = parent.get(id)?.parentId as string | undefined
  }
  digest.update(JSON.stringify([...gaps]))
  return { tasks: [...tasks], sections, gaps: [...gaps], revision: digest.digest('hex') }
}

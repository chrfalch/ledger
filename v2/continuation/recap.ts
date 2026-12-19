import { PlanningStore } from '../core/planning.js'
import { recent } from '../core/progress.js'
import { invokeSnapshot } from './service.js'

// A trusted local read. Search within one named space only, then use the
// canonical ancestry (even when a parent isn't placed in this space).
export function recap(file: string, space: string, input: string) {
  const query = input.trim()
  if (!query || !space.trim()) throw Error('Specify a space and task')
  return PlanningStore.withSnapshot(file, false, db => {
    const matches = db.prepare(`
      SELECT i.id, substr(i.title,1,160) AS title, i.id = $query AS exact
      FROM placements p JOIN items i ON i.id=p.itemId
      WHERE p.spaceId=$space AND p.removed=0 AND i.kind='task'
        AND (instr(lower(i.title),lower($query)) OR instr(lower(i.id),lower($query)))
      ORDER BY exact DESC, i.id LIMIT 6
    `).all({ $query: query, $space: space })
    if (!matches.length) throw Error('Task unavailable in this space')
    if (!matches[0].exact && matches.length > 1) {
      return { status: 'ambiguous', candidates: matches.slice(0, 5).map(({ id, title }) => ({ id, title })),
        more: matches.length > 5 }
    }
    const task = String(matches[0].id)
    const observation = recent(db, space, new Set([task])).get(task)?.[0] ?? null
    const context = invokeSnapshot(db, { task, action: 'adaptive' })
    return { status: 'recap', space, fragment: '#' + encodeURIComponent(space) + '?task=' + encodeURIComponent(task),
      observation, context, readOnly: true }
  })
}

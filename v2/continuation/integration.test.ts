import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PlanningStore } from '../core/planning.js'
import { openContinuation } from './service.js'

test('new parent guidance invalidates child detail reads and pending edits', t => {
  const dir = mkdtempSync(join(tmpdir(), 'parent-guidance-'))
  const file = join(dir, 'fixture.sqlite')
  const store = PlanningStore.create(file)
  t.after(() => { store.close(); rmSync(dir, { recursive: true }) })
  const run = openContinuation(file)
  const task = 'child'
  assert.throws(() => run({ action: 'index', task }), /Task unavailable/)
  store.apply({ action: 'create', kind: 'task', id: 'parent', title: 'Plan', operation: 'root' })
  store.apply({ action: 'create-row', parentId: 'parent', title: 'Design', rowId: 'row', revision: 0, operation: 'row' })
  store.apply({ action: 'promote-row', parentId: 'parent', childId: task, rowId: 'row', revision: 1, operation: 'promote' })
  const token = String(run({ action: 'index', task }).token)
  const input = { operation: 'op1', actor: 'planner', mode: 'add', id: 'why', kind: 'rationale',
    provenance: 'observation', text: 'Published yesterday' }
  const parent = run({ action: 'index', task: 'parent' })
  run({ action: 'edit', task: 'parent', token: String(parent.token), input: { ...input,
    operation: 'op2', text: 'Await sign-off before publication' } })
  assert.throws(() => run({ action: 'full', task, token }), /Refresh/)
  assert.throws(() => run({ action: 'edit', task, token, input }), /stale|changed|conflict/i)
  const fresh = run({ action: 'index', task })
  const result = run({ action: 'full', task, token: String(fresh.token) })
  assert.match(String(result.text), /Await sign-off/)
  assert.doesNotMatch(String(result.text), /Published yesterday/)
})

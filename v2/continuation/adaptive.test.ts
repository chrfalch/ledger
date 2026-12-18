import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { PlanningStore } from '../core/planning.js'
import { openContinuation } from './service.js'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'adaptive-'))
  const file = join(dir, 'fixture.sqlite')
  const store = PlanningStore.create(file)
  t.after(() => { store.close(); rmSync(dir, { recursive: true }) })
  return { file, store, run: openContinuation(file) }
}

test('adaptive returns the full small record including checklist details', t => {
  const { store, run } = fixture(t)
  const task = 'plan'
  store.apply({ action: 'create', kind: 'task', id: task, title: 'Release', operation: 'create' })
  store.apply({ action: 'create-row', parentId: task, rowId: 'check', title: 'Verify rollback',
    revision: 0, operation: 'check' })
  const result = run({ action: 'adaptive', task })
  assert.equal(result.mode, 'full')
  assert.equal(result.complete, true)
  assert.equal(result.overflow, false)
  assert.deepEqual(result.gaps, [])
  assert.deepEqual(result.remaining, [])
  assert.match(String(result.text), /Verify rollback/)
  assert.equal(result.text, run({ action: 'full', task, token: String(result.token) }).text)
})

test('adaptive counts rendered code points and never clips a description', t => {
  const { store, run } = fixture(t)
  const task = 'plan'
  store.apply({ action: 'create', kind: 'task', id: task, title: 'Release', operation: 'create',
    description: { context: '', goal: '🧭', acceptanceCriteria: '', links: [] } })
  const padding = 'x'.repeat(6000 - Number(run({ action: 'index', task }).used))
  for (const revision of [1, 2]) {
    const goal = padding + '🧭'.repeat(revision)
    store.apply({ action: 'set-description', id: task, revision, operation: 'describe-' + revision,
      description: { context: '', goal, acceptanceCriteria: '', links: [] } })
    const result = run({ action: 'adaptive', task })
    if (revision === 1) {
      assert.equal(result.used, 6000)
      assert.equal(result.mode, 'full')
      assert.equal(Array.from(String(result.text)).length, 6000)
    } else {
      assert.equal(result.used, 6001)
      assert.equal(result.mode, 'selective')
      assert.equal(result.complete, false)
      assert.equal(result.text, '## Task plan\nRelease\n')
      assert.deepEqual(result.remaining, ['plan/description'])
    }
  }
})

for (const count of [70, 170]) {
  test(`adaptive finds late parent guidance and rejects stale reads with ${count} checklist rows`, t => {
    const { store, run } = fixture(t)
    const task = 'child'
    const parentId = 'parent'
    store.apply({ action: 'create', kind: 'task', id: parentId, title: 'Release', operation: 'root',
      description: { context: '', goal: 'Ship safely', acceptanceCriteria: '', links: [] } })
    store.apply({ action: 'create-row', parentId, rowId: 'design', title: 'Design', revision: 0, operation: 'row' })
    store.apply({ action: 'promote-row', parentId, rowId: 'design', childId: task, revision: 1, operation: 'promote' })
    for (let i = 0; i < count; i++) {
      store.apply({ action: 'create-row', parentId, rowId: 'item-' + i, title: 'Check ' + 'x'.repeat(95),
        revision: 0, operation: 'add-' + i })
    }
    store.apply({ action: 'create-row', parentId, rowId: 'gate', title: 'Await approval', revision: 0, operation: 'gate' })

    const result = run({ action: 'adaptive', task })
    assert.equal(result.mode, 'selective')
    assert.equal(result.complete, false)
    assert.equal(result.overflow, count === 170)
    assert.equal(result.used, run({ action: 'index', task }).used)
    assert.match(String(result.text), /Design[\s\S]*Release[\s\S]*Ship safely/)
    assert.doesNotMatch(String(result.text), /Check|Await approval/)
    assert.ok(Array.from(String(result.text)).length <= 6000)
    assert.deepEqual(result.remaining, ['parent/rows'])
    const [key] = result.remaining
    function read(token: string) {
      const { section } = run({ action: 'section', task, token, key })
      assert.ok(section && typeof section === 'object' && 'text' in section)
      return String(section.text)
    }
    const token = String(result.token)
    assert.ok(read(token).indexOf('Await approval') > 6000)
    store.apply({ action: 'edit-row', parentId, rowId: 'gate', title: 'Hold release', revision: 1, operation: 'hold' })
    assert.throws(() => read(token), /Refresh/)
    assert.match(read(String(run({ action: 'adaptive', task }).token)), /Hold release/)
  })
}

test('a full adaptive read reports incomplete context when guidance is unavailable', t => {
  const { file, store, run } = fixture(t)
  const task = 'plan'
  store.apply({ action: 'create', kind: 'task', id: task, title: 'Release', operation: 'create' })
  store.apply({ action: 'create', kind: 'task', id: 'review', title: 'Review', operation: 'review' })
  store.apply({ action: 'add-dependency', taskId: task, dependsOn: 'review', revision: 0, operation: 'edge' })
  // Simulate a dependency whose target no longer resolves as a task.
  PlanningStore.withSnapshot(file, true, db => db.exec("UPDATE items SET kind = 'idea' WHERE id = 'review'"))
  const result = run({ action: 'adaptive', task })
  assert.equal(result.mode, 'full')
  assert.deepEqual(result.remaining, [])
  assert.deepEqual(result.gaps, ['Dependency unavailable'])
  assert.equal(result.complete, false)
})

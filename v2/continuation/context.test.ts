import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { PlanningStore } from '../core/planning.js'
import { readContext } from './context.js'

const description = {
  context: 'Trial only', goal: 'Measure startup', acceptanceCriteria: 'Three samples',
  links: ['https://example.org/notes'],
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-context-'))
  const file = join(dir, 'planning.sqlite')
  const store = PlanningStore.create(file)
  const db = new DatabaseSync(file, { readOnly: true })
  t.after(() => {
    db.close()
    store.close()
    rmSync(dir, { recursive: true })
  })
  store.apply({ action: 'create', operation: 'root', id: 'root', kind: 'task', title: 'Research', description })
  function promote(parentId: string, childId: string, title: string) {
    const rowId = `row-${childId}`
    store.apply({ action: 'create-row', operation: rowId, parentId, rowId, title, revision: 0 })
    store.apply({ action: 'promote-row', operation: childId, parentId, rowId, childId, revision: 1 })
  }
  promote('root', 'parent', 'Sampling protocol')
  promote('parent', 'leaf', 'Collect results')
  return { store, db, promote, file }
}

test('canonical task facts survive shared placements, folds and unplaced ancestors', t => {
  const { store, db } = fixture(t)
  store.apply({ action: 'set-description', operation: 'details', id: 'leaf', revision: 1,
    description: { ...description, goal: 'Collect times' } })
  store.apply({ action: 'set-requirements', operation: 'labels', id: 'leaf', revision: 2, requirements: ['runtime.node22'] })
  store.apply({ action: 'rename', operation: 'rename', id: 'leaf', revision: 3, title: 'Collect timings' })
  store.apply({ action: 'create-row', operation: 'z', parentId: 'leaf', rowId: 'z', revision: 0,
    title: 'First', link: 'https://example.org/first', completed: true })
  store.apply({ action: 'create-row', operation: 'a', parentId: 'leaf', rowId: 'a', revision: 0, title: 'Second' })
  store.apply({ action: 'create', operation: 'other', id: 'other', kind: 'task', title: 'Unrelated' })
  const context = readContext(db, 'leaf')
  assert.deepEqual(context.tasks, ['leaf', 'parent', 'root'])
  assert.deepEqual(context.gaps, [])
  const sections = new Map(context.sections.map(s => [s.key, s.text]))
  assert.equal(sections.size, context.sections.length)
  assert.equal(sections.get('leaf/task'), 'Collect timings')
  assert.match(sections.get('leaf/description')!, /Collect times/)
  for (const field of [description.context, description.goal, description.acceptanceCriteria, ...description.links])
    assert.ok(sections.get('root/description')!.includes(field))
  assert.equal(sections.get('leaf/requirements'), 'runtime.node22')
  assert.equal(sections.get('leaf/rows'), '[x] First https://example.org/first\n[ ] Second')
  assert.match(sections.get('parent/rows')!, /task leaf/)
  assert.doesNotMatch(JSON.stringify(context), /Unrelated|other|memory/)
  for (const spaceId of ['one', 'two']) {
    store.apply({ action: 'create-space', operation: spaceId, spaceId, title: spaceId })
    for (const itemId of ['leaf', 'other'])
      store.apply({ action: 'add-placement', operation: spaceId + itemId, spaceId, itemId, revision: 0 })
  }
  store.apply({ action: 'add-placement', operation: 'place', spaceId: 'one', itemId: 'parent', revision: 0 })
  store.apply({ action: 'update-placement', operation: 'fold', spaceId: 'one', itemId: 'parent', revision: 1,
    position: null, folded: true, bookmarked: false })
  store.apply({ action: 'rename', operation: 'irrelevant', id: 'other', title: 'Changed elsewhere', revision: 1 })
  assert.deepEqual(readContext(db, 'leaf'), context)
})

test('inaccessible tasks, ancestors, promoted rows and dependencies give anonymous gaps', t => {
  const { store, db, promote } = fixture(t)
  promote('parent', 'private-child', 'Secret sibling')
  store.apply({ action: 'create', operation: 'dep', id: 'private-dep', kind: 'task', title: 'Secret prerequisite' })
  store.apply({ action: 'add-dependency', operation: 'edge', taskId: 'leaf', dependsOn: 'private-dep', revision: 0 })
  const masked = readContext(db, 'leaf', id => !id.startsWith('private'))
  assert.deepEqual(masked.tasks, ['leaf', 'parent', 'root'])
  assert.equal(masked.gaps.length, 2)
  assert.doesNotMatch(JSON.stringify(masked), /private|Secret/)
  const cut = readContext(db, 'leaf', id => id !== 'parent')
  assert.deepEqual(cut.tasks, ['leaf'])
  assert.equal(cut.gaps.length, 1)
  assert.doesNotMatch(JSON.stringify(cut), /parent|Sampling protocol|root|Research/)
  const denied = readContext(db, 'leaf', () => false)
  assert.deepEqual(denied, readContext(db, 'missing'))
  assert.deepEqual(denied.tasks, [])
  assert.deepEqual(denied.sections, [])
  assert.ok(denied.gaps.length)
})

test('revision covers item, plan row and dependency revisions even when rendered text repeats', t => {
  const { store, db } = fixture(t)
  store.apply({ action: 'create', operation: 'dep', id: 'dep', kind: 'task', title: 'Prepare' })
  const edge = { taskId: 'parent', dependsOn: 'dep' }
  store.apply({ action: 'add-dependency', operation: 'add', revision: 0, ...edge })
  store.apply({ action: 'create-row', operation: 'step', parentId: 'root', rowId: 'step', revision: 0, title: 'Review' })
  const initial = readContext(db, 'leaf')
  assert.equal(initial.sections.find(s => s.key === 'parent/dependencies')?.text, 'dep: Prepare')
  let previous = initial.revision
  function checkRevision() {
    const next = readContext(db, 'leaf')
    assert.deepEqual(next.sections, initial.sections)
    assert.notEqual(next.revision, previous)
    previous = next.revision
  }
  store.apply({ action: 'rename', operation: 'retitle', id: 'root', revision: 1, title: 'Research' })
  checkRevision()
  store.apply({ action: 'edit-row', operation: 'edit', parentId: 'root', rowId: 'step', revision: 1, title: 'Review' })
  checkRevision()
  store.apply({ action: 'rename', operation: 'touch', id: 'dep', revision: 1, title: 'Prepare' })
  checkRevision()
  store.apply({ action: 'remove-dependency', operation: 'remove', revision: 1, ...edge })
  assert.doesNotMatch(JSON.stringify(readContext(db, 'leaf')), /Prepare|parent\/dependencies/)
  store.apply({ action: 'add-dependency', operation: 'restore', revision: 2, ...edge })
  checkRevision()
})

test('a concurrent ancestor edit becomes visible only in the next snapshot', t => {
  const { store, db } = fixture(t)
  db.exec('BEGIN')
  const before = readContext(db, 'leaf')
  store.apply({ action: 'set-description', operation: 'new-rule', id: 'root', revision: 1,
    description: { ...description, acceptanceCriteria: 'Five samples' } })
  assert.deepEqual(readContext(db, 'leaf'), before)
  db.exec('COMMIT')
  const after = readContext(db, 'leaf')
  assert.notEqual(after.revision, before.revision)
  assert.match(JSON.stringify(after), /Five samples/)
  assert.doesNotMatch(JSON.stringify(after), /Three samples/)
})

test('a changed ancestry link invalidates a snapshot even without item edits', t => {
  const { file, db } = fixture(t)
  db.exec('BEGIN')
  const before = readContext(db, 'leaf')
  // PlanningStore has no detach command. Simulate a concurrent relationship
  // change in the disposable fixture without touching either item revision.
  const writer = new DatabaseSync(file)
  try {
    writer.exec("UPDATE inline_rows SET childId = NULL WHERE childId = 'leaf'")
  } finally {
    writer.close()
  }
  assert.deepEqual(readContext(db, 'leaf'), before)
  db.exec('COMMIT')
  const detached = readContext(db, 'leaf')
  assert.deepEqual(detached.tasks, ['leaf'])
  assert.notEqual(detached.revision, before.revision)
  assert.doesNotMatch(JSON.stringify(detached), /Sampling protocol|Research/)
})

test('readContext omits detached rows on the old parent and follows the new parent after reparenting', t => {
  const { store, db } = fixture(t)
  store.apply({ action: 'create', operation: 'new-parent', id: 'new-parent', kind: 'task', title: 'New container' })
  store.apply({ action: 'reparent', operation: 'move-leaf', id: 'leaf', revision: 1, parentId: 'new-parent', rowId: 'row-leaf-new' })

  const leafCtx = readContext(db, 'leaf')
  assert.deepEqual(leafCtx.tasks, ['leaf', 'new-parent'])
  assert.match(JSON.stringify(leafCtx), /New container/)
  assert.doesNotMatch(JSON.stringify(leafCtx), /Research/)

  const midCtx = readContext(db, 'mid')
  assert.doesNotMatch(JSON.stringify(midCtx), /leaf/)
})

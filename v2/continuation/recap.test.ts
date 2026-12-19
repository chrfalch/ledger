import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PlanningStore } from '../core/planning.js'
import { recap } from './recap.js'

test('recap resolves one space, includes unplaced ancestry and makes no planning changes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'recap-'))
  const file = join(dir, 'board.sqlite')
  const store = PlanningStore.create(file)
  t.after(() => { store.close(); rmSync(dir, { recursive: true }) })
  store.apply({ action: 'create-space', operation: 'space', spaceId: 'app', title: 'App' })
  store.apply({ action: 'create', operation: 'parent', kind: 'task', title: 'Hold for sign-off', id: 'parent' })
  store.apply({ action: 'create-row', parentId: 'parent', rowId: 'row', operation: 'row', title: 'Parcel labels', revision: 0 })
  store.promoteAndPlace({ action: 'promote-row', parentId: 'parent', childId: 'parcel', rowId: 'row', operation: 'child', revision: 1 }, 'app', 'place')
  store.report({ spaceId: 'app', itemId: 'parcel', note: 'Waiting', agent: 'Owner', stage: 'Blocked', revision: 0 })
  for (let i = 0; i < 7; i++) {
    store.createAndPlace({ action: 'create', kind: 'task', title: 'Parcel label ' + i, id: 'id' + i, operation: 'create' + i }, 'app', 'place' + i)
  }
  const before = store.activity('app')
  assert.throws(() => recap(file, 'app', 'Hold for sign-off'), /unavailable/)
  assert.throws(() => recap(file, 'other', 'parcel'), /unavailable/)
  const uncertain = recap(file, 'app', 'label')
  assert.equal(uncertain.candidates?.length, 5)
  assert.equal(uncertain.more, true)
  assert.equal(uncertain.context, undefined)
  for (const name of ['parcel', 'PARCEL LABELS']) {
    const found = recap(file, 'app', name)
    assert.equal(found.fragment, '#app?task=parcel')
    assert.equal(found.observation?.stage, 'Blocked')
    assert.match(String(found.context?.text), /Hold for sign-off/)
    assert.equal(found.readOnly, true)
  }
  assert.deepEqual(store.activity('app'), before)
})

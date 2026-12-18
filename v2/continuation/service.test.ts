import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PlanningStore } from '../core/planning.js'

test('plain shell reads a task without a space and rejects a stale section token', t => {
  const dir = mkdtempSync(join(tmpdir(), 'continuation-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'planning.sqlite')
  const store = PlanningStore.create(file)
  t.after(() => store.close())
  const task = 'handover'
  store.apply({ action: 'create', id: task, kind: 'task', operation: 'create', title: 'Prepare a handover' })
  store.apply({ action: 'set-description', id: task, operation: 'describe', revision: 1,
    description: { context: '', goal: 'Private detail 🧭', acceptanceCriteria: '', links: [] } })
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx',
    'v2/continuation/main.ts', '--db', file, '--task', task, ...args],
    { env: { HOME: dir }, encoding: 'utf8' })
  const index = run('index')
  assert.equal(index.status, 0, index.stderr)
  assert.doesNotMatch(index.stdout, /Private detail/)
  const { token, sections, used } = JSON.parse(index.stdout)
  const full = run('full', '--token', token)
  assert.equal(full.status, 0, full.stderr)
  assert.match(full.stdout, /Private detail/)
  assert.equal(Array.from(JSON.parse(full.stdout).text).length, used)
  const args = ['section', sections[0].key, '--token', token]
  assert.equal(run(...args).status, 0)
  store.apply({ action: 'rename', operation: 'rename', id: task, revision: 2, title: 'Changed plan' })
  const stale = run(...args)
  assert.equal(stale.status, 1)
  assert.match(stale.stderr, /Refresh the index/)
  assert.equal(stale.stdout, '')
})

test('a clean-shell compaction cannot use approval from before a parent change', t => {
  const dir = mkdtempSync(join(tmpdir(), 'compact-'))
  const file = join(dir, 'fixture.sqlite')
  const store = PlanningStore.create(file)
  t.after(() => { store.close(); rmSync(dir, { recursive: true }) })
  store.apply({ action: 'create', kind: 'task', id: 'parent', title: 'Plan', operation: 'root' })
  store.apply({ action: 'create-row', parentId: 'parent', title: 'Design', rowId: 'row', revision: 0, operation: 'row' })
  store.apply({ action: 'promote-row', parentId: 'parent', rowId: 'row', childId: 'child', revision: 1, operation: 'promote' })
  function run(action: string, token?: string, input?: unknown) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'v2/continuation/main.ts',
      '--db', file, '--task', 'child', action, ...(token ? ['--token', token] : [])],
      { env: { HOME: dir }, input: JSON.stringify(input), encoding: 'utf8' })
    if (result.status !== 0) throw Error(result.stderr)
    return JSON.parse(result.stdout)
  }
  const start = run('index')
  const change = { operation: 'remember', actor: 'planner', mode: 'add', id: 'why',
    kind: 'rationale', provenance: 'observation', text: 'Keep the old path' }
  const receipt = run('edit', start.token, change)
  assert.deepEqual(run('edit', start.token, change), receipt)
  const retire = ['why']
  const { confirm } = run('preview', receipt.token, { retire })
  store.apply({ action: 'rename', id: 'parent', title: 'Wait for review', operation: 'rename', revision: 1 })
  const consent = { actor: 'operator', operation: 'cleanup', retire, confirm }
  assert.throws(() => run('compact', receipt.token, consent), /Stale token/)
  const { token } = run('index')
  assert.equal(run('history', token).history.length, 1)
  const approved = run('preview', token, { retire })
  const compacted = run('compact', token, { ...consent, confirm: approved.confirm })
  assert.equal(run('history', compacted.token).history.length, 2)
  assert.doesNotMatch(run('full', compacted.token).text, /Keep the old path/)
})

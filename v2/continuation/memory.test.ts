import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { memoryCommand, readMemory } from './memory.js'
import type { Request, Snapshot } from './types.js'

const add = { operation: 'first', mode: 'add', actor: 'planner', id: 'why',
  kind: 'rationale', provenance: 'inference', text: 'First reason 🗒\r\nSecond line' }

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec("CREATE TABLE items(id TEXT PRIMARY KEY); INSERT INTO items VALUES ('child'), ('parent')")
  const context = { parent: 'Policy A' }
  function snapshot(): Snapshot {
    const tasks = ['child', 'parent']
    const memory = readMemory(db, tasks)
    const sections = [{ key: 'parent/task', task: 'parent', title: 'Task', text: context.parent }, ...memory.sections]
    const used = sections.reduce((sum, s) => sum + Array.from(`## ${s.title}\n${s.text}\n`).length, 0)
    return { tasks, sections, gaps: [], revision: context.parent,
      token: context.parent + memory.revision, used, limit: 16_000 }
  }
  function run(action: Request['action'], input?: unknown, token = snapshot().token, key?: string) {
    db.exec(action === 'edit' || action === 'compact' ? 'BEGIN IMMEDIATE' : 'BEGIN')
    try {
      const response = memoryCommand(db, { action, task: 'child', token, input, key }, snapshot)
      db.exec('COMMIT')
      return response
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  return { db, context, snapshot, run }
}

test('reads leave the fixture untouched, writes replay before stale checks and retain superseded reasons', t => {
  const { db, snapshot, run } = fixture(t)
  const { token } = snapshot()
  assert.deepEqual(run('history').history, [])
  assert.throws(() => run('preview', { retire: ['why'] }), /unavailable/)
  for (const action of ['history', 'preview', 'compact', 'edit'] as const)
    assert.throws(() => run(action, undefined, ''), /token/)
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name LIKE 'memory_%'").get(), undefined)
  const first = run('edit', add)
  assert.equal(first.token, snapshot().token)
  assert.equal(first.used, snapshot().used)
  assert.equal(first.revision, 1)
  assert.equal(snapshot().sections[1].text, 'First reason 🗒\nSecond line')
  assert.deepEqual(readMemory(db, ['parent']).sections, [])
  const replace = { ...add, mode: 'replace', operation: 'second', text: 'Current reason' }
  assert.throws(() => run('edit', replace, token), /Stale/)
  assert.throws(() => run('edit', { ...add, operation: 'duplicate' }), /already used/)
  run('edit', replace)
  assert.deepEqual(run('edit', add, token), first)
  assert.throws(() => run('edit', { ...add, actor: 'someone' }, token), /operation ID/)
  assert.equal(snapshot().sections[1].text, replace.text)
  assert.throws(() => run('history', undefined, token), /Stale/)
  assert.throws(() => run('history', undefined, snapshot().token, 'parent/memory/why'), /key/)
  const events = run('history', undefined, snapshot().token, 'child/memory/why').history
  assert.ok(Array.isArray(events))
  assert.equal(events.length, 2)
  assert.match(events[0].entry.text, /First reason/)
  assert.equal(events[0].actor, 'planner')
  assert.ok(Number.isFinite(Date.parse(events[0].time)))
  assert.equal(events[1].entry.text, replace.text)
})

test('preview is read only and approval binds the exact retirements and parent snapshot', t => {
  const { context, run, snapshot, db } = fixture(t)
  const empty = readMemory(db, ['child']).revision
  run('edit', add)
  run('edit', { ...add, id: 'older', operation: 'other' })
  const before = snapshot()
  const retire = ['why', 'older']
  const { confirm, entries } = run('preview', { retire })
  assert.deepEqual(snapshot(), before)
  assert.deepEqual(entries, [before.sections[2], before.sections[1]])
  const compact = { actor: 'reviewer', operation: 'retire', retire, confirm }
  assert.throws(() => run('compact', { ...compact, retire: ['why'] }), /confirmation/)
  context.parent = 'Policy B'
  assert.throws(() => run('compact', compact, before.token), /Stale/)
  assert.throws(() => run('compact', compact), /confirmation/)
  assert.equal(snapshot().sections.length, 3)
  const approved = { ...compact, confirm: run('preview', { retire }).confirm }
  const { token } = snapshot()
  const receipt = run('compact', approved)
  assert.deepEqual(run('compact', approved, token), receipt)
  assert.equal(snapshot().sections.length, 1)
  assert.notEqual(readMemory(db, ['child']).revision, empty)
  assert.throws(() => run('edit', { ...add, operation: 'reuse' }), /already used/)
  const events = run('history').history
  assert.ok(Array.isArray(events))
  assert.deepEqual(events.map(e => e.entry?.text ?? null), ['First reason 🗒\nSecond line', 'First reason 🗒\nSecond line', null, null])
})

test('overflow rolls back the operation and versions, reducing an over-budget record is allowed', t => {
  const { snapshot, run, context } = fixture(t)
  const before = snapshot()
  assert.throws(() => run('edit', { ...add, text: 'x'.repeat(16_000) }), /overflow.*child\/memory\/why/)
  assert.deepEqual(snapshot(), before)
  assert.deepEqual(run('history').history, [])
  run('edit', add)
  context.parent = 'x'.repeat(16_000)
  const replace = { ...add, operation: 'reduce', mode: 'replace' }
  assert.throws(() => run('edit', replace), /overflow/)
  const receipt = run('edit', { ...replace, text: 'Shorter' })
  assert.equal(receipt.overflow, true)
  assert.equal(receipt.used, snapshot().used)
  assert.equal(receipt.revision, 2)
})

test('pinned file references remain structured data and count toward the active budget', t => {
  const { run, snapshot } = fixture(t)
  const ref = { path: 'llp/0009.md', revision: 'a'.repeat(40), section: 'Guidance' }
  for (const path of ['/tmp/file', '../file', 'dir/../file', 'C:\\file', 'https://example.org'])
    assert.throws(() => run('edit', { ...add, refs: [{ ...ref, path }] }), /repository-relative/)
  assert.throws(() => run('edit', { ...add, refs: [{ ...ref, revision: 'main' }] }), /revision/)
  assert.throws(() => run('edit', { ...add, provenance: 'unknown' }), /Invalid/)
  const label = `Reference: ${ref.path} @ ${ref.revision} — Guidance`
  const overhead = snapshot().used + Array.from(`## rationale (inference)\n\n${label}\n`).length
  const text = '🧭'.repeat(16_000 - overhead)
  const pinned = { ...add, refs: [ref], text }
  assert.throws(() => run('edit', { ...pinned, text: text + 'x' }), /16001\/16000/)
  assert.equal(run('edit', pinned).used, 16_000)
  assert.equal(snapshot().sections[1].text, `${text}\n${label}`)
  const events = run('history').history
  assert.ok(Array.isArray(events))
  assert.deepEqual(events[0].entry.refs, [ref])
})

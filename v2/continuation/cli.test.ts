import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runCli } from './cli.js'
import type { Request, Response } from './types.js'

const db = '/tmp/e6-fixture.sqlite'
const base = ['--db', db, '--task', 'trial']
const tok = 'abc123def456'

function stub(stdinText = '', response: Response = { ok: true }) {
  const calls: { file: string; request: Request }[] = []
  let stdinCalls = 0
  let openCalls = 0
  const stdin = () => {
    stdinCalls++
    return stdinText
  }
  const open = (file: string) => {
    openCalls++
    return (request: Request) => {
      calls.push({ file, request })
      return response
    }
  }
  return { calls, stdin, open, get stdinCalls() { return stdinCalls }, get openCalls() { return openCalls } }
}

test('dispatches index without reading stdin or requiring token', () => {
  const s = stub('', { token: tok, sections: [] })
  const out = runCli([...base, 'index'], s.stdin, s.open)
  assert.deepEqual(out, { token: tok, sections: [] })
  assert.equal(s.stdinCalls, 0)
  assert.equal(s.openCalls, 1)
  assert.deepEqual(s.calls, [{ file: db, request: { action: 'index', task: 'trial' } }])
})

test('dispatches adaptive without reading stdin or requiring token', () => {
  const response = { token: tok, text: 'context', mode: 'selective', remaining: ['trial/memory/store'], complete: false }
  const s = stub('', response)
  assert.deepEqual(runCli([...base, 'adaptive'], s.stdin, s.open), response)
  assert.equal(s.stdinCalls, 0)
  assert.equal(s.openCalls, 1)
  assert.deepEqual(s.calls, [{ file: db, request: { action: 'adaptive', task: 'trial' } }])
})

test('dispatches section, full and history with token and without reading stdin', () => {
  const s1 = stub()
  runCli([...base, 'section', 'trial/memory/store', '--token', tok], s1.stdin, s1.open)
  assert.equal(s1.stdinCalls, 0)
  assert.deepEqual(s1.calls, [{
    file: db,
    request: { action: 'section', task: 'trial', key: 'trial/memory/store', token: tok },
  }])

  for (const action of ['full', 'history'] as const) {
    const s = stub()
    runCli([...base, action, '--token', tok], s.stdin, s.open)
    assert.equal(s.stdinCalls, 0)
    assert.deepEqual(s.calls, [{ file: db, request: { action, task: 'trial', token: tok } }])
  }
})

test('dispatches edit, preview and compact with parsed JSON object from stdin', () => {
  const payloads: Record<'edit' | 'preview' | 'compact', Record<string, unknown>> = {
    edit: { operation: 'op-1', actor: 'planner', mode: 'add', id: 'store', kind: 'rationale', provenance: 'observation', text: 'note' },
    preview: { retire: ['store'] },
    compact: { operation: 'op-2', actor: 'operator', retire: ['store'], confirm: 'digest' },
  }
  for (const action of ['edit', 'preview', 'compact'] as const) {
    const s = stub(JSON.stringify(payloads[action]), { ok: action })
    const out = runCli([...base, action, '--token', tok], s.stdin, s.open)
    assert.deepEqual(out, { ok: action })
    assert.equal(s.stdinCalls, 1)
    assert.equal(s.openCalls, 1)
    assert.deepEqual(s.calls, [{
      file: db,
      request: { action, task: 'trial', token: tok, input: payloads[action] },
    }])
  }
})

test('rejects missing store, missing required args, duplicates and unexpected args before calling open or stdin', () => {
  const cases: [string[], RegExp][] = [
    [[], /Usage:/],
    [['--task', 'trial', 'index'], /--db/],
    [['--db', db, 'index'], /--task/],
    [['--db', '   ', '--task', 'trial', 'index'], /--db/],
    [['--db', db, '--task', '', 'index'], /--task/],
    [[...base], /Usage:/],
    [[...base, 'spaces'], /Usage:/],
    [[...base, '--help'], /Unknown option/],
    [[...base, '--space', 'ledger-v2', 'index'], /Unknown option/],
    [[...base, '-d', 'index'], /Unknown option/],
    [[...base, '--db', '/tmp/other.sqlite', 'index'], /Duplicate --db/],
    [[...base, '--task', 'other', 'index'], /Duplicate --task/],
    [[...base, 'full', '--token', tok, '--token', tok], /Duplicate --token/],
    [[...base, 'index', '--token', tok], /Unexpected --token/],
    [[...base, 'index', 'extra'], /Usage:/],
    [['--task', 'trial', 'adaptive'], /--db/],
    [['--db', db, 'adaptive'], /--task/],
    [[...base, 'adaptive', '--token', tok], /Unexpected --token for adaptive/],
    [[...base, 'adaptive', 'extra'], /Usage:/],
    [[...base, 'section', '--token', tok], /Usage:/],
    [[...base, 'section', '   ', '--token', tok], /KEY/],
    [[...base, 'section', 'k', 'extra', '--token', tok], /Usage:/],
    [[...base, 'section', 'k'], /Missing required --token/],
    [[...base, 'full'], /Missing required --token/],
    [[...base, 'full', 'extra', '--token', tok], /Usage:/],
    [[...base, 'history'], /Missing required --token/],
    [[...base, 'history', 'trial/memory/store', '--token', tok], /Usage:/],
    [[...base, 'edit'], /Missing required --token/],
    [[...base, 'edit', '--token', ''], /--token/],
    [[...base, 'edit', 'extra', '--token', tok], /Usage:/],
    [[...base, 'preview', '--token', tok, 'extra'], /Usage:/],
    [[...base, 'compact', '--token', tok, 'extra'], /Usage:/],
  ]

  for (const [args, pattern] of cases) {
    const s = stub('{}')
    assert.throws(() => runCli(args, s.stdin, s.open), pattern, `args: ${args.join(' ')}`)
    assert.equal(s.stdinCalls, 0, `stdin called for invalid args: ${args.join(' ')}`)
    assert.equal(s.openCalls, 0, `open called for invalid args: ${args.join(' ')}`)
  }
})

test('rejects invalid or non-object stdin JSON before opening store', () => {
  for (const action of ['edit', 'preview', 'compact'] as const) {
    for (const raw of ['', '   ', '{bad', 'null', '[]', '"text"', '42', 'true']) {
      const s = stub(raw)
      assert.throws(() => runCli([...base, action, '--token', tok], s.stdin, s.open), /JSON/, `${action}: ${raw}`)
      assert.equal(s.stdinCalls, 1)
      assert.equal(s.openCalls, 0)
    }
  }
})

test('propagates errors from open and invoke without swallowing', () => {
  assert.throws(
    () => runCli([...base, 'index'], () => '', () => { throw new Error('open boom') }),
    /open boom/,
  )
  assert.throws(
    () => runCli([...base, 'full', '--token', tok], () => '', () => () => { throw new Error('invoke boom') }),
    /invoke boom/,
  )
})

import { expect, test } from 'claude-code/testing'

import { world, worktreeOf } from './fake-ledger.test-helper'
import { QUICK_FROM_SUBAGENT, QUICK_USAGE } from './ledger'

const CWD = worktreeOf('epic')
const REQUEST = 'fix the typo in the README'
const HANDED = { sessionId: 'session-1', request: REQUEST, cwd: CWD }

/** Records each write of ledger.quickStart. */
function quickStarts(on: Parameters<typeof world>[0]) {
  const written: unknown[] = []
  on('state.set', { plugin: 'ledger', key: 'quickStart' }, async (_, e, next) => {
    written.push(e.value)
    return next(e)
  })
  return written
}

/** Stands for a mod such as one that starts the work in a new session, and says where. */
const stopsQuick = (on: Parameters<typeof world>[0], text: string) =>
  on('state.set', { plugin: 'ledger', key: 'quickStart' }, async (_, e, next) => next(e.value ? { ...e, value: { ...e.value, stop: { text } } } : e))

test('a typed /ledger:quick hands ledger.quickStart the request, and with no mod on it quick.md does the work here', async ($, on) => {
  const w = world(on, {}, { cwd: CWD })
  const written = quickStarts(on)

  await $.command.run({ command: 'ledger:quick', args: ` ${REQUEST} ` })

  expect(written).toEqual([HANDED])
  expect(w.markdown()).toEqual({ command: 'ledger:quick', args: ` ${REQUEST} ` })
  expect(w.calls).toEqual([])
  expect(w.armed).toEqual([])
})

test('a /ledger:quick through the Skill tool hands ledger.quickStart the request, and with no mod on it quick.md does the work here', async ($, on) => {
  const w = world(on, {}, { cwd: CWD })
  const written = quickStarts(on)

  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:quick', args: REQUEST })

  expect(answer.deny).toBeUndefined()
  expect(written).toEqual([HANDED])
  expect(w.skills).toEqual([{ skill: 'ledger:quick', args: REQUEST }])
})

test("a mod's stop on ledger.quickStart ends a typed /ledger:quick with its text, and the work is not done here", async ($, on) => {
  const w = world(on, {}, { cwd: CWD })
  stopsQuick(on, 'Started in a new session: https://example.test/thread/1')

  const { text } = await $.command.run({ command: 'ledger:quick', args: REQUEST })

  expect(text).toBe('Started in a new session: https://example.test/thread/1')
  expect(w.markdown()).toBeUndefined()
})

test("a mod's stop on ledger.quickStart ends a /ledger:quick through the Skill tool with its text as context, and quick.md does not run", async ($, on) => {
  const w = world(on, {}, { cwd: CWD })
  stopsQuick(on, 'Started in a new session: https://example.test/thread/1')

  const answer = await $.tool.call({ tool: 'Skill', skill: '/ledger:quick', args: REQUEST })

  expect(answer.deny).toBeUndefined()
  expect(answer.result).toEqual({ success: true, commandName: 'ledger:quick', status: 'inline' })
  expect(answer.context).toEqual(['Started in a new session: https://example.test/thread/1'])
  expect(w.skills).toEqual([])
})

/** Stands for a mod that needs the model before it can start the work elsewhere, as when it must ask the operator where. */
const linesQuick = (on: Parameters<typeof world>[0], lines: string[]) =>
  on('state.set', { plugin: 'ledger', key: 'quickStart' }, async (_, e, next) => next(e.value ? { ...e, value: { ...e.value, stop: { lines } } } : e))

const MOD_LINES = ['machine: mini', 'reason: this machine is away']
const LINES_ARGS = [`request: ${REQUEST}`, ...MOD_LINES].join('\n')

test("a mod's lines on ledger.quickStart reach quick.md of a typed /ledger:quick after the request, so the model acts on them", async ($, on) => {
  const w = world(on, {}, { cwd: CWD })
  linesQuick(on, MOD_LINES)

  await $.command.run({ command: 'ledger:quick', args: REQUEST })

  expect(w.markdown()).toEqual({ command: 'ledger:quick', args: LINES_ARGS })
})

test("a mod's lines on ledger.quickStart reach quick.md of a /ledger:quick through the Skill tool after the request", async ($, on) => {
  const w = world(on, {}, { cwd: CWD })
  linesQuick(on, MOD_LINES)

  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:quick', args: REQUEST })

  expect(answer.deny).toBeUndefined()
  expect(w.skills).toEqual([{ skill: 'ledger:quick', args: LINES_ARGS }])
})

test("a subagent's /ledger:quick through the Skill tool is refused, and hands nothing on", async ($, on) => {
  const w = world(on, {}, { cwd: CWD })
  const written = quickStarts(on)

  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:quick', args: REQUEST, agentId: 'a1' })

  expect(answer.deny).toBe(QUICK_FROM_SUBAGENT)
  expect(written).toEqual([])
  expect(w.skills).toEqual([])
})

test('a /ledger:quick with no request answers with its usage and hands nothing on', async ($, on) => {
  const w = world(on, {}, { cwd: CWD })
  const written = quickStarts(on)

  const typed = await $.command.run({ command: 'ledger:quick', args: '  ' })
  const skill = await $.tool.call({ tool: 'Skill', skill: 'ledger:quick', args: '' })

  expect(typed.text).toBe(QUICK_USAGE)
  expect(skill.deny).toBe(QUICK_USAGE)
  expect(written).toEqual([])
  expect(w.markdown()).toBeUndefined()
  expect(w.skills).toEqual([])
})

test('a /ledger:quick whose ledger.quickStart write fails does the work here, as no mod got it', async ($, on) => {
  const w = world(on, {}, { cwd: CWD })
  on('state.set', { plugin: 'ledger', key: 'quickStart' }, async () => ({ deny: 'quickStart broke' }))

  await $.command.run({ command: 'ledger:quick', args: REQUEST })

  expect(w.markdown()).toEqual({ command: 'ledger:quick', args: REQUEST })
})

test('a /ledger:quick whose ledger.quickStart was written but cannot be read back does nothing here, as a mod may have started it elsewhere', async ($, on) => {
  const w = world(on, {}, { cwd: CWD })
  on('state.get', { plugin: 'ledger', key: 'quickStart' }, async () => ({ deny: 'state store unreadable' }))

  const typed = await $.command.run({ command: 'ledger:quick', args: REQUEST })
  const skill = await $.tool.call({ tool: 'Skill', skill: 'ledger:quick', args: REQUEST })

  expect(typed.text).toMatch(/may already have started it elsewhere.*not done here/)
  expect(typed.text).toContain('state store unreadable')
  expect(skill.deny).toBe(typed.text)
  expect(w.markdown()).toBeUndefined()
  expect(w.skills).toEqual([])
})

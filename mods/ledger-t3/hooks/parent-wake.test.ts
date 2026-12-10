import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { type FakeMachines, LEDGER, MAIN, done, sessionAt, task, world, worktreeOf } from './fake-ledger.test-helper'
import { childQuestionMessage } from './instructions'

const CWD = worktreeOf('part')
const plugins = { plugins: [LEDGER] }
const MACHINES: FakeMachines = { here: 'env-desk', links: [{ environmentId: 'env-mini', label: 'mini', status: 'reachable' }], busy: {}, projects: {} }
const QUESTION = 'Which storage should the cache use?'
const ASK = {
  tool: 'AskUserQuestion',
  questions: [
    {
      question: QUESTION,
      header: 'Storage',
      options: [
        { label: 'SQLite (Recommended)', description: 'Keeps the cache in one file.' },
        { label: 'Files', description: 'One file per entry.' },
      ],
      multiSelect: false,
    },
  ],
} as const

type Thread = { thread: string; environment?: string }

/** The ledger of `part`, a child of `epic` that the parent's thread `startedBy` started, whose parent runs in `parentThread`. */
const child = ({ startedBy, parentThread }: { startedBy?: Thread; parentThread?: Thread } = {}) => ({
  ...task('part'),
  parent: { slug: 'epic', main: MAIN, ...(parentThread === undefined ? {} : { thread: parentThread }) },
  ...(startedBy === undefined ? {} : { startedBy }),
})

const HOME = '/home/operator'
const LOG_FILE = `${HOME}/.claude/ledger-t3.log`
const NOW = '2026-12-10T10:00:00.000Z'
const LIMIT_MS = 15_000
const FALLBACK = "log: A question went to the operator, not the parent's thread:"

/**
 * A session in the worktree of `part`, whose own ledger is `ledger`, running in the T3 thread `thread`; null leaves
 * T3CODE_THREAD_ID unset. T3 queues each send unless `send` says it errors. With `held`, the lookup waits for `until`:
 * at the first read of T3CODE_THREAD_ID for step 'thread', or at the session folder, where the lookup of the task starts,
 * for step 'task'. The `slow` T3 tool answers only after `ms` on `clock`, which stands still until advanced. With
 * `logRefused`, every write of ~/.claude/ledger-t3.log is refused.
 */
function childWorld(
  on: On,
  ledger: object,
  {
    thread = 'T-part',
    own = true,
    send = 'queues',
    held,
    slow,
    logRefused = false,
  }: {
    thread?: string | null
    own?: boolean
    send?: 'queues' | 'errors'
    held?: { step: 'thread' | 'task'; until: Promise<void> }
    slow?: { tool: 't3_environment_links' | 't3_thread_send'; ms: number }
    logRefused?: boolean
  } = {},
) {
  const clock = mock.clock(on, { now: Date.parse(NOW) })
  let hold = held?.step === 'thread' ? held.until : undefined
  on('env.get', async (_, e) => {
    if (e.name === 'HOME') return { value: HOME }
    if (e.name !== 'T3CODE_THREAD_ID') return { value: undefined }
    const wait = hold
    hold = undefined
    await wait
    return { value: thread ?? undefined }
  })
  // Registered before the world, whose own handlers answer every call they are given.
  if (held?.step === 'task') {
    on('fs.stat', { path: CWD }, async (_, e, next) => {
      await held.until
      return next(e)
    })
  }
  if (logRefused) on('fs.write', { path: LOG_FILE }, async () => ({ deny: 'EACCES: permission denied' }))
  if (slow !== undefined) {
    on('mcp.call', { tool: slow.tool }, async (_, e, next) => {
      await clock.sleep(slow.ms)
      return next(e)
    })
  }
  const session = done({ folder: CWD, removed: false, main: MAIN, repo: 'repo', own, ...(own ? { title: 'part' } : {}), ledgers: [ledger] })
  const files: Record<string, string> = {}
  return Object.assign(world(on, { [sessionAt(CWD)]: session }, { cwd: CWD, machines: MACHINES, send, files }), { clock, files })
}

const logs = (w: { events: string[] }): string[] => w.events.filter(event => event.startsWith('log: '))

const messageOf = (send: Record<string, unknown> | undefined): string => String(send?.message ?? '')

// A child the parent's thread started asks that thread, not the operator.

test('a question in a child that a parent thread on another machine started goes to that thread, with the child, its thread, the question and every option', plugins, async ($, on) => {
  const w = childWorld(on, child({ startedBy: { thread: 'T-epic', environment: 'env-mini' } }))

  await $.tool.call(ASK)

  expect(w.sends).toHaveLength(1)
  expect(w.sends[0]).toMatchObject({ threadId: 'T-epic', environmentId: 'env-mini' })
  const message = messageOf(w.sends[0])
  for (const part of ['part', 'T-part', QUESTION, 'SQLite (Recommended)', 'Files']) expect(message).toContain(part)
})

test('a question in a child that a parent thread on this machine started goes to that thread with no environment', plugins, async ($, on) => {
  const w = childWorld(on, child({ startedBy: { thread: 'T-epic', environment: 'env-desk' } }))

  await $.tool.call(ASK)

  expect(w.sends).toHaveLength(1)
  expect(w.sends[0]?.threadId).toBe('T-epic')
  expect(w.sends[0]).not.toHaveProperty('environmentId')
})

test('a question that goes to the parent thread is not shown here: the agent is told to end its turn and wait for the reply', plugins, async ($, on) => {
  childWorld(on, child({ startedBy: { thread: 'T-epic', environment: 'env-mini' } }))

  const asked = await $.tool.call(ASK)

  expect(asked.deny).toBeDefined()
  expect(asked.deny).toMatch(/end (your|this|the) turn/i)
  expect(asked.deny).toMatch(/wait/i)
  expect(asked.deny).toMatch(/parent/i)
})

test('a question whose send to the parent thread fails is asked of the operator', plugins, async ($, on) => {
  const w = childWorld(on, child({ startedBy: { thread: 'T-epic', environment: 'env-mini' } }), { send: 'errors' })

  const asked = await $.tool.call(ASK)

  expect(w.sends).toHaveLength(1)
  expect(asked.deny).toBeUndefined()
  expect(asked.result?.questions).toEqual(ASK.questions)
})

test('a question that comes with its answers in a child a parent thread started is not sent to the parent', plugins, async ($, on) => {
  const w = childWorld(on, child({ startedBy: { thread: 'T-epic', environment: 'env-mini' } }))

  const asked = await $.tool.call({ ...ASK, answers: { [QUESTION]: 'Files' } })

  expect(w.sends).toEqual([])
  expect(asked.deny).toBeUndefined()
})

test('a question whose lookup of its task takes over 15 seconds is asked of the operator, logs that the limit hit while finding the task, and is not sent once the box shows', plugins, async ($, on) => {
  let release = () => {}
  const until = new Promise<void>(resolve => (release = resolve))
  const w = childWorld(on, child({ startedBy: { thread: 'T-epic', environment: 'env-mini' } }), { held: { step: 'task', until } })

  const asking = $.tool.call(ASK)
  await w.clock.advance(LIMIT_MS)
  const asked = await asking
  release()
  await new Promise(resolve => setTimeout(resolve, 50))

  expect(asked.deny).toBeUndefined()
  expect(asked.result?.questions).toEqual(ASK.questions)
  expect(w.sends).toEqual([])
  expect(logs(w)).toEqual([`${FALLBACK} time limit of 15000 ms while finding the task (after 15000 ms).`])
})

test('a question whose read of its T3 thread takes over 15 seconds is asked of the operator, and logs nothing, as it may run outside T3', plugins, async ($, on) => {
  let release = () => {}
  const until = new Promise<void>(resolve => (release = resolve))
  const w = childWorld(on, child({ startedBy: { thread: 'T-epic', environment: 'env-mini' } }), { held: { step: 'thread', until } })

  const asking = $.tool.call(ASK)
  await w.clock.advance(LIMIT_MS)
  const asked = await asking
  release()
  await new Promise(resolve => setTimeout(resolve, 50))

  expect(asked.deny).toBeUndefined()
  expect(w.sends).toEqual([])
  expect(logs(w)).toEqual([])
})

// Any other question is the operator's, as before.

const quiet: Record<string, { ledger: object; thread?: string | null; own?: boolean; agentId?: string }> = {
  'a question in a child the operator started, whose parent records a thread': { ledger: child({ parentThread: { thread: 'T-epic', environment: 'env-mini' } }) },
  "a subagent's question in a child a parent thread started": { ledger: child({ startedBy: { thread: 'T-epic' } }), agentId: 'a1' },
  'a question in a task with no parent': { ledger: task('part') },
  'a question in the main checkout, which has no task of its own': { ledger: child({ startedBy: { thread: 'T-epic' } }), own: false },
  'a question outside a T3 thread': { ledger: child({ startedBy: { thread: 'T-epic' } }), thread: null },
  'a question in a child that this thread started': { ledger: child({ startedBy: { thread: 'T-part' } }) },
}

for (const [name, { ledger, thread, own, agentId }] of Object.entries(quiet)) {
  test(`${name} is asked of the operator, sends nothing and logs nothing`, plugins, async ($, on) => {
    const w = childWorld(on, ledger, { thread, own })

    const asked = await $.tool.call({ ...ASK, ...(agentId === undefined ? {} : { agentId }) })

    expect(w.sends).toEqual([])
    expect(asked.deny).toBeUndefined()
    expect(asked.result?.questions).toEqual(ASK.questions)
    expect(logs(w)).toEqual([])
  })
}

// Each question that tries the parent's thread logs one line, which says where it went, why and how long that took.

const startedChild = child({ startedBy: { thread: 'T-epic', environment: 'env-mini' } })

test("a question relayed to the parent's thread logs the child, the thread and the time it took", plugins, async ($, on) => {
  const w = childWorld(on, startedChild)

  await $.tool.call(ASK)

  expect(logs(w)).toEqual(["log: Relayed a question of part to the parent's thread T-epic in 0 ms."])
})

test("a relayed question's line is also appended to ~/.claude/ledger-t3.log", plugins, async ($, on) => {
  const w = childWorld(on, startedChild)

  await $.tool.call(ASK)

  expect(w.files[LOG_FILE]).toBe(`${NOW}\tRelayed a question of part to the parent's thread T-epic in 0 ms.\n`)
})

test('a question whose send to the parent thread fails logs that the send failed', plugins, async ($, on) => {
  const w = childWorld(on, startedChild, { send: 'errors' })

  await $.tool.call(ASK)

  expect(logs(w)).toEqual([`${FALLBACK} the send to T-epic failed (after 0 ms).`])
})

// After the task is found, the lookup of this machine and the send catch their own errors; only the message to the parent
// can throw, on questions it cannot read. Its error text is the runtime's, so the test takes it from the same function.
test('a question that cannot be put to the parent thread logs the error', plugins, async ($, on) => {
  const w = childWorld(on, startedChild)
  const questions = [{ ...ASK.questions[0], options: null }] as unknown as Parameters<typeof childQuestionMessage>[3]
  let error = ''
  try {
    childQuestionMessage('part', 'T-part', 'env-desk', questions)
  } catch (thrown) {
    error = thrown instanceof Error ? thrown.message : String(thrown)
  }

  const asked = await $.tool.call({ ...ASK, questions } as unknown as typeof ASK)

  expect(error).not.toBe('')
  expect(asked.deny).toBeUndefined()
  expect(w.sends).toEqual([])
  expect(logs(w)).toEqual([`${FALLBACK} error: ${error} (after 0 ms).`])
})

test("a question whose lookup of this machine outlasts the limit logs that the limit hit before the send, and is never sent", plugins, async ($, on) => {
  const w = childWorld(on, startedChild, { slow: { tool: 't3_environment_links', ms: LIMIT_MS + 5000 } })

  const asking = $.tool.call(ASK)
  await w.clock.advance(LIMIT_MS)
  const asked = await asking
  await w.clock.advance(5000)

  expect(asked.deny).toBeUndefined()
  expect(w.sends).toEqual([])
  expect(logs(w)).toEqual([`${FALLBACK} time limit of 15000 ms before the send (after 15000 ms).`])
})

test('a question whose send outlasts the limit logs that it may still reach the parent', plugins, async ($, on) => {
  const w = childWorld(on, startedChild, { slow: { tool: 't3_thread_send', ms: LIMIT_MS + 5000 } })

  const asking = $.tool.call(ASK)
  await w.clock.advance(LIMIT_MS)
  const asked = await asking
  await w.clock.advance(LIMIT_MS)

  expect(asked.deny).toBeUndefined()
  expect(asked.result?.questions).toEqual(ASK.questions)
  expect(w.sends).toHaveLength(1)
  expect(logs(w)).toEqual([`${FALLBACK} time limit of 15000 ms during the send; the question may still reach the parent (after 15000 ms).`])
})

test('a send to the parent thread that takes 14 seconds still relays the question', plugins, async ($, on) => {
  const w = childWorld(on, startedChild, { slow: { tool: 't3_thread_send', ms: 14_000 } })

  const asking = $.tool.call(ASK)
  await w.clock.advance(14_000)
  const asked = await asking

  expect(asked.deny).toMatch(/T-epic/)
  expect(logs(w)).toEqual(["log: Relayed a question of part to the parent's thread T-epic in 14000 ms."])
})

test('a question is asked of the operator when the session cannot be read, and logs nothing', plugins, async ($, on) => {
  mock.clock(on)
  on('env.get', async () => ({ value: 'T-part' }))
  const w = world(on, {}, { cwd: CWD, machines: MACHINES })

  const asked = await $.tool.call(ASK)

  expect(w.sends).toEqual([])
  expect(asked.deny).toBeUndefined()
  expect(asked.result?.questions).toEqual(ASK.questions)
  expect(logs(w)).toEqual([])
})

test('a question is asked of the operator when the session folder cannot be read, and sends and logs nothing', plugins, async ($, on) => {
  mock.clock(on)
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? 'T-part' : undefined }))
  const session = done({ folder: CWD, removed: false, main: MAIN, repo: 'repo', own: true, title: 'part', ledgers: [startedChild] })
  const w = world(on, { [sessionAt(CWD)]: session }, { cwd: CWD, machines: MACHINES, send: 'queues', cwdRefused: 'no session folder' })

  const asked = await $.tool.call(ASK)

  expect(w.calls).toEqual([])
  expect(w.sends).toEqual([])
  expect(asked.deny).toBeUndefined()
  expect(asked.result?.questions).toEqual(ASK.questions)
  expect(logs(w)).toEqual([])
})

test('a question in a child a parent thread started is asked of the operator when there is no clock to limit the relay, and sends and logs nothing', plugins, async ($, on) => {
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? 'T-part' : undefined }))
  const session = done({ folder: CWD, removed: false, main: MAIN, repo: 'repo', own: true, title: 'part', ledgers: [startedChild] })
  const w = world(on, { [sessionAt(CWD)]: session }, { cwd: CWD, machines: MACHINES, send: 'queues' })

  const asked = await $.tool.call(ASK)

  expect(w.sends).toEqual([])
  expect(asked.deny).toBeUndefined()
  expect(asked.result?.questions).toEqual(ASK.questions)
  expect(logs(w)).toEqual([])
})

// A log line that cannot be written changes nothing else.

for (const [name, send, outcome] of [
  ['a relayed question', 'queues', /T-epic/],
  ['a question whose send fails', 'errors', undefined],
] as const) {
  test(`${name} ends the same when ~/.claude/ledger-t3.log cannot be written, and still shows its line`, plugins, async ($, on) => {
    const w = childWorld(on, startedChild, { send, logRefused: true })

    const asked = await $.tool.call(ASK)

    if (outcome === undefined) expect(asked.deny).toBeUndefined()
    else expect(asked.deny).toMatch(outcome)
    expect(w.sends).toHaveLength(1)
    expect(logs(w)).toHaveLength(1)
    expect(w.files[LOG_FILE]).toBeUndefined()
  })
}

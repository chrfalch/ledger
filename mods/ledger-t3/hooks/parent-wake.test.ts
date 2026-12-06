import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { type FakeMachines, LEDGER, MAIN, done, sessionAt, task, world, worktreeOf } from './fake-ledger.test-helper'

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

/**
 * A session in the worktree of `part`, whose own ledger is `ledger`, running in the T3 thread `thread`; null leaves
 * T3CODE_THREAD_ID unset. T3 queues each send unless `send` says it errors. The first read of T3CODE_THREAD_ID waits
 * for `held`, when given.
 */
function childWorld(
  on: On,
  ledger: object,
  { thread = 'T-part', own = true, send = 'queues', held }: { thread?: string | null; own?: boolean; send?: 'queues' | 'errors'; held?: Promise<void> } = {},
) {
  let hold = held
  on('env.get', async (_, e) => {
    if (e.name !== 'T3CODE_THREAD_ID') return { value: undefined }
    const wait = hold
    hold = undefined
    await wait
    return { value: thread ?? undefined }
  })
  const session = done({ folder: CWD, removed: false, main: MAIN, repo: 'repo', own, ...(own ? { title: 'part' } : {}), ledgers: [ledger] })
  return world(on, { [sessionAt(CWD)]: session }, { cwd: CWD, machines: MACHINES, send })
}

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

test('a question whose send to the parent thread takes over 3 seconds is asked of the operator, and is not sent once the box shows', plugins, async ($, on) => {
  let release = () => {}
  const held = new Promise<void>(resolve => (release = resolve))
  const w = childWorld(on, child({ startedBy: { thread: 'T-epic', environment: 'env-mini' } }), { held })

  const asked = await $.tool.call(ASK)
  release()
  await new Promise(resolve => setTimeout(resolve, 50))

  expect(asked.deny).toBeUndefined()
  expect(asked.result?.questions).toEqual(ASK.questions)
  expect(w.sends).toEqual([])
})

// Any other question is the operator's, as before.

const quiet: Record<string, { ledger: object; thread?: string | null; own?: boolean; agentId?: string }> = {
  'a question in a child the operator started, whose parent records a thread': { ledger: child({ parentThread: { thread: 'T-epic', environment: 'env-mini' } }) },
  "a subagent's question in a child a parent thread started": { ledger: child({ startedBy: { thread: 'T-epic' } }), agentId: 'a1' },
  'a question in a task with no parent': { ledger: task('part') },
  'a question in the main checkout, which has no task of its own': { ledger: child({ startedBy: { thread: 'T-epic' } }), own: false },
  'a question outside a T3 thread': { ledger: child({ startedBy: { thread: 'T-epic' } }), thread: null },
}

for (const [name, { ledger, thread, own, agentId }] of Object.entries(quiet)) {
  test(`${name} is asked of the operator, and sends nothing`, plugins, async ($, on) => {
    const w = childWorld(on, ledger, { thread, own })

    const asked = await $.tool.call({ ...ASK, ...(agentId === undefined ? {} : { agentId }) })

    expect(w.sends).toEqual([])
    expect(asked.deny).toBeUndefined()
    expect(asked.result?.questions).toEqual(ASK.questions)
  })
}

test('a question is asked of the operator when the session cannot be read', plugins, async ($, on) => {
  on('env.get', async () => ({ value: 'T-part' }))
  const w = world(on, {}, { cwd: CWD, machines: MACHINES })

  const asked = await $.tool.call(ASK)

  expect(w.sends).toEqual([])
  expect(asked.deny).toBeUndefined()
  expect(asked.result?.questions).toEqual(ASK.questions)
})

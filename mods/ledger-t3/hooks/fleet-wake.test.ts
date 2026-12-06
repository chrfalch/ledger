import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { type FakeMachines, LEDGER, MAIN, done, sessionAt, task, world, worktreeOf } from './fake-ledger.test-helper'

const CWD = worktreeOf('part')
const plugins = { plugins: [LEDGER] }
const MACHINES: FakeMachines = { here: 'env-desk', links: [{ environmentId: 'env-mini', label: 'mini', status: 'reachable' }], busy: {}, projects: {} }
const ASK = {
  tool: 'AskUserQuestion',
  questions: [{ question: 'Proceed?', header: 'Go', options: [{ label: 'Yes', description: 'Goes on.' }, { label: 'No', description: 'Stops.' }], multiSelect: false }],
} as const
const WAKE = { threadId: 'T-fleet', mode: 'queue', message: 'Child part of epic asks a question. Run /ledger-t3:fleet epic.' }

type Fleet = { thread: string; environment?: string }

const child = (fleet?: Fleet) => ({ ...task('part'), parent: { slug: 'epic', main: MAIN, ...(fleet === undefined ? {} : { fleet }) } })

/** A session in the worktree of `part`, whose own ledger is `ledger`, running in the T3 thread `thread`; null leaves T3CODE_THREAD_ID unset. */
function childWorld(
  on: On,
  ledger: object,
  { thread = 'T-part', t3, machines = MACHINES, own = true, sendHangs }: { thread?: string | null; t3?: 'fails'; machines?: FakeMachines; own?: boolean; sendHangs?: boolean } = {},
) {
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? (thread ?? undefined) : undefined }))
  const session = done({ folder: CWD, removed: false, main: MAIN, repo: 'repo', own, ...(own ? { title: 'part' } : {}), ledgers: [ledger] })
  return world(on, { [sessionAt(CWD)]: session }, { cwd: CWD, t3, machines, sendHangs, send: t3 === 'fails' ? 'errors' : 'queues' })
}

test('a question in a child session wakes the fleet thread its parent records, and is asked as before', plugins, async ($, on) => {
  const w = childWorld(on, child({ thread: 'T-fleet' }))

  const asked = await $.tool.call(ASK)

  expect(w.sends).toEqual([WAKE])
  expect(asked.result?.questions).toEqual(ASK.questions)
})

test('a fleet thread on this machine is woken with no environment', plugins, async ($, on) => {
  const w = childWorld(on, child({ thread: 'T-fleet', environment: 'env-desk' }))

  await $.tool.call(ASK)

  expect(w.sends).toEqual([WAKE])
})

test('a fleet thread on another machine is woken in its environment', plugins, async ($, on) => {
  const w = childWorld(on, child({ thread: 'T-fleet', environment: 'env-mini' }))

  await $.tool.call(ASK)

  expect(w.sends).toEqual([{ ...WAKE, environmentId: 'env-mini' }])
})

test('a fleet thread in an environment is woken there when T3 cannot say which machine this is', plugins, async ($, on) => {
  const w = childWorld(on, child({ thread: 'T-fleet', environment: 'env-desk' }), { machines: { ...MACHINES, linksError: 'links are off' } })

  await $.tool.call(ASK)

  expect(w.sends).toEqual([{ ...WAKE, environmentId: 'env-desk' }])
})

const quiet: Record<string, { ledger: object; thread?: string; own?: boolean; agentId?: string }> = {
  "a subagent's question": { ledger: child({ thread: 'T-fleet' }), agentId: 'a1' },
  'a question in a task with no parent': { ledger: task('part') },
  'a question in a child whose parent records no fleet thread': { ledger: child() },
  'a question in the fleet thread itself': { ledger: child({ thread: 'T-fleet' }), thread: 'T-fleet' },
  'a question in the main checkout, which has no task of its own': { ledger: child({ thread: 'T-fleet' }), own: false },
}

for (const [name, { ledger, thread, own, agentId }] of Object.entries(quiet)) {
  test(`${name} wakes no fleet thread`, plugins, async ($, on) => {
    const w = childWorld(on, ledger, { thread, own })

    const asked = await $.tool.call({ ...ASK, ...(agentId === undefined ? {} : { agentId }) })

    expect(w.sends).toEqual([])
    expect(asked.result?.questions).toEqual(ASK.questions)
  })
}

test('a question is asked as before when T3 refuses the wake', plugins, async ($, on) => {
  const w = childWorld(on, child({ thread: 'T-fleet' }), { t3: 'fails' })

  const asked = await $.tool.call(ASK)

  expect(w.sends).toEqual([WAKE])
  expect(asked.deny).toBeUndefined()
  expect(asked.result?.questions).toEqual(ASK.questions)
})

test('a question outside a T3 thread wakes nothing and does not read the session', plugins, async ($, on) => {
  const w = childWorld(on, child({ thread: 'T-fleet' }), { thread: null })

  const asked = await $.tool.call(ASK)

  expect(w.calls).toEqual([])
  expect(w.sends).toEqual([])
  expect(asked.result?.questions).toEqual(ASK.questions)
})

test('a question is asked within the wake time limit when T3 never answers the wake', plugins, async ($, on) => {
  const w = childWorld(on, child({ thread: 'T-fleet' }), { sendHangs: true })

  const asked = await $.tool.call(ASK)

  expect(w.sends).toEqual([WAKE])
  expect(asked.result?.questions).toEqual(ASK.questions)
})

test('a question is asked as before when the session cannot be read', plugins, async ($, on) => {
  on('env.get', async () => ({ value: 'T-part' }))
  const w = world(on, {}, { cwd: CWD, machines: MACHINES })

  const asked = await $.tool.call(ASK)

  expect(w.sends).toEqual([])
  expect(asked.deny).toBeUndefined()
  expect(asked.result?.questions).toEqual(ASK.questions)
})

import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { CLEAR_POINT_TIMEOUT_MS } from './cli'
import { done, ledgerOf, MAIN, type Reply, session, task, turnEnd, world, worktreeOf } from './fake-ledger.test-helper'
import { carriedOnMessage, clearPointReminder, midTurnClearPointReminder, typedOnlyMessage } from './ledger'

const CWD = worktreeOf('epic')
const EPIC = ledgerOf('epic')
const OWN_EPIC = {
  [`session ${CWD} --json`]: session(CWD, task('epic')),
  [`worktrees auto-prune ${CWD} --json`]: done({ ledger: EPIC, worktree: CWD, marker: '', finished: false, outcome: 'unchanged' }),
}
const EVERY_100 = { options: { clearPointTokens: 100 } }

test('the reminder advises one closing line that offers /ledger:next, and asks no question', () => {
  const reminder = clearPointReminder(300_000)

  expect(reminder).toContain('300,000 tokens')
  expect(reminder).toContain('`/ledger:next`')
  expect(reminder).not.toContain('AskUserQuestion')
  expect(reminder).not.toContain('clear-point question')
})

test('a refused /ledger:next first asks the operator to type it, and does not steer the agent to the clear-point question', () => {
  const refused = typedOnlyMessage('ledger:next', '')

  expect(refused.startsWith('Ask the operator to type `/ledger:next`.')).toBe(true)
  expect(refused).not.toContain('Ask the clear-point question')
})

test('by default, the next prompt after a turn that reaches 300,000 tokens carries the reminder once', async ($, on) => {
  const w = world(on, OWN_EPIC, { cwd: CWD })

  w.useContext(299_999)
  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: 'one' })
  w.useContext(300_000)
  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: 'two' })
  await $.prompt.submit({ text: 'three' })

  expect(w.reminders).toEqual([clearPointReminder(300_000)])
})

test('a turn end that finds the task finished marks no offer: after the last verdict there is no clear point', EVERY_100, async ($, on) => {
  const finished = { [`worktrees auto-prune ${CWD} --json`]: done({ ledger: EPIC, worktree: CWD, marker: '', finished: true, outcome: 'unchanged' }) }
  const w = world(on, { ...OWN_EPIC, ...finished }, { cwd: CWD })

  w.useContext(120)
  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: 'one' })

  expect(w.reminders).toEqual([])
})

test('the clearPointTokens option sets the size of the first offer', EVERY_100, async ($, on) => {
  const w = world(on, OWN_EPIC, { cwd: CWD })

  w.useContext(99)
  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: 'one' })
  w.useContext(120)
  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: 'two' })

  expect(w.reminders).toEqual([clearPointReminder(120)])
})

test('a turn end that marked no new offer adds nothing to the prompt after it', EVERY_100, async ($, on) => {
  const w = world(on, OWN_EPIC, { cwd: CWD })

  w.useContext(120)
  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: 'one' })
  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: 'two' })

  expect(w.reminders).toEqual([clearPointReminder(120)])
})

test('a slash command prompt does not carry the offer; the plain prompt after it does', EVERY_100, async ($, on) => {
  const w = world(on, OWN_EPIC, { cwd: CWD })
  // `command` is the engine's to set, so the submit args do not type it.
  const commandPrompt = { text: '/ledger:update', command: { name: 'ledger:update', args: '' } }

  w.useContext(120)
  await $.turn.complete(turnEnd)
  await $.prompt.submit(commandPrompt)
  const afterCommand = [...w.reminders]
  await $.prompt.submit({ text: 'one' })

  expect(afterCommand).toEqual([])
  expect(w.reminders).toEqual([clearPointReminder(120)])
})

test('the next offer waits for another clearPointTokens of growth past the last one', EVERY_100, async ($, on) => {
  const w = world(on, OWN_EPIC, { cwd: CWD })

  for (const tokens of [120, 219, 220]) {
    w.useContext(tokens)
    await $.turn.complete(turnEnd)
    await $.prompt.submit({ text: `at ${tokens}` })
  }

  expect(w.reminders).toEqual([clearPointReminder(120), clearPointReminder(220)])
})

test('no offer while an agent runs; the first turn end with none running marks it', EVERY_100, async ($, on) => {
  const w = world(on, OWN_EPIC, { cwd: CWD })

  w.useContext(120)
  w.listAgents('running', 'completed')
  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: 'one' })
  w.listAgents('completed', 'idle')
  w.useContext(130)
  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: 'two' })

  expect(w.reminders).toEqual([clearPointReminder(130)])
})

test('a subagent turn end marks no offer', EVERY_100, async ($, on) => {
  const w = world(on, OWN_EPIC, { cwd: CWD })

  w.useContext(120)
  await $.turn.complete({ ...turnEnd, agentId: 'agent-0' })
  await $.prompt.submit({ text: 'one' })

  expect(w.reminders).toEqual([])
})

test('a session with no ledger of its own gets no offer', EVERY_100, async ($, on) => {
  const w = world(on, { [`session ${MAIN} --json`]: session(MAIN, undefined, [task('epic')]) }, { cwd: MAIN })

  w.useContext(120)
  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: 'one' })

  expect(w.reminders).toEqual([])
})

test('no offer before the first response gives a context size', EVERY_100, async ($, on) => {
  const w = world(on, OWN_EPIC, { cwd: CWD })

  w.useContext(undefined)
  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: 'one' })

  expect(w.reminders).toEqual([])
})

for (const clearPointTokens of [0, -1]) {
  test(`clearPointTokens ${clearPointTokens} turns the offer off`, { options: { clearPointTokens } }, async ($, on) => {
    const w = world(on, OWN_EPIC, { cwd: CWD })

    w.useContext(900_000)
    await $.turn.complete(turnEnd)
    await $.prompt.submit({ text: 'one' })

    expect(w.reminders).toEqual([])
  })
}

test('a new session starts again at clearPointTokens, and drops an offer the old one had not delivered', EVERY_100, async ($, on) => {
  const claimed = done({ status: 'arrived', slug: 'epic', repo: 'repo', worktree: CWD })
  const w = world(on, { ...OWN_EPIC, 'task arrive epic --resume --session session-2 --json': claimed }, { cwd: CWD })

  w.useContext(150)
  await $.turn.complete(turnEnd)
  w.newSession('session-2')
  await $.prompt.submit({ text: 'go epic' })
  w.useContext(110)
  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: 'one' })

  expect(w.reminders).toEqual([carriedOnMessage({ slug: 'epic', repo: 'repo', worktree: CWD }), clearPointReminder(110)])
})

test('a failed usage read leaves the turn end and the next prompt as they were', EVERY_100, async ($, on) => {
  const w = world(on, OWN_EPIC, { cwd: CWD })

  w.useContext(120)
  w.breakCall('usage')
  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: 'one' })

  expect(w.argvs()).toEqual([['session', CWD, '--json'], ['worktrees', 'auto-prune', CWD, '--json']])
  expect(w.events).toEqual(['rename: epic', 'submit: one'])
  expect(w.reminders).toEqual([])
})

test('a failed offer write at the prompt passes the prompt on without the reminder', EVERY_100, async ($, on) => {
  const w = world(on, OWN_EPIC, { cwd: CWD })

  w.useContext(120)
  await $.turn.complete(turnEnd)
  w.breakCall('offer')
  await $.prompt.submit({ text: 'one' })

  expect(w.events).toEqual(['rename: epic', 'submit: one'])
  expect(w.reminders).toEqual([])
})

// mid-turn

const bash = { tool: 'Bash', command: 'ls' } as const

/** A world whose Bash calls run; `adviceAt` makes one main-session Bash call and gives the context it came back with. */
function midTurn($: Parameters<Parameters<typeof test>[1]>[0], on: On, replies: Record<string, Reply> = OWN_EPIC) {
  const w = world(on, replies, { cwd: CWD })
  on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout: '', stderr: '', interrupted: false } }))
  const adviceAt = async (tokens: number | undefined, call: object = {}) => {
    w.useContext(tokens)
    return (await $.tool.call({ ...bash, ...call })).context ?? []
  }
  return { w, adviceAt }
}

test('the mid-turn advice says to finish the step, end the turn, and close the reply with the /ledger:next line', () => {
  const advice = midTurnClearPointReminder(300_000)

  expect(advice).toContain('300,000 tokens')
  expect(advice).toContain('Finish the step you are on, then end your turn')
  expect(advice).toContain('`/ledger:next`')
  expect(advice).not.toContain('AskUserQuestion')
})

test('the first tool call past clearPointTokens carries the advice once, and the turn end and next prompt do not repeat it', EVERY_100, async ($, on) => {
  const { w, adviceAt } = midTurn($, on)

  const below = await adviceAt(99)
  const startedBelow = w.argvs()
  const crossed = await adviceAt(120)
  const after = await adviceAt(130)
  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: 'one' })

  expect(below).toEqual([])
  expect(startedBelow).toEqual([])
  expect(crossed).toEqual([midTurnClearPointReminder(120)])
  expect(after).toEqual([])
  expect(w.reminders).toEqual([])
})

test('by default, the mid-turn advice comes at 300,000 tokens', async ($, on) => {
  const { adviceAt } = midTurn($, on)

  expect(await adviceAt(299_999)).toEqual([])
  expect(await adviceAt(300_000)).toEqual([midTurnClearPointReminder(300_000)])
})

test('the next mid-turn advice waits for another clearPointTokens of growth past the last one', EVERY_100, async ($, on) => {
  const { adviceAt } = midTurn($, on)

  const advice = []
  for (const tokens of [120, 219, 220]) advice.push(await adviceAt(tokens))

  expect(advice).toEqual([[midTurnClearPointReminder(120)], [], [midTurnClearPointReminder(220)]])
})

test('an offer a turn end marked gives way to a mid-turn advice past the next threshold', EVERY_100, async ($, on) => {
  const { w, adviceAt } = midTurn($, on)

  w.useContext(120)
  await $.turn.complete(turnEnd)
  const advice = await adviceAt(220)
  await $.prompt.submit({ text: 'one' })

  expect(advice).toEqual([midTurnClearPointReminder(220)])
  expect(w.reminders).toEqual([])
})

for (const clearPointTokens of [0, -1]) {
  test(`clearPointTokens ${clearPointTokens} turns the mid-turn advice off`, { options: { clearPointTokens } }, async ($, on) => {
    const { adviceAt } = midTurn($, on)

    expect(await adviceAt(900_000)).toEqual([])
  })
}

test('a subagent tool call carries no advice and leaves it for the main session', EVERY_100, async ($, on) => {
  const { adviceAt } = midTurn($, on)

  const subagent = await adviceAt(120, { agentId: 'agent-0' })
  const main = await adviceAt(120)

  expect(subagent).toEqual([])
  expect(main).toEqual([midTurnClearPointReminder(120)])
})

test('no mid-turn advice once the task is finished', EVERY_100, async ($, on) => {
  const { adviceAt } = midTurn($, on, { ...OWN_EPIC, [`session ${CWD} --json`]: session(CWD, task('epic', { finished: true })) })

  expect(await adviceAt(120)).toEqual([])
})

test('a session with no ledger of its own gets no mid-turn advice, and looks the session up once per turn', EVERY_100, async ($, on) => {
  const { w, adviceAt } = midTurn($, on, { [`session ${MAIN} --json`]: session(MAIN, undefined, [task('epic')]) })
  w.enterWorktree(MAIN)

  const advice = [await adviceAt(120), await adviceAt(130)]

  expect(advice).toEqual([[], []])
  expect(w.argvs()).toEqual([['session', MAIN, '--json']])
})

test('a turn past the clear point while an agent runs lists the agents once, its end included, and marks nothing; the next turn gets the advice', EVERY_100, async ($, on) => {
  const { w, adviceAt } = midTurn($, on)

  w.listAgents('running')
  const running = [await adviceAt(120), await adviceAt(130)]
  w.listAgents('completed')
  const settled = await adviceAt(140)
  await $.turn.complete(turnEnd)
  const listsInTurn = w.agentLists()
  const turnEndRuns = w.argvs()
  const turnEndEvents = [...w.events]
  await $.prompt.submit({ text: 'one' })
  const nextTurn = await adviceAt(150)

  expect(running).toEqual([[], []])
  expect(settled).toEqual([])
  expect(listsInTurn).toBe(1)
  expect(turnEndRuns).toEqual([['session', CWD, '--json'], ['worktrees', 'auto-prune', CWD, '--json']])
  expect(turnEndEvents).toEqual(['rename: epic'])
  expect(w.reminders).toEqual([])
  expect(nextTurn).toEqual([midTurnClearPointReminder(150)])
})

test('a turn that stayed quiet for want of a task of its own leaves the next turn free to give the advice', EVERY_100, async ($, on) => {
  const { w, adviceAt } = midTurn($, on, { ...OWN_EPIC, [`session ${MAIN} --json`]: session(MAIN, undefined, [task('epic')]) })
  w.enterWorktree(MAIN)

  const withoutTask = await adviceAt(120)
  await $.turn.complete(turnEnd)
  w.enterWorktree(CWD)
  const withTask = await adviceAt(130)

  expect(withoutTask).toEqual([])
  expect(withTask).toEqual([midTurnClearPointReminder(130)])
})

test('no mid-turn advice after a switch is armed: the turn end clears the session anyway', EVERY_100, async ($, on) => {
  const { adviceAt } = midTurn($, on)

  await $.command.run({ command: 'ledger:close', args: '' })

  expect(await adviceAt(120)).toEqual([])
})

test('a denied tool call carries no advice and leaves it for the next call', EVERY_100, async ($, on) => {
  const { w, adviceAt } = midTurn($, on)
  on('tool.call', { tool: 'Read' }, async () => ({ deny: 'not here' }))

  w.useContext(120)
  const denied = await $.tool.call({ tool: 'Read', file_path: '/x' })
  const next = await adviceAt(120)

  expect(denied.context ?? []).toEqual([])
  expect(next).toEqual([midTurnClearPointReminder(120)])
})

test('a failed usage read passes the tool result on unchanged', EVERY_100, async ($, on) => {
  const { w } = midTurn($, on)

  w.useContext(120)
  w.breakCall('usage')
  const answer = await $.tool.call(bash)

  expect(answer.deny).toBeUndefined()
  expect(answer.result).toEqual({ stdout: '', stderr: '', interrupted: false })
  expect(answer.context ?? []).toEqual([])
})

test('a check that failed once leaves the next tool call past the clear point to carry the advice', EVERY_100, async ($, on) => {
  const { w, adviceAt } = midTurn($, on)

  w.breakCall('usage', 1)
  const failed = await adviceAt(120)
  const next = await adviceAt(120)

  expect(failed).toEqual([])
  expect(next).toEqual([midTurnClearPointReminder(120)])
})

test('the session lookup past the clear point has a short timeout, and one that times out keeps the turn quiet', EVERY_100, async ($, on) => {
  const { w, adviceAt } = midTurn($, on, { [`session ${CWD} --json`]: { deny: 'timed out' } })

  const advice = [await adviceAt(120), await adviceAt(130)]

  expect(advice).toEqual([[], []])
  expect(w.calls).toEqual([{ args: ['session', CWD, '--json'], cwd: CWD, timeoutMs: CLEAR_POINT_TIMEOUT_MS }])
})

test('two main-session tool calls that overlap past the clear point carry the advice once between them', EVERY_100, async ($, on) => {
  const { w } = midTurn($, on)

  w.useContext(120)
  const answers = await Promise.all([$.tool.call(bash), $.tool.call(bash)])

  expect(answers.flatMap(({ context }) => context ?? [])).toEqual([midTurnClearPointReminder(120)])
})

for (const [what, text] of [
  ['an operator turned down at the permission prompt', "The user doesn't want to proceed with this tool use."],
  ['ended in a tool error', 'exit 1'],
] as const) {
  test(`a tool call ${what} carries no advice and leaves it for the next call`, EVERY_100, async ($, on) => {
    const { w, adviceAt } = midTurn($, on)
    on('tool.call', { tool: 'Read' }, async () => ({ isError: true, result: {}, text }))

    w.useContext(120)
    const failed = await $.tool.call({ tool: 'Read', file_path: '/x' })
    const next = await adviceAt(120)

    expect(failed.context ?? []).toEqual([])
    expect(next).toEqual([midTurnClearPointReminder(120)])
  })
}

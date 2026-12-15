import { expect, test } from 'claude-code/testing'

import { done, ledgerOf, MAIN, ran, turnEnd, world, worktreeOf, type Reply } from './fake-ledger.test-helper'
import { notClearedMessage } from './ledger'

// A parent's T3 thread launches a child in a new thread with `/ledger:go <child>@<key> --here --from <thread>@<environment>`.
// The ledger-t3 mod takes --here off, so the ledger mod gets `<child>@<key> --from <thread>@<environment>`. The new thread
// starts in its T3 project's folder, which need not be the checkout `ledger go` starts the child in; the child must still
// go on by itself, as no person is there to type `go <child>`.

const PROJECT = '/t3/project'
const TARGET = 'kid@github.com/me/repo'
const FROM = 'T-epic@env-desk'

const promoted = done({ slug: 'kid', main: MAIN, ledger: ledgerOf('kid'), worktree: worktreeOf('kid'), branch: 'me/kid', promoted: true, chain: [], warnings: [] })

/** `ledger go` of the child with --from, wherever the mod puts --from among the other options. */
const goReplies: Record<string, Reply> = {
  [`go ${TARGET} --from ${FROM} --session session-1 --json`]: promoted,
  [`go ${TARGET} --session session-1 --from ${FROM} --json`]: promoted,
}

const freshThread = (on: Parameters<typeof world>[0]) =>
  world(on, { [`session ${PROJECT} --json`]: done({ folder: PROJECT, removed: false, main: PROJECT, repo: 'github.com/me/repo', own: false, ledgers: [] }), ...goReplies }, { cwd: PROJECT })

test('a child launched by its parent thread passes --from on to ledger go', async ($, on) => {
  const w = freshThread(on)

  await $.session.start({ cwd: PROJECT, surface: null, isInteractive: false })
  await $.command.run({ command: 'ledger:go', args: `${TARGET} --from ${FROM}` })

  const go = w.argvs().filter(([command]) => command === 'go')
  expect(go).toHaveLength(1)
  const [argv = []] = go
  expect(argv[1]).toBe(TARGET)
  expect(argv[argv.indexOf('--from') + 1]).toBe(FROM)
})

test('a child launched by its parent thread with no person at the prompt arms the switch to the child without a clear, though ledger go started it in another checkout', async ($, on) => {
  const w = freshThread(on)

  await $.session.start({ cwd: PROJECT, surface: null, isInteractive: false })
  const { text } = await $.command.run({ command: 'ledger:go', args: `${TARGET} --from ${FROM}` })
  await $.turn.complete(turnEnd)

  expect(text ?? '').not.toContain('The session was not cleared')
  expect(w.armed).toHaveLength(1)
  expect(w.armed[0]).toMatchObject({ mode: 'go', slug: 'kid', typed: true })
  expect(w.events).toEqual([`log: ${notClearedMessage('go', 'kid')}`])
})

test('the arm of a child that ledger go started in another checkout than the session\'s names no repo key, as the session\'s key need not be the child\'s', async ($, on) => {
  const w = freshThread(on)

  await $.command.run({ command: 'ledger:go', args: `${TARGET} --from ${FROM}` })

  expect(w.armed).toHaveLength(1)
  expect(w.armed[0]).not.toHaveProperty('repo')
})

test('a child launched by its parent thread in an interactive session switches to the child and sends go <child>, though ledger go started it in another checkout', async ($, on) => {
  const w = freshThread(on)

  await $.session.start({ cwd: PROJECT, surface: 'terminal', isInteractive: true })
  const { text } = await $.command.run({ command: 'ledger:go', args: `${TARGET} --from ${FROM}` })
  await $.turn.complete(turnEnd)

  expect(text ?? '').not.toContain('The session was not cleared')
  expect(w.armed).toHaveLength(1)
  expect(w.armed[0]).toMatchObject({ mode: 'go', slug: 'kid' })
  expect(w.events[0]).toBe('clear')
  expect(w.events.find(event => event.startsWith('submit: '))).toMatch(/^submit: go kid(@\S+)?$/)
})

const HELD = { session: 'session-2', since: '2026-11-20T08:00:00Z', active: '2026-11-20T09:30:00Z' }
const held = ran(3, JSON.stringify({ ok: false, error: 'held: session session-2 since 2026-11-20T08:00:00Z, active 2026-11-20T09:30:00Z', held: HELD }))
const HELD_QUESTION = `Task ${TARGET} is held by session session-2. What now?`
const askHeld = {
  tool: 'AskUserQuestion',
  questions: [
    {
      question: HELD_QUESTION,
      header: 'Held',
      options: [
        { label: 'Take over', description: "Ends the other session's claim." },
        { label: 'Pick another task', description: 'Lists the tasks.' },
        { label: 'Stop', description: 'Changes nothing.' },
      ],
      multiSelect: false,
    },
  ],
} as const

test('a child launched by its parent thread keeps --from when go.md takes over the task another session holds', async ($, on) => {
  const w = world(
    on,
    {
      [`session ${PROJECT} --json`]: done({ folder: PROJECT, removed: false, main: PROJECT, repo: 'github.com/me/repo', own: false, ledgers: [] }),
      [`go ${TARGET} --from ${FROM} --session session-1 --json`]: held,
      [`go ${TARGET} --from ${FROM} --session session-1 --take-over --json`]: promoted,
    },
    { cwd: PROJECT },
  )
  w.answerQuestion({ answers: { [HELD_QUESTION]: 'Take over' } })

  await $.session.start({ cwd: PROJECT, surface: null, isInteractive: false })
  await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: `${TARGET} --from ${FROM}` })
  const task = /^task: (.*)$/m.exec(w.skills[0]?.args ?? '')?.[1]
  await $.tool.call(askHeld)
  // go.md's "Take over": run `/ledger:go <task> --take-over`, where <task> is the `task:` value.
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: `${task} --take-over` })

  expect(answer.deny).toBeUndefined()
  const takeOver = w.argvs().filter(([command]) => command === 'go').at(-1) ?? []
  expect(takeOver).toContain('--take-over')
  expect(takeOver[takeOver.indexOf('--from') + 1]).toBe(FROM)
})

import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { METER_TIMEOUT_MS } from './cli'
import { ran, session, task, world, worktreeOf } from './fake-ledger.test-helper'

const CWD = worktreeOf('epic')
const QUESTION = 'Which branch should the PR target?'
const askQuestion = {
  tool: 'AskUserQuestion',
  questions: [
    {
      question: QUESTION,
      header: 'Branch',
      options: [
        { label: 'main (Recommended)', description: 'The default branch.' },
        { label: 'release', description: 'The release branch.' },
      ],
      multiSelect: false,
    },
  ],
} as const
const CLOSE = ['task', 'question', 'close', '--session', 'session-1']
const openArgs = (at: string) => ['task', 'question', 'open', '--at', at, '--session', 'session-1']

type World = ReturnType<typeof world>
const questionCalls = (w: World) => w.calls.filter(({ args: [group, command] }) => group === 'task' && command === 'question')

/** A world in the task worktree whose clock stands still; `box` answers the question box. With `replies`, both question calls exit 0. */
async function questionWorld(on: On, box?: (e: { questions: unknown }) => object, { replies = true } = {}) {
  const clock = mock.clock(on)
  const at = new Date(await clock.now()).toISOString()
  if (box !== undefined) on('tool.call', { tool: 'AskUserQuestion' }, async (_, e) => box(e))
  const w = world(on, { [`session ${CWD} --json`]: session(CWD, task('epic')) }, { cwd: CWD })
  if (replies) {
    w.reply(openArgs(at).join(' '), ran(0, 'epic has a question open.'))
    w.reply(CLOSE.join(' '), ran(0, 'Closed the open question of epic.'))
  }
  return { w, at }
}

test("the main session's question box marks a question open as it shows and closes it once the operator answers", async ($, on) => {
  const { w, at } = await questionWorld(on)
  w.answerQuestion({ answers: { [QUESTION]: 'release' } })

  const answer = await $.tool.call(askQuestion)

  expect(questionCalls(w)).toEqual([
    { args: openArgs(at), cwd: CWD, timeoutMs: METER_TIMEOUT_MS },
    { args: CLOSE, cwd: CWD, timeoutMs: METER_TIMEOUT_MS },
  ])
  expect(answer.result?.answers).toEqual({ [QUESTION]: 'release' })
})

for (const [what, ended] of [
  ['the operator denies', { deny: 'The operator denied the question.' }],
  ['ends in a tool error', { isError: true, text: 'The question box failed.' }],
] as const) {
  test(`a question box ${what} closes the question it marked open, and hands back what the box gave`, async ($, on) => {
    const { w, at } = await questionWorld(on, e => ('deny' in ended ? ended : { ...ended, result: { questions: e.questions, answers: {} } }))

    const answer = await $.tool.call(askQuestion)

    expect(questionCalls(w).map(({ args }) => args)).toEqual([openArgs(at), CLOSE])
    if ('deny' in ended) expect(answer.deny).toBe(ended.deny)
    else expect(answer.isError).toBe(true)
  })
}

test("a subagent's question box marks no question open", async ($, on) => {
  const { w } = await questionWorld(on)
  w.answerQuestion({ answers: { [QUESTION]: 'release' } })

  await $.tool.call({ ...askQuestion, agentId: 'a1' })

  expect(questionCalls(w)).toEqual([])
})

test('a question box whose answers the model wrote into the call marks no question open', async ($, on) => {
  const { w } = await questionWorld(on)

  await $.tool.call({ ...askQuestion, answers: { [QUESTION]: 'release' } })

  expect(questionCalls(w)).toEqual([])
})

test("question calls that fail, as in a folder with no task, hand back the operator's answer and ask once", async ($, on) => {
  const { w, at } = await questionWorld(on, undefined, { replies: false })
  w.reply(openArgs(at).join(' '), ran(0, ''))
  w.reply(CLOSE.join(' '), ran(1, '', 'No task in this folder.'))
  w.answerQuestion({ answers: { [QUESTION]: 'release' } })
  const first = await $.tool.call(askQuestion)
  // The fake has no reply for either call now, so each fails to start.
  w.reply(openArgs(at).join(' '), { deny: 'broken' })
  w.reply(CLOSE.join(' '), { deny: 'broken' })
  const second = await $.tool.call(askQuestion)

  expect(questionCalls(w)).toHaveLength(4)
  for (const answer of [first, second]) {
    expect(answer.deny).toBeUndefined()
    expect(answer.result?.answers).toEqual({ [QUESTION]: 'release' })
  }
  expect(w.asked).toEqual([QUESTION, QUESTION])
})

/**
 * The engine calls a question box makes, stubbed as world() cannot be: its process.run answers at once. The open call
 * ends only once `release` runs. `shown` tells whether the box showed within `ms` of the call.
 */
function slowOpen(on: On) {
  const events: string[] = []
  let release = (): void => {}
  const released = new Promise<void>(resolve => (release = resolve))
  let show = (): void => {}
  const showed = new Promise<boolean>(resolve => (show = () => resolve(true)))
  on('session.cwd', async () => ({ value: CWD }))
  on('session.id', async () => ({ value: 'session-1' }))
  on('fs.stat', async () => ({ value: { kind: 'directory', size: 0, mtimeMs: 0, isLink: false } }))
  on('process.run', async (_, e: { argv: string[] }) => {
    const call = e.argv.slice(1, 4).join(' ')
    if (call === 'task question open') await released
    events.push(`${call} ended`)
    return ran(0, '')
  })
  on('tool.call', { tool: 'AskUserQuestion' }, async (_, e) => {
    events.push('box')
    show()
    return { result: { questions: e.questions, answers: { [QUESTION]: 'release' } } }
  })
  const shown = (ms: number) => Promise.race([showed, new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms))])
  return { events, release, shown }
}

test('a slow open call does not hold up the question box', async ($, on) => {
  const { release, shown } = slowOpen(on)

  const answering = $.tool.call(askQuestion)
  const shownBeforeOpenEnded = await shown(200)
  release()
  const answer = await answering

  expect(shownBeforeOpenEnded).toBe(true)
  expect(answer.result?.answers).toEqual({ [QUESTION]: 'release' })
})

test('the close call waits for an open call that ends after the box returned, so no mark stays open', async ($, on) => {
  const { events, release, shown } = slowOpen(on)

  const answering = $.tool.call(askQuestion)
  await shown(200)
  await new Promise(resolve => setTimeout(resolve, 20))
  release()
  await answering

  expect(events).toEqual(['box', 'task question open ended', 'task question close ended'])
})

test('a slow close call does not count as operator time in the meter', async ($, on) => {
  const clock = mock.clock(on)
  const answered = new Date((await clock.now()) + 2 * 60_000).toISOString()
  const meters: string[][] = []
  on('session.cwd', async () => ({ value: CWD }))
  on('session.id', async () => ({ value: 'session-1' }))
  on('fs.stat', async () => ({ value: { kind: 'directory', size: 0, mtimeMs: 0, isLink: false } }))
  on('process.run', async (_, e: { argv: string[] }) => {
    const [group, command, kind] = e.argv.slice(1, 4)
    if (group === 'task' && command === 'question' && kind === 'close') await clock.advance(60_000)
    if (group === 'task' && command === 'meter') meters.push(e.argv.slice(1))
    return ran(0, '')
  })
  on('tool.call', { tool: 'AskUserQuestion' }, async (_, e) => {
    await clock.advance(2 * 60_000)
    return { result: { questions: e.questions, answers: { [QUESTION]: 'release' } } }
  })

  await $.tool.call(askQuestion)

  expect(meters).toHaveLength(1)
  expect(meters[0]![meters[0]!.indexOf('--answered') + 1]).toBe(answered)
})

import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { METER_TIMEOUT_MS } from './cli'
import { session, task, world, worktreeOf } from './fake-ledger.test-helper'
import { CLEAR_POINT_OPTION } from './ledger'

const CWD = worktreeOf('epic')
const SESSION = `session ${CWD} --json`
const MINUTE = 60_000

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
const CLEAR_POINT = 'Clear point. Ledger updated. Clear the session and continue?'
const askClearPoint = {
  tool: 'AskUserQuestion',
  questions: [
    {
      question: CLEAR_POINT,
      header: 'Clear point',
      options: [
        { label: `${CLEAR_POINT_OPTION} (Recommended)`, description: 'Writes the ledger, clears the session and continues the task.' },
        { label: 'Not now', description: 'Keeps working in this session.' },
      ],
      multiSelect: false,
    },
  ],
} as const

const meterCalls = (w: ReturnType<typeof world>) => w.argvs().filter(([group, command]) => group === 'task' && command === 'meter')

/** A world whose operator takes two minutes to answer each question box. */
function answeringWorld(on: On) {
  const clock = mock.clock(on)
  on('tool.call', { tool: 'AskUserQuestion' }, async (_, e, next) => {
    await clock.advance(2 * MINUTE)
    return next(e)
  })
  return world(on, { [SESSION]: session(CWD, task('epic')) }, { cwd: CWD })
}

/** The meter call's `--asked` and `--answered` times, and the rest of its arguments with each time taken out. */
function timesOf(argv: string[]) {
  const isTime = (arg: string | undefined): boolean => arg === '--asked' || arg === '--answered'
  const valueOf = (option: string): string | undefined => (argv.includes(option) ? argv[argv.indexOf(option) + 1] : undefined)
  return { asked: valueOf('--asked'), answered: valueOf('--answered'), rest: argv.filter((arg, i) => !isTime(arg) && !isTime(argv[i - 1])) }
}

const isIsoTime = (text: string | undefined): boolean => text !== undefined && new Date(text).toISOString() === text

test("the main session's question box adds a question to the meter of the session's task, asked as the box shows and answered when the operator answers", async ($, on) => {
  const w = answeringWorld(on)
  w.answerQuestion({ answers: { [QUESTION]: 'release' } })

  await $.tool.call(askQuestion)

  const calls = meterCalls(w)
  expect(calls).toHaveLength(1)
  const { asked, answered, rest } = timesOf(calls[0])
  expect(rest).toEqual(['task', 'meter', 'question', '--session', 'session-1'])
  expect(isIsoTime(asked) && isIsoTime(answered)).toBe(true)
  expect(Date.parse(answered ?? '') - Date.parse(asked ?? '')).toBe(2 * MINUTE)
})

for (const answer of [`${CLEAR_POINT_OPTION} (Recommended)`, 'Not now']) {
  test(`a question box that offers the clear-point option adds a clear point, and no question, when the operator answers "${answer}"`, async ($, on) => {
    const w = answeringWorld(on)
    w.answerQuestion({ answers: { [CLEAR_POINT]: answer } })

    await $.tool.call(askClearPoint)

    const calls = meterCalls(w)
    expect(calls).toHaveLength(1)
    const { asked, answered, rest } = timesOf(calls[0])
    expect(rest).toEqual(['task', 'meter', 'clear-point', '--session', 'session-1'])
    expect(Date.parse(answered ?? '') - Date.parse(asked ?? '')).toBe(2 * MINUTE)
  })
}

test('a question box that answered itself while the operator was away adds the question with no answer', async ($, on) => {
  const w = answeringWorld(on)
  w.answerQuestion({ answers: { [QUESTION]: 'main (Recommended)' }, afkTimeoutMs: 60_000 })

  await $.tool.call(askQuestion)

  const calls = meterCalls(w)
  expect(calls).toHaveLength(1)
  const { asked, answered, rest } = timesOf(calls[0])
  expect(rest).toEqual(['task', 'meter', 'question', '--session', 'session-1'])
  expect(isIsoTime(asked)).toBe(true)
  expect(answered).toBeUndefined()
})

test("a subagent's question box adds nothing to the meter", async ($, on) => {
  const w = answeringWorld(on)
  w.answerQuestion({ answers: { [QUESTION]: 'release' } })

  await $.tool.call({ ...askQuestion, agentId: 'a1' })
  await $.tool.call({ ...askClearPoint, agentId: 'a1' })

  expect(meterCalls(w)).toEqual([])
})

test('a question box whose answers the model wrote into the call adds nothing to the meter', async ($, on) => {
  const w = answeringWorld(on)
  w.answerQuestion({ answers: { [QUESTION]: 'release' } })

  await $.tool.call({ ...askQuestion, answers: { [QUESTION]: 'release' } })

  expect(meterCalls(w)).toEqual([])
})

test("a meter call that fails hands back the operator's answer, asks once, and keeps the clear-point pick", async ($, on) => {
  // The fake has no reply for the meter call, whose arguments hold the times it was given, so the call fails to start.
  const w = answeringWorld(on)
  w.answerQuestion({ answers: { [CLEAR_POINT]: `${CLEAR_POINT_OPTION} (Recommended)` } })

  const answer = await $.tool.call(askClearPoint)
  const next = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

  expect(meterCalls(w)).toHaveLength(1)
  expect(answer.deny).toBeUndefined()
  expect(answer.result?.answers).toEqual({ [CLEAR_POINT]: `${CLEAR_POINT_OPTION} (Recommended)` })
  expect(w.asked).toEqual([CLEAR_POINT])
  expect(next.deny).toBeUndefined()
  expect(w.skills.map(({ skill }) => skill)).toEqual(['ledger:next'])
})

for (const [what, ended] of [
  ['the operator denies', { deny: 'The operator denied the question.' }],
  ['the operator turns down at the permission prompt', { isError: true, text: "The user doesn't want to proceed with this tool use." }],
  ['ends in a tool error', { isError: true, text: 'The question box failed.' }],
] as const) {
  test(`a question box ${what} adds nothing to the meter`, async ($, on) => {
    on('tool.call', { tool: 'AskUserQuestion' }, async (_, e) => ('deny' in ended ? ended : { ...ended, result: { questions: e.questions, answers: {} } }))
    const w = answeringWorld(on)

    await $.tool.call(askQuestion)

    expect(meterCalls(w)).toEqual([])
  })
}

test("a meter call is bounded by a short timeout, and a timed-out one hands back the operator's answer", async ($, on) => {
  // world() answers process.run itself, and a second handler for it is refused, so this test stubs the few calls the box makes.
  mock.clock(on)
  on('session.cwd', async () => ({ value: CWD }))
  on('session.id', async () => ({ value: 'session-1' }))
  on('fs.stat', async () => ({ value: { kind: 'directory', size: 0, mtimeMs: 0, isLink: false } }))
  const ran: { argv: string[]; timeoutMs?: number }[] = []
  // Answers at once as a run that hit its timeout, so the test does not wait out the real seconds.
  on('process.run', async (_, e: { argv: string[]; init?: { timeoutMs?: number } }) => {
    ran.push({ argv: e.argv.slice(1, 3), timeoutMs: e.init?.timeoutMs })
    return { deny: 'timed out' }
  })
  on('tool.call', { tool: 'AskUserQuestion' }, async (_, e) => ({ result: { questions: e.questions, answers: { [QUESTION]: 'release' } } }))

  const answer = await $.tool.call(askQuestion)

  expect(ran).toEqual([{ argv: ['task', 'meter'], timeoutMs: METER_TIMEOUT_MS }])
  expect(answer.deny).toBeUndefined()
  expect(answer.result?.answers).toEqual({ [QUESTION]: 'release' })
})

import type { On, Register } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { type FakeMachines, LEDGER, MAIN, done, ran, refused, sessionAt, started, task, titleAt, titled, world, worktreeOf } from './fake-ledger.test-helper'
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

/**
 * The ledger of `part`, a child of `epic` that the parent's thread `startedBy` started, whose parent runs in `parentThread`.
 * As `ledger session` gives it, a child with a parent signal has the address its questions go to: the parent's thread,
 * else the one that started it.
 */
const child = ({ startedBy, parentThread }: { startedBy?: Thread; parentThread?: Thread } = {}) => ({
  ...task('part'),
  parent: { slug: 'epic', main: MAIN, ...(parentThread === undefined ? {} : { thread: parentThread }) },
  ...(startedBy === undefined ? {} : { startedBy, parentAddress: parentThread ?? startedBy }),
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
 * `logRefused`, every write of ~/.claude/ledger-t3.log is refused. `titles` are the T3 thread titles, by thread id and
 * `<thread>@<environment>` for a thread on another machine.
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
    titles = {},
    cwdHangs,
  }: {
    thread?: string | null
    own?: boolean
    send?: 'queues' | 'errors'
    held?: { step: 'thread' | 'task'; until: Promise<void> }
    slow?: { tool: 't3_environment_links' | 't3_thread_send'; ms: number }
    logRefused?: boolean
    titles?: Record<string, string>
    cwdHangs?: boolean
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
  return Object.assign(world(on, { [sessionAt(CWD)]: session }, { cwd: CWD, machines: MACHINES, send, files, titles, cwdHangs }), { clock, files })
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

test("a question in a child goes to the parent's thread now, which the session gives as the address, not the thread that started it", plugins, async ($, on) => {
  const w = childWorld(on, child({ startedBy: { thread: 'T-start', environment: 'env-desk' }, parentThread: { thread: 'T-epic', environment: 'env-mini' } }))

  await $.tool.call(ASK)

  expect(w.sends).toHaveLength(1)
  expect(w.sends[0]).toMatchObject({ threadId: 'T-epic', environmentId: 'env-mini' })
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
  "a question in a child whose started by names another parent, which the session gives no address": {
    ledger: { ...task('part'), parent: { slug: 'epic', main: MAIN, thread: { thread: 'T-epic', environment: 'env-mini' } } },
  },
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

// A child's own hooks set the title of the thread that started it to the parent's slug, at the child's events and when
// the child stops. The thread shows another title first, so each rename shows.

const PARENT = 'T-epic@env-mini'
const TITLE = titleAt('T-epic', 'env-mini')
const OLD = 'old'
const slugTitle = titled('epic', 'epic', [{ thread: '5e6f7a8b', task: 'part', reason: 'step 1: Build the cache' }])
const STARTED = child({ startedBy: { thread: 'T-epic', environment: 'env-mini' } })
const TURN_END = { answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as const
const parentTitles = (w: { events: string[] }): string[] => w.events.filter(event => event.startsWith('t3 '))
const RETIRED = `archived /home/x.json\nremoved  ${CWD}\n`
const OTHER = worktreeOf('other')

/** A child `part` that the parent's thread on mini started, whose title T3 shows as `shown`, and whose store answers `reply`. */
function startedWorld(on: On, reply: ReturnType<typeof titled>, shown = OLD, cwdHangs?: boolean) {
  const w = childWorld(on, STARTED, { titles: { [PARENT]: shown }, cwdHangs })
  w.reply(TITLE, reply)
  return w
}

/** A Bash tool that runs its command as the store changes under it: the child is gone, and so is its worktree. */
function bashEnds(on: On, w: ReturnType<typeof startedWorld>) {
  const commands: string[] = []
  on('tool.call', { tool: 'Bash' }, async (_, e) => {
    commands.push(String(e.command))
    w.reply(sessionAt(CWD), refused('no folder'))
    w.reply(TITLE, slugTitle)
    return { result: { stdout: RETIRED, stderr: '', interrupted: false } }
  })
  return commands
}

test("a child's turn end retitles the thread that started it to the parent's slug", plugins, async ($, on) => {
  const w = startedWorld(on, slugTitle)

  await $.turn.complete(TURN_END)
  await w.settled()

  expect(parentTitles(w)).toEqual([`t3 ${PARENT}: epic`])
  expect(w.calls).toContainEqual(['task', 'title', '--thread', 'T-epic', '--environment', 'env-mini', '--json'])
})

test("a child's prompt retitles the parent's thread to its slug before the turn ends", plugins, async ($, on) => {
  const w = startedWorld(on, slugTitle)

  await $.prompt.submit({ text: 'go on with the plan' })
  await w.settled()

  expect(parentTitles(w)).toEqual([`t3 ${PARENT}: epic`])
})

test("a child's turn end renames nothing when the parent's thread shows its slug already", plugins, async ($, on) => {
  const w = startedWorld(on, slugTitle, 'epic')

  await $.turn.complete(TURN_END)
  await w.settled()

  expect(parentTitles(w)).toEqual([])
})

test("a child renames the parent's thread only when T3 shows another title, whoever wrote the one it shows", plugins, async ($, on) => {
  const w = startedWorld(on, slugTitle)

  await $.turn.complete(TURN_END)
  await w.settled()
  await $.turn.complete(TURN_END)
  await w.settled()
  w.titles[PARENT] = OLD
  await $.prompt.submit({ text: 'go on' })
  await w.settled()

  expect(parentTitles(w)).toEqual([`t3 ${PARENT}: epic`, `t3 ${PARENT}: epic`])
})

test("a child that a parent's thread on this machine started renames that thread with no environment", plugins, async ($, on) => {
  const w = childWorld(on, child({ startedBy: { thread: 'T-epic', environment: 'env-desk' } }), { titles: { 'T-epic': OLD } })
  w.reply(titleAt('T-epic', 'env-desk'), slugTitle)

  await $.turn.complete(TURN_END)
  await w.settled()

  expect(parentTitles(w)).toEqual(['t3 T-epic: epic'])
})

for (const [name, command] of [
  ['retire', 'ledger task retire part'],
  ['retire of its own worktree', 'ledger task retire'],
  ['abandon', 'ledger task abandon part --reason "not needed after all"'],
  ['park', "ledger task park part --reason 'waits on the API review'"],
  ['retire in a chain of commands', `cd ${CWD} && ledger task retire part && echo done`],
  ['park piped to another command', 'ledger task park part --reason later | cat'],
  ['abandon after another command', 'git status; ledger task abandon part --reason gone'],
] as const) {
  test(`a child's ${name} retitles the parent's thread to its slug at once, from the child's ledger read before the command ran`, plugins, async ($, on) => {
    const w = startedWorld(on, slugTitle)
    const commands = bashEnds(on, w)
    await $.turn.complete(TURN_END)
    await w.settled()
    w.titles[PARENT] = OLD

    await $.tool.call({ tool: 'Bash', command })
    await w.settled()

    expect(commands).toEqual([command])
    expect(parentTitles(w)).toEqual([`t3 ${PARENT}: epic`, `t3 ${PARENT}: epic`])
  })
}

test("a retire run from another worktree reads the ledger of the task it names, not the session's", plugins, async ($, on) => {
  const w = startedWorld(on, slugTitle)
  w.reply(sessionAt(OTHER), done({ folder: OTHER, removed: false, main: MAIN, repo: 'repo', own: true, title: 'other', ledgers: [task('other')] }))
  w.reply(sessionAt(MAIN), done({ folder: MAIN, removed: false, main: MAIN, repo: 'repo', own: false, ledgers: [task('other'), STARTED] }))
  w.enterWorktree(OTHER)
  bashEnds(on, w)

  await $.tool.call({ tool: 'Bash', command: 'ledger task retire part' })
  await w.settled()

  expect(parentTitles(w)).toEqual([`t3 ${PARENT}: epic`])
})

test("a retire that first moves into the child's worktree reads that worktree's ledger", plugins, async ($, on) => {
  const w = startedWorld(on, slugTitle)
  w.reply(sessionAt(MAIN), done({ folder: MAIN, removed: false, main: MAIN, repo: 'repo', own: false, ledgers: [] }))
  w.enterWorktree(MAIN)
  bashEnds(on, w)

  await $.tool.call({ tool: 'Bash', command: `cd ${CWD} && ledger task retire` })
  await w.settled()

  expect(parentTitles(w)).toEqual([`t3 ${PARENT}: epic`])
})

test("/ledger:retire of a child reads the child's ledger, retires, then retitles the parent's thread to its slug", plugins, async ($, on) => {
  const w = startedWorld(on, slugTitle)
  w.reply('task retire part', ran(0, RETIRED))

  await $.tool.call({ tool: 'Skill', skill: 'ledger:retire', args: 'part' })
  await w.settled()

  expect(w.calls.map(args => args.slice(0, 2).join(' '))).toEqual([`session ${CWD}`, 'task retire', 'task title'])
  expect(parentTitles(w)).toEqual([`t3 ${PARENT}: epic`])
})

test("a dry run of a retire reads no title", plugins, async ($, on) => {
  const w = startedWorld(on, slugTitle)
  bashEnds(on, w)

  await $.tool.call({ tool: 'Bash', command: 'ledger task retire part --dry-run' })
  await w.settled()

  expect(w.calls.filter(([command, verb]) => command === 'task' && verb === 'title')).toEqual([])
})

test("a child no parent's thread started reads no title of its parent's thread and renames no other thread", plugins, async ($, on) => {
  const w = childWorld(on, child({ parentThread: { thread: 'T-epic', environment: 'env-mini' } }), { titles: { [PARENT]: 'epic' } })

  await $.turn.complete(TURN_END)
  await w.settled()

  expect(w.calls.filter(args => args.includes('T-epic'))).toEqual([])
  expect(parentTitles(w)).toEqual([])
})

test('a child outside T3 renames no other thread', plugins, async ($, on) => {
  const w = childWorld(on, STARTED, { thread: null, titles: { [PARENT]: OLD } })
  w.reply(TITLE, slugTitle)

  await $.turn.complete(TURN_END)
  await w.settled()

  expect(parentTitles(w)).toEqual([])
})

test("a read of the child's ledger that hangs gives up after 5 seconds, and the title work after it goes on", plugins, async ($, on) => {
  const w = startedWorld(on, slugTitle)
  w.hold(sessionAt(CWD))

  await $.turn.complete(TURN_END)
  await w.settled()
  await w.clock.advance(5_000)
  await w.settled()
  await $.prompt.submit({ text: 'go on' })
  await w.settled()

  expect(parentTitles(w)).toEqual([`t3 ${PARENT}: epic`])
  expect(w.timeouts[sessionAt(CWD)]).toBeGreaterThan(0)
})

test("a read of the child's ledger that prints it but exits non-zero renames the parent's thread to nothing", plugins, async ($, on) => {
  const w = startedWorld(on, slugTitle)
  w.reply(sessionAt(CWD), ran(137, JSON.stringify({ ok: true, folder: CWD, main: MAIN, own: true, ledgers: [STARTED] })))

  await $.turn.complete(TURN_END)
  await w.settled()

  expect(parentTitles(w)).toEqual([])
})

// `ledger task go` is `ledger go`, and `ledger task claim` claims an active task: either makes the thread that started the
// task wait on it.

const CLAIMED = { slug: 'part', ledger: '/home/operator/.claude/ledger-active/repo/part.json', claim: { session: 'session-1', since: NOW, active: NOW } }

/** A mod that runs `bin/ledger <args>`, split at spaces, for the command /claimer:run <args>. */
const CLAIMER: { name: string; tier: 'user'; register: Register } = {
  name: 'claimer',
  tier: 'user',
  register: on => {
    on('command.run', { command: 'claimer:run' }, async ($, e) => {
      const ran = await $.process.run(['/repo/bin/ledger', ...(e.args ?? '').split(' ')], {})
      return { text: ran.stdout }
    })
  },
}

for (const [name, args, answer] of [
  ['ledger task go', 'task go part --session session-1 --json', started('part')],
  ['ledger task claim', 'task claim part --session session-1 --json', done(CLAIMED)],
  ['ledger task claim with no --json', 'task claim part --session session-1', ran(0, 'claimed part\n')],
  ['ledger task claim --take-over with no --json', 'task claim part --session session-1 --take-over', ran(0, 'took over part from session session-2\n')],
] as const) {
  test(`a ${name} of the child, as a mod runs it, retitles the thread that started it to the parent's slug`, { plugins: [LEDGER, CLAIMER] }, async ($, on) => {
    const w = startedWorld(on, slugTitle)
    w.reply(args, answer)

    await $.command.run({ command: 'claimer:run', args })
    await w.settled()

    expect(parentTitles(w)).toEqual([`t3 ${PARENT}: epic`])
  })
}

// The folder a Bash script runs in is read only for a script that may end a task, and never for longer than 5 seconds.

test('a Bash call that ends no task never waits on the session folder', plugins, async ($, on) => {
  startedWorld(on, slugTitle, OLD, true)
  on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout: '', stderr: '', interrupted: false } }))

  const ran = await $.tool.call({ tool: 'Bash', command: 'echo hello' })

  expect(ran.deny).toBeUndefined()
})

test('a Bash retire whose session folder never answers runs once 5 seconds have passed', plugins, async ($, on) => {
  const w = startedWorld(on, slugTitle, OLD, true)
  on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout: '', stderr: '', interrupted: false } }))

  const ran = $.tool.call({ tool: 'Bash', command: 'ledger task retire part' })
  await w.settled()
  await w.clock.advance(5_000)

  expect((await ran).deny).toBeUndefined()
})

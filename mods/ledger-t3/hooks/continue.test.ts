import { expect, test } from 'claude-code/testing'

import { LEDGER, MCP_TOOL_HOOKS, ran, sdkStart, started, terminalStart, THREAD, turnEnd, world, worktreeOf } from './fake-ledger.test-helper'

// With no person at the prompt, the ledger mod's markdown tells the model to queue `go <slug>` in a fresh run of this T3
// thread, and a queued go marks the arm the turn end completes as continued elsewhere, so the ledger mod does not clear.

const CWD = worktreeOf('epic')
const T3_SEND = 'mcp__t3-code__t3_thread_send'
const queueGo = (slug: string) => ({ tool: T3_SEND, threadId: THREAD, message: `go ${slug}`, mode: 'queue', freshContext: true }) as const
const GO_KID = { 'go kid --session session-1 --json': started('kid') }
const NEXT_ARM = { mode: 'next', slug: 'epic', previous: { slug: 'epic', worktree: CWD }, typed: true }
const plugins = { plugins: [LEDGER] }
const inT3 = { cwd: CWD, t3: 'renames' } as const

/** Stands for T3's MCP server, which queues the message and answers at once. */
const t3Thread = (on: Parameters<typeof world>[0]) => on('tool.call', { tool: T3_SEND }, async () => ({ result: {} }))

/** The body of a command's markdown as the engine expands it, with the ledger mod's arguments in its block. */
const body = (args: string | undefined) => `The ledger hook passed:\n\n\`\`\`\n${args ?? ''}\n\`\`\`\n\n4. End your reply.`

// the queue instruction

for (const [command, slug, replies] of [['ledger:go', 'kid', GO_KID], ['ledger:next', 'epic', {}]] as const) {
  test(`/${command} with no person at the prompt tells the model, right under the continue: typed line, to queue go ${slug} in a fresh run of this thread`, plugins, async ($, on) => {
    const w = world(on, replies, { cwd: CWD })

    await $.session.start(sdkStart)
    await $.command.run({ command, args: command === 'ledger:go' ? slug : '' })
    const { text } = await $.skill.prompt({ skill: command, text: body(w.markdown()?.args) })

    const lines = text.split('\n')
    const instruction = lines[lines.indexOf('continue: typed') + 1] ?? ''
    expect(instruction).toContain('mcp__t3-code__t3_thread_list')
    expect(instruction).toContain('currentThreadId')
    expect(instruction).toContain(`mcp__t3-code__t3_thread_send with that threadId, message exactly "go ${slug}", mode "queue" and freshContext true`)
    expect(instruction).toContain(`type: go ${slug}`)
    expect(text.replace(`${instruction}\n`, '')).toBe(body(w.markdown()?.args))
  })
}

test('/ledger:next in a session with a person at the prompt leaves its markdown as it was', plugins, async ($, on) => {
  const w = world(on, {}, { cwd: CWD })

  await $.session.start(terminalStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  const { text } = await $.skill.prompt({ skill: 'ledger:next', text: body(w.markdown()?.args) })

  expect(text).toBe(body(''))
})

test('a continue: typed line with no typed arm behind it adds nothing, as there is no slug to queue', plugins, async ($, on) => {
  world(on, {}, { cwd: CWD })

  const { text } = await $.skill.prompt({ skill: 'ledger:next', text: body('continue: typed') })

  expect(text).toBe(body('continue: typed'))
})

test('the markdown of another command with a continue: typed line stays as it was', plugins, async ($, on) => {
  world(on, {}, { cwd: CWD })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  const { text } = await $.skill.prompt({ skill: 'other:thing', text: body('continue: typed') })

  expect(text).toBe(body('continue: typed'))
})

// the queued go

test('/ledger:next with no person at the prompt, after the model queued go <slug> in a fresh T3 run, completes the arm continued elsewhere, so it does not clear', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  t3Thread(on)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.tool.call(queueGo('epic'))
  await $.turn.complete(turnEnd)

  expect(w.armed).toEqual([NEXT_ARM])
  expect(w.completed).toEqual([{ ...NEXT_ARM, phase: 'complete', continuedElsewhere: true }])
  expect(w.events).toEqual([])
})

test('a queued go is still matched to this thread when t3_thread_list answers with its JSON text block only', plugins, async ($, on) => {
  const w = world(on, {}, { ...inT3, listedAs: 'text' })
  t3Thread(on)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.tool.call(queueGo('epic'))
  await $.turn.complete(turnEnd)

  expect(w.completed).toEqual([{ ...NEXT_ARM, phase: 'complete', continuedElsewhere: true }])
  expect(w.events).toEqual([])
})

test('/ledger:go with no person at the prompt, after the model queued go <slug> in a fresh T3 run, completes the arm continued elsewhere', plugins, async ($, on) => {
  const w = world(on, GO_KID, inT3)
  t3Thread(on)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.tool.call(queueGo('kid'))
  await $.turn.complete(turnEnd)

  expect(w.completed).toEqual([{ mode: 'go', slug: 'kid', sessionId: 'session-1', typed: true, phase: 'complete', continuedElsewhere: true }])
  expect(w.events).toEqual([])
})

test('a turn cut short after the model queued go <slug> still completes the arm continued elsewhere, as the queued run starts anyway', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  t3Thread(on)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.tool.call(queueGo('epic'))
  await $.turn.complete({ ...turnEnd, reason: 'aborted', isAborted: true })

  expect(w.completed).toEqual([{ ...NEXT_ARM, phase: 'complete', continuedElsewhere: true }])
})

const QUEUED = { plugin: 'ledger-t3', key: 'queued' } as const

/** Makes the engine refuse `verb` on ledger-t3's queued key, for the writes `when` picks; a refusal throws in the mod. */
function failQueued(on: Parameters<typeof world>[0], verb: 'get' | 'set', when: (value: string | null) => boolean = () => true) {
  if (verb === 'get') on('state.get', QUEUED, async () => ({ deny: 'state store unreadable' }))
  else on('state.set', QUEUED, async (_, e, next) => (when(e.value) ? { deny: 'state store unwritable' } : next(e)))
}

test('a queued go whose record cannot be read completes the arm as it was, so the session clears', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  t3Thread(on)
  failQueued(on, 'get')

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.tool.call(queueGo('epic'))
  await $.turn.complete(turnEnd)

  expect(w.completed).toEqual([{ ...NEXT_ARM, phase: 'complete' }])
  expect(w.events).toEqual(['clear'])
})

test('a queued go whose record cannot be cleared marks no arm, as the stale record would mark a later one: each turn end clears', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  t3Thread(on)
  failQueued(on, 'set', value => value === null)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.tool.call(queueGo('epic'))
  await $.turn.complete(turnEnd)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.completed).toEqual([
    { ...NEXT_ARM, phase: 'complete' },
    { ...NEXT_ARM, phase: 'complete' },
  ])
  expect(w.events).toEqual(['clear', 'clear'])
})

test('an arm still arms when the queued record cannot be cleared', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  failQueued(on, 'set')

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })

  expect(w.armed).toEqual([NEXT_ARM])
})

const notTheQueuedGo = {
  'another slug': { ...queueGo('other') },
  'no fresh context': { ...queueGo('epic'), freshContext: false },
  'mode auto': { ...queueGo('epic'), mode: 'auto' },
  'a subagent': { ...queueGo('epic'), agentId: 'a1' },
  'another thread': { ...queueGo('epic'), threadId: 'thread-2' },
} as const

for (const [what, send] of Object.entries(notTheQueuedGo)) {
  test(`a T3 send with ${what} is no queued go: the completed arm is not continued elsewhere, and the session clears`, plugins, async ($, on) => {
    const w = world(on, {}, inT3)
    t3Thread(on)

    await $.session.start(sdkStart)
    await $.command.run({ command: 'ledger:next', args: '' })
    await $.tool.call(send)
    await $.turn.complete(turnEnd)

    expect(w.completed).toEqual([{ ...NEXT_ARM, phase: 'complete' }])
    expect(w.events).toEqual(['clear'])
  })
}

for (const [what, answer] of [['refuses', { deny: 'no such thread' }], ['answers with an error', { result: { error: 'thread busy' }, isError: true }]] as const) {
  test(`a queued go T3 ${what} queues nothing, so the session clears`, plugins, async ($, on) => {
    const w = world(on, {}, inT3)
    on('tool.call', { tool: T3_SEND }, async () => answer)

    await $.session.start(sdkStart)
    await $.command.run({ command: 'ledger:next', args: '' })
    await $.tool.call(queueGo('epic'))
    await $.turn.complete(turnEnd)

    expect(w.completed).toEqual([{ ...NEXT_ARM, phase: 'complete' }])
    expect(w.events).toEqual(['clear'])
  })
}

test('a T3 send with no arm passes through and arms nothing', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  t3Thread(on)

  const answer = await $.tool.call(queueGo('epic'))

  expect(answer.deny).toBeUndefined()
  expect(w.armed).toEqual([])
})

test('a T3 send in an interactive session is no queued go: the session clears', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  t3Thread(on)

  await $.session.start(terminalStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.tool.call(queueGo('epic'))
  await $.turn.complete(turnEnd)

  expect(w.events).toEqual(['clear'])
})

test('a queued go counts for the arm it was sent under only: a later arm with no send of its own clears', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  t3Thread(on)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.tool.call(queueGo('epic'))
  await $.turn.complete(turnEnd)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.completed).toEqual([
    { ...NEXT_ARM, phase: 'complete', continuedElsewhere: true },
    { ...NEXT_ARM, phase: 'complete' },
  ])
  expect(w.events).toEqual(['clear'])
})

test('a queued go sent before the arm was replaced does not mark the new arm', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  t3Thread(on)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.tool.call(queueGo('epic'))
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.completed).toEqual([{ ...NEXT_ARM, phase: 'complete' }])
  expect(w.events).toEqual(['clear'])
})

test('a queued go is matched against the arm it was sent under, not one that replaced it while T3 answered', plugins, async ($, on) => {
  const w = world(on, GO_KID, inT3)
  const { promise: sendReached, resolve: reachSend } = Promise.withResolvers<void>()
  const { promise: sendAnswered, resolve: answerSend } = Promise.withResolvers<void>()
  on('tool.call', { tool: T3_SEND }, async () => {
    reachSend()
    await sendAnswered
    return { result: {} }
  })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  const sending = $.tool.call(queueGo('kid'))
  await sendReached
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  answerSend()
  await sending
  await $.turn.complete(turnEnd)

  expect(w.completed).toEqual([{ mode: 'go', slug: 'kid', sessionId: 'session-1', typed: true, phase: 'complete' }])
  expect(w.events.filter(event => !event.startsWith('log: '))).toEqual(['clear'])
})

const unknownThread = {
  'outside T3, where there is no t3-code server': (on: Parameters<typeof world>[0]) => world(on, {}, { cwd: CWD }),
  'when t3_thread_list answers with an error': (on: Parameters<typeof world>[0]) => world(on, {}, { cwd: CWD, t3: 'fails' }),
  'when t3_thread_list names no calling thread': (on: Parameters<typeof world>[0]) => world(on, {}, { ...inT3, thread: null }),
}

for (const [what, start] of Object.entries(unknownThread)) {
  test(`a queued go ${what} cannot be told to run in this thread: the session clears`, plugins, async ($, on) => {
    const w = start(on)
    t3Thread(on)

    await $.session.start(sdkStart)
    await $.command.run({ command: 'ledger:next', args: '' })
    const answer = await $.tool.call(queueGo('epic'))
    await $.turn.complete(turnEnd)

    expect(answer.deny).toBeUndefined()
    expect(w.completed).toEqual([{ ...NEXT_ARM, phase: 'complete' }])
    expect(w.events).toEqual(['clear'])
  })
}

// the go the add-on queues

const engine = { plugins: [LEDGER, MCP_TOOL_HOOKS] }
const GO_ARM = { mode: 'go', slug: 'kid', sessionId: 'session-1', typed: true } as const
const SEND_GO_KID = { server: 't3-code', tool: 't3_thread_send', args: { threadId: THREAD, message: 'go kid', mode: 'queue', freshContext: true } }
const sends = (w: ReturnType<typeof world>) => w.mcpCalls.filter(({ tool }) => tool === 't3_thread_send')

test('a typed /ledger:go in a T3 thread whose model queued nothing has the add-on queue go <slug> in a fresh run of the thread, so the session does not clear', engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, send: 'queues' })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([SEND_GO_KID])
  expect(w.completed).toEqual([{ ...GO_ARM, phase: 'complete', continuedElsewhere: true }])
  expect(w.events).toEqual([])
})

test('the go the add-on queued counts for its own arm only: a later typed /ledger:next with nothing queued clears', engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, send: 'queues' })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.completed).toEqual([
    { ...GO_ARM, phase: 'complete', continuedElsewhere: true },
    { ...NEXT_ARM, phase: 'complete' },
  ])
  expect(w.events).toEqual(['clear'])
})

test('a typed /ledger:go whose model already queued go <slug> gets no second send from the add-on', engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, send: 'queues' })
  t3Thread(on)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.tool.call(queueGo('kid'))
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([])
  expect(w.completed).toEqual([{ ...GO_ARM, phase: 'complete', continuedElsewhere: true }])
  expect(w.events).toEqual([])
})

const logs = (w: ReturnType<typeof world>) => w.events.filter(event => event.startsWith('log: '))

for (const [what, send, why] of [
  ['refuses', undefined, /no reply|refus|denied|unexpected T3 call/i],
  ['answers with an error', 'errors', /error|fail/i],
] as const) {
  test(`a go the add-on queues that T3 ${what} continues nothing, so the session clears, and a log line says why and how to queue it`, engine, async ($, on) => {
    const w = world(on, GO_KID, { ...inT3, send })

    await $.session.start(sdkStart)
    await $.command.run({ command: 'ledger:go', args: 'kid' })
    await $.turn.complete(turnEnd)

    expect(sends(w)).toEqual([SEND_GO_KID])
    expect(w.completed).toEqual([{ ...GO_ARM, phase: 'complete' }])
    expect(w.events.at(-1)).toBe('clear')
    expect(logs(w)).toHaveLength(1)
    const [line = ''] = logs(w)
    expect(line).toMatch(why)
    for (const part of ['t3_thread_send', '"go kid"', '"queue"', 'freshContext true']) expect(line).toContain(part)
  })
}

test("a go the add-on queues that T3 answers with an error carries T3's error text in the log line", engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, send: { error: 'boom-reason' } })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([SEND_GO_KID])
  expect(w.completed).toEqual([{ ...GO_ARM, phase: 'complete' }])
  expect(w.events.at(-1)).toBe('clear')
  expect(logs(w)).toHaveLength(1)
  expect(logs(w)[0]).toContain('boom-reason')
})

test("a go the add-on queues that T3 answers with structuredContent.message and text detail keeps both in the log line", engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, send: { error: 'boom-detail', structuredContent: { message: 'Request failed' } } })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([SEND_GO_KID])
  expect(w.completed).toEqual([{ ...GO_ARM, phase: 'complete' }])
  expect(w.events.at(-1)).toBe('clear')
  expect(logs(w)).toHaveLength(1)
  expect(logs(w)[0]).toContain('Request failed')
  expect(logs(w)[0]).toContain('boom-detail')
})

test("a go the add-on queues that T3 answers with equal structuredContent.message and text content does not duplicate the text", engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, send: { error: 'Request failed', structuredContent: { message: 'Request failed' } } })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(logs(w)).toHaveLength(1)
  expect(logs(w)[0]?.match(/Request failed/g)).toHaveLength(1)
})

const noThread = {
  'outside T3, where there is no t3-code server': [{ cwd: CWD }, /t3-code/],
  'when t3_thread_list answers with an error': [{ cwd: CWD, t3: 'fails' }, /t3_thread_list/],
  'when t3_thread_list names no calling thread': [{ ...inT3, thread: null }, /no calling thread/i],
} as const

for (const [what, [where, why]] of Object.entries(noThread)) {
  test(`a typed /ledger:go ${what} has the add-on queue nothing: the session clears, and a log line says why`, engine, async ($, on) => {
    const w = world(on, GO_KID, { ...where, send: 'queues' })

    await $.session.start(sdkStart)
    await $.command.run({ command: 'ledger:go', args: 'kid' })
    await $.turn.complete(turnEnd)

    expect(sends(w)).toEqual([])
    expect(w.completed).toEqual([{ ...GO_ARM, phase: 'complete' }])
    expect(w.events.at(-1)).toBe('clear')
    expect(logs(w)).toHaveLength(1)
    expect(logs(w)[0]).toContain('go kid')
    expect(logs(w)[0]).toMatch(why)
  })
}

test('a typed /ledger:go whose queued record cannot be read still has the add-on queue go <slug>, so the session does not clear', engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, send: 'queues' })
  failQueued(on, 'get')

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([SEND_GO_KID])
  expect(w.completed).toEqual([{ ...GO_ARM, phase: 'complete', continuedElsewhere: true }])
  expect(w.events).toEqual([])
})

test('a continue: typed line in go.md with no typed arm behind it writes a log line saying the queue instruction was left out', plugins, async ($, on) => {
  const w = world(on, {}, { cwd: CWD })

  await $.skill.prompt({ skill: 'ledger:go', text: body('task: kid\nledger: epic\ncontinue: typed') })

  expect(logs(w)).toHaveLength(1)
  expect(logs(w)[0]).toContain('/ledger:go')
  expect(logs(w)[0]).toMatch(/no typed/i)
})

test('a continue: typed line in go.md whose arm cannot be read writes a log line saying why the queue instruction was left out', plugins, async ($, on) => {
  const w = world(on, {}, { cwd: CWD })
  on('state.get', { plugin: 'ledger', key: 'armed' }, async () => ({ deny: 'state store unreadable' }))

  const { text } = await $.skill.prompt({ skill: 'ledger:go', text: body('task: kid\nledger: epic\ncontinue: typed') })

  expect(text).toBe(body('task: kid\nledger: epic\ncontinue: typed'))
  expect(logs(w)).toHaveLength(1)
  expect(logs(w)[0]).toContain('state store unreadable')
})

test('a /ledger:go with a person at the prompt has the add-on queue nothing: the session clears', engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, send: 'queues' })

  await $.session.start(terminalStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([])
  expect(w.events).toEqual(['clear'])
})

test('a typed /ledger:go that makes a new task has the add-on queue nothing, as go.md may not make it: the session clears, and a log line says why', engine, async ($, on) => {
  const w = world(on, { 'go kid --session session-1 --json': ran(2, JSON.stringify({ ok: false, error: 'no task kid' })) }, { ...inT3, send: 'queues' })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([])
  expect(w.events.at(-1)).toBe('clear')
  expect(logs(w)).toHaveLength(1)
  expect(logs(w)[0]).toMatch(/new task/)
})

test('a typed /ledger:next has the add-on queue nothing, as only a typed /ledger:go is continued by the add-on', engine, async ($, on) => {
  const w = world(on, {}, { ...inT3, send: 'queues' })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([])
  expect(w.events).toEqual(['clear'])
})

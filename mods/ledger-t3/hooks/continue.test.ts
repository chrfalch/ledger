import { type Engine, expect, mock, test } from 'claude-code/testing'

import { LEDGER, MCP_TOOL_HOOKS, ran, sdkStart, started, terminalStart, THREAD, turnEnd, world, worktreeOf } from './fake-ledger.test-helper'
import { queueInstruction } from './instructions'

// With no person at the prompt, the ledger mod's markdown tells the model to queue `go <slug>` in a fresh run of this T3
// thread, and the ledger mod does not clear. When the turn end completes the arm of a typed /ledger:go whose go the model
// did not queue, the add-on queues it.

const CWD = worktreeOf('epic')
const T3_SEND = 'mcp__t3-code__t3_thread_send'
const queueGo = (slug: string) => ({ tool: T3_SEND, threadId: THREAD, message: `go ${slug}`, mode: 'queue', freshContext: true }) as const
const GO_KID = { 'go kid --session session-1 --json': started('kid') }
const NEXT_ARM = { mode: 'next', slug: 'epic', previous: { slug: 'epic', worktree: CWD }, typed: true }
const GO_ARM = { mode: 'go', slug: 'kid', sessionId: 'session-1', typed: true } as const
const plugins = { plugins: [LEDGER] }
const engine = { plugins: [LEDGER, MCP_TOOL_HOOKS] }
const inT3 = { cwd: CWD, t3: 'renames' } as const
const SEND_GO_KID = { server: 't3-code', tool: 't3_thread_send', args: { threadId: THREAD, message: 'go kid', mode: 'queue', freshContext: true } }
/** Each t3_thread_send the add-on made itself. */
const sends = (w: ReturnType<typeof world>) => w.mcpCalls.filter(({ tool }) => tool === 't3_thread_send')
const logs = (w: ReturnType<typeof world>) => w.events.filter(event => event.startsWith('log: '))

/** Stands for T3's MCP server, which queues the message and answers at once. */
const t3Thread = (on: Parameters<typeof world>[0]) => on('tool.call', { tool: T3_SEND }, async () => ({ result: {} }))

/** The body of a command's markdown as the engine expands it, with the ledger mod's arguments in its block. */
const body = (args: string | undefined) => `The ledger hook passed:\n\n\`\`\`\n${args ?? ''}\n\`\`\`\n\n4. End your reply.`

// the queue instruction

/** The line the ledger mod writes under continue: typed, which tells the model that the operator types go <slug>. */
const typeGo = (slug: string) => `Nothing starts the new session by itself, so your last line tells the operator to run /clear, then type: go ${slug}`

for (const [command, slug, replies] of [['ledger:go', 'kid', GO_KID], ['ledger:next', 'epic', {}]] as const) {
  test(`/${command} with no person at the prompt swaps the ledger mod's type-go line under continue: typed for the instruction to queue go ${slug} in a fresh run of this thread`, plugins, async ($, on) => {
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
    expect(text).not.toContain(typeGo(slug))
    expect(text.replace(instruction, typeGo(slug))).toBe(body(w.markdown()?.args))
  })
}

test('each continue: typed line gets the queue instruction, in place of the type-go line under it or, with none there, inserted under it', plugins, async ($, on) => {
  world(on, {}, { cwd: CWD })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  const args = ['continue: typed', typeGo('epic'), 'between', 'continue: typed', typeGo('epic'), 'continue: typed', 'after'].join('\n')
  const { text } = await $.skill.prompt({ skill: 'ledger:next', text: body(args) })

  const instruction = queueInstruction('epic')
  expect(text).toBe(body(['continue: typed', instruction, 'between', 'continue: typed', instruction, 'continue: typed', instruction, 'after'].join('\n')))
})

test('a type-go line that is not right under a continue: typed line stays', plugins, async ($, on) => {
  world(on, {}, { cwd: CWD })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  const { text } = await $.skill.prompt({ skill: 'ledger:next', text: body(['continue: typed', 'first', typeGo('epic')].join('\n')) })

  expect(text).toBe(body(['continue: typed', queueInstruction('epic'), 'first', typeGo('epic')].join('\n')))
})

/** The text of the row a typed command leaves in the conversation, with the arguments the command.run hooks left it. */
const commandText = (command: string, args: string) =>
  `<command-message>${command}</command-message>\n<command-name>/${command}</command-name>\n<command-args>${args}</command-args>`

/** Appends a user row of `text` that came in by `door`, and gives back its text as stored. */
async function append($: Engine, text: string, door: 'command' | 'prompt' = 'command') {
  const { message } = await $.session.append({ door, origin: { kind: 'composer' }, uuid: 'row-1', message: { type: 'user', role: 'user', content: [{ type: 'text', text }] } })
  return message?.content.map(block => block.text).join('')
}

for (const [command, args, slug, replies] of [['ledger:go', 'kid', 'kid', GO_KID], ['ledger:next', '', 'epic', {}]] as const) {
  test(`/${command} with no person at the prompt swaps the type-go line in the arguments the model reads for the instruction to queue go ${slug}`, plugins, async ($, on) => {
    const w = world(on, replies, { cwd: CWD })

    await $.session.start(sdkStart)
    await $.command.run({ command, args })
    const typed = commandText(command, w.markdown()?.args ?? '')
    const text = await append($, typed)

    expect(typed).toContain(`continue: typed\n${typeGo(slug)}`)
    expect(text).not.toContain(typeGo(slug))
    expect(text).toBe(typed.replace(typeGo(slug), queueInstruction(slug)))
  })
}

test('the arguments of /ledger:next in a session with a person at the prompt stay as they were', plugins, async ($, on) => {
  world(on, {}, { cwd: CWD })

  await $.session.start(terminalStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  const typed = commandText('ledger:next', `continue: typed\n${typeGo('epic')}`)

  expect(await append($, typed)).toBe(typed)
})

test('a row that is not a command keeps a type-go line, even with a typed arm', plugins, async ($, on) => {
  world(on, {}, { cwd: CWD })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  const typed = commandText('ledger:next', `continue: typed\n${typeGo('epic')}`)

  expect(await append($, typed, 'prompt')).toBe(typed)
})

test('the row of another command keeps a type-go line, even with a typed arm', plugins, async ($, on) => {
  world(on, {}, { cwd: CWD })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  const typed = commandText('other:thing', `continue: typed\n${typeGo('epic')}`)

  expect(await append($, typed)).toBe(typed)
})

const armUnreadable = (on: Parameters<typeof world>[0]) => on('state.get', { plugin: 'ledger', key: 'armed' }, async () => ({ deny: 'state store unreadable' }))

for (const [command, args, slug] of [['ledger:go', 'task: kid\nledger: epic\n', 'kid'], ['ledger:next', '', 'epic']] as const) {
  test(`the row of /${command} whose arm cannot be read still has the type-go line swapped for the instruction to queue the go that line names`, plugins, async ($, on) => {
    world(on, {}, { cwd: CWD })
    armUnreadable(on)
    const typed = commandText(command, `${args}continue: typed\n${typeGo(slug)}`)

    expect(await append($, typed)).toBe(typed.replace(typeGo(slug), queueInstruction(slug)))
  })
}

test('the row of another command keeps a type-go line when the arm cannot be read', plugins, async ($, on) => {
  world(on, {}, { cwd: CWD })
  armUnreadable(on)
  const typed = commandText('other:thing', `continue: typed\n${typeGo('epic')}`)

  expect(await append($, typed)).toBe(typed)
})

test('the row of /ledger:go keeps a type-go line that names a task whose slug only starts with the armed one', plugins, async ($, on) => {
  world(on, GO_KID, { cwd: CWD })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  const typed = commandText('ledger:go', `task: kid-two\nledger: epic\ncontinue: typed\n${typeGo('kid-two')}`)

  expect(await append($, typed)).toBe(typed)
})

// /ledger:go after /ledger:next in one turn: the go is the current arming, and the next's arm was replaced.

test('the row of /ledger:next whose arm cannot be read keeps its type-go line when the current arming is a /ledger:go', plugins, async ($, on) => {
  world(on, GO_KID, { cwd: CWD })
  armUnreadable(on)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  const typed = commandText('ledger:next', `continue: typed\n${typeGo('epic')}`)

  expect(await append($, typed)).toBe(typed)
})

test('a continue: typed line whose arm cannot be read gets the instruction to queue the go of the current arming, not of the replaced arm its type-go line names', plugins, async ($, on) => {
  world(on, GO_KID, { cwd: CWD })
  armUnreadable(on)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  const { text } = await $.skill.prompt({ skill: 'ledger:next', text: body(['continue: typed', typeGo('epic')].join('\n')) })

  expect(text).toBe(body(['continue: typed', queueInstruction('kid')].join('\n')))
})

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

test('/ledger:next with no person at the prompt, after the model queued go <slug> in a fresh T3 run, hands on its completed arm as the ledger mod wrote it, and the session does not clear', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  t3Thread(on)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.tool.call(queueGo('epic'))
  await $.turn.complete(turnEnd)

  expect(w.armed).toEqual([NEXT_ARM])
  expect(w.completed).toEqual([{ ...NEXT_ARM, phase: 'complete' }])
  expect(w.events).toEqual([])
})

test('a queued go is still matched to this thread when t3_thread_list answers with its JSON text block only', engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, listedAs: 'text', send: 'queues' })
  t3Thread(on)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.tool.call(queueGo('kid'))
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([])
})

test('a typed /ledger:go whose turn is cut short with nothing queued still has the add-on queue go <slug>, as the ledger mod completes its arm all the same', engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, send: 'queues' })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete({ ...turnEnd, reason: 'aborted', isAborted: true })

  expect(sends(w)).toEqual([SEND_GO_KID])
  expect(w.completed).toEqual([{ ...GO_ARM, phase: 'complete' }])
  expect(w.events).toEqual([])
})

test('a queued go reaches T3 once, and the model reads what T3 answered', plugins, async ($, on) => {
  world(on, {}, inT3)
  let sent = 0
  on('tool.call', { tool: T3_SEND }, async () => {
    sent += 1
    return { result: { queued: true } }
  })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  const answer = await $.tool.call(queueGo('epic'))

  expect(sent).toBe(1)
  expect(answer.result).toEqual({ queued: true })
})

test('a typed /ledger:go whose model already queued go <slug> gets no second send from the add-on, and its completed arm is handed on as the ledger mod wrote it', engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, send: 'queues' })
  t3Thread(on)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.tool.call(queueGo('kid'))
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([])
  expect(w.completed).toEqual([{ ...GO_ARM, phase: 'complete' }])
  expect(w.events).toEqual([])
})

const notTheQueuedGo = {
  'another slug': { ...queueGo('other') },
  'no fresh context': { ...queueGo('kid'), freshContext: false },
  'mode auto': { ...queueGo('kid'), mode: 'auto' },
  'a subagent': { ...queueGo('kid'), agentId: 'a1' },
  'another thread': { ...queueGo('kid'), threadId: 'thread-2' },
} as const

for (const [what, send] of Object.entries(notTheQueuedGo)) {
  test(`a T3 send with ${what} is no queued go: the add-on still queues go <slug> itself at the completed arm`, engine, async ($, on) => {
    const w = world(on, GO_KID, { ...inT3, send: 'queues' })
    t3Thread(on)

    await $.session.start(sdkStart)
    await $.command.run({ command: 'ledger:go', args: 'kid' })
    await $.tool.call(send)
    await $.turn.complete(turnEnd)

    expect(sends(w)).toEqual([SEND_GO_KID])
  })
}

for (const [what, answer] of [['refuses', { deny: 'no such thread' }], ['answers with an error', { result: { error: 'thread busy' }, isError: true }]] as const) {
  test(`a queued go T3 ${what} queues nothing, so the add-on queues go <slug> itself at the completed arm`, engine, async ($, on) => {
    const w = world(on, GO_KID, { ...inT3, send: 'queues' })
    on('tool.call', { tool: T3_SEND }, async () => answer)

    await $.session.start(sdkStart)
    await $.command.run({ command: 'ledger:go', args: 'kid' })
    await $.tool.call(queueGo('kid'))
    await $.turn.complete(turnEnd)

    expect(sends(w)).toEqual([SEND_GO_KID])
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

test('a queued go counts for the arm it was sent under only: a later typed /ledger:go of the same task with no send of its own has the add-on queue it', engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, send: 'queues' })
  t3Thread(on)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.tool.call(queueGo('kid'))
  await $.turn.complete(turnEnd)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([SEND_GO_KID])
  expect(w.completed).toEqual([
    { ...GO_ARM, phase: 'complete' },
    { ...GO_ARM, phase: 'complete' },
  ])
})

test('a queued go sent under an earlier arming, before a later write of the arm, does not keep the add-on from queueing go <slug> at the completed arm', engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, send: 'queues' })
  t3Thread(on)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.tool.call(queueGo('kid'))
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([SEND_GO_KID])
})

test('a queued go is matched against the arm it was sent under, not one that replaced it while T3 answered', engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, send: 'queues' })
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

  expect(sends(w)).toEqual([SEND_GO_KID])
  expect(w.completed).toEqual([{ ...GO_ARM, phase: 'complete' }])
})

test('a queued go that T3 answers only after a later arming of the same task does not count for that arming, which queued nothing, so the add-on queues it', engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, send: 'queues' })
  const { promise: sendReached, resolve: reachSend } = Promise.withResolvers<void>()
  const { promise: sendAnswered, resolve: answerSend } = Promise.withResolvers<void>()
  on('tool.call', { tool: T3_SEND }, async () => {
    reachSend()
    await sendAnswered
    return { result: {} }
  })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  const sending = $.tool.call(queueGo('kid'))
  await sendReached
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  answerSend()
  await sending
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([SEND_GO_KID])
  expect(w.completed).toEqual([{ ...GO_ARM, phase: 'complete' }])
})

const noThread = {
  'outside T3, where there is no t3-code server': [{ cwd: CWD }, /t3-code/],
  'when t3_thread_list answers with an error': [{ cwd: CWD, t3: 'fails' }, /t3_thread_list/],
  'when t3_thread_list names no calling thread': [{ ...inT3, thread: null }, /no calling thread/i],
} as const

for (const [what, [where, why]] of Object.entries(noThread)) {
  test(`a queued go ${what} cannot be told to run in this thread, so the add-on tries to queue go <slug> itself, and a log line says why it could not`, engine, async ($, on) => {
    const w = world(on, GO_KID, { ...where, send: 'queues' })
    t3Thread(on)

    await $.session.start(sdkStart)
    await $.command.run({ command: 'ledger:go', args: 'kid' })
    const answer = await $.tool.call(queueGo('kid'))
    await $.turn.complete(turnEnd)

    expect(answer.deny).toBeUndefined()
    expect(sends(w)).toEqual([])
    expect(logs(w)).toHaveLength(1)
    expect(logs(w)[0]).toContain('go kid')
    expect(logs(w)[0]).toMatch(why)
  })
}

// the go the add-on queues

test('a typed /ledger:go in a T3 thread whose model queued nothing has the add-on queue go <slug> in a fresh run of the thread, and its completed arm is handed on as the ledger mod wrote it', engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, send: 'queues' })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([SEND_GO_KID])
  expect(w.completed).toEqual([{ ...GO_ARM, phase: 'complete' }])
  expect(w.events).toEqual([])
})

test('the go the add-on queued counts for its own arm only: a later typed /ledger:go with nothing queued gets one of its own', engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, send: 'queues' })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([SEND_GO_KID, SEND_GO_KID])
})

test('a typed /ledger:go whose completed arm cannot be written still has the add-on queue go <slug>, as it sends before the write', engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, send: 'queues' })
  on('state.set', { plugin: 'ledger', key: 'armed' }, async (_, e, next) => (e.value !== null && 'phase' in e.value ? { deny: 'state store unwritable' } : next(e)))

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([SEND_GO_KID])
})

for (const [what, send, why] of [
  ['refuses', undefined, /no reply|refus|denied|unexpected T3 call/i],
  ['answers with an error', 'errors', /error|fail/i],
] as const) {
  test(`a go the add-on queues that T3 ${what} continues nothing, and a log line says why and how to queue it`, engine, async ($, on) => {
    const w = world(on, GO_KID, { ...inT3, send })

    await $.session.start(sdkStart)
    await $.command.run({ command: 'ledger:go', args: 'kid' })
    await $.turn.complete(turnEnd)

    expect(sends(w)).toEqual([SEND_GO_KID])
    expect(w.completed).toEqual([{ ...GO_ARM, phase: 'complete' }])
    const [line = '', ...rest] = w.events
    expect(rest).toEqual([])
    expect(line).toStartWith('log: ')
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
  expect(w.events).toEqual(logs(w))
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
  expect(w.events).toEqual(logs(w))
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

for (const [what, [where, why]] of Object.entries(noThread)) {
  test(`a typed /ledger:go ${what} has the add-on queue nothing, and a log line says why`, engine, async ($, on) => {
    const w = world(on, GO_KID, { ...where, send: 'queues' })

    await $.session.start(sdkStart)
    await $.command.run({ command: 'ledger:go', args: 'kid' })
    await $.turn.complete(turnEnd)

    expect(sends(w)).toEqual([])
    expect(w.completed).toEqual([{ ...GO_ARM, phase: 'complete' }])
    expect(w.events).toEqual(logs(w))
    expect(logs(w)).toHaveLength(1)
    expect(logs(w)[0]).toContain('go kid')
    expect(logs(w)[0]).toMatch(why)
  })
}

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

test('a continue: typed line in go.md whose arm cannot be read still has the type-go line under it swapped for the instruction to queue the go it names', plugins, async ($, on) => {
  world(on, {}, { cwd: CWD })
  on('state.get', { plugin: 'ledger', key: 'armed' }, async () => ({ deny: 'state store unreadable' }))
  const args = ['task: kid', 'ledger: epic', 'continue: typed', typeGo('kid')].join('\n')

  const { text } = await $.skill.prompt({ skill: 'ledger:go', text: body(args) })

  expect(text).toBe(body(args.replace(typeGo('kid'), queueInstruction('kid'))))
})

test('a /ledger:go with a person at the prompt has the add-on queue nothing: the session clears', engine, async ($, on) => {
  const w = world(on, GO_KID, { ...inT3, send: 'queues' })

  await $.session.start(terminalStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([])
  expect(w.events).toEqual(['clear'])
})

test('a typed /ledger:go that makes a new task has the add-on queue nothing, as go.md may not make it, and a log line says why', engine, async ($, on) => {
  const w = world(on, { 'go kid --session session-1 --json': ran(2, JSON.stringify({ ok: false, error: 'no task kid' })) }, { ...inT3, send: 'queues' })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([])
  expect(w.events).toEqual(logs(w))
  expect(logs(w)).toHaveLength(1)
  expect(logs(w)[0]).toMatch(/new task/)
})

test('a typed /ledger:next has the add-on queue nothing, as only a typed /ledger:go is continued by the add-on', engine, async ($, on) => {
  const w = world(on, {}, { ...inT3, send: 'queues' })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(sends(w)).toEqual([])
  expect(w.events).toEqual([])
})

// the log file

const HOME = '/home/operator'
const LOG_FILE = `${HOME}/.claude/ledger-t3.log`
const NOW = '2026-12-07T10:00:00.000Z'

test('each ledger-t3 log line is also appended to ~/.claude/ledger-t3.log, after its ISO time and a tab', plugins, async ($, on) => {
  const files = { [LOG_FILE]: 'earlier\n' }
  const w = world(on, {}, { cwd: CWD, home: HOME, files })
  mock.clock(on, { now: Date.parse(NOW) })
  armUnreadable(on)

  await $.skill.prompt({ skill: 'ledger:go', text: body('continue: typed') })
  await $.skill.prompt({ skill: 'ledger:next', text: body('continue: typed') })

  const shown = logs(w).map(line => line.slice('log: '.length))
  expect(shown).toHaveLength(2)
  expect(files[LOG_FILE]).toBe(`earlier\n${shown.map(line => `${NOW}\t${line}\n`).join('')}`)
})

test('a log line starts ~/.claude/ledger-t3.log when there is none yet', plugins, async ($, on) => {
  const files: Record<string, string> = {}
  const w = world(on, {}, { cwd: CWD, home: HOME, files })
  mock.clock(on, { now: Date.parse(NOW) })
  armUnreadable(on)

  await $.skill.prompt({ skill: 'ledger:go', text: body('continue: typed') })

  expect(files[LOG_FILE]).toBe(`${NOW}\t${logs(w)[0]?.slice('log: '.length)}\n`)
})

test('a log file that cannot be written loses its line, but the line is still shown and the prompt goes on', plugins, async ($, on) => {
  const refused: (string | undefined)[] = []
  on('fs.write', { path: LOG_FILE }, async (_, e, next) => {
    const written = await next(e)
    refused.push(written.deny)
    return written
  })
  const w = world(on, {}, { cwd: CWD, home: HOME, missing: [`${HOME}/.claude`] })
  mock.clock(on, { now: Date.parse(NOW) })
  armUnreadable(on)

  const { text } = await $.skill.prompt({ skill: 'ledger:go', text: body('continue: typed') })

  expect(refused).toEqual([`ENOENT: no such file or directory, open '${LOG_FILE}'`])
  expect(text).toBe(body('continue: typed'))
  expect(logs(w)).toHaveLength(1)
})

const timed = (line: string) => `${NOW}\t${line}`
const numbered = (count: number) => Array.from({ length: count }, (_, at) => timed(`line ${at + 1}`))

for (const [before, kept] of [
  [999, numbered(999)],
  [1000, numbered(1000).slice(1)],
] as const) {
  test(`a log file of ${before} lines keeps its newest ${kept.length} and the new line, ${kept.length + 1} lines in all`, plugins, async ($, on) => {
    const files = { [LOG_FILE]: `${numbered(before).join('\n')}\n` }
    const w = world(on, {}, { cwd: CWD, home: HOME, files })
    mock.clock(on, { now: Date.parse(NOW) })
    armUnreadable(on)

    await $.skill.prompt({ skill: 'ledger:go', text: body('continue: typed') })

    expect(files[LOG_FILE]).toBe(`${[...kept, timed(logs(w)[0]?.slice('log: '.length) ?? '')].join('\n')}\n`)
  })
}

test('a log line that spans two lines counts as two of the 1000 the file keeps', plugins, async ($, on) => {
  const files = { [LOG_FILE]: `${numbered(999).join('\n')}\n` }
  world(on, {}, { cwd: CWD, home: HOME, files })
  mock.clock(on, { now: Date.parse(NOW) })
  on('state.get', { plugin: 'ledger', key: 'armed' }, async () => ({ deny: 'state store\nunreadable' }))

  await $.skill.prompt({ skill: 'ledger:go', text: body('continue: typed') })

  const lines = (files[LOG_FILE] ?? '').split('\n')
  expect(lines.at(-1)).toBe('')
  expect(lines).toHaveLength(1001)
  expect(lines[0]).toBe(timed('line 2'))
  expect(lines.at(-2)).toMatch(/^unreadable/)
})

for (const why of ['EACCES: permission denied', 'ENOENT: no such file or directory']) {
  test(`a log file that exists but cannot be read (${why}) is left as it was`, plugins, async ($, on) => {
    const files = { [LOG_FILE]: 'earlier\n' }
    on('fs.read', { path: LOG_FILE }, async () => ({ deny: why }))
    world(on, {}, { cwd: CWD, home: HOME, files })
    mock.clock(on, { now: Date.parse(NOW) })
    armUnreadable(on)

    await $.skill.prompt({ skill: 'ledger:go', text: body('continue: typed') })

    expect(files[LOG_FILE]).toBe('earlier\n')
  })
}

/** The lines of the log file, without their time. */
const fileLines = (files: Record<string, string>) =>
  (files[LOG_FILE] ?? '')
    .split('\n')
    .filter(line => line !== '')
    .map(line => line.slice(line.indexOf('\t') + 1))

test('the turn end writes to the log file, not the screen, that the model queued go <slug> for a completed typed arm', plugins, async ($, on) => {
  const files: Record<string, string> = {}
  const w = world(on, {}, { ...inT3, home: HOME, files })
  mock.clock(on, { now: Date.parse(NOW) })
  t3Thread(on)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.tool.call(queueGo('epic'))
  await $.turn.complete(turnEnd)

  expect(w.events).toEqual([])
  const [line = '', ...rest] = fileLines(files)
  expect(rest).toEqual([])
  expect(line).toContain('/ledger:next epic')
  expect(line).toContain('the model queued "go epic"')
})

test('the turn end writes to the log file, not the screen, that ledger-t3 queued go <slug> itself for a completed typed arm', engine, async ($, on) => {
  const files: Record<string, string> = {}
  const w = world(on, GO_KID, { ...inT3, send: 'queues', home: HOME, files })
  mock.clock(on, { now: Date.parse(NOW) })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(w.events).toEqual([])
  const [line = '', ...rest] = fileLines(files)
  expect(rest).toEqual([])
  expect(line).toContain('/ledger:go kid')
  expect(line).toContain('ledger-t3 queued "go kid"')
})

test('the turn end writes to the log file, not the screen, that nothing queued go <slug> for a completed typed arm', plugins, async ($, on) => {
  const files: Record<string, string> = {}
  const w = world(on, {}, { ...inT3, home: HOME, files })
  mock.clock(on, { now: Date.parse(NOW) })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.events).toEqual([])
  const [line = '', ...rest] = fileLines(files)
  expect(rest).toEqual([])
  expect(line).toContain('/ledger:next epic')
  expect(line).toContain('neither the model nor ledger-t3 queued "go epic"')
})

test('a completed typed arm whose write is refused still gets its line in the log file, which does not wait on the write', plugins, async ($, on) => {
  const files: Record<string, string> = {}
  world(on, {}, { ...inT3, home: HOME, files })
  mock.clock(on, { now: Date.parse(NOW) })
  t3Thread(on)
  on('state.set', { plugin: 'ledger', key: 'armed' }, async (_, e, next) => (e.value !== null && 'phase' in e.value ? { deny: 'state store unwritable' } : next(e)))

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.tool.call(queueGo('epic'))
  await $.turn.complete(turnEnd)

  const [line = '', ...rest] = fileLines(files)
  expect(rest).toEqual([])
  expect(line).toContain('the model queued "go epic"')
})

test('a completed typed arm whose write throws still gets its line in the log file', plugins, async ($, on) => {
  const files: Record<string, string> = {}
  world(on, {}, { ...inT3, home: HOME, files })
  mock.clock(on, { now: Date.parse(NOW) })
  t3Thread(on)
  // The host refuses a value that is no JSON data, so the write of the completed arm throws in each hook before this one.
  on('state.set', { plugin: 'ledger', key: 'armed' }, async (_, e, next) =>
    next(e.value !== null && 'phase' in e.value ? { ...e, value: Object.assign({ ...e.value }, { at: 1n }) } : e),
  )

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.tool.call(queueGo('epic'))
  await $.turn.complete(turnEnd)

  const [line = '', ...rest] = fileLines(files)
  expect(rest).toEqual([])
  expect(line).toContain('the model queued "go epic"')
})

test('two log lines written at once both reach ~/.claude/ledger-t3.log', plugins, async ($, on) => {
  const files = { [LOG_FILE]: 'earlier\n' }
  const w = world(on, {}, { cwd: CWD, home: HOME, files })
  mock.clock(on, { now: Date.parse(NOW) })
  armUnreadable(on)

  await Promise.all([$.skill.prompt({ skill: 'ledger:go', text: body('continue: typed') }), $.skill.prompt({ skill: 'ledger:next', text: body('continue: typed') })])

  const shown = logs(w).map(line => line.slice('log: '.length))
  expect(shown).toHaveLength(2)
  expect(fileLines(files).toSorted()).toEqual(['earlier', ...shown].toSorted())
})

test('a completed interactive arm leaves no line in the log file', plugins, async ($, on) => {
  const files: Record<string, string> = {}
  world(on, {}, { ...inT3, home: HOME, files })
  mock.clock(on, { now: Date.parse(NOW) })

  await $.session.start(terminalStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(fileLines(files)).toEqual([])
})

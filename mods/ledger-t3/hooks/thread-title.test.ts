import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { arrived, done, LEDGER, MAIN, ran, refused, session, sessionAt, task, titleAt, titled, turnEnd, UNTITLED, world, worktreeOf, type Reply } from './fake-ledger.test-helper'

// A session that knows no T3 thread of its own gives the calling thread the title the ledger mod gives the session: its
// task's slug. The title work runs after the hook that starts it, so no prompt, tool call or turn end waits on it.

const A = worktreeOf('alpha')
const B = worktreeOf('beta')
const ownTasks = { [sessionAt(A)]: session(A, task('alpha')), [sessionAt(B)]: session(B, task('beta')) }
const inMain = { [sessionAt(MAIN)]: session(MAIN, undefined, [task('beta')]) }
const resumeBeta = 'task arrive beta --resume --session session-1 --json'
const heldBeta = ran(3, JSON.stringify({ ok: false, error: 'held: session session-2' }))
const plugins = { plugins: [LEDGER] }

/** A session that knows no T3 thread of its own, as outside T3 or in a T3 Code that sets no T3CODE_THREAD_ID. */
function threadless(on: On, replies: Record<string, Reply>, options: Parameters<typeof world>[2]) {
  on('env.get', async () => ({ value: undefined }))
  return world(on, replies, options)
}

test('the turn that names the session also renames its thread, once per task', plugins, async ($, on) => {
  const w = threadless(on, ownTasks, { cwd: A, t3: 'renames' })

  await $.turn.complete(turnEnd)
  await w.settled()
  await $.turn.complete(turnEnd)
  await w.settled()
  w.enterWorktree(B)
  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.events).toEqual(['rename: alpha', 't3: alpha', 'rename: beta', 't3: beta'])
})

test('a thread rename that fails is tried again at the next turn end, and /rename is not', plugins, async ($, on) => {
  const w = threadless(on, ownTasks, { cwd: A, t3: 'fails' })

  await $.turn.complete(turnEnd)
  await w.settled()
  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.events).toEqual(['rename: alpha', 't3: alpha', 't3: alpha'])
})

test('a new session after a clear renames the thread again, though its title is the same', plugins, async ($, on) => {
  const w = threadless(on, ownTasks, { cwd: A, t3: 'renames' })

  await $.turn.complete(turnEnd)
  await w.settled()
  w.newSession('session-2')
  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.events).toEqual(['rename: alpha', 't3: alpha', 'rename: alpha', 't3: alpha'])
})

test('outside T3 Code the session is named as before, and nothing is logged', plugins, async ($, on) => {
  const w = threadless(on, ownTasks, { cwd: A })

  await $.turn.complete(turnEnd)
  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.events).toEqual(['rename: alpha'])
})

test('a go <slug> prompt that claims a task renames the thread once the prompt has gone on, and the turn end only runs /rename', plugins, async ($, on) => {
  const w = threadless(on, { ...inMain, [resumeBeta]: arrived('beta') }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })
  await w.settled()
  expect(w.events).toEqual(['submit: go beta', 't3: beta'])

  await $.turn.complete(turnEnd)
  await w.settled()
  expect(w.events).toEqual(['submit: go beta', 't3: beta', 'rename: beta'])
})

test('a turn end that keeps the session title gives it back to a thread a go <slug> prompt renamed', plugins, async ($, on) => {
  const w = threadless(on, { ...ownTasks, [resumeBeta]: arrived('beta') }, { cwd: A, t3: 'renames' })

  await $.turn.complete(turnEnd)
  await w.settled()
  await $.prompt.submit({ text: 'go beta' })
  await w.settled()
  await $.turn.complete(turnEnd)
  await w.settled()
  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.events).toEqual(['rename: alpha', 't3: alpha', 'submit: go beta', 't3: beta', 't3: alpha'])
})

test('a go <slug> prompt names the thread with the bare slug when the session cannot be read', plugins, async ($, on) => {
  const w = threadless(on, { [resumeBeta]: arrived('beta') }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })
  await w.settled()

  expect(w.events).toEqual(['submit: go beta', 't3: beta'])
})

test('a go <slug> prompt names the thread with the bare slug when the read of the session prints one but exits non-zero', plugins, async ($, on) => {
  const printed = ran(1, JSON.stringify({ ok: true, folder: MAIN, main: MAIN, own: false, ledgers: [task('beta', 'Beta task')] }))
  const w = threadless(on, { [sessionAt(MAIN)]: printed, [resumeBeta]: arrived('beta') }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })
  await w.settled()

  expect(w.events).toEqual(['submit: go beta', 't3: beta'])
})

test('a go <slug> prompt names the thread with the title the session lists for the task', plugins, async ($, on) => {
  const w = threadless(on, { [sessionAt(MAIN)]: session(MAIN, undefined, [task('beta', 'Beta task')]), [resumeBeta]: arrived('beta') }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })
  await w.settled()

  expect(w.events).toEqual(['submit: go beta', 't3: Beta task'])
})

for (const [name, reply] of [['held', heldBeta], ['failed', refused('no task beta')]] as const) {
  test(`a go <slug> prompt whose claim ${name} leaves the thread to the turn end`, plugins, async ($, on) => {
    const w = threadless(on, { ...inMain, [resumeBeta]: reply }, { cwd: MAIN, t3: 'renames' })

    await $.prompt.submit({ text: 'go beta' })
    await w.settled()

    expect(w.events).toEqual(['submit: go beta'])
  })
}

test('a go <slug> prompt in a session whose folder is gone still looks the session up, from the nearest folder above it', plugins, async ($, on) => {
  const w = threadless(on, { [sessionAt('/')]: session('/', undefined, [task('beta', 'Beta task')]), [resumeBeta]: arrived('beta') }, { cwd: MAIN, t3: 'renames', missing: [MAIN] })

  await $.prompt.submit({ text: 'go beta' })
  await w.settled()

  expect(w.events).toEqual(['submit: go beta', 't3: Beta task'])
})

const WORKTREES = `${MAIN}/.claude/worktrees`

test('a go <slug> prompt in a removed worktree looks up the nearest folder above it, not the removed one', plugins, async ($, on) => {
  const w = threadless(on, { [sessionAt(WORKTREES)]: session(WORKTREES, undefined, [task('beta', 'Beta task')]), [resumeBeta]: arrived('beta') }, { cwd: A, t3: 'renames', missing: [A] })

  await $.prompt.submit({ text: 'go beta' })
  await w.settled()

  expect(w.calls).toContainEqual(['session', WORKTREES, '--json'])
  expect(w.calls).not.toContainEqual(['session', A, '--json'])
  expect(w.events).toEqual(['submit: go beta', 't3: Beta task'])
})

test('a go <slug> prompt in a session whose folder is a regular file looks up the folder that holds it', plugins, async ($, on) => {
  const file = `${MAIN}/notes.txt`
  const w = threadless(on, { ...inMain, [sessionAt(file)]: session(file, undefined, [task('beta', 'Beta task')]), [resumeBeta]: arrived('beta') }, { cwd: file, t3: 'renames', files: { [file]: '' } })

  await $.prompt.submit({ text: 'go beta' })
  await w.settled()

  expect(w.calls).not.toContainEqual(['session', file, '--json'])
  expect(w.events).toEqual(['submit: go beta', 't3: beta'])
})

test('a go <slug> prompt whose session folder is a file with no folder above it to be found looks nothing up, and names the thread with the bare slug', plugins, async ($, on) => {
  const file = `${MAIN}/notes.txt`
  const w = threadless(
    on,
    { [sessionAt(file)]: session(file, undefined, [task('beta', 'Beta task')]), [resumeBeta]: arrived('beta') },
    { cwd: file, t3: 'renames', files: { [file]: '' }, missing: [MAIN, '/'] },
  )

  await $.prompt.submit({ text: 'go beta' })
  await w.settled()

  expect(w.calls).not.toContainEqual(['session', file, '--json'])
  expect(w.events).toEqual(['submit: go beta', 't3: beta'])
})

test('a go <slug> prompt in another task\'s worktree takes the claimed task\'s title from the main checkout', plugins, async ($, on) => {
  const w = threadless(on, { [sessionAt(A)]: session(A, task('alpha')), ...inMain, [resumeBeta]: arrived('beta') }, { cwd: A, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })
  await w.settled()

  expect(w.events).toEqual(['submit: go beta', 't3: beta'])
})

test('a go <slug> prompt in another task\'s worktree names the thread with the bare slug when the main checkout does not list it', plugins, async ($, on) => {
  const w = threadless(on, { [sessionAt(A)]: session(A, task('alpha')), [sessionAt(MAIN)]: session(MAIN, undefined, [task('alpha')]), [resumeBeta]: arrived('beta') }, { cwd: A, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })
  await w.settled()

  expect(w.events).toEqual(['submit: go beta', 't3: beta'])
})

test('the main agent\'s EnterWorktree renames the thread once the tool call has returned, and the turn end only runs /rename', plugins, async ($, on) => {
  const w = threadless(on, ownTasks, { cwd: A, t3: 'renames' })

  await $.tool.call({ tool: 'EnterWorktree', path: B })
  await w.settled()
  expect(w.events).toEqual(['t3: beta'])

  await $.turn.complete(turnEnd)
  await w.settled()
  expect(w.events).toEqual(['t3: beta', 'rename: beta'])
})

for (const [name, answer] of [['errors', { isError: true }], ['is denied', { deny: 'no worktree' }]] as const) {
  test(`an EnterWorktree that ${name} leaves the thread as it was`, plugins, async ($, on) => {
    const w = threadless(on, ownTasks, { cwd: A, t3: 'renames' })
    w.answerEnterWorktree(answer)

    await $.tool.call({ tool: 'EnterWorktree', path: B })
    await w.settled()

    expect(w.events).toEqual([])
  })
}

test('an agent\'s EnterWorktree leaves the thread as it was', plugins, async ($, on) => {
  const w = threadless(on, ownTasks, { cwd: A, t3: 'renames' })

  await $.tool.call({ tool: 'EnterWorktree', path: B, agentId: 'a1' })
  await w.settled()

  expect(w.events).toEqual([])
})

test('outside T3 Code an EnterWorktree and a go <slug> prompt rename nothing until the turn end', plugins, async ($, on) => {
  const w = threadless(on, { ...ownTasks, ...inMain, [resumeBeta]: arrived('beta') }, { cwd: MAIN })

  await $.prompt.submit({ text: 'go beta' })
  await $.tool.call({ tool: 'EnterWorktree', path: B })
  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.events).toEqual(['submit: go beta', 'rename: beta'])
})

// A session that cannot tell whether it runs in T3 renames no thread.

test('a session whose read of T3CODE_THREAD_ID fails renames no thread', plugins, async ($, on) => {
  on('env.get', async () => ({ deny: 'the environment cannot be read' }))
  const w = world(on, ownTasks, { cwd: A, t3: 'renames' })

  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.events).toEqual(['rename: alpha'])
})

// A parent's thread shows its slug, the title `ledger task title` computes for the thread and environment it runs in; the
// children it waits on are in the answer's `waits` alone. Its own hooks retitle it only when T3 shows another title.

const PARENT_THREAD = 'T-epic'
const HERE = 'env-desk'
const TITLE = titleAt(PARENT_THREAD, HERE)
const C1 = { thread: 'a1b2c3d4', task: 'c1', reason: 'step 2: Write the parser' }
const OLD = 'old'
const slugTitle = titled('epic', 'epic', [C1])
const aborted = { ...turnEnd, reason: 'aborted', isAborted: true } as const

/** A backlog parent's session in the main checkout, which owns no task there, in its T3 thread on this machine. */
function parentWorld(on: On, title: Reply, { shown = 'Plan the epic', cwd = MAIN, replies = {} }: { shown?: string; cwd?: string; replies?: Record<string, Reply> } = {}) {
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  return world(on, { [sessionAt(MAIN)]: session(MAIN), [TITLE]: title, ...replies }, { cwd, t3: 'renames', thread: PARENT_THREAD, here: HERE, titles: { [PARENT_THREAD]: shown } })
}

const parentTitles = (w: { events: string[] }) => w.events.filter(event => event.startsWith(`t3 ${PARENT_THREAD}:`))
const titleReads = (w: { calls: string[][] }) => w.calls.filter(([command, verb]) => command === 'task' && verb === 'title')

test("a backlog parent's turn end in the main checkout retitles its thread to its slug", plugins, async ($, on) => {
  const w = parentWorld(on, slugTitle)

  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.events).toEqual([`t3 ${PARENT_THREAD}: epic`])
  expect(w.titles[PARENT_THREAD]).toBe('epic')
})

test("the parent's thread is looked up by its own thread and environment, with a bounded read", plugins, async ($, on) => {
  const w = parentWorld(on, slugTitle)

  await $.prompt.submit({ text: 'how are the children doing?' })
  await w.settled()

  expect(w.calls).toContainEqual(['task', 'title', '--thread', PARENT_THREAD, '--environment', HERE, '--json'])
  expect(w.timeouts[TITLE]).toBeGreaterThan(0)
  expect(w.calls.filter(([command]) => command === 'list')).toEqual([])
})

for (const [name, end] of [['an answer', turnEnd], ['an aborted turn', aborted]] as const) {
  test(`the parent's thread is retitled to its slug again at the turn end of ${name} once T3 shows another title`, plugins, async ($, on) => {
    const w = parentWorld(on, slugTitle)

    await $.turn.complete(turnEnd)
    await w.settled()
    w.titles[PARENT_THREAD] = OLD
    await $.turn.complete(end)
    await w.settled()

    expect(parentTitles(w)).toEqual([`t3 ${PARENT_THREAD}: epic`, `t3 ${PARENT_THREAD}: epic`])
  })
}

test("the parent's thread is retitled to its slug again at the next prompt once T3 shows another title", plugins, async ($, on) => {
  const w = parentWorld(on, slugTitle)

  await $.turn.complete(turnEnd)
  await w.settled()
  w.titles[PARENT_THREAD] = OLD
  await $.prompt.submit({ text: 'wake' })
  await w.settled()

  expect(parentTitles(w)).toEqual([`t3 ${PARENT_THREAD}: epic`, `t3 ${PARENT_THREAD}: epic`])
})

test("an armed turn end, which completes a switch, still titles the parent's thread", plugins, async ($, on) => {
  const w = parentWorld(on, slugTitle)

  await $.command.run({ command: 'ledger:next' })
  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.completed).toHaveLength(1)
  expect(parentTitles(w)).toEqual([`t3 ${PARENT_THREAD}: epic`])
})

test('no rename when T3 already shows the title, and a stale title another writer left is set right at the next event', plugins, async ($, on) => {
  const w = parentWorld(on, slugTitle, { shown: 'epic' })

  await $.turn.complete(turnEnd)
  await w.settled()
  expect(parentTitles(w)).toEqual([])

  w.titles[PARENT_THREAD] = OLD
  await $.prompt.submit({ text: 'and now?' })
  await w.settled()
  await $.turn.complete(turnEnd)
  await w.settled()

  expect(parentTitles(w)).toEqual([`t3 ${PARENT_THREAD}: epic`])
  expect(w.titles[PARENT_THREAD]).toBe('epic')
})

// In T3 the title work alone renames a thread, and only with the title a read of the store that worked gives: the
// session's own title, its task's slug (D43), renames none.

const E = worktreeOf('epic')

/** An active parent's session in its worktree, whose turn end the ledger mod names epic, in its T3 thread on this machine. */
const activeParentWorld = (on: On, title: Reply, shown?: string) => parentWorld(on, title, { cwd: E, shown, replies: { [sessionAt(E)]: session(E, task('epic')) } })

test("an active parent's thread takes its slug from the title work alone at the turn end, and the next turn end renames nothing", plugins, async ($, on) => {
  const w = activeParentWorld(on, slugTitle)

  await $.turn.complete(turnEnd)
  await w.settled()
  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.events).toEqual(['rename: epic', `t3 ${PARENT_THREAD}: epic`])
})

test("an active parent's turn end goes on before its thread is renamed", plugins, async ($, on) => {
  const w = activeParentWorld(on, slugTitle)
  const release = w.hold(TITLE)

  await $.turn.complete(turnEnd)
  expect(w.events).toEqual(['rename: epic'])

  release()
  await w.settled()
  expect(w.events).toEqual(['rename: epic', `t3 ${PARENT_THREAD}: epic`])
})

test("an active parent's turn end whose read of the title fails renames its thread to nothing, not to the session's title", plugins, async ($, on) => {
  const w = activeParentWorld(on, refused('the store is locked'), OLD)

  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.events).toEqual(['rename: epic'])
  expect(w.titles[PARENT_THREAD]).toBe(OLD)
})

test("a thread that no one task records does not take the session's title", plugins, async ($, on) => {
  const w = activeParentWorld(on, UNTITLED)

  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.events).toEqual(['rename: epic'])
})

test('with no T3 environment to ask the store about, as with links off, no thread is renamed', plugins, async ($, on) => {
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  const w = world(on, { [sessionAt(E)]: session(E, task('epic')), [TITLE]: slugTitle }, { cwd: E, t3: 'renames', thread: PARENT_THREAD, titles: { [PARENT_THREAD]: 'Plan the epic' } })

  await $.turn.complete(turnEnd)
  await w.settled()

  expect(titleReads(w)).toEqual([])
  expect(w.events).toEqual(['rename: epic'])
})

for (const [name, links] of [
  ['answers with an error', async () => ({ value: { isError: true, content: [{ type: 'text', text: 'busy' }] } })],
  ['is refused', async () => ({ deny: 't3-code is down' })],
] as const) {
  test(`an active parent whose read of its T3 environment ${name} keeps the title its thread shows at an answer turn end`, plugins, async ($, on) => {
    on('mcp.call', { tool: 't3_environment_links' }, links)
    const w = activeParentWorld(on, slugTitle, OLD)

    await $.turn.complete(turnEnd)
    await w.settled()

    expect(w.events).toEqual(['rename: epic'])
    expect(w.titles[PARENT_THREAD]).toBe(OLD)
  })
}

test("a go <slug> prompt in T3 that claims a parent retitles its thread to its slug from the title work alone", plugins, async ($, on) => {
  const w = parentWorld(on, slugTitle, { replies: { [sessionAt(MAIN)]: session(MAIN, undefined, [task('epic')]), 'task arrive epic --resume --session session-1 --json': arrived('epic') } })

  await $.prompt.submit({ text: 'go epic' })
  await w.settled()

  expect(w.events).toEqual(['submit: go epic', `t3 ${PARENT_THREAD}: epic`])
})

test("the main agent's EnterWorktree in T3 gives the thread the title the title work computes", plugins, async ($, on) => {
  const w = parentWorld(on, slugTitle, { replies: { [sessionAt(E)]: session(E, task('epic')) } })

  await $.tool.call({ tool: 'EnterWorktree', path: E })
  await w.settled()

  expect(w.events).toEqual([`t3 ${PARENT_THREAD}: epic`])
})

// Only a run that exits 0 with the reply `ledger task title` gives, {ok, slug, title} or {ok, slug: null}, is its answer.

const answered = JSON.stringify({ ok: true, slug: 'epic', title: 'epic', waits: [] })

for (const [name, reply] of [
  ['fails', refused('the store is locked')],
  ['prints no JSON', ran(0, 'Killed')],
  ['is killed after it printed its answer', ran(137, answered)],
  ['exits non-zero after it printed its answer', ran(1, answered)],
  ['answers with no slug', done({ title: 'epic', waits: [] })],
  ['answers with a slug and no title', done({ slug: 'epic', waits: [] })],
] as const) {
  test(`a read of the title that ${name} leaves the title as it is`, plugins, async ($, on) => {
    const w = parentWorld(on, slugTitle)

    await $.turn.complete(turnEnd)
    await w.settled()
    w.titles[PARENT_THREAD] = OLD
    w.reply(TITLE, reply)
    await $.prompt.submit({ text: 'wake' })
    await w.settled()

    expect(parentTitles(w)).toEqual([`t3 ${PARENT_THREAD}: epic`])
    expect(w.titles[PARENT_THREAD]).toBe(OLD)
  })
}

// Each call of the title work gives up after 5 seconds, so that one that hangs holds up no title work after it.

const LIMIT_MS = 5_000

test('a read of the title that hangs gives up after 5 seconds, renames nothing, and the title work after it goes on', plugins, async ($, on) => {
  const clock = mock.clock(on)
  const w = parentWorld(on, slugTitle)
  w.hold(TITLE)

  await $.prompt.submit({ text: 'wake' })
  await w.settled()
  await clock.advance(LIMIT_MS - 1)
  await w.settled()
  await $.turn.complete(turnEnd)
  await w.settled()
  expect(titleReads(w)).toHaveLength(1)

  await clock.advance(1)
  await w.settled()
  expect(titleReads(w)).toHaveLength(2)
  expect(parentTitles(w)).toEqual([`t3 ${PARENT_THREAD}: epic`])
})

/** Makes the first call of `tool` never answer. */
function hangFirst(on: On, tool: string): void {
  let hung = false
  on('mcp.call', { tool }, async (_, e, next) => {
    if (hung) return next(e)
    hung = true
    return new Promise<never>(() => {})
  })
}

for (const tool of ['t3_environment_links', 't3_thread_read', 't3_thread_update']) {
  test(`a ${tool} call of the title work that hangs gives up after 5 seconds, and the title work after it goes on`, plugins, async ($, on) => {
    const clock = mock.clock(on)
    hangFirst(on, tool)
    const w = parentWorld(on, slugTitle)

    await $.prompt.submit({ text: 'wake' })
    await w.settled()
    await clock.advance(LIMIT_MS)
    await w.settled()
    await $.turn.complete(turnEnd)
    await w.settled()

    expect(parentTitles(w)).toEqual([`t3 ${PARENT_THREAD}: epic`])
  })
}

test("an active parent whose first read of its T3 environment hangs keeps the title its thread shows at an answer turn end", plugins, async ($, on) => {
  const clock = mock.clock(on)
  hangFirst(on, 't3_environment_links')
  const w = activeParentWorld(on, slugTitle, OLD)

  await $.turn.complete(turnEnd)
  await w.settled()
  await clock.advance(LIMIT_MS)
  await w.settled()

  expect(w.events).toEqual(['rename: epic'])
  expect(w.titles[PARENT_THREAD]).toBe(OLD)
})

test('an active parent whose every read of its T3 environment hangs renames nothing at an answer turn end', plugins, async ($, on) => {
  const clock = mock.clock(on)
  on('mcp.call', { tool: 't3_environment_links' }, async () => new Promise<never>(() => {}))
  const w = activeParentWorld(on, slugTitle, OLD)

  await $.turn.complete(turnEnd)
  await w.settled()
  await clock.advance(LIMIT_MS)
  await w.settled()

  expect(w.events).toEqual(['rename: epic'])
  expect(w.titles[PARENT_THREAD]).toBe(OLD)
})

// No hook waits on the title work: a call of it that hangs holds up no prompt, tool call or turn end.

test('a session whose read of T3CODE_THREAD_ID hangs ends its turn, and renames no thread once the read gives up', plugins, async ($, on) => {
  const clock = mock.clock(on)
  on('env.get', async () => new Promise<never>(() => {}))
  const w = world(on, ownTasks, { cwd: A, t3: 'renames' })

  await $.turn.complete(turnEnd)
  await w.settled()
  await clock.advance(LIMIT_MS)
  await w.settled()

  expect(w.events).toEqual(['rename: alpha'])
})

test('a go <slug> prompt goes on while the read of the claimed task is held, and the thread takes the bare slug once the read gives up', plugins, async ($, on) => {
  const clock = mock.clock(on)
  const w = threadless(on, { ...inMain, [resumeBeta]: arrived('beta') }, { cwd: MAIN, t3: 'renames' })
  w.hold(sessionAt(MAIN))

  await $.prompt.submit({ text: 'go beta' })
  await w.settled()
  expect(w.events).toEqual(['submit: go beta'])

  await clock.advance(LIMIT_MS)
  await w.settled()
  expect(w.events).toEqual(['submit: go beta', 't3: beta'])
})

test("the main agent's EnterWorktree returns while the read of the worktree's session is held, and renames nothing once it gives up", plugins, async ($, on) => {
  const clock = mock.clock(on)
  const w = threadless(on, ownTasks, { cwd: A, t3: 'renames' })
  w.hold(sessionAt(B))

  await $.tool.call({ tool: 'EnterWorktree', path: B })
  await w.settled()
  await clock.advance(LIMIT_MS)
  await w.settled()

  expect(w.calls).toContainEqual(['session', B, '--json'])
  expect(w.events).toEqual([])
})

test('a rename of the calling thread that hangs holds up no turn end, gives up after 5 seconds, and is tried again at the next one', plugins, async ($, on) => {
  const clock = mock.clock(on)
  hangFirst(on, 't3_thread_update')
  const w = threadless(on, ownTasks, { cwd: A, t3: 'renames' })

  await $.turn.complete(turnEnd)
  await w.settled()
  await clock.advance(LIMIT_MS)
  await w.settled()
  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.events).toEqual(['rename: alpha', 't3: alpha'])
})

test('a thread whose title T3 cannot read is not renamed', plugins, async ($, on) => {
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  const w = world(on, { [TITLE]: slugTitle }, { cwd: MAIN, t3: 'renames', thread: PARENT_THREAD, here: HERE })

  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.mcpCalls.map(({ tool }) => tool)).toContain('t3_thread_read')
  expect(w.events).toEqual([])
})

test('a thread that no one task records is never renamed, nor its title read', plugins, async ($, on) => {
  const w = parentWorld(on, UNTITLED)

  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: 'hello' })
  await w.settled()

  expect(titleReads(w)).toHaveLength(2)
  expect(w.mcpCalls.map(({ tool }) => tool)).not.toContain('t3_thread_read')
  expect(w.events).toEqual(['submit: hello'])
})

test('outside T3 Code no title is read', plugins, async ($, on) => {
  const w = world(on, { [sessionAt(MAIN)]: session(MAIN), [TITLE]: slugTitle }, { cwd: MAIN })

  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: 'hello' })
  await w.settled()

  expect(titleReads(w)).toEqual([])
})

test('the prompt and the turn end go on before the title work ends', plugins, async ($, on) => {
  const w = parentWorld(on, slugTitle)
  const release = w.hold(TITLE)

  await $.prompt.submit({ text: 'hello' })
  await $.turn.complete(turnEnd)
  await w.settled()
  expect(w.events).toEqual(['submit: hello'])

  release()
  await w.settled()
  expect(w.events).toEqual(['submit: hello', `t3 ${PARENT_THREAD}: epic`])
})

test('a read that ends late never renames after a newer one: the title work runs one at a time', plugins, async ($, on) => {
  const w = parentWorld(on, slugTitle)
  const release = w.hold(TITLE)

  await $.turn.complete(turnEnd)
  await w.settled()
  // The newer read finds the thread recorded for another task, so the two reads give two titles.
  w.reply(TITLE, titled('beta', 'beta'))
  await $.prompt.submit({ text: 'wake' })
  await w.settled()
  expect(titleReads(w)).toHaveLength(1)

  release()
  await w.settled()
  expect(parentTitles(w)).toEqual([`t3 ${PARENT_THREAD}: epic`, `t3 ${PARENT_THREAD}: beta`])
  expect(w.titles[PARENT_THREAD]).toBe('beta')
})

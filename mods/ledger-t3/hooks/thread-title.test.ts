import { expect, test } from 'claude-code/testing'

import { arrived, LEDGER, MAIN, ran, refused, session, sessionAt, task, turnEnd, world, worktreeOf } from './fake-ledger.test-helper'

// The T3 thread takes the title the ledger mod gives the session: its task's slug.

const A = worktreeOf('alpha')
const B = worktreeOf('beta')
const ownTasks = { [sessionAt(A)]: session(A, task('alpha')), [sessionAt(B)]: session(B, task('beta')) }
const inMain = { [sessionAt(MAIN)]: session(MAIN, undefined, [task('beta')]) }
const resumeBeta = 'task arrive beta --resume --session session-1 --json'
const heldBeta = ran(3, JSON.stringify({ ok: false, error: 'held: session session-2' }))
const plugins = { plugins: [LEDGER] }

test('the turn that names the session also renames its thread, once per task', plugins, async ($, on) => {
  const w = world(on, ownTasks, { cwd: A, t3: 'renames' })

  await $.turn.complete(turnEnd)
  await $.turn.complete(turnEnd)
  w.enterWorktree(B)
  await $.turn.complete(turnEnd)

  expect(w.events).toEqual(['rename: alpha', 't3: alpha', 'rename: beta', 't3: beta'])
})

test('a thread rename that fails is tried again at the next turn end, and /rename is not', plugins, async ($, on) => {
  const w = world(on, ownTasks, { cwd: A, t3: 'fails' })

  await $.turn.complete(turnEnd)
  await $.turn.complete(turnEnd)

  expect(w.events).toEqual(['rename: alpha', 't3: alpha', 't3: alpha'])
})

test('a new session after a clear renames the thread again, though its title is the same', plugins, async ($, on) => {
  const w = world(on, ownTasks, { cwd: A, t3: 'renames' })

  await $.turn.complete(turnEnd)
  w.newSession('session-2')
  await $.turn.complete(turnEnd)

  expect(w.events).toEqual(['rename: alpha', 't3: alpha', 'rename: alpha', 't3: alpha'])
})

test('outside T3 Code the session is named as before, and nothing is logged', plugins, async ($, on) => {
  const w = world(on, ownTasks, { cwd: A })

  await $.turn.complete(turnEnd)
  await $.turn.complete(turnEnd)

  expect(w.events).toEqual(['rename: alpha'])
})

test('a go <slug> prompt that claims a task renames the thread before the prompt goes on, and the turn end only runs /rename', plugins, async ($, on) => {
  const w = world(on, { ...inMain, [resumeBeta]: arrived('beta') }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })
  expect(w.events).toEqual(['t3: beta', 'submit: go beta'])

  await $.turn.complete(turnEnd)
  expect(w.events).toEqual(['t3: beta', 'submit: go beta', 'rename: beta'])
})

test('a turn end that keeps the session title gives it back to a thread a go <slug> prompt renamed', plugins, async ($, on) => {
  const w = world(on, { ...ownTasks, [resumeBeta]: arrived('beta') }, { cwd: A, t3: 'renames' })

  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: 'go beta' })
  await $.turn.complete(turnEnd)
  await $.turn.complete(turnEnd)

  expect(w.events).toEqual(['rename: alpha', 't3: alpha', 't3: beta', 'submit: go beta', 't3: alpha'])
})

test('a go <slug> prompt names the thread with the bare slug when the session cannot be read',plugins, async ($, on) => {
  const w = world(on, { [resumeBeta]: arrived('beta') }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })

  expect(w.events).toEqual(['t3: beta', 'submit: go beta'])
})

test('a go <slug> prompt names the thread with the title the session lists for the task', plugins, async ($, on) => {
  const w = world(on, { [sessionAt(MAIN)]: session(MAIN, undefined, [task('beta', 'Beta task')]), [resumeBeta]: arrived('beta') }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })

  expect(w.events).toEqual(['t3: Beta task', 'submit: go beta'])
})

for (const [name, reply] of [['held', heldBeta], ['failed', refused('no task beta')]] as const) {
  test(`a go <slug> prompt whose claim ${name} leaves the thread to the turn end`, plugins, async ($, on) => {
    const w = world(on, { ...inMain, [resumeBeta]: reply }, { cwd: MAIN, t3: 'renames' })

    await $.prompt.submit({ text: 'go beta' })

    expect(w.events).toEqual(['submit: go beta'])
  })
}

test('a go <slug> prompt in a session whose folder is gone still looks the session up, from the nearest folder above it', plugins, async ($, on) => {
  const w = world(on, { [sessionAt('/')]: session('/', undefined, [task('beta', 'Beta task')]), [resumeBeta]: arrived('beta') }, { cwd: MAIN, t3: 'renames', missing: [MAIN] })

  await $.prompt.submit({ text: 'go beta' })

  expect(w.events).toEqual(['t3: Beta task', 'submit: go beta'])
})

const WORKTREES = `${MAIN}/.claude/worktrees`

test('a go <slug> prompt in a removed worktree looks up the nearest folder above it, not the removed one', plugins, async ($, on) => {
  const w = world(on, { [sessionAt(WORKTREES)]: session(WORKTREES, undefined, [task('beta', 'Beta task')]), [resumeBeta]: arrived('beta') }, { cwd: A, t3: 'renames', missing: [A] })

  await $.prompt.submit({ text: 'go beta' })

  expect(w.calls).toContainEqual(['session', WORKTREES, '--json'])
  expect(w.calls).not.toContainEqual(['session', A, '--json'])
  expect(w.events).toEqual(['t3: Beta task', 'submit: go beta'])
})

test('a go <slug> prompt in a session whose folder is a regular file looks up the folder that holds it', plugins, async ($, on) => {
  const file = `${MAIN}/notes.txt`
  const w = world(on, { ...inMain, [sessionAt(file)]: session(file, undefined, [task('beta', 'Beta task')]), [resumeBeta]: arrived('beta') }, { cwd: file, t3: 'renames', files: { [file]: '' } })

  await $.prompt.submit({ text: 'go beta' })

  expect(w.calls).not.toContainEqual(['session', file, '--json'])
  expect(w.events).toEqual(['t3: beta', 'submit: go beta'])
})

test('a go <slug> prompt whose session folder is a file with no folder above it to be found looks nothing up, and names the thread with the bare slug', plugins, async ($, on) => {
  const file = `${MAIN}/notes.txt`
  const w = world(
    on,
    { [sessionAt(file)]: session(file, undefined, [task('beta', 'Beta task')]), [resumeBeta]: arrived('beta') },
    { cwd: file, t3: 'renames', files: { [file]: '' }, missing: [MAIN, '/'] },
  )

  await $.prompt.submit({ text: 'go beta' })

  expect(w.calls).not.toContainEqual(['session', file, '--json'])
  expect(w.events).toEqual(['t3: beta', 'submit: go beta'])
})

test('a go <slug> prompt in another task\'s worktree takes the claimed task\'s title from the main checkout', plugins, async ($, on) => {
  const w = world(on, { [sessionAt(A)]: session(A, task('alpha')), ...inMain, [resumeBeta]: arrived('beta') }, { cwd: A, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })

  expect(w.events).toEqual(['t3: beta', 'submit: go beta'])
})

test('a go <slug> prompt in another task\'s worktree names the thread with the bare slug when the main checkout does not list it', plugins, async ($, on) => {
  const w = world(on, { [sessionAt(A)]: session(A, task('alpha')), [sessionAt(MAIN)]: session(MAIN, undefined, [task('alpha')]), [resumeBeta]: arrived('beta') }, { cwd: A, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })

  expect(w.events).toEqual(['t3: beta', 'submit: go beta'])
})

test('the main agent\'s EnterWorktree renames the thread at the tool call, and the turn end only runs /rename', plugins, async ($, on) => {
  const w = world(on, ownTasks, { cwd: A, t3: 'renames' })

  await $.tool.call({ tool: 'EnterWorktree', path: B })
  expect(w.events).toEqual(['t3: beta'])

  await $.turn.complete(turnEnd)
  expect(w.events).toEqual(['t3: beta', 'rename: beta'])
})

for (const [name, answer] of [['errors', { isError: true }], ['is denied', { deny: 'no worktree' }]] as const) {
  test(`an EnterWorktree that ${name} leaves the thread as it was`, plugins, async ($, on) => {
    const w = world(on, ownTasks, { cwd: A, t3: 'renames' })
    w.answerEnterWorktree(answer)

    await $.tool.call({ tool: 'EnterWorktree', path: B })

    expect(w.events).toEqual([])
  })
}

test('an agent\'s EnterWorktree leaves the thread as it was', plugins, async ($, on) => {
  const w = world(on, ownTasks, { cwd: A, t3: 'renames' })

  await $.tool.call({ tool: 'EnterWorktree', path: B, agentId: 'a1' })

  expect(w.events).toEqual([])
})

test('outside T3 Code an EnterWorktree and a go <slug> prompt rename nothing until the turn end', plugins, async ($, on) => {
  const w = world(on, { ...ownTasks, ...inMain, [resumeBeta]: arrived('beta') }, { cwd: MAIN })

  await $.prompt.submit({ text: 'go beta' })
  await $.tool.call({ tool: 'EnterWorktree', path: B })
  await $.turn.complete(turnEnd)

  expect(w.events).toEqual(['submit: go beta', 'rename: beta'])
})

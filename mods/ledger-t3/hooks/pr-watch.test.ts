import { expect, test } from 'claude-code/testing'

import { LEDGER, MAIN, session, sessionAt, task, world, worktreeOf } from './fake-ledger.test-helper'

const URL = 'https://github.com/o/r/pull/1'
const CWD = worktreeOf('kid')
const RECORDED = `Recorded PR ${URL} on kid; the task is waiting.\n`
const bashRan = (stdout: string) => ({ result: { stdout, stderr: '', interrupted: false } })
const plugins = { plugins: [LEDGER] }

const child = { ...task('kid'), parent: { slug: 'epic', main: '/repo' }, startedBy: { thread: 'T-epic', environment: 'env-mini' } }
const childSession = { [sessionAt(CWD)]: session(CWD, child) }
const loneSession = { [sessionAt(CWD)]: session(CWD, task('kid')) }

for (const command of [`ledger task pr ${URL}`, `cd ${CWD} && /repo/bin/ledger task pr ${URL}`, `ledger task pr ${URL} --task kid`]) {
  test(`a child task's ${command} tells the session to watch the PR in T3 until it merges`, plugins, async ($, on) => {
    world(on, childSession, { cwd: CWD, t3: 'renames' })
    on('tool.call', { tool: 'Bash' }, async () => bashRan(RECORDED))

    const answer = await $.tool.call({ tool: 'Bash', command })

    const context = answer.context?.join('\n') ?? ''
    expect(context).toContain('ToolSearch')
    expect(context).toContain('watch_pull_request')
    expect(context).toContain('merged')
    expect(context).toContain(URL)
    expect(context).toContain('ledger task gate merge')
    expect(answer.result).toEqual({ stdout: RECORDED, stderr: '', interrupted: false })
  })
}

test('a task without a parent records its PR with nothing added', plugins, async ($, on) => {
  world(on, loneSession, { cwd: CWD, t3: 'renames' })
  on('tool.call', { tool: 'Bash' }, async () => bashRan(RECORDED))

  const answer = await $.tool.call({ tool: 'Bash', command: `ledger task pr ${URL}` })

  expect(answer.context ?? []).toEqual([])
})

test('a child task with no parent signal, as one the operator started or whose started by names another parent, records its PR with nothing added', plugins, async ($, on) => {
  const { startedBy: _, ...unsignalled } = child
  world(on, { [sessionAt(CWD)]: session(CWD, unsignalled) }, { cwd: CWD, t3: 'renames' })
  on('tool.call', { tool: 'Bash' }, async () => bashRan(RECORDED))

  const answer = await $.tool.call({ tool: 'Bash', command: `ledger task pr ${URL}` })

  expect(answer.context ?? []).toEqual([])
})

test("a child task's PR recorded from the main checkout, where it is not the session's own task, adds nothing", plugins, async ($, on) => {
  world(on, { [sessionAt(MAIN)]: session(MAIN, undefined, [child]) }, { cwd: MAIN, t3: 'renames' })
  on('tool.call', { tool: 'Bash' }, async () => bashRan(RECORDED))

  const answer = await $.tool.call({ tool: 'Bash', command: `ledger task pr ${URL} --task kid` })

  expect(answer.context ?? []).toEqual([])
})

for (const [name, answer] of [
  ['errors', { isError: true, result: { stdout: RECORDED, stderr: 'No task in this folder.', interrupted: false }, text: 'Exit code 1' }],
  ['is denied', { deny: 'not allowed' }],
] as const) {
  test(`a ledger task pr that ${name} adds nothing`, plugins, async ($, on) => {
    world(on, childSession, { cwd: CWD, t3: 'renames' })
    on('tool.call', { tool: 'Bash' }, async () => answer)

    const ran = await $.tool.call({ tool: 'Bash', command: `ledger task pr ${URL}` })

    expect(ran.context ?? []).toEqual([])
  })
}

for (const command of ['ledger task done kid', 'ledger task auto-pr', `echo ledger task pr ${URL}`, `ledger task pr ${URL} && cat old.log`]) {
  test(`a Bash call that runs ${command} adds nothing, whatever it prints`, plugins, async ($, on) => {
    world(on, childSession, { cwd: CWD, t3: 'renames' })
    on('tool.call', { tool: 'Bash' }, async () => bashRan(RECORDED))

    const answer = await $.tool.call({ tool: 'Bash', command })

    expect(answer.context ?? []).toEqual([])
  })
}

test("a child task's PR recorded outside T3 Code adds nothing, as no thread can watch it", plugins, async ($, on) => {
  world(on, childSession, { cwd: CWD })
  on('tool.call', { tool: 'Bash' }, async () => bashRan(RECORDED))

  const answer = await $.tool.call({ tool: 'Bash', command: `ledger task pr ${URL}` })

  expect(answer.context ?? []).toEqual([])
})

test("a subagent's ledger task pr adds nothing, as only the main session ends the turn to watch", plugins, async ($, on) => {
  world(on, childSession, { cwd: CWD, t3: 'renames' })
  on('tool.call', { tool: 'Bash' }, async () => bashRan(RECORDED))

  const answer = await $.tool.call({ tool: 'Bash', command: `ledger task pr ${URL}`, agentId: 'agent-1' })

  expect(answer.context ?? []).toEqual([])
})

test('a ledger task pr whose task cannot be read gives its result back as it was', plugins, async ($, on) => {
  world(on, {}, { cwd: CWD, t3: 'renames' })
  on('tool.call', { tool: 'Bash' }, async () => bashRan(RECORDED))

  const answer = await $.tool.call({ tool: 'Bash', command: `ledger task pr ${URL}` })

  expect(answer.context ?? []).toEqual([])
  expect(answer.result).toEqual({ stdout: RECORDED, stderr: '', interrupted: false })
})

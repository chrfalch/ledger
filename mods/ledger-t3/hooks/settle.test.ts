import { expect, test } from 'claude-code/testing'

import { arrived, done, LEDGER, MAIN, notResumed, ran, session, sessionAt, started, task, world, worktreeOf } from './fake-ledger.test-helper'

const CWD = worktreeOf('epic')
const RETIRED = `archived /home/x.json\nremoved  ${CWD}\nsettle-thread T-1\n`
const bashRan = (stdout: string) => ({ result: { stdout, stderr: '', interrupted: false } })
const plugins = { plugins: [LEDGER] }

// Settle after a retire

test('/ledger:retire settles each T3 thread the retire names, and shows its output as it was', plugins, async ($, on) => {
  const w = world(on, { 'task retire epic': ran(0, `${RETIRED}settle-thread T-2\n`) }, { cwd: CWD, t3: 'renames' })

  const { text } = await $.command.run({ command: 'ledger:retire', args: 'epic' })

  expect(w.organized).toEqual(['settle T-1', 'settle T-2'])
  expect(text).toBe(`${RETIRED}settle-thread T-2`)
  expect(w.events).toEqual([])
})

test('/ledger:retire through the Skill tool settles the T3 thread too', plugins, async ($, on) => {
  const w = world(on, { 'task retire epic': ran(0, RETIRED) }, { cwd: CWD, t3: 'renames' })

  await $.tool.call({ tool: 'Skill', skill: 'ledger:retire', args: 'epic' })

  expect(w.organized).toEqual(['settle T-1'])
})

test('/ledger:retire whose output names no thread settles none', plugins, async ($, on) => {
  const w = world(on, { 'task retire epic --dry-run': ran(0, 'Retire epic · dry run, nothing changed\n\nSteps:\n1. settle the T3 thread T-1\n') }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:retire', args: 'epic --dry-run' })

  expect(w.organized).toEqual([])
})

for (const [name, t3] of [['outside T3 Code', undefined], ['when T3 refuses the settle', 'fails']] as const) {
  test(`/ledger:retire ${name} answers as before and adds nothing to the transcript`, plugins, async ($, on) => {
    const w = world(on, { 'task retire epic': ran(0, RETIRED) }, { cwd: CWD, t3 })

    const { text } = await $.command.run({ command: 'ledger:retire', args: 'epic' })

    expect(text).toBe(RETIRED.trimEnd())
    expect(w.events).toEqual([])
  })
}

for (const command of [
  'ledger task retire epic',
  '"$HOME/.claude/bin/ledger" task retire',
  'cd /repo && /repo/bin/ledger task abandon epic --reason "not needed"',
  'ledger task retire epic 2>&1',
]) {
  test(`a Bash call that runs ${command} settles the thread its output names, at once`, plugins, async ($, on) => {
    const w = world(on, {}, { cwd: CWD, t3: 'renames' })
    on('tool.call', { tool: 'Bash' }, async () => bashRan(RETIRED))

    await $.tool.call({ tool: 'Bash', command })

    expect(w.organized).toEqual(['settle T-1'])
    expect(w.events).toEqual([])
  })
}

for (const command of ['cat retire.log', 'echo ledger task retire epic', 'ledger task show epic']) {
  test(`a Bash call that runs ${command} settles nothing, whatever it prints`, plugins, async ($, on) => {
    const w = world(on, {}, { cwd: CWD, t3: 'renames' })
    on('tool.call', { tool: 'Bash' }, async () => bashRan(RETIRED))

    await $.tool.call({ tool: 'Bash', command })

    expect(w.organized).toEqual([])
  })
}

for (const command of [
  'ledger task retire epic --dry-run && cat old-retire.log',
  'ledger task retire epic; cat old-retire.log',
  'ledger task retire epic || true',
  'ledger task retire epic | tee retire.log',
  'ledger task retire epic && ledger task retire kid',
]) {
  test(`a Bash call that runs ${command} settles nothing, as its output may not be the retire's own`, plugins, async ($, on) => {
    const w = world(on, {}, { cwd: CWD, t3: 'renames' })
    on('tool.call', { tool: 'Bash' }, async () => bashRan(RETIRED))

    await $.tool.call({ tool: 'Bash', command })

    expect(w.organized).toEqual([])
  })
}

for (const [name, answer] of [
  ['errors', { isError: true, result: { stdout: RETIRED, stderr: 'Not retired.', interrupted: false }, text: 'Exit code 1' }],
  ['is denied', { deny: 'not allowed' }],
] as const) {
  test(`a Bash retire that ${name} settles nothing, though its stdout names a thread`, plugins, async ($, on) => {
    const w = world(on, {}, { cwd: CWD, t3: 'renames' })
    on('tool.call', { tool: 'Bash' }, async () => answer)

    await $.tool.call({ tool: 'Bash', command: 'ledger task retire epic' })

    expect(w.organized).toEqual([])
  })
}

const RETIRED_JSON = JSON.stringify({ ok: true, verb: 'retire', slug: 'epic', dryRun: false, done: [`archived /home/x.json`, `removed  ${CWD}`, 'settle-thread T-1'], warnings: [] }, null, 2)

test('a Bash retire with --json settles the thread its done list names', plugins, async ($, on) => {
  const w = world(on, {}, { cwd: CWD, t3: 'renames' })
  on('tool.call', { tool: 'Bash' }, async () => bashRan(`${RETIRED_JSON}\n`))

  await $.tool.call({ tool: 'Bash', command: 'ledger task retire epic --json' })

  expect(w.organized).toEqual(['settle T-1'])
})

test('/ledger:retire with --json settles the thread its done list names', plugins, async ($, on) => {
  const w = world(on, { 'task retire epic --json': ran(0, `${RETIRED_JSON}\n`) }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:retire', args: 'epic --json' })

  expect(w.organized).toEqual(['settle T-1'])
})

test('/ledger:retire --dry-run settles nothing, though its output holds a settle-thread line', plugins, async ($, on) => {
  const w = world(on, { 'task retire epic --dry-run': ran(0, RETIRED) }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:retire', args: 'epic --dry-run' })

  expect(w.organized).toEqual([])
})

test('/ledger:retire that exits 1 settles nothing, though its stdout names a thread', plugins, async ($, on) => {
  const w = world(on, { 'task retire epic': ran(1, RETIRED, 'Could not remove the active ledger.\n') }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:retire', args: 'epic' })

  expect(w.organized).toEqual([])
})

test('/ledger:retire reads the settle-thread lines from stdout only, not from stderr', plugins, async ($, on) => {
  const w = world(on, { 'task retire epic': ran(0, 'archived /home/x.json\n', 'warning: settle-thread T-9\nsettle-thread T-9\n') }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:retire', args: 'epic' })

  expect(w.organized).toEqual([])
})

test('a Bash retire outside T3 Code gives its result back as it was', plugins, async ($, on) => {
  const w = world(on, {}, { cwd: CWD })
  on('tool.call', { tool: 'Bash' }, async () => bashRan(RETIRED))

  const answer = await $.tool.call({ tool: 'Bash', command: 'ledger task retire epic' })

  expect(answer.result).toEqual({ stdout: RETIRED, stderr: '', interrupted: false })
  expect(w.events).toEqual([])
})

// Unsettle at a claim

const resumeBeta = 'task arrive beta --resume --session session-1 --json'
const inMain = { [sessionAt(MAIN)]: session(MAIN, undefined, [task('beta')]) }

test('a go <slug> prompt that claims the task unsettles the calling T3 thread, so a thread settled by a retire stays active', plugins, async ($, on) => {
  const w = world(on, { ...inMain, [resumeBeta]: arrived('beta') }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })

  expect(w.organized).toEqual(['unsettle'])
})

test('a go <slug> prompt whose claim fails unsettles nothing', plugins, async ($, on) => {
  const w = world(on, { ...inMain, [resumeBeta]: ran(1, JSON.stringify({ ok: false, error: 'no task beta' })) }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })

  expect(w.organized).toEqual([])
})

const startBeta = 'task start beta --session session-1 --json'

test('a go <slug> prompt with nothing to resume, whose start goes on in place, unsettles the calling T3 thread', plugins, async ($, on) => {
  const w = world(on, { ...inMain, [resumeBeta]: notResumed('beta'), [startBeta]: arrived('beta', 'in-place') }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })

  expect(w.organized).toEqual(['unsettle'])
})

test('a go <slug> prompt with nothing to resume, whose start is refused, unsettles nothing', plugins, async ($, on) => {
  const w = world(on, { ...inMain, [resumeBeta]: notResumed('beta'), [startBeta]: done({ status: 'refused', reason: 'beta is done.' }) }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })

  expect(w.organized).toEqual([])
})

test("a start's first message that arrives unsettles the calling T3 thread", plugins, async ($, on) => {
  const w = world(on, { ...inMain, 'task arrive beta@repo --start S-1 --session session-1 --json': arrived('beta') }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta@repo #start:S-1' })

  expect(w.organized).toEqual(['unsettle'])
})

for (const [name, t3] of [['outside T3 Code', undefined], ['when T3 refuses the unsettle', 'fails']] as const) {
  test(`a go <slug> prompt ${name} still submits the prompt and logs nothing`, plugins, async ($, on) => {
    const w = world(on, { ...inMain, [resumeBeta]: arrived('beta') }, { cwd: MAIN, t3 })

    await $.prompt.submit({ text: 'go beta' })

    expect(w.events).toContain('submit: go beta')
    expect(w.events.filter(event => event.startsWith('log:'))).toEqual([])
  })
}

const GO_KID = 'go kid --session session-1 --json'

test('/ledger:go, whose ledger go claims the task, unsettles the calling T3 thread', plugins, async ($, on) => {
  const w = world(on, { [GO_KID]: started('kid') }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.organized).toEqual(['unsettle'])
})

test('/ledger:go that arms nothing, as its ledger go failed, unsettles nothing', plugins, async ($, on) => {
  const w = world(on, { [GO_KID]: ran(5, JSON.stringify({ ok: false, error: 'npm install failed' })) }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.organized).toEqual([])
})

test('/ledger:go of a task in another repo, which ledger go does not claim, unsettles nothing', plugins, async ($, on) => {
  const w = world(on, { [GO_KID]: started('kid', '/lib') }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.organized).toEqual([])
})

test('/ledger:go of a new task, which go.md has yet to make, unsettles nothing', plugins, async ($, on) => {
  const w = world(on, { [GO_KID]: ran(2, JSON.stringify({ ok: false, error: 'no task kid' })) }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.armed).toEqual([{ mode: 'go', slug: 'kid', sessionId: 'session-1', isNew: true, main: MAIN }])
  expect(w.organized).toEqual([])
})

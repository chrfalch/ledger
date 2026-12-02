import { expect, test } from 'claude-code/testing'

import { done, ledgerOf, MAIN, ran, session, task, world, worktreeOf } from './fake-ledger.test-helper'

const CWD = worktreeOf('epic')
const RETIRED = `archived /home/x.json\nremoved  ${CWD}\nsettle-thread T-1\n`
const bashRan = (stdout: string) => ({ result: { stdout, stderr: '', interrupted: false } })

// Settle after a retire

test('/ledger:retire settles each T3 thread the retire names, and shows its output as it was', async ($, on) => {
  const w = world(on, { 'task retire epic': ran(0, `${RETIRED}settle-thread T-2\n`) }, { cwd: CWD, t3: 'renames' })

  const { text } = await $.command.run({ command: 'ledger:retire', args: 'epic' })

  expect(w.organized).toEqual(['settle T-1', 'settle T-2'])
  expect(text).toBe(`${RETIRED}settle-thread T-2`)
  expect(w.events).toEqual([])
})

test('/ledger:retire through the Skill tool settles the T3 thread too', async ($, on) => {
  const w = world(on, { 'task retire epic': ran(0, RETIRED) }, { cwd: CWD, t3: 'renames' })

  await $.tool.call({ tool: 'Skill', skill: 'ledger:retire', args: 'epic' })

  expect(w.organized).toEqual(['settle T-1'])
})

test('/ledger:retire whose output names no thread settles none', async ($, on) => {
  const w = world(on, { 'task retire epic --dry-run': ran(0, 'Retire epic · dry run, nothing changed\n\nSteps:\n1. settle the T3 thread T-1\n') }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:retire', args: 'epic --dry-run' })

  expect(w.organized).toEqual([])
})

for (const [name, t3] of [['outside T3 Code', undefined], ['when T3 refuses the settle', 'fails']] as const) {
  test(`/ledger:retire ${name} answers as before and adds nothing to the transcript`, async ($, on) => {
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
  'ledger task retire epic >&2',
  'ledger task retire epic &> retire.log',
]) {
  test(`a Bash call that runs ${command} settles the thread its output names, at once`, async ($, on) => {
    const w = world(on, {}, { cwd: CWD, t3: 'renames' })
    on('tool.call', { tool: 'Bash' }, async () => bashRan(RETIRED))

    await $.tool.call({ tool: 'Bash', command })

    expect(w.organized).toEqual(['settle T-1'])
    expect(w.events).toEqual([])
  })
}

for (const command of ['cat retire.log', 'echo ledger task retire epic', 'ledger task show epic']) {
  test(`a Bash call that runs ${command} settles nothing, whatever it prints`, async ($, on) => {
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
  test(`a Bash call that runs ${command} settles nothing, as its output may not be the retire's own`, async ($, on) => {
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
  test(`a Bash retire that ${name} settles nothing, though its stdout names a thread`, async ($, on) => {
    const w = world(on, {}, { cwd: CWD, t3: 'renames' })
    on('tool.call', { tool: 'Bash' }, async () => answer)

    await $.tool.call({ tool: 'Bash', command: 'printf "settle-thread T-1\\n"; ledger task retire epic' })

    expect(w.organized).toEqual([])
  })
}

const RETIRED_JSON = JSON.stringify({ ok: true, verb: 'retire', slug: 'epic', dryRun: false, done: [`archived /home/x.json`, `removed  ${CWD}`, 'settle-thread T-1'], warnings: [] }, null, 2)

test('a Bash retire with --json settles the thread its done list names', async ($, on) => {
  const w = world(on, {}, { cwd: CWD, t3: 'renames' })
  on('tool.call', { tool: 'Bash' }, async () => bashRan(`${RETIRED_JSON}\n`))

  await $.tool.call({ tool: 'Bash', command: 'ledger task retire epic --json' })

  expect(w.organized).toEqual(['settle T-1'])
})

test('/ledger:retire with --json settles the thread its done list names', async ($, on) => {
  const w = world(on, { 'task retire epic --json': ran(0, `${RETIRED_JSON}\n`) }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:retire', args: 'epic --json' })

  expect(w.organized).toEqual(['settle T-1'])
})

test('/ledger:retire that exits 1 settles nothing, though its stdout names a thread', async ($, on) => {
  const w = world(on, { 'task retire epic': ran(1, RETIRED, 'Could not remove the active ledger.\n') }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:retire', args: 'epic' })

  expect(w.organized).toEqual([])
})

test('/ledger:retire reads the settle-thread lines from stdout only, not from stderr', async ($, on) => {
  const w = world(on, { 'task retire epic': ran(0, 'archived /home/x.json\n', 'warning: settle-thread T-9\nsettle-thread T-9\n') }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:retire', args: 'epic' })

  expect(w.organized).toEqual([])
})

test('a Bash retire outside T3 Code gives its result back as it was', async ($, on) => {
  const w = world(on, {}, { cwd: CWD })
  on('tool.call', { tool: 'Bash' }, async () => bashRan(RETIRED))

  const answer = await $.tool.call({ tool: 'Bash', command: 'ledger task retire epic' })

  expect(answer.result).toEqual({ stdout: RETIRED, stderr: '', interrupted: false })
  expect(w.events).toEqual([])
})

// Unsettle at a claim

const claimBeta = 'task claim beta --session session-1 --json'
const claimedBeta = done({ slug: 'beta', ledger: ledgerOf('beta'), claim: { session: 'session-1', since: '2026-11-20T10:00:00Z', active: '2026-11-20T10:00:00Z' } })
const inMain = { [`session ${MAIN} --json`]: session(MAIN, undefined, [task('beta')]) }

test('a go <slug> prompt that claims the task unsettles the calling T3 thread, so a thread settled by a retire stays active', async ($, on) => {
  const w = world(on, { ...inMain, [claimBeta]: claimedBeta }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })

  expect(w.organized).toEqual(['unsettle'])
})

test('a go <slug> prompt whose claim fails unsettles nothing', async ($, on) => {
  const w = world(on, { ...inMain, [claimBeta]: ran(1, JSON.stringify({ ok: false, error: 'no task beta' })) }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })

  expect(w.organized).toEqual([])
})

for (const [name, t3] of [['outside T3 Code', undefined], ['when T3 refuses the unsettle', 'fails']] as const) {
  test(`a go <slug> prompt ${name} still claims the task and submits the prompt`, async ($, on) => {
    const w = world(on, { ...inMain, [claimBeta]: claimedBeta }, { cwd: MAIN, t3 })

    await $.prompt.submit({ text: 'go beta' })

    expect(w.argvs()).toContainEqual(['task', 'claim', 'beta', '--session', 'session-1', '--json'])
    expect(w.events).toContain('submit: go beta')
    expect(w.events.filter(event => event.startsWith('log:'))).toEqual([])
  })
}

const startedKid = (main: string) =>
  done({ slug: 'kid', main, ledger: ledgerOf('kid', main), worktree: worktreeOf('kid', main), branch: 'me/kid', promoted: false, chain: [], warnings: [] })

test('/ledger:go, whose ledger go claims the task, unsettles the calling T3 thread', async ($, on) => {
  const w = world(on, { [`session ${CWD} --json`]: session(CWD, task('epic')), 'go kid --session session-1 --json': startedKid(MAIN) }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.organized).toEqual(['unsettle'])
})

test('/ledger:go whose package install failed keeps the claim, so it unsettles the calling T3 thread too', async ($, on) => {
  const failedInstall = ran(5, JSON.stringify({ ok: false, error: 'npm install failed' }))
  const w = world(on, { [`session ${CWD} --json`]: session(CWD, task('epic')), 'go kid --session session-1 --json': failedInstall }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.organized).toEqual(['unsettle'])
})

test('/ledger:go <slug>@<path> whose package install failed unsettles nothing, as a task in another repo is not claimed', async ($, on) => {
  const failedInstall = ran(5, JSON.stringify({ ok: false, error: 'npm install failed' }))
  const w = world(on, { [`session ${CWD} --json`]: session(CWD, task('epic')), 'go kid --repo /lib --session session-1 --json': failedInstall }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:go', args: 'kid@/lib' })

  expect(w.organized).toEqual([])
})

test('/ledger:go of a task in another repo, which ledger go does not claim, unsettles nothing', async ($, on) => {
  const w = world(on, { [`session ${CWD} --json`]: session(CWD, task('epic')), 'go kid --session session-1 --json': startedKid('/lib') }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.organized).toEqual([])
})

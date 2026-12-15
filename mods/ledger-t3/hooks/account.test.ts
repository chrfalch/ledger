import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { done, LEDGER, MAIN, MCP_TOOL_HOOKS, projectAt, refused, session, setupAt, started, startLineOf, task, world, worktreeOf, type FakeMachines, type Reply } from './fake-ledger.test-helper'
import { launchedMessage, quickStartedMessage, startedHereMessage, startLineLaunchedMessage } from './instructions'

// LLP 0007, "Thread launch": a launch for a task starts on the Claude account picked for the machine it launches on, and
// its text names the account and why. With no pool, every launch is as before.

const CWD = worktreeOf('epic')
const SESSION = `session ${CWD} --json`
const REPO_KEY = 'github.com/me/repo'
const plugins = { plugins: [LEDGER, MCP_TOOL_HOOKS] }

const machines = (fields: Partial<FakeMachines> = {}): FakeMachines => ({
  here: 'env-desk',
  links: [{ environmentId: 'env-mini', label: 'mini', status: 'reachable' }],
  busy: { 'env-desk': 2, 'env-mini': 0 },
  projects: {
    'env-desk': [projectAt('p-desk', '/desk/repo')],
    'env-mini': [projectAt('p-mini', '/mini/repo')],
  },
  ...fields,
})

const LIVE = 'dispatch live *'
const wroteLive = done({ file: '/home/.claude/ledger-live.json' })
const PICK = 'dispatch pick kid --json'
const GO = 'go kid --session session-1 --json'
const QUICK_PICK = `dispatch pick --quick --repo ${CWD} --json`
const ACCOUNT_MINI = 'dispatch account mini --json'
const ACCOUNT_DESK = 'dispatch account desk --json'

const MODEL = 'claude-opus-5-5'
const MINI = { host: 'mini', here: false, environmentId: 'env-mini', setup: setupAt('/mini/repo'), runtimeMode: 'full-access', model: MODEL, provider: 'claudeAgent' }
const DESK = { host: 'desk', here: true, model: MODEL, provider: 'claudeAgent', setup: setupAt('/desk/repo') }
/** This machine with a runtime mode, which `t3 thread start` has no flag for, so its launch goes through T3's tool. */
const DESK_WITH_MODE = { ...DESK, runtimeMode: 'full-access' }
const KID = { slug: 'kid', main: MAIN, key: REPO_KEY }
const candidates = [
  { host: 'mini', here: false, busy: 0, capacity: 4 },
  { host: 'desk', here: true, busy: 0, capacity: 4 },
]

const MOST = 'most weekly quota per hour left'
const UNUSED = 'pool not used: skipped tight (no T3 instance here)'
const pickedAccount = { instanceId: 'roomy', reason: MOST, ranked: [], skipped: [] }
const unusedAccount = { reason: UNUSED, skipped: [{ instanceId: 'tight', why: 'no T3 instance here' }] }
const deferredAccount = (host: string, first: string) => ({ deferred: true, host, reason: `picked on ${host}`, fallback: { instanceId: first, reason: 'no readings' } })

/** `ledger dispatch pick` with dispatch.auto; `account` as the pick gives it with a pool, none without. */
const pickedAuto = (pick: object, account?: object) =>
  done({ pick, ask: false, candidates, alternatives: [pick], excluded: [], overridable: [], task: KID, ...(account === undefined ? {} : { account }) })
const pickedAsking = (pick: object, account: object) => done({ pick, ask: true, candidates, alternatives: [pick], excluded: [], overridable: [], task: KID, account })
const quickPicked = (pick: object, account?: object) =>
  done({ pick, ask: false, candidates, alternatives: [pick], excluded: [], overridable: [], quick: { main: MAIN, key: REPO_KEY }, ...(account === undefined ? {} : { account }) })

const launched = { threadId: 'thread-9', link: 't3://new/thread-9' }
const RELAYED = '/ledger:go kid@github.com/me/repo --here'
/** A start here leaves the account to `ledger task start`, with dispatch.provider for no pool or a pool it does not use. */
const START = `task start kid@${REPO_KEY} --session session-1 --default-provider claudeAgent --model ${MODEL} --json`
const accountCalls = (w: ReturnType<typeof world>) => w.calls.filter(([command, action]) => command === 'dispatch' && action === 'account')
const startedHere = { status: 'started', slug: 'kid', repo: REPO_KEY, host: 'desk', project: MAIN, thread: 'thread-9', start: 'S-1' } as const
const startCalls = (w: ReturnType<typeof world>) => w.calls.filter(([command, action]) => command === 'task' && action === 'start')
/** A start on another machine with a runtime mode gets the start line from `ledger task start --on`, which this session launches there over MCP. */
const MINI_LINE = startLineOf(`kid@${REPO_KEY}`)
const MINI_LAUNCH = { environmentId: 'env-mini', projectId: 'p-mini', title: 'kid', modelSelection: { instanceId: 'claudeAgent', model: MODEL }, runtimeMode: 'full-access', message: MINI_LINE }
const launchedOnMini = startLineLaunchedMessage(KID, 'mini', MINI_LINE, launched.link)
const instanceOf = (launch: Record<string, unknown> | undefined): unknown => (launch?.modelSelection as { instanceId?: unknown } | undefined)?.instanceId

const noPool = (host: string) => done({ host })
const accountAnswer = (host: string, account: object) => done({ host, account })
const FAILED = 'bin/ledger dispatch timed out'
const FAILED_NOTE = 'The new thread runs on claudeAgent, dispatch.provider, as no Claude account could be picked for it. bin/ledger dispatch timed out.'

const goKid = { command: 'ledger:go', args: 'kid --new-thread' } as const
const quick = { command: 'ledger:quick', args: 'Fix the typo in the README' } as const

test('with no pool, a launch on another machine runs on dispatch.provider, and its text is as before', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedAuto(MINI), [ACCOUNT_MINI]: noPool('mini') }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run(goKid)

  expect(w.launches).toEqual([MINI_LAUNCH])
  expect(text).toBe(launchedOnMini)
})

test('with no pool, a start here gives ledger task start dispatch.provider as its default, asks for no account itself, and its text is as before', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedAuto(DESK), [GO]: started('kid'), [START]: done(startedHere) }, { cwd: CWD, machines: machines() })

  const { text } = await $.command.run(goKid)

  expect(startCalls(w)).toEqual([START.split(' ')])
  expect(accountCalls(w)).toEqual([])
  expect(text).toBe(startedHereMessage(startedHere))
})

test('the account is asked for with a timeout of a few seconds', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedAuto(MINI), [ACCOUNT_MINI]: noPool('mini') }, { cwd: CWD, machines: machines({ launch: launched }) })

  await $.command.run(goKid)

  expect(w.timeouts[ACCOUNT_MINI]).toBeGreaterThan(0)
  expect(w.timeouts[ACCOUNT_MINI]).toBeLessThanOrEqual(5_000)
})

for (const [how, failure] of [['fails', refused(FAILED)], ['gives no answer, as one that timed out,', { deny: FAILED }]] as const) {
  test(`an account call that ${how} with no pool in the pick launches exactly as before`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedAuto(MINI), [ACCOUNT_MINI]: failure }, { cwd: CWD, machines: machines({ launch: launched }) })

    const { text } = await $.command.run(goKid)

    expect(w.launches).toEqual([MINI_LAUNCH])
    expect(text).toBe(launchedOnMini)
  })
}

test('an account call that fails after a pick with a pool launches as before, and the text says no account could be picked', plugins, async ($, on) => {
  const w = world(
    on,
    { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedAuto(MINI, deferredAccount('mini', 'tight')), [ACCOUNT_MINI]: refused(FAILED) },
    { cwd: CWD, machines: machines({ launch: launched }) },
  )

  const { text } = await $.command.run(goKid)

  expect(w.launches).toEqual([MINI_LAUNCH])
  expect(text).toBe(`${launchedOnMini} ${FAILED_NOTE}`)
})

test('an offer of a pick with a pool keeps that through the operator\'s answer, so a failed account call there names it', plugins, async ($, on) => {
  const w = world(
    on,
    { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedAsking(MINI, deferredAccount('mini', 'tight')), [ACCOUNT_MINI]: refused(FAILED) },
    { cwd: CWD, machines: machines({ launch: launched }) },
  )
  w.answerQuestion({ answers: { 'Start kid on mini?': 'Start on mini (Recommended)' } })

  await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid --new-thread' })
  await $.tool.call({
    tool: 'AskUserQuestion',
    questions: [{ question: 'Start kid on mini?', header: 'Machine', options: [{ label: 'Start on mini (Recommended)', description: 'Starts kid on mini.' }, { label: 'Close', description: 'Starts nothing.' }], multiSelect: false }],
  })
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid --dispatch' })

  expect(w.launches).toEqual([MINI_LAUNCH])
  expect(answer.deny).toBe(`${launchedOnMini} ${FAILED_NOTE}`)
})

test('a launch through T3 on this machine runs on the account the pool picks here at launch, and its text names the account and why', plugins, async ($, on) => {
  const w = world(
    on,
    { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedAuto(DESK_WITH_MODE, pickedAccount), [ACCOUNT_DESK]: accountAnswer('desk', pickedAccount) },
    { cwd: CWD, machines: machines({ launch: launched }) },
  )

  const { text } = await $.command.run(goKid)

  expect(w.launches).toEqual([{ environmentId: 'env-desk', projectId: 'p-desk', title: 'kid', modelSelection: { instanceId: 'roomy', model: MODEL }, runtimeMode: 'full-access', message: RELAYED }])
  expect(text).toBe(`${launchedMessage(KID, 'desk', launched.link)} The new thread runs on account roomy (${MOST}).`)
})

test('a launch through T3 on another machine, where no ledger picks, runs on the first account of its pool', plugins, async ($, on) => {
  const deferred = deferredAccount('mini', 'tight')
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedAuto(MINI, deferred), [ACCOUNT_MINI]: accountAnswer('mini', deferred) }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run(goKid)

  expect(w.launches.map(instanceOf)).toEqual(['tight'])
  expect(text).toBe(`${launchedOnMini} The new thread runs on account tight (no readings).`)
})

test('a launch through T3 on this machine with a pool it leaves unused runs on dispatch.provider, and the text says why', plugins, async ($, on) => {
  const w = world(
    on,
    { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedAuto(DESK_WITH_MODE, unusedAccount), [ACCOUNT_DESK]: accountAnswer('desk', unusedAccount) },
    { cwd: CWD, machines: machines({ launch: launched }) },
  )

  const { text } = await $.command.run(goKid)

  expect(w.launches.map(instanceOf)).toEqual(['claudeAgent'])
  expect(text).toBe(`${launchedMessage(KID, 'desk', launched.link)} The new thread runs on claudeAgent: ${UNUSED}.`)
})

test('a start here with a pool leaves the pick to ledger task start, with dispatch.provider as its default, and names the account its answer gives', plugins, async ($, on) => {
  const w = world(
    on,
    {
      [SESSION]: session(CWD, task('epic')),
      [LIVE]: wroteLive,
      [PICK]: pickedAuto(DESK, pickedAccount),
      [GO]: started('kid'),
      [START]: done({ ...startedHere, account: { instanceId: 'roomy', reason: MOST } }),
    },
    { cwd: CWD, machines: machines() },
  )

  const { text } = await $.command.run(goKid)

  expect(startCalls(w)).toEqual([START.split(' ')])
  expect(accountCalls(w)).toEqual([])
  expect(w.launches).toEqual([])
  expect(text).toBe(`${startedHereMessage(startedHere)} The new thread runs on account roomy (${MOST}).`)
})

test('a start here whose ledger task start says the pool is not used names dispatch.provider and why', plugins, async ($, on) => {
  const w = world(
    on,
    { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedAuto(DESK, unusedAccount), [GO]: started('kid'), [START]: done({ ...startedHere, account: { reason: UNUSED } }) },
    { cwd: CWD, machines: machines() },
  )

  const { text } = await $.command.run(goKid)

  expect(text).toBe(`${startedHereMessage(startedHere)} The new thread runs on claudeAgent: ${UNUSED}.`)
})

test('a start here that ledger task start answers with a thread it opened before, so with no account, names no account', plugins, async ($, on) => {
  const w = world(
    on,
    { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedAuto(DESK, pickedAccount), [GO]: started('kid'), [START]: done(startedHere) },
    { cwd: CWD, machines: machines() },
  )

  const { text } = await $.command.run(goKid)

  expect(startCalls(w)).toEqual([START.split(' ')])
  expect(text).toBe(startedHereMessage(startedHere))
})

test('quick work launched on another machine runs on the first account of its pool, and its text names it', plugins, async ($, on) => {
  const deferred = deferredAccount('mini', 'tight')
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, deferred), [ACCOUNT_MINI]: accountAnswer('mini', deferred) }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run(quick)

  expect(w.launches.map(instanceOf)).toEqual(['tight'])
  expect(text).toBe(`${quickStartedMessage('mini', launched.link)} The new thread runs on account tight (no readings).`)
})

test('quick work launched here with no pool runs on dispatch.provider, and its text is as before', plugins, async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(DESK), [ACCOUNT_DESK]: noPool('desk') }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run(quick)

  expect(w.launches.map(instanceOf)).toEqual(['claudeAgent'])
  expect(text).toBe(quickStartedMessage('desk', launched.link))
})

test('quick work whose account call fails after a pick with a pool launches as before, and the text says so', plugins, async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, deferredAccount('mini', 'tight')), [ACCOUNT_MINI]: refused(FAILED) }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run(quick)

  expect(w.launches.map(instanceOf)).toEqual(['claudeAgent'])
  expect(text).toBe(`${quickStartedMessage('mini', launched.link)} ${FAILED_NOTE}`)
})

// A parent run launches each child it reserves through T3, so the child's thread runs on the account picked at launch too.

const PARENT_THREAD = 'T-epic'
const FROM = `${PARENT_THREAD}@env-desk`
const NOW = '2026-12-06T09:30:00.000Z'
const CHILD_PICK = `dispatch pick kid@${REPO_KEY} --json`
const CHILD_LAUNCH = { environmentId: 'env-desk', projectId: 'p-desk', title: 'kid', message: `${RELAYED} --from ${FROM}` }
const childLaunched = `child: ${launchedMessage({ ...KID, parent: 'epic' }, 'desk', launched.link, FROM)}`

/** A parent run of epic in the T3 thread PARENT_THREAD on this machine, whose one child, kid, the pick starts here with a pool. */
function parentWorld(on: On, account: Reply) {
  mock.clock(on, { now: Date.parse(NOW) })
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  return world(
    on,
    {
      [`session ${MAIN} --json`]: session(MAIN),
      [LIVE]: wroteLive,
      'tree run epic --json': done({ parent: 'epic', limit: 2, running: [], start: [KID] }),
      [CHILD_PICK]: pickedAuto(DESK, pickedAccount),
      [ACCOUNT_DESK]: account,
      [`notes note --task epic launched kid in thread thread-9@env-desk at ${NOW} --json`]: done({ warnings: [] }),
    },
    { cwd: MAIN, machines: machines({ launch: launched, currentThread: PARENT_THREAD }) },
  )
}

const childLine = (w: ReturnType<typeof world>) => w.markdown()?.args.split('\n').find(line => line.startsWith('child: '))

test('a parent run launches a reserved child here on the account the pool picks at launch, and the child\'s line names the account and why', plugins, async ($, on) => {
  const w = parentWorld(on, accountAnswer('desk', pickedAccount))

  await $.command.run({ command: 'ledger:go', args: 'epic' })

  expect(w.launches).toEqual([{ ...CHILD_LAUNCH, modelSelection: { instanceId: 'roomy', model: MODEL } }])
  expect(childLine(w)).toBe(`${childLaunched} The new thread runs on account roomy (${MOST}).`)
})

test('a parent run whose account call fails after a pick with a pool launches its reserved child on dispatch.provider, and the child\'s line says no account could be picked', plugins, async ($, on) => {
  const w = parentWorld(on, refused(FAILED))

  await $.command.run({ command: 'ledger:go', args: 'epic' })

  expect(w.launches).toEqual([{ ...CHILD_LAUNCH, modelSelection: { instanceId: 'claudeAgent', model: MODEL } }])
  expect(childLine(w)).toBe(`${childLaunched} ${FAILED_NOTE}`)
})

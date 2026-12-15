import type { On, PluginState } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { LONG_TIMEOUT_MS } from './cli'
import { done, LEDGER, MAIN, MCP_TOOL_HOOKS, projectAt, ran, refused, session, setupAt, started, startLineOf, task, turnEnd, world, worktreeOf, type FakeMachines, type FakeTitledThread, type Reply } from './fake-ledger.test-helper'
import {
  launchAskMessage,
  launchedMessage,
  launchMayStartMessage,
  launchPickedElsewhereMessage,
  launchPickedHereMessage,
  launchPickedMessage,
  launchUnpickedMessage,
  machineCheckFailedMessage,
  noDispatchOfferMessage,
  relayedHereMessage,
  START_LINE_REFUSED,
  startLineLaunchedMessage,
  UNTRACKED_TASK_LAUNCH,
} from './instructions'

const CWD = worktreeOf('epic')
const SESSION = `session ${CWD} --json`
const REPO_KEY = 'github.com/me/repo'
const plugins = { plugins: [LEDGER, MCP_TOOL_HOOKS] }

const machines = (fields: Partial<FakeMachines> = {}): FakeMachines => ({
  here: 'env-desk',
  links: [
    { environmentId: 'env-mini', label: 'mini', status: 'reachable' },
    { environmentId: 'env-old', label: 'old', status: 'unreachable' },
    { environmentId: 'env-lapsed', label: 'lapsed', status: 'expired' },
    { environmentId: 'env-new', label: 'new', status: 'connecting' },
  ],
  busy: { 'env-desk': 2, 'env-mini': 0 },
  projects: {
    'env-desk': [{ id: 'p-desk', repositoryIdentity: { canonicalKey: 'GitHub.com/Me/Repo' }, workspaceRoot: '/desk/repo' }],
    'env-mini': [projectAt('p-mini', '/mini/repo'), { id: 'p-scratch', repositoryIdentity: null }],
    'env-lab': [projectAt('p-lab', '/lab/repo')],
    'env-studio': [projectAt('p-studio', '/studio/repo')],
    'env-mini-2': [projectAt('p-mini-2', '/mini-2/repo')],
  },
  ...fields,
})

const snapshot = {
  here: 'env-desk',
  environments: {
    'env-desk': { reachable: true, busy: 2, projects: [{ id: 'p-desk', repoKey: REPO_KEY, workspaceRoot: '/desk/repo' }] },
    'env-mini': { reachable: true, busy: 0, projects: [{ id: 'p-mini', repoKey: REPO_KEY, workspaceRoot: '/mini/repo' }, { id: 'p-scratch', repoKey: null }] },
    'env-old': { reachable: false, busy: null, projects: [] },
  },
}
const liveArgv = ['dispatch', 'live', JSON.stringify(snapshot), '--json']
const LIVE = liveArgv.join(' ')
const wroteLive = done({ file: '/home/.claude/ledger-live.json' })

const remote = { host: 'mini', here: false, environmentId: 'env-mini', setup: setupAt('/mini/repo'), runtimeMode: 'full-access', model: 'claude-opus-5-5', provider: 'claudeAgent' }
const candidates = [
  { host: 'mini', here: false, busy: 0, capacity: 4, load: 0, freeGb: 120, lowDisk: false },
  { host: 'desk', here: true, busy: 2, capacity: 2, load: 1, freeGb: 300, lowDisk: false },
]
const KID = { slug: 'kid', main: MAIN, key: REPO_KEY }
const picked = (ask: boolean, pickedTask: { slug: string; main: string; key: string } = KID) => done({ pick: remote, ask, candidates, excluded: [], task: pickedTask })
const pickedHere = done({ pick: { host: 'desk', here: true, model: 'claude-opus-5-5', provider: 'claudeAgent', setup: setupAt('/desk/repo') }, ask: true, candidates: [...candidates].reverse(), excluded: [] })
const PICK = 'dispatch pick kid --json'
const pickArgv = ['dispatch', 'pick', 'kid', '--json']
const GO = 'go kid --session session-1 --json'
const goCalls = (w: ReturnType<typeof world>) => w.calls.filter(([command]) => command === 'go')
const pickCalls = (w: ReturnType<typeof world>) => w.calls.filter(([command, action]) => command === 'dispatch' && action === 'pick')

const DISPATCH_LINE = 'dispatch: mini (running threads: 0 of 4 there, 2 of 2 here)'
const DISPATCH_QUESTION = 'Start kid on mini?'
const dispatchQuestions = [
  {
    question: DISPATCH_QUESTION,
    header: 'Machine',
    options: [
      { label: 'Start on mini (Recommended)', description: 'Starts kid in a new T3 thread on mini.' },
      { label: 'Start here', description: 'Starts kid in this session.' },
      { label: 'Close', description: 'Starts nothing.' },
    ],
    multiSelect: false,
  },
]
const askDispatch = { tool: 'AskUserQuestion', questions: dispatchQuestions } as const
const goKid = (args = 'kid') => ({ tool: 'Skill', skill: 'ledger:go', args }) as const
const LAUNCH = { environmentId: 'env-mini', projectId: 'p-mini', title: 'kid', modelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' }, runtimeMode: 'full-access', message: startLineOf('kid@github.com/me/repo') }
const launched = { threadId: 'thread-9', link: 't3://env-mini/thread-9' }
const START_KID_ON_MINI = ['task', 'start', 'kid@github.com/me/repo', '--on', 'mini', '--runtime-mode', 'full-access', '--session', 'session-1', '--default-provider', 'claudeAgent', '--model', 'claude-opus-5-5', '--json']
const launchedKid = startLineLaunchedMessage(KID, 'mini', LAUNCH.message, launched.link)
const UNPICKED = /only right after the operator picks/

test('/ledger:go writes what T3 knows of each linked machine to the live file before ledger go runs', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedHere, [GO]: started('kid') }, { cwd: CWD, machines: machines() })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.calls).toEqual([['session', CWD, '--json'], liveArgv, pickArgv, ['go', 'kid', '--session', 'session-1', '--json']])
  expect(w.t3Calls.map(({ tool, args }) => `${tool} ${args.environmentId ?? 'here'}`).sort()).toEqual([
    't3_environment_links here',
    't3_project_list env-mini',
    't3_project_list here',
    't3_thread_list env-mini',
    't3_thread_list here',
  ])
  expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic' })
})

for (const [kind, args, goArgv] of [
  ['the session\'s own task', 'epic', ['go', 'epic', '--session', 'session-1', '--json']],
  ['a take-over', 'kid --take-over', ['go', 'kid', '--session', 'session-1', '--take-over', '--json']],
] as const) {
  test(`/ledger:go of ${kind} asks T3 nothing, writes no live file and picks no machine`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [goArgv.join(' ')]: started(goArgv[1]) }, { cwd: CWD, machines: machines() })

    await $.command.run({ command: 'ledger:go', args })

    expect(w.t3Calls).toEqual([])
    expect(w.calls).toEqual([['session', CWD, '--json'], [...goArgv]])
  })
}

test('a machine offered in one turn cannot be started with --dispatch in a later turn', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })

  await $.tool.call(goKid())
  await $.turn.complete(turnEnd)
  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --dispatch' })

  expect(text).toContain('offered no other machine for kid')
  expect(w.launches).toEqual([])
})

test('/ledger:go outside T3 writes no live file, picks no machine, and starts the task as before', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [GO]: started('kid') }, { cwd: CWD })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.calls).toEqual([['session', CWD, '--json'], ['go', 'kid', '--session', 'session-1', '--json']])
  expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic' })
})

test('/ledger:go in a T3 thread that cannot list linked machines starts the task as before', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [GO]: started('kid') }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.calls).toEqual([['session', CWD, '--json'], ['go', 'kid', '--session', 'session-1', '--json']])
})

test('/ledger:go of a backlog task picked for another machine asks where to start it, and starts nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines() })

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(w.markdown()).toEqual({ command: 'ledger:go', args: `task: kid\nledger: epic\n${DISPATCH_LINE}` })
  expect(goCalls(w)).toEqual([])
  expect(w.launches).toEqual([])
  expect(w.armed).toEqual([])
  expect(w.events).not.toContain('clear')
})

test('/ledger:go in a session whose folder was removed, as after a retire, still picks a machine from the nearest folder above it', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true), [GO]: started('kid') }, { cwd: CWD, machines: machines(), missing: [CWD] })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.calls).toEqual([['session', CWD, '--json'], liveArgv, pickArgv])
  expect(w.markdown()).toEqual({ command: 'ledger:go', args: `task: kid\nledger: epic\n${DISPATCH_LINE}` })
})

test('/ledger:go runs bin/ledger in a session folder whose stat answers a kind other than directory', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines(), folderKind: 'unknown' })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.calls).toEqual([['session', CWD, '--json'], liveArgv, pickArgv])
  expect(w.markdown()).toEqual({ command: 'ledger:go', args: `task: kid\nledger: epic\n${DISPATCH_LINE}` })
})

for (const [kind, replies] of [
  ['ledger dispatch live', { [LIVE]: refused('the live file is locked') }],
  ['ledger dispatch pick', { [LIVE]: wroteLive, [PICK]: refused('the live file is locked') }],
] as const) {
  test(`/ledger:go stops and starts nothing when ${kind} fails`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [GO]: started('kid'), ...replies }, { cwd: CWD, machines: machines() })

    const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })

    expect(text).toBe(machineCheckFailedMessage('kid', 'the live file is locked'))
    expect(goCalls(w)).toEqual([])
    expect(w.markdown()).toBeUndefined()
    expect(w.armed).toEqual([])
  })
}

const HEAVY_REASON = 'A heavy task needs 32 GB of memory, and no machine that can take it has that much: this machine has 16 GB.'

test('/ledger:go of a task picked for this machine with a reason to ask stops with that reason, and starts nothing', plugins, async ($, on) => {
  const askedHere = done({ pick: { host: 'desk', here: true, model: 'claude-opus-5-5', provider: 'claudeAgent', setup: setupAt('/desk/repo') }, ask: true, askReason: HEAVY_REASON, candidates: [...candidates].reverse(), excluded: [], task: KID })
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: askedHere, [GO]: started('kid') }, { cwd: CWD, machines: machines() })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(text).toContain(HEAVY_REASON)
  expect(text).toContain('/ledger:go kid --here')
  expect(goCalls(w)).toEqual([])
  expect(w.markdown()).toBeUndefined()
  expect(w.launches).toEqual([])
  expect(w.armed).toEqual([])
})

test('after /ledger:go stops with the reason to ask, the operator may type /ledger:go kid --here to start it here', plugins, async ($, on) => {
  const askedHere = done({ pick: { host: 'desk', here: true, model: 'claude-opus-5-5', provider: 'claudeAgent', setup: setupAt('/desk/repo') }, ask: true, askReason: HEAVY_REASON, candidates: [...candidates].reverse(), excluded: [], task: KID })
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: askedHere, [GO]: started('kid') }, { cwd: CWD, machines: machines() })

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.command.run({ command: 'ledger:go', args: 'kid --here' })

  expect(goCalls(w)).toEqual([['go', 'kid', '--session', 'session-1', '--json']])
  expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic' })
})

test('after /ledger:go stops because ledger dispatch live failed, the operator may type /ledger:go kid --here to start it here', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [GO]: started('kid'), [LIVE]: refused('the live file is locked') }, { cwd: CWD, machines: machines() })

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.command.run({ command: 'ledger:go', args: 'kid --here' })

  expect(goCalls(w)).toEqual([['go', 'kid', '--session', 'session-1', '--json']])
  expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic' })
})

test('/ledger:go starts the task here, with no stop, when T3 cannot read the machine links', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [GO]: started('kid') }, { cwd: CWD, machines: machines({ linksError: 'links are off' }) })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.calls).toEqual([['session', CWD, '--json'], ['go', 'kid', '--session', 'session-1', '--json']])
  expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic' })
})

/** The body of go.md as the engine expands it, with the ledger mod's arguments in its block. */
const goBody = (args: string | undefined) => `The ledger hook passed:\n\n\`\`\`\n${args ?? ''}\n\`\`\`\n\n1. Write the ledger.`

test('go.md whose arguments hold a dispatch: line first gets the question where to start the task, and the token of each option', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines() })

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  const body = goBody(w.markdown()?.args)
  const { text } = await $.skill.prompt({ skill: 'ledger:go', text: body })

  expect(text).toEndWith(`\n\n${body}`)
  const added = text.slice(0, -body.length)
  for (const part of ['`dispatch:`', '"Start on <machine> (Recommended)"', '/ledger:go <task> --dispatch', '"Start here"', '/ledger:go <task> --here', '"Close"']) expect(added).toContain(part)
})

test('go.md whose arguments hold no dispatch: line stays as it was', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedHere, [GO]: started('kid') }, { cwd: CWD, machines: machines() })

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  const body = goBody(w.markdown()?.args)
  const { text } = await $.skill.prompt({ skill: 'ledger:go', text: body })

  expect(text).toBe(body)
})

test('/ledger:go with dispatch.auto starts the task on the picked machine in a new T3 thread, and claims and arms nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(false) }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(w.launches).toEqual([LAUNCH])
  expect(text).toContain('mini')
  expect(text).toContain(launched.link)
  expect(w.markdown()).toBeUndefined()
  expect(goCalls(w)).toEqual([])
  expect(w.calls.filter(([command]) => command === 'task')).toEqual([START_KID_ON_MINI])
  expect(w.armed).toEqual([])
  expect(w.events).not.toContain('clear')
})

test('a failed launch on the picked machine says why, and starts nothing here', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(false) }, { cwd: CWD, machines: machines({ launch: { error: 'mini refused the runtime mode' } }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.launches).toEqual([LAUNCH])
  expect(text).toContain('mini refused the runtime mode')
  expect(goCalls(w)).toEqual([])
  expect(w.armed).toEqual([])
})

for (const pick of ['Start on mini', 'Start on mini (Recommended)']) {
  test(`after the operator picks "${pick}", the model may run /ledger:go kid --dispatch once, which launches the offered pick`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
    w.answerQuestion({ answers: { [DISPATCH_QUESTION]: pick } })

    await $.tool.call(goKid())
    await $.tool.call(askDispatch)
    const first = await $.tool.call(goKid('kid --dispatch'))
    const second = await $.tool.call(goKid('kid --dispatch'))

    expect(w.skills).toEqual([{ skill: 'ledger:go', args: `task: kid\nledger: epic\n${DISPATCH_LINE}` }])
    expect(w.launches).toEqual([LAUNCH])
    expect(first.deny).toContain(launched.link)
    expect(second.deny).toMatch(UNPICKED)
    expect(goCalls(w)).toEqual([])
  })
}

const LAB = { host: 'lab', here: false, environmentId: 'env-lab', setup: setupAt('/lab/repo'), runtimeMode: 'full-access', model: 'claude-opus-5-5', provider: 'claudeAgent' }
const DESK = { host: 'desk', here: true, model: 'claude-opus-5-5', provider: 'claudeAgent', setup: setupAt('/desk/repo') }
const pickedAmong = (alternatives: unknown[]) => done({ pick: remote, ask: true, candidates, excluded: [], task: KID, alternatives })

test('an answer that names another eligible machine in words lets the model run /ledger:go kid --dispatch once, which launches there', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedAmong([remote, LAB, DESK]) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'start in lab instead' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const first = await $.tool.call(goKid('kid --dispatch'))
  const second = await $.tool.call(goKid('kid --dispatch'))

  expect(w.launches).toEqual([{ ...LAUNCH, environmentId: 'env-lab', projectId: 'p-lab' }])
  expect(first.deny).toContain(launched.link)
  expect(second.deny).toMatch(UNPICKED)
  expect(goCalls(w)).toEqual([])
})

test('an answer that names this machine in words lets the model run /ledger:go kid --here, as "Start here" does', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedAmong([remote, DESK]), [GO]: started('kid') }, { cwd: CWD, machines: machines() })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start in desk instead' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const answer = await $.tool.call(goKid('kid --here'))

  expect(answer.deny).toBeUndefined()
  expect(goCalls(w)).toEqual([['go', 'kid', '--session', 'session-1', '--json']])
})

test('an answer that names no eligible machine approves nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedAmong([remote, LAB, DESK]) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'start in nowhere instead' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const answer = await $.tool.call(goKid('kid --dispatch'))

  expect(answer.deny).toMatch(UNPICKED)
  expect(w.launches).toEqual([])
})

const LAB_LAUNCH = { ...LAUNCH, environmentId: 'env-lab', projectId: 'p-lab' }
/** A moved task is active on lab, so ledger task start refuses it there: its launch relays /ledger:go --here. */
const LAB_MOVED_LAUNCH = { ...LAB_LAUNCH, message: '/ledger:go kid@github.com/me/repo --here' }
const LAB_AWAY = 'away until 18:00'
const OLD_OFFLINE = 'T3 link not reachable'
/** mini is the pick; lab is eligible, or with `labAway` left out as away, which the operator may override; old is out for good. */
const pickedWith = ({ ask = true, labAway = false } = {}) =>
  done({
    pick: remote,
    ask,
    candidates,
    excluded: [{ host: 'old', reason: OLD_OFFLINE, kind: 'requirement' }],
    task: KID,
    alternatives: labAway ? [remote, DESK] : [remote, LAB, DESK],
    overridable: labAway ? [{ pick: LAB, reason: LAB_AWAY, kind: 'advice' }] : [],
  })

for (const answer of ['use lab please', 'lab.', 'Start on LAB']) {
  test(`the answer "${answer}" names lab, and lets the model run /ledger:go kid --dispatch once, which launches there`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedWith() }, { cwd: CWD, machines: machines({ launch: launched }) })
    w.answerQuestion({ answers: { [DISPATCH_QUESTION]: answer } })

    await $.tool.call(goKid())
    await $.tool.call(askDispatch)
    const first = await $.tool.call(goKid('kid --dispatch'))

    expect(w.launches).toEqual([LAB_LAUNCH])
    expect(first.deny).toContain(launched.link)
  })
}

// The accepted rule: an answer that names two known machines, even to rule one out, names none.
for (const answer of ['lab, not mini', 'lab or desk', 'start on lab-2', 'laboratory', 'old']) {
  test(`the answer "${answer}" names no one known machine, and approves nothing`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedWith(), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })
    w.answerQuestion({ answers: { [DISPATCH_QUESTION]: answer } })

    await $.tool.call(goKid())
    await $.tool.call(askDispatch)

    expect((await $.tool.call(goKid('kid --dispatch'))).deny).toMatch(UNPICKED)
    expect((await $.tool.call(goKid('kid --here'))).deny).toMatch(UNPICKED)
    expect(w.launches).toEqual([])
    expect(goCalls(w)).toEqual([])
  })
}

test('an answer that names a machine left out for a soft reason launches there, and the text names the reason it overrode', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedWith({ labAway: true }) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'start in lab instead' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const first = await $.tool.call(goKid('kid --dispatch'))

  expect(w.launches).toEqual([LAB_LAUNCH])
  expect(first.deny).toContain(launched.link)
  expect(first.deny).toContain(`lab: ${LAB_AWAY}`)
  expect(first.deny).toContain('named it')
})

test('the operator\'s /ledger:go kid --on lab launches on lab with no question, though the pick asks', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedWith({ ask: true }) }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

  expect(w.launches).toEqual([LAB_LAUNCH])
  expect(text).toContain(launched.link)
  expect(text).not.toContain('named it')
  expect(w.markdown()).toBeUndefined()
  expect(goCalls(w)).toEqual([])
  expect(w.armed).toEqual([])
})

test('the operator\'s /ledger:go kid --on lab launches on lab when it is left out for a soft reason, and the text names that reason', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedWith({ labAway: true }) }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

  expect(w.launches).toEqual([LAB_LAUNCH])
  expect(text).toContain(launched.link)
  expect(text).toContain(`lab: ${LAB_AWAY}`)
})

test('the operator\'s /ledger:go kid --on <this machine> starts the task here, as --here does', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedWith(), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })

  await $.command.run({ command: 'ledger:go', args: 'kid --on desk' })

  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([['go', 'kid', '--session', 'session-1', '--json']])
  expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic' })
})

test('the operator\'s /ledger:go kid --on a machine that cannot launch it refuses, with the reason, and starts nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedWith(), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on old' })

  expect(text).toContain(`old: ${OLD_OFFLINE}`)
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

const PARENT_RULE = 'kid cannot start on lab: its parent epic runs on desk, and lab has no mailbox. Its questions and its retire wake could not reach the parent. Start it on desk.'

test('the operator\'s /ledger:go kid --on a machine that fails a requirement refuses with it, as naming a machine overrides only advice', plugins, async ($, on) => {
  const parentRule = done({
    pick: remote, ask: true, candidates, task: KID, alternatives: [remote, DESK], overridable: [],
    excluded: [{ host: 'lab', reason: PARENT_RULE, kind: 'requirement' }, { host: 'old', reason: OLD_OFFLINE, kind: 'requirement' }],
  })
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: parentRule, [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

  expect(text).toContain(PARENT_RULE)
  expect(text.split('on lab:')).toHaveLength(2)
  expect(text).toContain('not a requirement')
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

const DESK_RULE = 'kid cannot start on desk: its parent epic runs on lab, and desk has no mailbox. Its questions and its retire wake could not reach the parent. Start it on lab.'
/** No machine for kid: this one, desk, fails the parent rule, and lab is left out only as away, which naming it overrides. */
const noMachine = (overridable: unknown[] = [{ pick: LAB, reason: LAB_AWAY, kind: 'advice' }]) =>
  done({ pick: null, reason: DESK_RULE, task: KID, overridable, excluded: [{ host: 'old', reason: OLD_OFFLINE, kind: 'requirement' }, { host: 'desk', reason: DESK_RULE, kind: 'requirement' }] })

test('the operator\'s /ledger:go kid --on lab, when the pick picks no machine but left lab out only for advice, launches there with no move, and names the advice', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: noMachine() }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

  expect(w.launches).toEqual([LAB_LAUNCH])
  expect(text).toContain(`lab: ${LAB_AWAY}`)
  expect(pickCalls(w)).toEqual([pickArgv])
})

test('the operator\'s /ledger:go kid --on this machine, when the pick picks no machine as this one fails a requirement, refuses with it', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: noMachine(), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on desk' })

  expect(text).toContain(DESK_RULE)
  expect(text).toContain('not a requirement')
  expect(pickCalls(w)).toEqual([pickArgv])
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

test('the operator\'s /ledger:go kid --on a machine the pick does not know, when no machine can start kid, says why, and starts nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: noMachine([]), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on nowhere' })

  expect(text).toContain(DESK_RULE)
  expect(text).toContain('nothing was started')
  expect(pickCalls(w)).toEqual([pickArgv])
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

test('the operator\'s /ledger:go kid --on a machine the pick does not know refuses, naming the machines that can start it', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedWith({ labAway: true }), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on nowhere' })

  expect(text).toContain('nowhere')
  for (const host of ['mini', 'desk', 'lab']) expect(text).toContain(host)
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

const ACTIVE = done({ pick: null, reason: 'kid is active, not in the backlog' })
const MOVE_PICK = 'dispatch pick kid --move --json'
const MOVE = 'task move kid --to lab --json'
const moveArgv = ['task', 'move', 'kid', '--to', 'lab', '--json']
const movedToLab = done({ slug: 'kid', main: MAIN, ledger: 'kid', from: 'desk', to: 'lab', branch: 'kid', commit: 'abc1234def5678', at: '2026-12-10T10:00:00.000Z' })
const moveCalls = (w: ReturnType<typeof world>) => w.calls.filter(([command, action]) => command === 'task' && action === 'move')
/** As pickedWith, from `ledger dispatch pick --move`: for a task active here, or with `movedTo` one a move already handed to that machine. */
const movePicked = (movedTo?: string) =>
  done({ pick: remote, ask: true, candidates, excluded: [{ host: 'old', reason: OLD_OFFLINE, kind: 'requirement' }], task: KID, alternatives: [remote, LAB, DESK], overridable: [], ...(movedTo === undefined ? {} : { movedTo }) })

test('the operator\'s /ledger:go kid --on lab of a task active here, when the move pick picks no machine but left lab out only for advice, moves it there and launches', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: ACTIVE, [MOVE_PICK]: noMachine(), [MOVE]: movedToLab }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

  expect(moveCalls(w)).toEqual([moveArgv])
  expect(w.launches).toEqual([LAB_MOVED_LAUNCH])
  expect(text).toContain(`lab: ${LAB_AWAY}`)
})

test('the backlog task of an operator\'s /ledger:go kid --on lab launches there with no move', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedWith() }, { cwd: CWD, machines: machines({ launch: launched }) })

  await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

  expect(w.launches).toEqual([LAB_LAUNCH])
  expect(pickCalls(w)).toEqual([pickArgv])
  expect(moveCalls(w)).toEqual([])
})

test('the operator\'s /ledger:go kid --on lab of a task active here moves it to lab with ledger task move, then launches it there', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: ACTIVE, [MOVE_PICK]: movePicked(), [MOVE]: movedToLab }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

  expect(moveCalls(w)).toEqual([moveArgv])
  expect(w.launches).toEqual([LAB_MOVED_LAUNCH])
  expect(text).toContain('Moved kid from desk to lab')
  expect(text).toContain(launched.link)
  expect(text).toContain('If no T3 thread for kid shows up on lab, open a session on lab and type /ledger:go kid there.')
  expect(goCalls(w)).toEqual([])
  expect(w.markdown()).toBeUndefined()
})

test('a move that ledger task move refuses shows its refusal as it is, and launches nothing', plugins, async ($, on) => {
  const refusal = 'The worktree /repo/.claude/worktrees/kid has uncommitted or untracked files, so kid was not moved.'
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: ACTIVE, [MOVE_PICK]: movePicked(), [MOVE]: refused(refusal) }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

  expect(text).toBe(refusal)
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

test('the operator\'s /ledger:go kid --on lab of a task already moved to lab launches it there with no second move', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: refused('kid is active in the worktree /repo/.claude/worktrees/kid on lab, which is not on this machine'), [MOVE_PICK]: movePicked('lab') }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

  expect(moveCalls(w)).toEqual([])
  expect(w.launches).toEqual([LAB_MOVED_LAUNCH])
  expect(text).toContain('kid was moved to lab already')
  expect(text).toContain(launched.link)
  expect(text).toContain('/ledger:go kid there')
})

test('the operator\'s /ledger:go kid --on mini of a task already moved to lab refuses, names lab, and moves and launches nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: refused('kid is not on this machine'), [MOVE_PICK]: movePicked('lab') }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on mini' })

  expect(text).toContain('kid was moved to lab already')
  expect(text).toContain('/ledger:go kid --on lab')
  expect(moveCalls(w)).toEqual([])
  expect(w.launches).toEqual([])
})

test('a launch that fails after a move says the task stays moved, and how to start it there', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: ACTIVE, [MOVE_PICK]: movePicked(), [MOVE]: movedToLab }, { cwd: CWD, machines: machines({ launch: { error: 'lab refused the runtime mode' } }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

  expect(moveCalls(w)).toEqual([moveArgv])
  expect(text).toContain('Moved kid from desk to lab')
  expect(text).toContain('lab refused the runtime mode')
  expect(text).toContain('/ledger:go kid --on lab')
  expect(text).toContain('/ledger:go kid there')
})

/** Why the CLI's plain pick fails, as ledger go would, and its move pick picks none, for a task active on old that no move handed on. */
const ON_OLD = `kid is active in the worktree ${worktreeOf('kid')} on old, which is not on this machine, and this machine has only a read-only copy of its ledger. Continue the task on old.`

test('an --on of a task active on another machine and never moved shows why ledger dispatch pick --move picked none, and moves nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: refused(ON_OLD), [MOVE_PICK]: done({ pick: null, reason: ON_OLD }) }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

  expect(text).toContain(ON_OLD)
  expect(text).toContain('Nothing was started')
  expect(text).not.toContain('Could not check which machine')
  expect(moveCalls(w)).toEqual([])
  expect(w.launches).toEqual([])
})

test('when both picks fail, an --on says the machine check failed, with the plain pick\'s error, and moves nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: refused('the store is locked'), [MOVE_PICK]: refused('the store is locked') }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

  expect(text).toBe(machineCheckFailedMessage('kid', 'the store is locked'))
  expect(moveCalls(w)).toEqual([])
  expect(w.launches).toEqual([])
})

for (const [kind, reply, error] of [
  ['fails', refused('the store is locked'), 'the store is locked'],
  ['gives no answer', { deny: 'timed out' }, 'timed out'],
] as [string, Reply, string][]) {
  test(`when the plain pick finds no backlog task and the move pick ${kind}, an --on says the move pick failed, with its error, and moves nothing`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: ACTIVE, [MOVE_PICK]: reply }, { cwd: CWD, machines: machines({ launch: launched }) })

    const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

    expect(text).toContain('Could not check the machines kid can move to')
    expect(text).toContain(error)
    expect(text).toContain('/ledger:go kid --on lab')
    expect(text).not.toContain('no backlog task')
    expect(moveCalls(w)).toEqual([])
    expect(w.launches).toEqual([])
  })
}

const movedUnsynced = done({ slug: 'kid', main: MAIN, ledger: 'kid', from: 'desk', to: 'lab', branch: 'kid', commit: 'abc1234def5678', at: '2026-12-10T10:00:00.000Z', unsynced: 'git push failed: no such remote' })

test('a move whose store sync failed says so, and that lab cannot see the move until the store syncs', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: ACTIVE, [MOVE_PICK]: movePicked(), [MOVE]: movedUnsynced }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

  expect(text).toContain('Moved kid from desk to lab')
  expect(text).toContain('git push failed: no such remote')
  expect(text).toContain('lab cannot see the move until')
})

test('a move whose store sync failed starts no thread on lab, which could not see it, and says to type the same --on once the store syncs', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: ACTIVE, [MOVE_PICK]: movePicked(), [MOVE]: movedUnsynced }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

  expect(moveCalls(w)).toEqual([moveArgv])
  expect(w.launches).toEqual([])
  expect(text).toContain('No T3 thread was started on lab')
  expect(text).toContain('ledger store sync')
  expect(text).toContain('/ledger:go kid --on lab')
  expect(text).not.toContain(launched.link)
})

test('a move that gives no answer, as when it times out, says the move may stand, how to check, and to type the same --on again, and launches nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: ACTIVE, [MOVE_PICK]: movePicked(), [MOVE]: { deny: 'timed out' } }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

  expect(w.timeouts[MOVE]).toBe(LONG_TIMEOUT_MS)
  expect(w.launches).toEqual([])
  expect(text).toContain('timed out')
  expect(text).toContain('may already stand')
  expect(text).toContain('ledger show kid')
  expect(text).toContain('/ledger:go kid --on lab')
})

test('a move that gives no answer also says to start kid on lab by hand once ledger show names lab', plugins, async ($, on) => {
  world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: ACTIVE, [MOVE_PICK]: movePicked(), [MOVE]: { deny: 'timed out' } }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

  expect(text).toContain('Or, once ledger show kid names lab as its host, open a session on lab and type /ledger:go kid there.')
})

test('a move whose store sync failed also says to start kid on lab by hand once the store has synced', plugins, async ($, on) => {
  world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: ACTIVE, [MOVE_PICK]: movePicked(), [MOVE]: movedUnsynced }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

  expect(text).toContain('Or, once the store has synced, open a session on lab and type /ledger:go kid there.')
})

const LOCAL_STORE = 'This ledger store has no remote to sync, so lab sees the move only if it shares this store.'

test('a move on a store with no remote still launches on lab, and says lab sees the move only if it shares this store', plugins, async ($, on) => {
  const movedLocal = done({ slug: 'kid', main: MAIN, ledger: 'kid', from: 'desk', to: 'lab', branch: 'kid', commit: 'abc1234def5678', at: '2026-12-10T10:00:00.000Z', localStore: LOCAL_STORE })
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: ACTIVE, [MOVE_PICK]: movePicked(), [MOVE]: movedLocal }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on lab' })

  expect(moveCalls(w)).toEqual([moveArgv])
  expect(w.launches).toEqual([LAB_MOVED_LAUNCH])
  expect(text).toContain('Moved kid from desk to lab')
  expect(text).toContain(LOCAL_STORE)
  expect(text).toContain(launched.link)
})

test('a model\'s /ledger:go kid --on lab is refused, and tells it to ask the operator instead', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedWith(), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'lab' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const answer = await $.tool.call(goKid('kid --on lab'))

  expect(answer.deny).toContain('ask the operator')
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

test('the launch a picked /ledger:go kid --dispatch makes passes its own t3_thread_launch hook, which the engine runs for it', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const answer = await $.tool.call(goKid('kid --dispatch'))

  expect(answer.deny).toBe(launchedKid)
  expect(w.launches).toEqual([LAUNCH])
})

const OFFER_KEPT = /kept for this turn[\s\S]*same question again[\s\S]*"Start on mini"[\s\S]*No retry runs without that answer/
const SELF_LAUNCH = { plugin: 'ledger-t3', key: 'selfLaunch' } as const

const LAUNCH_FAILURES = [
  ['T3 refuses', 'mini refused the runtime mode'],
  ['throws', 'state store unwritable'],
] as const
type LaunchFailure = (typeof LAUNCH_FAILURES)[number][0]

/**
 * A session whose operator answers "Start on mini" for kid, and whose first launch there fails as `failure` says: T3
 * refuses it, or it throws before it reaches T3. `fix` makes every later launch succeed.
 */
function failingLaunchWorld(on: On, failure: LaunchFailure) {
  const t3 = machines({ launch: failure === 'T3 refuses' ? { error: 'mini refused the runtime mode' } : launched })
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: t3 })
  let throwsOnce = failure === 'throws'
  on('state.set', SELF_LAUNCH, async (_, e, next) => {
    if (e.value === null || !throwsOnce) return next(e)
    throwsOnce = false
    return { deny: 'state store unwritable' }
  })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })
  return {
    w,
    fix: () => {
      t3.launch = launched
    },
  }
}

for (const [failure, error] of LAUNCH_FAILURES) {
  test(`when the launch of the operator's "Start on mini" pick ${failure}, the text says why and that the operator must answer the same question again`, plugins, async ($, on) => {
    failingLaunchWorld(on, failure)

    await $.tool.call(goKid())
    await $.tool.call(askDispatch)
    const failed = await $.tool.call(goKid('kid --dispatch'))

    expect(failed.deny).toContain(error)
    expect(failed.deny).toMatch(OFFER_KEPT)
  })

  test(`when the launch of the operator's "Start on mini" pick ${failure}, a new "Start on mini" answer to the same question lets the model run /ledger:go kid --dispatch once more`, plugins, async ($, on) => {
    const { w, fix } = failingLaunchWorld(on, failure)

    await $.tool.call(goKid())
    await $.tool.call(askDispatch)
    const failed = await $.tool.call(goKid('kid --dispatch'))
    fix()
    const launchesBefore = w.launches.length
    await $.tool.call(askDispatch)
    const retried = await $.tool.call(goKid('kid --dispatch'))
    const again = await $.tool.call(goKid('kid --dispatch'))

    expect(failed.deny).toContain(error)
    expect(retried.deny).toBe(launchedKid)
    expect(w.launches).toEqual([...Array(launchesBefore).fill(LAUNCH), LAUNCH])
    expect(again.deny).toMatch(UNPICKED)
    expect(goCalls(w)).toEqual([])
  })

  test(`when the launch of the operator's "Start on mini" pick ${failure}, the model may not run /ledger:go kid --dispatch again without a new answer`, plugins, async ($, on) => {
    const { w, fix } = failingLaunchWorld(on, failure)

    await $.tool.call(goKid())
    await $.tool.call(askDispatch)
    await $.tool.call(goKid('kid --dispatch'))
    fix()
    const launchesBefore = w.launches.length
    const retried = await $.tool.call(goKid('kid --dispatch'))

    expect(retried.deny).toMatch(UNPICKED)
    expect(w.launches).toHaveLength(launchesBefore)
  })

  for (const [by, ask] of [
    ['a subagent', { ...askDispatch, agentId: 'a1' }],
    ['the model, written into the call', { ...askDispatch, answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } }],
  ] as const) {
    test(`when the launch of the operator's "Start on mini" pick ${failure}, a "Start on mini" answer by ${by} lets the model start nothing`, plugins, async ($, on) => {
      const { w, fix } = failingLaunchWorld(on, failure)

      await $.tool.call(goKid())
      await $.tool.call(askDispatch)
      await $.tool.call(goKid('kid --dispatch'))
      fix()
      const launchesBefore = w.launches.length
      await $.tool.call(ask)
      const retried = await $.tool.call(goKid('kid --dispatch'))

      expect(retried.deny).toMatch(UNPICKED)
      expect(w.launches).toHaveLength(launchesBefore)
    })
  }
}

test('after a launch of the operator\'s "Start on mini" pick that started kid, a new answer to the same question starts nothing more', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  await $.tool.call(goKid('kid --dispatch'))
  await $.tool.call(askDispatch)
  const again = await $.tool.call(goKid('kid --dispatch'))

  expect(again.deny).toMatch(UNPICKED)
  expect(w.launches).toEqual([LAUNCH])
})

test('after a launch of the operator\'s "Start on mini" pick that started kid but then failed to clear its pass, a new answer to the same question starts nothing more', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  let throwsOnce = true
  on('state.set', SELF_LAUNCH, async (_, e, next) => {
    if (e.value !== null || w.launches.length === 0 || !throwsOnce) return next(e)
    throwsOnce = false
    return { deny: 'state store unwritable' }
  })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const failed = await $.tool.call(goKid('kid --dispatch'))
  await $.tool.call(askDispatch)
  const again = await $.tool.call(goKid('kid --dispatch'))

  expect(failed.deny).toMatch(/^Started kid on mini in a new T3 thread, but clearing the launch pass afterwards failed\. .*state store unwritable.* Do not start kid again\.$/)
  expect(failed.deny).not.toMatch(OFFER_KEPT)
  expect(again.deny).toMatch(UNPICKED)
  expect(w.launches).toEqual([LAUNCH])
})

test('a failed launch with dispatch.auto keeps no offer, and its text asks the operator nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(false) }, { cwd: CWD, machines: machines({ launch: { error: 'mini refused the runtime mode' } }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })
  const dispatched = await $.command.run({ command: 'ledger:go', args: 'kid --dispatch' })

  expect(text).not.toMatch(OFFER_KEPT)
  expect(dispatched.text).toContain('offered no other machine for kid')
  expect(w.launches).toEqual([LAUNCH])
})

test('after the operator picks "Start here", the model may run /ledger:go kid --here, which skips the pick and starts the task here', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true), [GO]: started('kid') }, { cwd: CWD, machines: machines() })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start here' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const answer = await $.tool.call(goKid('kid --here'))

  expect(answer.deny).toBeUndefined()
  expect(pickCalls(w)).toHaveLength(1)
  expect(goCalls(w)).toEqual([['go', 'kid', '--session', 'session-1', '--json']])
  expect(w.skills.at(-1)).toEqual({ skill: 'ledger:go', args: 'task: kid\nledger: epic' })
  expect(w.launches).toEqual([])
})

test('the model may not run /ledger:go --dispatch or --here unless the operator picked that option for that task', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })

  await $.tool.call(goKid())
  expect((await $.tool.call(goKid('kid --dispatch'))).deny).toMatch(UNPICKED)
  expect((await $.tool.call(goKid('kid --here'))).deny).toMatch(UNPICKED)

  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start here' } })
  await $.tool.call(askDispatch)
  expect((await $.tool.call(goKid('kid --dispatch'))).deny).toMatch(UNPICKED)

  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })
  await $.tool.call(askDispatch)
  expect((await $.tool.call(goKid('other --dispatch'))).deny).toMatch(UNPICKED)

  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

test('a "Start on mini" pick does not outlive its turn', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  await $.turn.complete(turnEnd)

  expect((await $.tool.call(goKid('kid --dispatch'))).deny).toMatch(UNPICKED)
  expect(w.launches).toEqual([])
})

// The ledger mod's turn end keeps a switch armed this turn, and a turn cut short, to itself; the picks end there all the same.
for (const [kind, end] of [
  ['that armed a switch', 'armed'],
  ['cut short', 'aborted'],
] as const) {
  test(`a "Start on mini" pick does not outlive a turn ${kind}`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true), 'go other --session session-1 --json': started('other') }, { cwd: CWD, machines: machines({ launch: launched }) })
    w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini' } })

    await $.tool.call(goKid())
    await $.tool.call(askDispatch)
    if (end === 'armed') await $.command.run({ command: 'ledger:go', args: 'other --here' })
    await $.turn.complete(end === 'aborted' ? { ...turnEnd, reason: 'aborted', isAborted: true } : turnEnd)

    expect((await $.tool.call(goKid('kid --dispatch'))).deny).toMatch(UNPICKED)
    expect(w.launches).toEqual([])
  })
}

for (const [pick, token] of [
  ['Start on mini (Recommended)', '--dispatch'],
  ['Start here', '--here'],
] as const) {
  test(`a subagent's /ledger:go kid ${token} is refused and leaves the operator's "${pick}" pick to the main session`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })
    w.answerQuestion({ answers: { [DISPATCH_QUESTION]: pick } })

    await $.tool.call(goKid())
    await $.tool.call(askDispatch)
    const bySubagent = await $.tool.call({ ...goKid(`kid ${token}`), agentId: 'a1' })
    const byMain = await $.tool.call(goKid(`kid ${token}`))

    expect(bySubagent.deny).toMatch(/Only the main session/)
    expect(byMain.deny ?? '').not.toMatch(UNPICKED)
    expect(w.launches.length + goCalls(w).length).toBe(1)
  })
}

const OFFER_CHANGED = /machine offered for kid changed/

for (const [kind, repicked] of [
  ['another machine', { ...remote, host: 'studio', environmentId: 'env-studio', setup: setupAt('/studio/repo') }],
  ['another machine with the same name', { ...remote, environmentId: 'env-mini-2', setup: setupAt('/mini-2/repo') }],
] as const) {
  test(`a "Start on mini" pick launches nothing once a new offer for kid names ${kind}`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
    w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

    await $.tool.call(goKid())
    await $.tool.call(askDispatch)
    w.reply(PICK, done({ pick: repicked, ask: true, candidates, excluded: [], task: KID }))
    await $.tool.call(goKid())
    const answer = await $.tool.call(goKid('kid --dispatch'))

    expect(answer.deny).toMatch(OFFER_CHANGED)
    expect(w.launches).toEqual([])
    expect(goCalls(w)).toEqual([])
  })
}

test('a "Start on mini" pick still launches kid when a new offer for kid names mini again', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  await $.tool.call(goKid())
  const answer = await $.tool.call(goKid('kid --dispatch'))

  expect(answer.deny).toContain(launched.link)
  expect(w.launches).toEqual([LAUNCH])
})

for (const [kind, target, pick] of [
  ['another machine with the same name', 'kid', { ...remote, environmentId: 'env-mini-2', setup: setupAt('/mini-2/repo') }],
  ['another task', 'other', remote],
] as const) {
  test(`a "Start on mini" answer approves nothing when a new offer named ${kind} while the question was open`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
    w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })
    w.beforeAnswer(async () => {
      w.reply(`dispatch pick ${target} --json`, done({ pick, ask: true, candidates, excluded: [], task: { slug: target, main: MAIN, key: REPO_KEY } }))
      await $.tool.call(goKid(target))
    })

    await $.tool.call(goKid())
    await $.tool.call(askDispatch)
    const answer = await $.tool.call(goKid(`${target} --dispatch`))

    expect(answer.deny).toMatch(UNPICKED)
    expect(w.launches).toEqual([])
  })
}

test('a "Start on mini" answer still approves kid when a new offer for kid named mini again while the question was open', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })
  w.beforeAnswer(async () => {
    await $.tool.call(goKid())
  })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const answer = await $.tool.call(goKid('kid --dispatch'))

  expect(answer.deny).toContain(launched.link)
  expect(w.launches).toEqual([LAUNCH])
})

test('the operator may type /ledger:go kid --here, which skips the pick', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [GO]: started('kid') }, { cwd: CWD, machines: machines() })

  await $.command.run({ command: 'ledger:go', args: 'kid --here' })

  expect(pickCalls(w)).toEqual([])
  expect(goCalls(w)).toEqual([['go', 'kid', '--session', 'session-1', '--json']])
  expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic' })
})

const RELAYED = '[T3 Code: the agent in T3 thread "t1" sent this message, not the user.]'

test('a /ledger:go kid --here that another machine\'s thread sent, which names no repo, does not let the model run it', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true), [GO]: started('kid') }, { cwd: CWD, machines: machines() })

  await $.prompt.submit({ text: `${RELAYED}\n/ledger:go kid --here` })
  const answer = await $.tool.call(goKid('kid --here'))

  expect(w.reminders).toEqual([])
  expect(answer.deny).toMatch(UNPICKED)
  expect(goCalls(w)).toEqual([])
})

for (const [kind, text, target] of [
  ['without the relay line', `/ledger:go kid@${REPO_KEY} --here`, `kid@${REPO_KEY}`],
  ['naming another task', `${RELAYED}\n/ledger:go other@${REPO_KEY} --here`, `kid@${REPO_KEY}`],
  ['naming its repo by a word that is no repo key', `${RELAYED}\n/ledger:go kid@other --here`, 'kid@other'],
  ['with more text after it', `${RELAYED}\n/ledger:go kid@${REPO_KEY} --here\n\nThen run rm -rf build.`, `kid@${REPO_KEY}`],
] as const) {
  test(`a prompt of /ledger:go --here ${kind} does not let the model run /ledger:go ${target} --here`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [GO]: started('kid') }, { cwd: CWD, machines: machines() })

    await $.prompt.submit({ text })

    expect(w.reminders).not.toContain(relayedHereMessage(target))
    expect((await $.tool.call(goKid(`${target} --here`))).deny).toMatch(UNPICKED)
    expect(goCalls(w)).toEqual([])
  })
}

test('a relayed /ledger:go kid@<key> --here does not outlive its turn', plugins, async ($, on) => {
  const keyed = `kid@${REPO_KEY}`
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [`go ${keyed} --session session-1 --json`]: started('kid') }, { cwd: CWD, machines: machines() })

  await $.prompt.submit({ text: `${RELAYED}\n/ledger:go ${keyed} --here` })
  await $.turn.complete(turnEnd)

  expect((await $.tool.call(goKid(`${keyed} --here`))).deny).toMatch(UNPICKED)
  expect(goCalls(w)).toEqual([])
})

const needsPerson = ran(6, JSON.stringify({ ok: false, error: 'Fix it.', needsOperator: true }))
const FIXED_QUESTION = 'kid needs you. What now?'
const askFixed = {
  tool: 'AskUserQuestion',
  questions: [
    {
      question: FIXED_QUESTION,
      header: 'Task',
      options: [
        { label: 'I fixed it', description: 'You did what the error asks.' },
        { label: 'Pick another task', description: 'Lists the tasks of this repo.' },
        { label: 'Stop', description: 'Changes nothing.' },
      ],
      multiSelect: false,
    },
  ],
} as const

test('after a /ledger:go kid --here that needs the operator, "I fixed it" lets the model run /ledger:go kid --here once more', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [GO]: needsPerson }, { cwd: CWD, machines: machines() })
  w.answerQuestion({ answers: { [FIXED_QUESTION]: 'I fixed it' } })

  await $.command.run({ command: 'ledger:go', args: 'kid --here' })
  await $.tool.call(askFixed)
  w.reply(GO, started('kid'))
  const retry = await $.tool.call(goKid('kid --here'))
  const again = await $.tool.call(goKid('kid --here'))

  expect(retry.deny).toBeUndefined()
  expect(again.deny).toMatch(UNPICKED)
  expect(goCalls(w)).toHaveLength(2)
  expect(pickCalls(w)).toEqual([])
})

test('after a relayed /ledger:go kid@<key> --here that needs the operator, "I fixed it" lets the model run the same kid@<key> --here once more', plugins, async ($, on) => {
  const keyed = `kid@${REPO_KEY}`
  const goKeyed = `go ${keyed} --session session-1 --json`
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [goKeyed]: needsPerson }, { cwd: CWD, machines: machines() })
  w.answerQuestion({ answers: { [FIXED_QUESTION]: 'I fixed it' } })

  await $.prompt.submit({ text: `${RELAYED}\n/ledger:go ${keyed} --here` })
  await $.tool.call(goKid(`${keyed} --here`))
  await $.tool.call(askFixed)
  w.reply(goKeyed, started('kid'))
  const retry = await $.tool.call(goKid(`${keyed} --here`))

  expect(w.skills[0]?.args).toContain(`retry: /ledger:go ${keyed} --here`)
  expect(retry.deny).toBeUndefined()
  expect(goCalls(w)).toEqual([goKeyed.split(' '), goKeyed.split(' ')])
  expect(pickCalls(w)).toEqual([])
})

for (const [kind, first, answer, retried] of [
  ['a run without --here', 'kid', 'I fixed it', 'kid --here'],
  ['an answer other than "I fixed it"', 'kid --here', 'Stop', 'kid --here'],
  ['another task', 'kid --here', 'I fixed it', 'other --here'],
] as const) {
  test(`"I fixed it" does not let the model run /ledger:go --here after ${kind}`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [GO]: needsPerson }, { cwd: CWD })
    w.answerQuestion({ answers: { [FIXED_QUESTION]: answer } })

    await $.command.run({ command: 'ledger:go', args: first })
    await $.tool.call(askFixed)

    expect((await $.tool.call(goKid(retried))).deny).toMatch(UNPICKED)
    expect(goCalls(w)).toHaveLength(1)
  })
}

const GO_OTHER = 'go other --session session-1 --json'

for (const [kind, otherReply] of [
  ['stopped for the operator too', needsPerson],
  ['failed', refused('It failed.')],
] as const) {
  test(`"I fixed it" does not let the model run /ledger:go kid --here once a later /ledger:go other ${kind}`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [GO]: needsPerson, [GO_OTHER]: otherReply }, { cwd: CWD })
    w.answerQuestion({ answers: { [FIXED_QUESTION]: 'I fixed it' } })

    await $.command.run({ command: 'ledger:go', args: 'kid --here' })
    await $.tool.call(goKid('other'))
    await $.tool.call(askFixed)

    expect((await $.tool.call(goKid('kid --here'))).deny).toMatch(UNPICKED)
    expect(goCalls(w)).toHaveLength(2)
  })
}

test('after two /ledger:go --here runs that stopped for the operator, "I fixed it" lets the model run only the later one again', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [GO]: needsPerson, [GO_OTHER]: needsPerson }, { cwd: CWD })
  w.answerQuestion({ answers: { [FIXED_QUESTION]: 'I fixed it' } })

  await $.command.run({ command: 'ledger:go', args: 'kid --here' })
  await $.command.run({ command: 'ledger:go', args: 'other --here' })
  await $.tool.call(askFixed)

  expect((await $.tool.call(goKid('kid --here'))).deny).toMatch(UNPICKED)
  expect((await $.tool.call(goKid('other --here'))).deny).toBeUndefined()
  expect(goCalls(w).map(([, slug]) => slug)).toEqual(['kid', 'other', 'other'])
})

for (const [kind, replies, ledger] of [
  ['ledger go', { [SESSION]: session(CWD, task('epic')), [GO]: needsPerson }, 'epic'],
  ['session lookup', { [SESSION]: needsPerson }, 'none'],
] as const) {
  test(`a /ledger:go kid --here whose ${kind} stops for the operator hands go.md the command to retry, --here included`, plugins, async ($, on) => {
    const w = world(on, { ...replies }, { cwd: CWD })

    await $.command.run({ command: 'ledger:go', args: 'kid --here' })

    expect(w.markdown()).toEqual({ command: 'ledger:go', args: `task: kid\nledger: ${ledger}\nneeds-operator: Fix it.\nretry: /ledger:go kid --here` })
  })
}

test('a /ledger:go kid --dispatch whose session lookup stops for the operator launches nothing and asks the operator', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  w.reply(SESSION, needsPerson)
  const stopped = await $.tool.call(goKid('kid --dispatch'))

  expect(stopped.deny).toBeUndefined()
  expect(w.skills.at(-1)).toEqual({ skill: 'ledger:go', args: 'task: kid\nledger: none\nneeds-operator: Fix it.' })
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

test('a model\'s /ledger:go kid --here that the ledger mod stops before its start uses up no "Start here" pick', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true), [GO]: started('kid') }, { cwd: CWD, machines: machines() })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start here' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  w.reply(SESSION, needsPerson)
  await $.tool.call(goKid('kid --here'))
  w.reply(SESSION, session(CWD, task('epic')))
  const retried = await $.tool.call(goKid('kid --here'))
  const again = await $.tool.call(goKid('kid --here'))

  expect(retried.deny).toBeUndefined()
  expect(again.deny).toMatch(UNPICKED)
  expect(goCalls(w)).toEqual([['go', 'kid', '--session', 'session-1', '--json']])
})

test('/ledger:go kid --dispatch with no machine offered for kid launches nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --dispatch' })

  expect(text).toContain('/ledger:go kid')
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

for (const [kind, reply] of [
  ['an active task', done({ pick: null, reason: 'kid is active, not in the backlog' })],
  ['a new slug', done({ pick: null, reason: 'No task ledger has the slug kid.' })],
  ['a backlog task this machine fails a requirement of, with no other machine to take it, which ledger go then refuses,', noMachine([])],
] as const) {
  test(`/ledger:go of ${kind} picks no machine and goes on as before`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: reply, [GO]: started('kid') }, { cwd: CWD, machines: machines() })

    await $.command.run({ command: 'ledger:go', args: 'kid' })

    expect(goCalls(w)).toEqual([['go', 'kid', '--session', 'session-1', '--json']])
    expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic' })
    expect(w.launches).toEqual([])
  })
}

test('/ledger:go of a backlog task this machine fails a requirement of names each machine left out only for advice, and the --on that starts it there, and starts nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: noMachine(), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(text).toContain(DESK_RULE)
  expect(text).toContain(`lab: ${LAB_AWAY}`)
  expect(text).toContain('Type /ledger:go kid --on lab')
  expect(text).not.toContain('No machine can start')
  expect(goCalls(w)).toEqual([])
  expect(w.launches).toEqual([])
})

const miniProjects = machines().projects['env-mini']
const miniProjectCursors = (w: ReturnType<typeof world>) =>
  w.t3Calls.filter(({ tool, args }) => tool === 't3_project_list' && args.environmentId === 'env-mini').map(({ args }) => args.cursor)

/** The replies /ledger:go kid needs around its write of the live file, which `live` answers. */
const goKidAround = (live: Record<string, Reply>): Record<string, Reply> => ({ [SESSION]: session(CWD, task('epic')), [PICK]: pickedHere, [GO]: started('kid'), ...live })

test('the live file lists every project of a machine whose T3 lists them on more than one page', plugins, async ($, on) => {
  const projectPages = { 'env-mini': { 0: { projects: [miniProjects[0]], nextCursor: 100 }, 100: { projects: [miniProjects[1]], nextCursor: null } } }
  const w = world(on, goKidAround({ [LIVE]: wroteLive }), { cwd: CWD, machines: machines({ projectPages }) })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(miniProjectCursors(w)).toEqual([undefined, 100])
  expect(w.calls).toContainEqual(liveArgv)
})

test('a later page of projects that fails keeps the projects of the pages before it', plugins, async ($, on) => {
  const projectPages = { 'env-mini': { 0: { projects: [miniProjects[0]], nextCursor: 100 }, 100: { error: 'T3 timed out' } } }
  const firstPageOnly = { ...snapshot, environments: { ...snapshot.environments, 'env-mini': { ...snapshot.environments['env-mini'], projects: [{ id: 'p-mini', repoKey: REPO_KEY, workspaceRoot: '/mini/repo' }] } } }
  const live = ['dispatch', 'live', JSON.stringify(firstPageOnly), '--json']
  const w = world(on, goKidAround({ [live.join(' ')]: wroteLive }), { cwd: CWD, machines: machines({ projectPages }) })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.calls).toContainEqual(live)
})

test('a T3 that never stops giving a next page is asked for 20 pages of projects at most', plugins, async ($, on) => {
  const projectPages = { 'env-mini': { 0: { projects: [miniProjects[0]], nextCursor: 100 }, 100: { projects: [miniProjects[1]], nextCursor: 100 } } }
  const w = world(on, goKidAround({ [LIVE]: wroteLive }), { cwd: CWD, machines: machines({ projectPages }) })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(miniProjectCursors(w)).toHaveLength(20)
})

const LIVE_FILE = '/home/.claude/ledger-live.json'
const MINUTE = 60_000
const bashPick = { tool: 'Bash', command: 'cd /repo && bin/ledger dispatch pick kid --repo /repo --json' } as const

/** A world in which the live file was written `age` ms ago, or is missing, and the Bash tool records the T3 calls made before it ran. */
function bashWorld(on: On, age: number | undefined, replies: Record<string, Reply> = { [LIVE]: wroteLive }) {
  const clock = mock.clock(on, { now: Date.parse('2026-12-05T10:00:00.000Z') })
  mock.env(on, { HOME: '/home' })
  const files: Record<string, string> = age === undefined ? {} : { [LIVE_FILE]: JSON.stringify({ ...snapshot, writtenAt: new Date(clock.now() - age).toISOString() }) }
  const w = world(on, replies, { cwd: CWD, machines: machines(), files })
  const beforeBash: string[][] = []
  on('tool.call', { tool: 'Bash' }, async () => {
    beforeBash.push(w.t3Calls.map(({ tool }) => tool))
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })
  return { w, beforeBash }
}

for (const [kind, age] of [
  ['missing', undefined],
  ['older than 4 minutes', 4 * MINUTE + 1],
  ['dated 1 minute in the future', -MINUTE],
] as const) {
  test(`a Bash call of ledger dispatch pick first refreshes a live file that is ${kind}`, plugins, async ($, on) => {
    const { w, beforeBash } = bashWorld(on, age)

    await $.tool.call(bashPick)

    expect(beforeBash).toHaveLength(1)
    expect(beforeBash[0]).toContain('t3_environment_links')
    expect(w.calls).toEqual([liveArgv])
  })
}

test('a Bash call of ledger dispatch pick with a live file at most 4 minutes old asks T3 nothing', plugins, async ($, on) => {
  const { w, beforeBash } = bashWorld(on, 4 * MINUTE)

  await $.tool.call(bashPick)

  expect(beforeBash).toEqual([[]])
  expect(w.calls).toEqual([])
})

test('a Bash call that does not run ledger dispatch pick leaves a missing live file alone', plugins, async ($, on) => {
  const { w, beforeBash } = bashWorld(on, undefined)

  await $.tool.call({ tool: 'Bash', command: 'bin/ledger tree ready epic --json' })

  expect(beforeBash).toEqual([[]])
  expect(w.calls).toEqual([])
})

test('a refresh of the live file that fails still runs the Bash call', plugins, async ($, on) => {
  const { w, beforeBash } = bashWorld(on, undefined, {})

  const answer = await $.tool.call(bashPick)

  expect(answer.deny).toBeUndefined()
  expect(beforeBash).toHaveLength(1)
  expect(w.calls).toEqual([liveArgv])
})

const T3_LAUNCH = 'mcp__t3-code__t3_thread_launch'
const studio = { ...remote, host: 'studio', environmentId: 'env-studio', setup: setupAt('/studio/repo') }
const launchKid = (environmentId: string, message = '/ledger:go kid@github.com/me/repo --here') =>
  ({ tool: T3_LAUNCH, environmentId, projectId: 'p-mini', title: 'kid', modelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' }, runtimeMode: 'full-access', message }) as const
const LAUNCH_UNPICKED = /Nothing was launched/

/** A session in T3 whose T3 launches only record the environment each would start in, as `launched`. */
function launchWorld(on: On) {
  world(on, { [LIVE]: wroteLive }, { cwd: CWD, machines: machines() })
  const launched: unknown[] = []
  on('tool.call', { tool: T3_LAUNCH }, async (_, e) => {
    launched.push(e.environmentId ?? 'here')
    return { result: {} }
  })
  return { launched }
}

test('/ledger:go kid with dispatch.auto drops the offer an earlier "Start on mini" answer approved, so /ledger:go kid --dispatch typed after it starts no second thread', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  w.reply(PICK, picked(false))
  await $.tool.call(goKid())
  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --dispatch' })

  expect(text).toMatch(/offered no other machine for kid/)
  expect(w.launches).toEqual([LAUNCH])
})

test('/ledger:go kid whose new pick is no machine, with a machine left out only for advice, drops the pick an earlier "Start on mini" answer approved, so the model\'s /ledger:go kid --dispatch launches nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  const approvals: unknown[] = []
  on('state.set', { plugin: 'ledger-t3', key: 'dispatchApproved' }, async (_, e, next) => {
    approvals.push(e.value)
    return next(e)
  })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  w.reply(PICK, noMachine())
  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })
  const approvedAfterStop = approvals.at(-1)
  const answer = await $.tool.call(goKid('kid --dispatch'))

  expect(text).toContain(DESK_RULE)
  expect(approvedAfterStop).toBeNull()
  expect(answer.deny).toMatch(UNPICKED)
  expect(w.launches).toEqual([])
})

const deskWithProblem = (ask: boolean, askReason?: string) =>
  done({
    pick: { host: 'desk', here: true, model: 'claude-opus-5-5', provider: 'claudeAgent', problem: 'this machine has no host record' },
    ask,
    ...(askReason === undefined ? {} : { askReason }),
    candidates: [...candidates].reverse(),
    excluded: [],
    task: KID,
  })

for (const [kind, newer] of [
  ['goes on here', deskWithProblem(false)],
  ['asks about this machine', deskWithProblem(true, 'desk is busy: 2 of 2 threads run')],
] as const) {
  for (const offeredAgain of [false, true]) {
    test(`a plain /ledger:go kid whose pick of this machine has no setup and ${kind} drops an earlier "Start on mini" answer, so /ledger:go kid --dispatch ${offeredAgain ? 'once mini is offered again' : 'after it'} starts nothing`, plugins, async ($, on) => {
      const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })
      w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

      await $.tool.call(goKid())
      await $.tool.call(askDispatch)
      w.reply(PICK, newer)
      await $.tool.call(goKid())
      if (offeredAgain) {
        w.reply(PICK, picked(true))
        await $.tool.call(goKid())
      }
      const dispatched = await $.tool.call(goKid('kid --dispatch'))

      expect(w.launches).toEqual([])
      expect(dispatched.deny).toMatch(UNPICKED)
    })
  }
}

for (const [later, refused] of [
  ['/ledger:go kid --dispatch', UNPICKED],
  ['a T3 launch of /ledger:go kid@<key> --here on mini', LAUNCH_UNPICKED],
] as const) {
  test(`/ledger:go kid with dispatch.auto drops an earlier "Start on mini" answer, so after a new offer of mini for kid ${later} starts no second thread without a new answer`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
    on('tool.call', { tool: T3_LAUNCH }, async () => ({ result: {} }))
    w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

    await $.tool.call(goKid())
    await $.tool.call(askDispatch)
    w.reply(PICK, picked(false))
    await $.tool.call(goKid())
    w.reply(PICK, picked(true))
    await $.tool.call(goKid())
    const answer = later === '/ledger:go kid --dispatch' ? await $.tool.call(goKid('kid --dispatch')) : await $.tool.call(launchKid('env-mini'))

    expect(answer.deny).toMatch(refused)
    expect(w.launches).toEqual([LAUNCH])
  })
}

test('a subagent may launch a T3 thread whose message starts no task', plugins, async ($, on) => {
  const f = launchWorld(on)

  const answer = await $.tool.call({ tool: T3_LAUNCH, title: 'kid', message: 'Fix the login bug', agentId: 'a1' })

  expect(answer.deny).toBeUndefined()
  expect(f.launched).toEqual(['here'])
})

test('a T3 launch whose message starts no task needs no pick', plugins, async ($, on) => {
  const f = launchWorld(on)

  const answer = await $.tool.call({ tool: T3_LAUNCH, title: 'kid', message: 'Fix the login bug', workspaceStrategy: { type: 'existing_worktree', worktreePath: worktreeOf('kid') } })

  expect(answer.deny).toBeUndefined()
  expect(f.launched).toEqual(['here'])
})

for (const message of ['go ahead and fix the bug', 'Fix the login bug', 'good morning', 'go', '/ledger:goal kid', 'Read this first.\ngo kid', 42]) {
  test(`a T3 launch whose message is ${JSON.stringify(message)} starts no task and passes`, plugins, async ($, on) => {
    const f = launchWorld(on)

    const answer = await $.tool.call({ tool: T3_LAUNCH, title: 'kid', message })

    expect(answer.deny).toBeUndefined()
    expect(f.launched).toEqual(['here'])
  })
}

// A thread started any other way has no `started by` in its ledger, so its questions never reach the thread that started it.
for (const [message, agentId] of [
  ['go kid', undefined],
  ['  go kid  \nthanks', undefined],
  ['go kid@github.com/me/repo', undefined],
  ['go kid', 'a1'],
  ['/ledger:go kid', undefined],
  ['/ledger:go epic', undefined],
  ['/ledger:go', undefined],
  ['/ledger:go kid@github.com/me/repo --here\nthen stop', undefined],
] as const) {
  test(`a T3 launch whose message is ${JSON.stringify(message)}${agentId === undefined ? '' : ' from a subagent'} starts an untracked task and is refused`, plugins, async ($, on) => {
    const f = launchWorld(on)

    const answer = await $.tool.call({ tool: T3_LAUNCH, title: 'kid', message, ...(agentId === undefined ? {} : { agentId }) })

    expect(answer.deny).toMatch(/Nothing was launched/)
    expect(answer.deny).toContain('/ledger:go <parent>')
    expect(answer.deny).toBe(UNTRACKED_TASK_LAUNCH)
    expect(f.launched).toEqual([])
  })
}

test('a T3 launch of /ledger:go kid@<key> --here --from <thread>@<environment> is still checked against the pick', plugins, async ($, on) => {
  const f = launchWorld(on)

  const answer = await $.tool.call(launchKid('env-mini', '/ledger:go kid@github.com/me/repo --here --from T@E'))

  expect(answer.deny).toBe(launchUnpickedMessage(KID_TARGET))
  expect(f.launched).toEqual([])
})

// The pass that lets this session's own launch of a pick by its t3_thread_launch hook

const KID_TARGET = 'kid@github.com/me/repo'

/** A session in T3 whose pick of mini for kid starts with dispatch.auto; `direct` names the message of each launch the model made itself. */
function autoWorld(on: On) {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(false) }, { cwd: CWD, machines: machines({ launch: launched }) })
  const direct: unknown[] = []
  on('tool.call', { tool: T3_LAUNCH }, async (_, e) => {
    direct.push(e.message)
    return { result: {} }
  })
  return { w, direct }
}

// LLP 0004, "Who the operator is": only code sends a start command, so the operator's pick lets this mod's own launch by,
// never the model's.
test('a model\'s T3 launch of /ledger:go kid@<key> --here on the machine the operator picked is refused, and leaves the pick for /ledger:go kid --dispatch', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  const direct: unknown[] = []
  on('tool.call', { tool: T3_LAUNCH }, async (_, e) => {
    direct.push(e.message)
    return { result: {} }
  })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const own = await $.tool.call(launchKid('env-mini'))
  const dispatched = await $.tool.call(goKid('kid --dispatch'))

  expect(own.deny).toBe(launchPickedMessage('kid', 'mini'))
  expect(direct).toEqual([])
  expect(dispatched.deny).toBe(launchedKid)
  expect(w.launches).toEqual([LAUNCH])
})

test('the refusal of a model\'s unpicked T3 launch of /ledger:go kid@<key> --here sends it to a plain /ledger:go kid@<key>, not to a launch by hand', plugins, async ($, on) => {
  launchWorld(on)

  const answer = await $.tool.call(launchKid('env-mini'))

  expect(answer.deny).toContain('/ledger:go kid@github.com/me/repo with no --dispatch or --here')
  expect(answer.deny).not.toContain("The launch's message names the task")
})

test('the refusal of a subagent\'s T3 launch of /ledger:go kid@<key> --here sends the main session to /ledger:go <slug> --dispatch, not to a launch by hand', plugins, async ($, on) => {
  const f = launchWorld(on)

  const answer = await $.tool.call({ ...launchKid('env-mini'), agentId: 'a1' })

  expect(answer.deny).toContain('/ledger:go <slug> --dispatch')
  expect(answer.deny).not.toContain('can launch a T3 thread that runs')
  expect(f.launched).toEqual([])
})

test('a model\'s T3 launch of /ledger:go kid@<key> --here, with no pick and no pass, is refused', plugins, async ($, on) => {
  const f = launchWorld(on)

  const answer = await $.tool.call(launchKid('env-mini'))

  expect(answer.deny).toBe(launchUnpickedMessage(KID_TARGET))
  expect(f.launched).toEqual([])
})

for (const [kind, pass] of [
  ['another task', { target: 'other@github.com/me/repo', message: startLineOf('other@github.com/me/repo'), environmentId: 'env-mini' }],
  ['another machine', { target: KID_TARGET, environmentId: 'env-studio' }],
  ['another session', { sessionId: 'session-2', target: KID_TARGET, environmentId: 'env-mini' }],
] as const) {
  test(`a pass for ${kind} lets neither the session's own launch of kid on mini nor the launch it names by`, plugins, async ($, on) => {
    const { w, direct } = autoWorld(on)
    on('state.set', { plugin: 'ledger-t3', key: 'selfLaunch' }, async (_, e, next) => next(e.value === null ? e : { ...e, value: { ...e.value, ...pass } }))

    const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })
    const named = await $.tool.call(launchKid(pass.environmentId, `/ledger:go ${pass.target} --here`))

    expect(text).toContain(START_LINE_REFUSED)
    expect(named.deny).toBe(launchUnpickedMessage(pass.target))
    expect(w.launches).toEqual([])
    expect(direct).toEqual([])
  })
}

test('a pass lets one launch by: the hook uses it up, even when the clear after the launch is lost', plugins, async ($, on) => {
  const { w, direct } = autoWorld(on)
  on('state.set', { plugin: 'ledger-t3', key: 'selfLaunch' }, async (_, e, next) => (e.value === null && w.launches.length > 0 ? { value: undefined } : next(e)))

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })
  const again = await $.tool.call(launchKid('env-mini'))

  expect(text).toBe(launchedKid)
  expect(again.deny).toBe(launchUnpickedMessage(KID_TARGET))
  expect(w.launches).toEqual([LAUNCH])
  expect(direct).toEqual([])
})

// The refusal of a model's own T3 launch names a command the go guard lets through in the state the refusal leaves, with
// the slug as the go that made the offer stored it: the guard matches --dispatch and --here to that slug as typed.

/** The /ledger:go commands a refusal tells the model to run, each with its token, if any. */
const advisedGoes = (deny: string | undefined): string[] =>
  [...(deny ?? '').matchAll(/\b[Rr]un (\/ledger:go \S+(?: --(?:dispatch|here)\b)?)/g)].map(([, go = '']) => go.replace(/[.,;:]+$/, ''))
const runGo = ($: Parameters<Parameters<typeof test>[2]>[0], go: string) => $.tool.call(goKid(go.replace(/^\/ledger:go /, '')))
const KEYED_PICK = `dispatch pick ${KID_TARGET} --json`

/** A session in T3 that records each T3 launch the model makes itself, in `direct`, and lets none through. */
function ownLaunchWorld(on: On, replies: Record<string, Reply>, sessionReply: Reply = session(CWD, task('epic'))) {
  const w = world(on, { [SESSION]: sessionReply, [LIVE]: wroteLive, ...replies }, { cwd: CWD, machines: machines({ launch: launched }) })
  const direct: unknown[] = []
  on('tool.call', { tool: T3_LAUNCH }, async (_, e) => {
    direct.push(e.message)
    return { result: {} }
  })
  return { w, direct }
}

for (const [kind, offerOther] of [
  ['no offer', false],
  ['an offer of another task only', true],
] as const) {
  test(`a. with ${kind} in this session, the refusal of a model's T3 launch of /ledger:go kid@<key> --here advises /ledger:go <parent> or a plain /ledger:go kid@<key>, which the guard lets through`, plugins, async ($, on) => {
    const { w, direct } = ownLaunchWorld(on, { [KEYED_PICK]: picked(true), 'dispatch pick other --json': picked(true, { ...KID, slug: 'other' }) })

    if (offerOther) await $.tool.call(goKid('other'))
    const own = await $.tool.call(launchKid('env-mini'))

    expect(own.deny).toBe(launchUnpickedMessage(KID_TARGET))
    expect(own.deny).toMatch(/^Nothing was launched\. Only code launches/)
    expect(advisedGoes(own.deny)).toEqual(['/ledger:go <parent>', `/ledger:go ${KID_TARGET}`])
    expect(own.deny).toContain(`run /ledger:go ${KID_TARGET} with no --dispatch or --here`)

    const go = await runGo($, `/ledger:go ${KID_TARGET}`)

    expect(go.deny ?? '').not.toMatch(UNPICKED)
    expect(pickCalls(w).at(-1)).toEqual(['dispatch', 'pick', KID_TARGET, '--json'])
    expect(w.skills.at(-1)?.args).toContain(DISPATCH_LINE)
    expect(direct).toEqual([])
  })
}

const PARENT_THREAD = 'T-epic'
const NOW = '2026-12-06T09:30:00.000Z'
const childLaunch = (environmentId: string) => launchKid(environmentId, `/ledger:go ${KID_TARGET} --here --from ${PARENT_THREAD}@env-desk`)

/**
 * A session on no task, in the T3 thread PARENT_THREAD, at NOW, whose /ledger:go epic runs the parent epic with the one
 * child kid, and notes a launch of kid on mini in the ledger of epic.
 */
function parentRunWorld(on: On, childPick: Reply) {
  mock.clock(on, { now: Date.parse(NOW) })
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  const launchNote = `notes note --task epic launched kid in thread thread-9@env-mini at ${NOW} --json`
  return ownLaunchWorld(on, { 'tree run epic --json': done({ parent: 'epic', limit: 2, running: [], start: [KID] }), [KEYED_PICK]: childPick, [launchNote]: done({ warnings: [] }) }, session(CWD))
}

test('b. the refusal of a model\'s T3 launch of a child the parent run lets it start advises /ledger:go <child>@<key> --dispatch as offered, which launches the child', plugins, async ($, on) => {
  const { w, direct } = parentRunWorld(on, picked(true))

  await $.command.run({ command: 'ledger:go', args: 'epic' })
  const own = await $.tool.call(childLaunch('env-mini'))

  expect(own.deny).toBe(launchMayStartMessage(KID_TARGET, 'mini'))
  expect(advisedGoes(own.deny)).toEqual([`/ledger:go ${KID_TARGET} --dispatch`])

  const go = await runGo($, `/ledger:go ${KID_TARGET} --dispatch`)

  expect(go.deny).toContain(launched.link)
  expect(w.launches.map(({ message }) => message)).toEqual([`/ledger:go ${KID_TARGET} --here --from ${PARENT_THREAD}@env-desk`])
  expect(direct).toEqual([])
})

test('the refusal of a model\'s T3 launch of a child whose pick waits for the operator offers no "Start here", as the session stays on its parent', plugins, async ($, on) => {
  parentRunWorld(on, done({ pick: remote, ask: true, askReason: 'mini is away until 18:00.', candidates, excluded: [], task: KID }))

  await $.command.run({ command: 'ledger:go', args: 'epic' })
  const own = await $.tool.call(childLaunch('env-mini'))

  expect(own.deny).toBe(launchAskMessage(KID_TARGET, 'mini'))
  expect(own.deny).not.toContain('Start here')
  expect(advisedGoes(own.deny)).toEqual([`/ledger:go ${KID_TARGET} --dispatch`])
})

for (const [answer, token] of [
  ['Start on mini (Recommended)', '--dispatch'],
  ['Start here', '--here'],
] as const) {
  test(`c. before the operator's pick, the refusal of a model's T3 launch of kid@<key> asks the question of the bare go's offer, and after "${answer}" its /ledger:go kid ${token} goes through`, plugins, async ($, on) => {
    const { w, direct } = ownLaunchWorld(on, { [PICK]: picked(true), [GO]: started('kid') })
    w.answerQuestion({ answers: { [DISPATCH_QUESTION]: answer } })

    await $.tool.call(goKid())
    const own = await $.tool.call(launchKid('env-mini'))

    expect(own.deny).toBe(launchAskMessage('kid', 'mini', '--here'))
    expect(own.deny).toContain(`"${DISPATCH_QUESTION}"`)
    expect(own.deny).not.toContain('kid@')
    expect(advisedGoes(own.deny)).toEqual(['/ledger:go kid --dispatch', '/ledger:go kid --here'])

    await $.tool.call(askDispatch)
    const go = await runGo($, `/ledger:go kid ${token}`)

    if (token === '--dispatch') {
      expect(go.deny).toContain(launched.link)
      expect(w.launches).toEqual([LAUNCH])
    } else {
      expect(go.deny).toBeUndefined()
      expect(goCalls(w)).toEqual([['go', 'kid', '--session', 'session-1', '--json']])
    }
    expect(direct).toEqual([])
  })
}

test('d. after the operator picked mini, the refusal of a model\'s T3 launch of kid@<key> on another machine names mini and advises /ledger:go kid --dispatch, which launches there', plugins, async ($, on) => {
  const { w, direct } = ownLaunchWorld(on, { [PICK]: picked(true) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const own = await $.tool.call(launchKid('env-studio'))

  expect(own.deny).toBe(launchPickedElsewhereMessage('kid', 'mini'))
  expect(advisedGoes(own.deny)).toEqual(['/ledger:go kid --dispatch'])

  const go = await runGo($, '/ledger:go kid --dispatch')

  expect(go.deny).toContain(launched.link)
  expect(w.launches).toEqual([LAUNCH])
  expect(direct).toEqual([])
})

test('e. after the operator picked "Start here", the refusal of a model\'s T3 launch of kid@<key> advises /ledger:go kid --here, which starts kid in this session', plugins, async ($, on) => {
  const { w, direct } = ownLaunchWorld(on, { [PICK]: picked(true), [GO]: started('kid') })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start here' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const own = await $.tool.call(launchKid('env-mini'))

  expect(own.deny).toBe(launchPickedHereMessage('kid'))
  expect(advisedGoes(own.deny)).toEqual(['/ledger:go kid --here'])

  const go = await runGo($, '/ledger:go kid --here')

  expect(go.deny).toBeUndefined()
  expect(goCalls(w)).toEqual([['go', 'kid', '--session', 'session-1', '--json']])
  expect(w.launches).toEqual([])
  expect(direct).toEqual([])
})

test('f. after the operator picked mini, which needs a project set up first, the refusal of a model\'s T3 launch there says so and advises /ledger:go kid --dispatch', plugins, async ($, on) => {
  const setupPick = { ...remote, setup: { repoKey: REPO_KEY, repoKeys: [REPO_KEY], workspaceRoot: '/Users/me/repo', clone: false, title: 'repo' } }
  const { w, direct } = ownLaunchWorld(on, { [PICK]: done({ pick: setupPick, ask: true, candidates, excluded: [], task: KID }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const own = await $.tool.call(launchKid('env-mini'))

  expect(own.deny).toBe(launchPickedMessage('kid', 'mini'))
  expect(own.deny).toContain('finds or sets up that project on mini')
  expect(advisedGoes(own.deny)).toEqual(['/ledger:go kid --dispatch'])
  expect(direct).toEqual([])
})

test('g. after the operator picked mini, the refusal of a model\'s T3 launch of kid@<key> there says the pick still stands and advises /ledger:go kid --dispatch, which launches there', plugins, async ($, on) => {
  const { w, direct } = ownLaunchWorld(on, { [PICK]: picked(true) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const own = await $.tool.call(launchKid('env-mini'))

  expect(own.deny).toBe(launchPickedMessage('kid', 'mini'))
  expect(own.deny).toMatch(/^Nothing was launched\./)
  expect(own.deny).toContain('still stands')
  expect(advisedGoes(own.deny)).toEqual(['/ledger:go kid --dispatch'])

  const go = await runGo($, '/ledger:go kid --dispatch')

  expect(go.deny).toContain(launched.link)
  expect(w.launches).toEqual([LAUNCH])
  expect(direct).toEqual([])
})

test('the refusal of a T3 launch that starts an untracked task advises /ledger:go <parent> for a child and a plain /ledger:go <slug> for any other task, never --dispatch or --here', plugins, async ($, on) => {
  const f = launchWorld(on)

  const answer = await $.tool.call({ tool: T3_LAUNCH, title: 'kid', message: 'go kid' })

  expect(answer.deny).toBe(UNTRACKED_TASK_LAUNCH)
  expect(advisedGoes(answer.deny)).toEqual(['/ledger:go <parent>', '/ledger:go <slug>'])
  expect(answer.deny).toContain('run /ledger:go <slug> with no --dispatch or --here')
  expect(f.launched).toEqual([])
})

// The task a launch on another machine starts, named with its repo

const LIB_KID = { slug: 'kid', main: '/lib', key: 'github.com/me/lib' }
const PICK_EPIC = 'dispatch pick epic --json'
const machineQuestion = (slug: string) => ({
  tool: 'AskUserQuestion',
  questions: [{ ...dispatchQuestions[0], question: `Start ${slug} on mini?` }],
}) as const

test('/ledger:go kid with dispatch.auto launches the start line of kid@<key>, which names the repo of the task by its key', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(false) }, { cwd: CWD, machines: machines({ launch: launched }) })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.launches.map(({ message }) => message)).toEqual([startLineOf('kid@github.com/me/repo')])
})

test('/ledger:go kid@<key> gives ledger dispatch pick kid@<key> as it is, which it resolves by the key as ledger go does', plugins, async ($, on) => {
  const keyedPick = ['dispatch', 'pick', 'kid@github.com/me/lib', '--json']
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [keyedPick.join(' ')]: picked(true, LIB_KID) }, { cwd: CWD, machines: machines() })

  await $.command.run({ command: 'ledger:go', args: 'kid@github.com/me/lib' })

  expect(pickCalls(w)).toEqual([keyedPick])
})

test('/ledger:go of a parent with dispatch.auto launches the child the pick resolved it to, in the repo of that child', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD), [LIVE]: wroteLive, [PICK_EPIC]: picked(false, LIB_KID) }, { cwd: CWD, machines: machines({ launch: launched }) })

  await $.command.run({ command: 'ledger:go', args: 'epic' })

  expect(w.launches).toEqual([{ ...LAUNCH, message: startLineOf('kid@github.com/me/lib') }])
})

test('after the operator picks "Start on mini" for a parent, /ledger:go epic --dispatch launches the child the pick resolved it to', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD), [LIVE]: wroteLive, [PICK_EPIC]: picked(true, LIB_KID) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { 'Start epic on mini?': 'Start on mini (Recommended)' } })

  await $.tool.call(goKid('epic'))
  await $.tool.call(machineQuestion('epic'))
  const answer = await $.tool.call(goKid('epic --dispatch'))

  expect(answer.deny).toContain(launched.link)
  expect(w.launches).toEqual([{ ...LAUNCH, message: startLineOf('kid@github.com/me/lib') }])
})

test('a /ledger:go kid@<key> --here that another machine\'s thread sent lets the model run it this turn, for that repo', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), 'go kid@github.com/me/repo --session session-1 --json': started('kid') }, { cwd: CWD, machines: machines() })

  await $.prompt.submit({ text: `${RELAYED}\n/ledger:go kid@github.com/me/repo --here` })
  const answer = await $.tool.call(goKid('kid@github.com/me/repo --here'))

  expect(w.reminders).toEqual([relayedHereMessage('kid@github.com/me/repo')])
  expect(answer.deny).toBeUndefined()
  expect(pickCalls(w)).toEqual([])
  expect(goCalls(w)).toEqual([['go', 'kid@github.com/me/repo', '--session', 'session-1', '--json']])
})

test('a /ledger:go kid@<key> --here relay does not let the model run /ledger:go kid --here, which names no repo', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [GO]: started('kid') }, { cwd: CWD, machines: machines() })

  await $.prompt.submit({ text: `${RELAYED}\n/ledger:go kid@github.com/me/repo --here` })

  expect((await $.tool.call(goKid('kid --here'))).deny).toMatch(UNPICKED)
  expect(goCalls(w)).toEqual([])
})

// An answer counts for the offer only when its question names the offer's task

for (const named of ['other', 'kiddo', 'my-kid']) {
  test(`a "Start on mini" answer to a question that names ${named} does not let the model run /ledger:go kid --dispatch`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
    w.answerQuestion({ answers: { [`Start ${named} on mini?`]: 'Start on mini (Recommended)' } })

    await $.tool.call(goKid())
    await $.tool.call(machineQuestion(named))
    const answer = await $.tool.call(goKid('kid --dispatch'))

    expect(answer.deny).toMatch(UNPICKED)
    expect(w.launches).toEqual([])
  })
}

// A pick that names no task to start on the other machine

const pickedWithoutTask = (ask: boolean) => done({ pick: remote, ask, candidates, excluded: [] })
const NO_TASK = /named no task/

for (const [kind, ask] of [
  ['when it asks', true],
  ['with dispatch.auto', false],
] as const) {
  test(`/ledger:go kid whose pick of mini names no task to start there offers nothing ${kind}, and starts nothing here or there`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedWithoutTask(ask), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })

    const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })

    expect(text).toMatch(NO_TASK)
    expect(w.launches).toEqual([])
    expect(goCalls(w)).toEqual([])
  })
}

test('/ledger:go kid whose new pick of mini names no task drops the offer an earlier pick made, so /ledger:go kid --dispatch starts nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  w.reply(PICK, pickedWithoutTask(true))
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --dispatch' })

  expect(text).toMatch(/offered no other machine for kid/)
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

// An approval holds for the task the pick resolved when the operator answered, never for state saved without it

test('a "Start on mini" pick for a parent launches nothing once a new offer of mini resolves the parent to another child', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD), [LIVE]: wroteLive, [PICK_EPIC]: picked(true, LIB_KID) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { 'Start epic on mini?': 'Start on mini (Recommended)' } })

  await $.tool.call(goKid('epic'))
  await $.tool.call(machineQuestion('epic'))
  w.reply(PICK_EPIC, picked(true, { ...LIB_KID, slug: 'kid2' }))
  await $.tool.call(goKid('epic'))
  const answer = await $.tool.call(goKid('epic --dispatch'))

  expect(answer.deny).toMatch(/starts another task for epic/)
  expect(w.launches).toEqual([])
})

type Approval = PluginState['ledger-t3']['dispatchApproved']
type Offer = PluginState['ledger-t3']['dispatchOffer']

/** Saves each --dispatch approval and each offer as state written before they named the task their pick resolved. */
function savedWithoutTask(on: On): void {
  on('state.set', { plugin: 'ledger-t3', key: 'dispatchApproved' }, async (_, e, next) => {
    if (e.value?.token !== '--dispatch') return next(e)
    const { task: _task, ...saved } = e.value
    return next({ ...e, value: saved as Approval })
  })
  on('state.set', { plugin: 'ledger-t3', key: 'dispatchOffer' }, async (_, e, next) => {
    if (e.value === null) return next(e)
    const { task: _task, ...saved } = e.value
    return next({ ...e, value: saved as Offer })
  })
}

test('a --dispatch approval saved without the task its pick resolved lets the model start nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  savedWithoutTask(on)
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const answer = await $.tool.call(goKid('kid --dispatch'))

  expect(answer.deny).toMatch(UNPICKED)
  expect(w.launches).toEqual([])
})

/** Saves each --dispatch approval as state written before approvals named the host whose project their launch sets up. */
function savedWithoutSetupOn(on: On): void {
  on('state.set', { plugin: 'ledger-t3', key: 'dispatchApproved' }, async (_, e, next) => {
    if (e.value?.token !== '--dispatch') return next(e)
    const { setupOn: _setupOn, ...saved } = e.value
    return next({ ...e, value: saved })
  })
}

test('a model\'s T3 launch of /ledger:go kid@<key> --here after a "Start on mini" approval saved before approvals named their setup is refused as unpicked: the refusal asks the operator again', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  const direct: unknown[] = []
  on('tool.call', { tool: T3_LAUNCH }, async (_, e) => {
    direct.push(e.message)
    return { result: {} }
  })
  savedWithoutSetupOn(on)
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const own = await $.tool.call(launchKid('env-mini'))

  expect(own.deny).toBe(launchAskMessage('kid', 'mini', '--here'))
  expect(direct).toEqual([])
  expect(w.launches).toEqual([])
})

test('a model\'s /ledger:go kid --dispatch after a "Start on mini" approval saved before approvals named their setup is refused as unpicked', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  savedWithoutSetupOn(on)
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const answer = await $.tool.call(goKid('kid --dispatch'))

  expect(answer.deny).toMatch(UNPICKED)
  expect(w.launches).toEqual([])
})

// A relay names the repo of its task: by its key, or by its path for a repo with no remote

test('a /ledger:go kid@<path> --here that another machine\'s thread sent lets the model run it this turn, for that repo', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), 'go kid@/repo --session session-1 --json': started('kid') }, { cwd: CWD, machines: machines() })

  await $.prompt.submit({ text: `${RELAYED}\n/ledger:go kid@/repo --here` })
  const answer = await $.tool.call(goKid('kid@/repo --here'))

  expect(w.reminders).toEqual([relayedHereMessage('kid@/repo')])
  expect(answer.deny).toBeUndefined()
  expect(goCalls(w)).toEqual([['go', 'kid@/repo', '--session', 'session-1', '--json']])
})

// The slug of the task is a word of its own: no slug character on either side

for (const named of ['kid..v2', 'kid.-v2', 'kid-v2', 'v2..kid']) {
  test(`a "Start on mini" answer to a question that names ${named} does not approve kid`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
    w.answerQuestion({ answers: { [`Start ${named} on mini?`]: 'Start on mini (Recommended)' } })

    await $.tool.call(goKid())
    await $.tool.call(machineQuestion(named))
    const answer = await $.tool.call(goKid('kid --dispatch'))

    expect(answer.deny).toMatch(UNPICKED)
    expect(w.launches).toEqual([])
  })
}

// A question that names the slug with a repo, <slug>@<repo>, names the task of that repo only

const askWith = (question: string) => ({ ...askDispatch, questions: [{ ...dispatchQuestions[0], question }] }) as const

for (const [target, question] of [
  ['kid@github.com/me/lib', 'Start kid@github.com/me/app on mini?'],
  ['kid', 'Start kid@github.com/me/app on mini?'],
  ['kid@github.com/me/lib', 'Start kid@github.com/me/lib.v2 on mini?'],
  ['kid@github.com/me/lib', 'Start kid on mini? kid@github.com/me/app stays here.'],
  ['epic', 'Start epic@github.com/me/lib on mini?'],
] as const) {
  test(`a "Start on mini" answer to "${question}" launches nothing for /ledger:go ${target}, whose pick is kid of github.com/me/lib`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD), [LIVE]: wroteLive, [`dispatch pick ${target} --json`]: picked(true, LIB_KID) }, { cwd: CWD, machines: machines({ launch: launched }) })
    w.answerQuestion({ answers: { [question]: 'Start on mini (Recommended)' } })

    await $.tool.call(goKid(target))
    await $.tool.call(askWith(question))
    const answer = await $.tool.call(goKid(`${target} --dispatch`))

    expect(answer.deny).toMatch(UNPICKED)
    expect(w.launches).toEqual([])
  })
}

for (const [target, question] of [
  ['kid@github.com/me/lib', 'Start kid@github.com/me/lib on mini?'],
  ['kid', 'Start kid@github.com/me/lib on mini?'],
  ['kid@github.com/me/lib', 'Start kid on mini?'],
  ['kid@github.com/me/lib', 'Start on mini: `kid@github.com/me/lib`?'],
  ['kid@/lib', 'Start kid@/lib on mini?'],
] as const) {
  test(`a "Start on mini" answer to "${question}" launches the pick of /ledger:go ${target}, kid of github.com/me/lib`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD), [LIVE]: wroteLive, [`dispatch pick ${target} --json`]: picked(true, LIB_KID) }, { cwd: CWD, machines: machines({ launch: launched }) })
    w.answerQuestion({ answers: { [question]: 'Start on mini (Recommended)' } })

    await $.tool.call(goKid(target))
    await $.tool.call(askWith(question))
    const answer = await $.tool.call(goKid(`${target} --dispatch`))

    expect(answer.deny).toContain(launched.link)
    expect(w.launches).toEqual([{ ...LAUNCH, message: startLineOf('kid@github.com/me/lib') }])
  })
}

for (const answer of ['not lab', "don't use lab", 'Close — lab is away']) {
  test(`the answer "${answer}" turns lab down rather than naming it, and approves nothing`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedWith(), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })
    w.answerQuestion({ answers: { [DISPATCH_QUESTION]: answer } })

    await $.tool.call(goKid())
    await $.tool.call(askDispatch)

    expect((await $.tool.call(goKid('kid --dispatch'))).deny).toMatch(UNPICKED)
    expect((await $.tool.call(goKid('kid --here'))).deny).toMatch(UNPICKED)
    expect(w.launches).toEqual([])
    expect(goCalls(w)).toEqual([])
  })
}

const HOSTS = 'hosts --json'
const hostRecords = done({ hosts: [{ host: 'desk', environment: 'env-desk' }, { host: 'mini', environment: 'env-mini' }] })

test('the operator\'s /ledger:go kid --on <this machine> whose ledger go stops for the operator hands go.md a --here retry, which "I fixed it" approves', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [HOSTS]: hostRecords, [GO]: needsPerson }, { cwd: CWD, machines: machines() })
  w.answerQuestion({ answers: { [FIXED_QUESTION]: 'I fixed it' } })

  await $.command.run({ command: 'ledger:go', args: 'kid --on desk' })
  expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic\nneeds-operator: Fix it.\nretry: /ledger:go kid --here' })
  await $.tool.call(askFixed)
  w.reply(GO, started('kid'))
  const retry = await $.tool.call(goKid('kid --here'))

  expect(retry.deny).toBeUndefined()
  expect(goCalls(w)).toHaveLength(2)
  expect(pickCalls(w)).toEqual([])
})

for (const [kind, args, goArgv] of [
  ['the session\'s own task', 'epic --on desk', ['go', 'epic', '--session', 'session-1', '--json']],
  ['a take-over', 'kid --take-over --on desk', ['go', 'kid', '--session', 'session-1', '--take-over', '--json']],
] as const) {
  test(`the operator's /ledger:go --on <this machine> of ${kind} goes on as --here does, and picks no machine`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [HOSTS]: hostRecords, [goArgv.join(' ')]: started(goArgv[1]) }, { cwd: CWD, machines: machines() })

    await $.command.run({ command: 'ledger:go', args })

    expect(w.markdown()?.command).toBe('ledger:go')
    expect(goCalls(w)).toEqual([[...goArgv]])
    expect(pickCalls(w)).toEqual([])
    expect(w.launches).toEqual([])
  })
}

const EPIC = { slug: 'epic', main: MAIN, key: REPO_KEY }
const EPIC_LAUNCH = { ...LAUNCH, title: 'epic', message: '/ledger:go epic@github.com/me/repo --here' }
const EPIC_MOVE = 'task move epic --to mini --json'
/** The replies of the operator's /ledger:go epic --on mini in epic's own session, up to the move, which `move` answers. */
const ownMoveReplies = (move: Reply): Record<string, Reply> => ({
  [SESSION]: session(CWD, task('epic')),
  [LIVE]: wroteLive,
  [HOSTS]: hostRecords,
  'dispatch pick epic --json': done({ pick: null, reason: 'epic is active, not in the backlog' }),
  'dispatch pick epic --move --json': done({ pick: remote, ask: true, candidates, excluded: [], task: EPIC, alternatives: [remote, DESK] }),
  [EPIC_MOVE]: move,
})

test('the operator\'s /ledger:go --on another machine of the session\'s own task moves it there, launches it, and tells this session to stop work on it', plugins, async ($, on) => {
  const moved = done({ slug: 'epic', main: MAIN, ledger: 'epic', from: 'desk', to: 'mini', branch: 'epic', commit: 'abc1234def5678', at: '2026-12-10T10:00:00.000Z' })
  const w = world(on, ownMoveReplies(moved), { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'epic --on mini' })

  expect(moveCalls(w)).toEqual([['task', 'move', 'epic', '--to', 'mini', '--json']])
  expect(w.launches).toEqual([EPIC_LAUNCH])
  expect(text).toContain('Moved epic from desk to mini')
  expect(text).toContain(launched.link)
  expect(text).toContain('Stop work on epic in this session')
  expect(text).toContain('If no T3 thread for epic shows up on mini, open a session on mini and type /ledger:go epic there.')
  expect(goCalls(w)).toEqual([])
})

test('a refused move of the session\'s own task shows the refusal as it is, launches nothing, and leaves the session on its task', plugins, async ($, on) => {
  const refusal = `The worktree ${CWD} has uncommitted or untracked files, so epic was not moved.`
  const w = world(on, ownMoveReplies(refused(refusal)), { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'epic --on mini' })

  expect(text).toBe(refusal)
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

test('the operator\'s /ledger:go kid --take-over --on another machine is refused, as a take-over starts the task here', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [HOSTS]: hostRecords, [PICK]: pickedWith() }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --take-over --on lab' })

  expect(text).toContain('Nothing was started')
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

for (const args of ['kid --on', 'kid --here --on lab', 'kid --on lab --here', 'kid --dispatch --on lab', 'kid --on lab --dispatch', 'kid --on --here']) {
  test(`the operator's /ledger:go ${args} is refused with how to use --on, and starts nothing`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [HOSTS]: hostRecords, [PICK]: pickedWith(), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })

    const { text } = await $.command.run({ command: 'ledger:go', args })

    expect(text).toContain('/ledger:go <task> --on <machine>')
    expect(text).toContain('Nothing was started')
    expect(w.calls.filter(([command]) => command === 'go' || command === 'session')).toEqual([])
    expect(w.launches).toEqual([])
  })
}

for (const answer of ['is lab free?', 'what about lab?', 'why lab?']) {
  test(`the answer "${answer}" asks rather than picks, and approves nothing`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedWith(), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })
    w.answerQuestion({ answers: { [DISPATCH_QUESTION]: answer } })

    await $.tool.call(goKid())
    await $.tool.call(askDispatch)

    expect((await $.tool.call(goKid('kid --dispatch'))).deny).toMatch(UNPICKED)
    expect(w.launches).toEqual([])
  })
}

const hostsFail = refused('the store is locked')

test('with ledger hosts failing, the operator\'s /ledger:go kid --on <this machine> still goes on as --here, whose stop hands go.md a --here retry that "I fixed it" approves', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [HOSTS]: hostsFail, [PICK]: pickedWith(), [GO]: needsPerson }, { cwd: CWD, machines: machines() })
  w.answerQuestion({ answers: { [FIXED_QUESTION]: 'I fixed it' } })

  await $.command.run({ command: 'ledger:go', args: 'kid --on desk' })
  expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic\nneeds-operator: Fix it.\nretry: /ledger:go kid --here' })
  await $.tool.call(askFixed)
  w.reply(GO, started('kid'))
  const retry = await $.tool.call(goKid('kid --here'))

  expect(retry.deny).toBeUndefined()
  expect(goCalls(w)).toHaveLength(2)
  expect(w.launches).toEqual([])
})

test('with ledger hosts failing, the operator\'s /ledger:go --on <this machine> of the session\'s own task goes on as --here does, and picks no machine', plugins, async ($, on) => {
  const goArgv = ['go', 'epic', '--session', 'session-1', '--json']
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [HOSTS]: hostsFail, [goArgv.join(' ')]: started('epic') }, { cwd: CWD, machines: machines() })

  await $.command.run({ command: 'ledger:go', args: 'epic --on desk' })

  expect(goCalls(w)).toEqual([goArgv])
  expect(pickCalls(w)).toEqual([])
})

test('with ledger hosts failing, the operator\'s /ledger:go --on a linked machine of the session\'s own task tries a pick and a move pick, and when both fail moves nothing and starts nothing', plugins, async ($, on) => {
  const goArgv = ['go', 'epic', '--session', 'session-1', '--json']
  const w = world(
    on,
    {
      [SESSION]: session(CWD, task('epic')),
      [LIVE]: wroteLive,
      [HOSTS]: hostsFail,
      'dispatch pick epic --json': refused('the store is locked'),
      'dispatch pick epic --move --json': refused('the store is locked'),
      [goArgv.join(' ')]: started('epic'),
    },
    { cwd: CWD, machines: machines({ launch: launched }) },
  )

  const { text } = await $.command.run({ command: 'ledger:go', args: 'epic --on mini' })

  expect(pickCalls(w)).toEqual([
    ['dispatch', 'pick', 'epic', '--json'],
    ['dispatch', 'pick', 'epic', '--move', '--json'],
  ])
  expect(text).toContain('Could not check which machine should start epic')
  expect(text).toContain('the store is locked')
  expect(text).toContain('Nothing was started')
  expect(moveCalls(w)).toEqual([])
  expect(goCalls(w)).toEqual([])
  expect(w.launches).toEqual([])
})

test('a model\'s malformed /ledger:go kid --on gets the message that only the operator may name a machine', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [GO]: started('kid') }, { cwd: CWD, machines: machines() })

  const answer = await $.tool.call(goKid('kid --on'))

  expect(answer.deny).toContain('Only the operator may name the machine')
  expect(goCalls(w)).toEqual([])
})

// Two /ledger:go --dispatch runs at once in one session: each pick and offer starts one launch at most.

const UNDER_WAY = /^Another \/ledger:go kid --dispatch is under way in this session/

test('two /ledger:go kid --dispatch runs at once after one "Start on mini" pick launch one thread, and the other run says one is under way', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const runs = await Promise.all([$.tool.call(goKid('kid --dispatch')), $.tool.call(goKid('kid --dispatch'))])
  const denies = runs.map(run => run.deny ?? '')

  expect(w.launches).toEqual([LAUNCH])
  expect(denies).toContain(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), launched.link))
  expect(denies.filter(deny => UNDER_WAY.test(deny))).toHaveLength(1)
  expect(goCalls(w)).toEqual([])
})

test('after two /ledger:go kid --dispatch runs at once, a new "Start on mini" answer lets the model run it once more when the launch failed', plugins, async ($, on) => {
  const { w, fix } = failingLaunchWorld(on, 'T3 refuses')

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const runs = await Promise.all([$.tool.call(goKid('kid --dispatch')), $.tool.call(goKid('kid --dispatch'))])
  fix()
  await $.tool.call(askDispatch)
  const retried = await $.tool.call(goKid('kid --dispatch'))

  expect(runs.filter(run => UNDER_WAY.test(run.deny ?? ''))).toHaveLength(1)
  expect(retried.deny).toBe(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), launched.link))
  expect(w.launches).toEqual([LAUNCH, LAUNCH])
})

// A launch that T3 gave no answer to may have started its thread, so the retry of its offer looks for that thread first.

const MCP_TIMEOUT = 'MCP error -32001: Request timed out'
const STARTED_KID = { threadId: 'thread-1', title: 'kid', projectId: 'p-mini', link: 't3://env-mini/thread-1' }
const LIST_KID = { tool: 't3_thread_list', args: { environmentId: 'env-mini', projectId: 'p-mini', titleContains: 'kid' } }
const MAY_HAVE_OPENED = /may have opened/

/**
 * A session whose operator answers "Start on mini" for kid, and whose first T3 launch times out: T3 started the thread
 * all the same when `started`. `titled` are other threads on mini that a list by title finds; `titledError` makes that
 * list fail.
 */
function unansweredLaunchWorld(
  on: On,
  { started, titled = [], titledError, titledPageSize, pick = picked(true) }: { started: boolean; titled?: FakeTitledThread[]; titledError?: string; titledPageSize?: number; pick?: Reply },
) {
  const t3 = machines({
    launch: launched,
    unansweredLaunch: { error: MCP_TIMEOUT, started },
    titled: { 'env-mini': titled },
    ...(titledError === undefined ? {} : { titledError }),
    ...(titledPageSize === undefined ? {} : { titledPageSize }),
  })
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pick }, { cwd: CWD, machines: t3 })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })
  return w
}

const titleLists = (w: ReturnType<typeof world>) => w.t3Calls.filter(({ tool, args }) => tool === 't3_thread_list' && 'titleContains' in args)

test('a launch of the operator\'s "Start on mini" pick that T3 gives no answer to says a thread may have started, and keeps the offer for a new answer', plugins, async ($, on) => {
  const w = unansweredLaunchWorld(on, { started: true })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const failed = await $.tool.call(goKid('kid --dispatch'))

  expect(failed.deny).toContain(MCP_TIMEOUT)
  expect(failed.deny).toMatch(MAY_HAVE_OPENED)
  expect(failed.deny).not.toContain('Nothing was started')
  expect(failed.deny).toMatch(OFFER_KEPT)
  expect(titleLists(w)).toEqual([])
})

test('after a launch T3 gave no answer to, the retry a new "Start on mini" answer allows finds its thread on mini, reports it, and launches no second one', plugins, async ($, on) => {
  const w = unansweredLaunchWorld(on, { started: true })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  await $.tool.call(goKid('kid --dispatch'))
  await $.tool.call(askDispatch)
  const retried = await $.tool.call(goKid('kid --dispatch'))
  await $.tool.call(askDispatch)
  const again = await $.tool.call(goKid('kid --dispatch'))

  expect(titleLists(w)).toEqual([LIST_KID])
  expect(retried.deny).toContain(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), STARTED_KID.link))
  expect(w.launches).toEqual([LAUNCH])
  expect(again.deny).toMatch(UNPICKED)
})

test('after a launch T3 gave no answer to, a retry whose list of threads fails says why, launches nothing, and keeps the offer for a new answer', plugins, async ($, on) => {
  const w = unansweredLaunchWorld(on, { started: true, titledError: 'the thread index is rebuilding' })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  await $.tool.call(goKid('kid --dispatch'))
  await $.tool.call(askDispatch)
  const retried = await $.tool.call(goKid('kid --dispatch'))
  await $.tool.call(askDispatch)
  const again = await $.tool.call(goKid('kid --dispatch'))

  expect(retried.deny).toContain('the thread index is rebuilding')
  expect(retried.deny).toContain('Nothing was started')
  expect(retried.deny).toMatch(OFFER_KEPT)
  expect(again.deny).toContain('the thread index is rebuilding')
  expect(titleLists(w)).toEqual([LIST_KID, LIST_KID])
  expect(w.launches).toEqual([LAUNCH])
})

for (const [kind, titled] of [
  ['no thread', []],
  ['only a thread whose title holds kid', [{ ...STARTED_KID, threadId: 'thread-old', title: 'kid-old' }]],
  ['a thread titled kid only in another project', [{ ...STARTED_KID, threadId: 'thread-scratch', projectId: 'p-scratch' }]],
] as const) {
  test(`after a launch T3 gave no answer to, a retry that finds ${kind} launches kid on mini as before`, plugins, async ($, on) => {
    const w = unansweredLaunchWorld(on, { started: false, titled: [...titled] })

    await $.tool.call(goKid())
    await $.tool.call(askDispatch)
    await $.tool.call(goKid('kid --dispatch'))
    await $.tool.call(askDispatch)
    const retried = await $.tool.call(goKid('kid --dispatch'))

    expect(titleLists(w)).toEqual([LIST_KID])
    expect(retried.deny).toBe(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), launched.link))
    expect(w.launches).toEqual([LAUNCH, LAUNCH])
  })
}

test('a launch with dispatch.auto that T3 gives no answer to says a thread may have started, not that nothing started', plugins, async ($, on) => {
  const t3 = machines({ launch: launched, unansweredLaunch: { error: MCP_TIMEOUT, started: true } })
  world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(false) }, { cwd: CWD, machines: t3 })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(text).toContain(MCP_TIMEOUT)
  expect(text).toMatch(MAY_HAVE_OPENED)
  expect(text).not.toContain('Nothing was started')
})

// The pass for this mod's own launch names the project too: a launch of the same message on the same machine into
// another project is not this mod's.

/** Holds each write of a pass, once it is written, until `release`; `written` settles at the first. */
function holdPass(on: On) {
  let wrote = (): void => undefined
  let release = (): void => undefined
  const written = new Promise<void>(resolve => (wrote = resolve))
  const released = new Promise<void>(resolve => (release = resolve))
  on('state.set', SELF_LAUNCH, async (_, e, next) => {
    const set = await next(e)
    if (e.value !== null) {
      wrote()
      await released
    }
    return set
  })
  return { written, release }
}

test('while the pass for the launch of kid on mini stands, a model\'s T3 launch of the same message on mini into another project is refused', plugins, async ($, on) => {
  const { w, direct } = autoWorld(on)
  const pass = holdPass(on)

  const going = $.command.run({ command: 'ledger:go', args: 'kid' })
  await pass.written
  const inOtherProject = await $.tool.call({ ...launchKid('env-mini', startLineOf('kid@github.com/me/repo')), projectId: 'p-scratch' })
  pass.release()
  const { text } = await going

  expect(inOtherProject.deny).toBe(START_LINE_REFUSED)
  expect(direct).toEqual([])
  expect(text).toBe(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), launched.link))
  expect(w.launches).toEqual([LAUNCH])
})

// The mark of a launch T3 gave no answer to outlives the turn and the offer: every later launch of the task looks first.

test('after a launch T3 gave no answer to, a later turn\'s new offer and "Start on mini" answer find its thread on mini, and launch no second one', plugins, async ($, on) => {
  const w = unansweredLaunchWorld(on, { started: true })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  await $.tool.call(goKid('kid --dispatch'))
  await $.turn.complete(turnEnd)
  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const later = await $.tool.call(goKid('kid --dispatch'))

  expect(titleLists(w)).toEqual([LIST_KID])
  expect(later.deny).toContain(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), STARTED_KID.link))
  expect(w.launches).toEqual([LAUNCH])
})

test('after a launch T3 gave no answer to, a new /ledger:go kid in the same turn writes a new offer, whose launch still finds the thread on mini first', plugins, async ($, on) => {
  const w = unansweredLaunchWorld(on, { started: true })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  await $.tool.call(goKid('kid --dispatch'))
  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const later = await $.tool.call(goKid('kid --dispatch'))

  expect(titleLists(w)).toEqual([LIST_KID])
  expect(later.deny).toContain(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), STARTED_KID.link))
  expect(w.launches).toEqual([LAUNCH])
})

test('after a launch with dispatch.auto that T3 gave no answer to, the next /ledger:go kid finds its thread on mini and launches no second one', plugins, async ($, on) => {
  const w = unansweredLaunchWorld(on, { started: true, pick: picked(false) })

  const first = await $.command.run({ command: 'ledger:go', args: 'kid' })
  const later = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(first.text).toMatch(MAY_HAVE_OPENED)
  expect(titleLists(w)).toEqual([LIST_KID])
  expect(later.text).toContain(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), STARTED_KID.link))
  expect(w.launches).toEqual([LAUNCH])
})

/** `ledger dispatch pick kid` while a start under way, or a launch its parent notes, holds kid, as `reason` says. */
const underWay = (reason: string) => done({ pick: null, reason, underWay: true, task: KID })
const HELD_ON_MINI = 'kid has a start under way on mini, so no machine is picked for another start.'
/** `ledger dispatch pick kid --move` for kid in the backlog. */
const IN_BACKLOG = done({ pick: null, reason: 'kid is in the backlog, so it has no worktree to move. ledger dispatch pick kid picks a machine to start it on.' })

test('after the operator\'s /ledger:go kid --on mini that T3 gave no answer to, the same --on finds its thread on mini and launches no second one', plugins, async ($, on) => {
  const w = unansweredLaunchWorld(on, { started: true, pick: pickedWith({ ask: true }) })

  const first = await $.command.run({ command: 'ledger:go', args: 'kid --on mini' })
  // As the ledger answers while the start the first `ledger task start --on mini` reserved holds kid.
  w.reply(PICK, underWay(HELD_ON_MINI))
  w.reply(MOVE_PICK, IN_BACKLOG)
  const later = await $.command.run({ command: 'ledger:go', args: 'kid --on mini' })

  expect(first.text).toMatch(MAY_HAVE_OPENED)
  expect(titleLists(w)).toEqual([LIST_KID])
  expect(later.text).toContain(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), STARTED_KID.link))
  expect(w.launches).toEqual([LAUNCH])
})

for (const [held, reason] of [
  ['a start under way', 'kid has a start under way on desk, so no machine is picked for another start.'],
  ['a launch its parent notes', 'kid was launched in a thread of its own less than an hour ago, as its parent notes, and that thread has not claimed it yet, so no machine is picked for another start.'],
] as const) {
  test(`the operator's /ledger:go kid --on mini while ${held} holds kid says why, tries no move, and launches nothing`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: underWay(reason), [MOVE_PICK]: IN_BACKLOG }, { cwd: CWD, machines: machines({ launch: launched }) })

    const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on mini' })

    expect(text).toContain(reason)
    expect(text).not.toContain('was not moved')
    expect(pickCalls(w)).toEqual([pickArgv])
    expect(w.launches).toEqual([])
    expect(goCalls(w)).toEqual([])
  })
}

test('a mark an older version wrote, which names no launched text, still finds its thread on mini, and says the thread runs the relayed /ledger:go', plugins, async ($, on) => {
  const older = { 'kid@github.com/me/repo': { host: 'mini', environmentId: 'env-mini', projectId: 'p-mini', title: 'kid' } }
  on('state.get', { plugin: 'ledger-t3', key: 'launchUnconfirmed' }, async () => ({ value: { value: older, version: 1 } }))
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(false) }, { cwd: CWD, machines: machines({ launch: launched, titled: { 'env-mini': [STARTED_KID] } }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(text).toContain(launchedMessage(KID, 'mini', STARTED_KID.link))
  expect(w.launches).toEqual([])
})

test('after a launch with dispatch.auto that T3 gave no answer to, a lookup that fails launches nothing, and the next /ledger:go kid looks again', plugins, async ($, on) => {
  const w = unansweredLaunchWorld(on, { started: true, pick: picked(false), titledError: 'the thread index is rebuilding' })

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  const looked = await $.command.run({ command: 'ledger:go', args: 'kid' })
  const again = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(looked.text).toContain('the thread index is rebuilding')
  expect(looked.text).toContain('Nothing was started')
  expect(again.text).toContain('the thread index is rebuilding')
  expect(titleLists(w)).toEqual([LIST_KID, LIST_KID])
  expect(w.launches).toEqual([LAUNCH])
})

test('once a lookup found the thread of a launch T3 gave no answer to, a later /ledger:go kid launches with no lookup', plugins, async ($, on) => {
  const w = unansweredLaunchWorld(on, { started: true, pick: picked(false) })

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  const later = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(titleLists(w)).toEqual([LIST_KID])
  expect(later.text).toBe(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), launched.link))
  expect(w.launches).toEqual([LAUNCH, LAUNCH])
})

test('once a later launch of kid is confirmed after a launch T3 gave no answer to, the next /ledger:go kid launches with no lookup', plugins, async ($, on) => {
  const w = unansweredLaunchWorld(on, { started: false, pick: picked(false) })

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  const confirmed = await $.command.run({ command: 'ledger:go', args: 'kid' })
  const later = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(confirmed.text).toBe(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), launched.link))
  expect(later.text).toBe(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), launched.link))
  expect(titleLists(w)).toEqual([LIST_KID])
  expect(w.launches).toEqual([LAUNCH, LAUNCH, LAUNCH])
})

// The lookup reads every page of threads whose title holds the slug, up to a cap.

test('a lookup after a launch T3 gave no answer to finds the thread titled kid on a later page of the list', plugins, async ($, on) => {
  const older = [1, 2].map(n => ({ ...STARTED_KID, threadId: `thread-old-${n}`, title: `kid-old-${n}` }))
  const w = unansweredLaunchWorld(on, { started: true, titled: older, titledPageSize: 1 })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  await $.tool.call(goKid('kid --dispatch'))
  await $.tool.call(askDispatch)
  const retried = await $.tool.call(goKid('kid --dispatch'))

  expect(titleLists(w)).toEqual([LIST_KID, { ...LIST_KID, args: { ...LIST_KID.args, cursor: 1 } }, { ...LIST_KID, args: { ...LIST_KID.args, cursor: 2 } }])
  expect(retried.deny).toContain(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), 't3://env-mini/thread-3'))
  expect(w.launches).toEqual([LAUNCH])
})

test('a lookup whose list of threads runs past 20 pages says so, and launches nothing', plugins, async ($, on) => {
  const many = Array.from({ length: 25 }, (_, n) => ({ ...STARTED_KID, threadId: `thread-old-${n}`, title: `kid-old-${n}` }))
  const w = unansweredLaunchWorld(on, { started: true, titled: many, titledPageSize: 1 })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  await $.tool.call(goKid('kid --dispatch'))
  await $.tool.call(askDispatch)
  const retried = await $.tool.call(goKid('kid --dispatch'))

  expect(titleLists(w)).toHaveLength(20)
  expect(retried.deny).toContain('more than 20 pages')
  expect(retried.deny).toContain('Nothing was started')
  expect(w.launches).toEqual([LAUNCH])
})

// The claim of a --dispatch run covers the operator's run too, and ends however its /ledger:go ends.

test('the operator\'s and the model\'s /ledger:go kid --dispatch at once after one "Start on mini" pick launch one thread', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const [typed, called] = await Promise.all([$.command.run({ command: 'ledger:go', args: 'kid --dispatch' }), $.tool.call(goKid('kid --dispatch'))])
  const texts = [typed.text ?? '', called.deny ?? '']

  expect(w.launches).toEqual([LAUNCH])
  expect(texts).toContain(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), launched.link))
  expect(texts.filter(text => UNDER_WAY.test(text))).toHaveLength(1)
})

test('a /ledger:go kid --dispatch whose run throws ends its claim, so the next one launches', plugins, async ($, on) => {
  let crashes = false
  // Beneath the ledger mod, which hands a session lookup that stops for the operator on to the skill, and above the
  // world's skill: the engine skips a hook that throws, and with nothing beneath it the ledger mod's next() throws.
  on('tool.call', { tool: 'Skill' }, async (_, e, next) => {
    if (crashes) throw new Error('the skill runner crashed')
    return next(e)
  })
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  w.reply(SESSION, needsPerson)
  crashes = true
  const crashed = await $.tool.call(goKid('kid --dispatch')).then(
    () => 'answered',
    (error: unknown) => `threw ${String(error)}`,
  )
  crashes = false
  w.reply(SESSION, session(CWD, task('epic')))
  const next = await $.tool.call(goKid('kid --dispatch'))

  expect(crashed).toMatch(/^threw /)
  expect(next.deny).toBe(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), launched.link))
  expect(w.launches).toEqual([LAUNCH])
})

// Runs at once in one session: every /ledger:go claims its task, so that of two runs of one task only one reads the
// pick and the offer and launches; runs of other tasks each keep their own run and their own mark.

const KID2 = { slug: 'kid2', main: MAIN, key: REPO_KEY }
const LIST_KID2 = { tool: 't3_thread_list', args: { environmentId: 'env-mini', projectId: 'p-mini', titleContains: 'kid2' } }
const PLAIN_UNDER_WAY = /^Another \/ledger:go kid is under way in this session/

const T3_LAUNCH_CALL = { server: 't3-code', tool: 't3_thread_launch' } as const

/** Resolves once `ready` holds, as each turn of the event loop checks it. */
async function until(ready: () => boolean): Promise<void> {
  while (!ready()) await new Promise(resolve => setTimeout(resolve, 0))
}

/** Holds the first T3 launch until `release`; `arrived` settles once it came. */
function holdFirstLaunch(on: On) {
  let arrive = (): void => undefined
  let release = (): void => undefined
  const arrived = new Promise<void>(resolve => (arrive = resolve))
  const released = new Promise<void>(resolve => (release = resolve))
  let first = true
  on('mcp.call', T3_LAUNCH_CALL, async (_, e, next) => {
    if (!first) return next(e)
    first = false
    arrive()
    await released
    return next(e)
  })
  return { arrived, release }
}

/** The ledger-t3 state each write names, in order. */
function stateWrites(on: On): string[] {
  const writes: string[] = []
  on('state.set', { plugin: 'ledger-t3' }, async (_, e, next) => {
    writes.push(e.key)
    return next(e)
  })
  return writes
}

/** A session whose pick of mini for kid starts with dispatch.auto, and whose T3 has `fields`: by default, the first launch gets no answer and starts nothing. */
function autoUnansweredWorld(on: On, fields: Partial<FakeMachines> = {}, replies: Record<string, Reply> = {}) {
  const t3 = machines({ launch: launched, unansweredLaunch: { error: MCP_TIMEOUT, started: false }, titled: { 'env-mini': [] }, ...fields })
  return world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(false), ...replies }, { cwd: CWD, machines: t3 })
}

/** A backlog pick of mini for `pickedTask` that lists mini, so that an operator's --on mini names it. */
const pickedOn = (pickedTask: typeof KID) => done({ pick: remote, ask: true, candidates, excluded: [], task: pickedTask, alternatives: [remote], overridable: [] })

test('a launch with dispatch.auto of kid2 that T3 gives no answer to keeps the mark that a launch of kid wrote while kid2 read the marks to write its own', plugins, async ($, on) => {
  const w = autoUnansweredWorld(on, { unansweredLaunch: { error: MCP_TIMEOUT, started: true, times: 2 } }, { 'dispatch pick kid2 --json': picked(false, KID2) })
  let hold = true
  let read = (): void => undefined
  let release = (): void => undefined
  const kid2Read = new Promise<void>(resolve => (read = resolve))
  const released = new Promise<void>(resolve => (release = resolve))
  on('state.get', { plugin: 'ledger-t3', key: 'launchUnconfirmed' }, async (_, e, next) => {
    const marks = await next(e)
    if (!hold || w.launches.length === 0) return marks
    hold = false
    read()
    await released
    return marks
  })

  const kid2 = $.command.run({ command: 'ledger:go', args: 'kid2' })
  await kid2Read
  const kid = await $.command.run({ command: 'ledger:go', args: 'kid' })
  release()
  const unanswered = [kid, await kid2]
  const later = await $.command.run({ command: 'ledger:go', args: 'kid' })
  const later2 = await $.command.run({ command: 'ledger:go', args: 'kid2' })

  expect(unanswered.filter(({ text }) => MAY_HAVE_OPENED.test(text ?? ''))).toHaveLength(2)
  expect(titleLists(w)).toEqual([LIST_KID, LIST_KID2])
  expect(later.text).toContain('did start a T3 thread')
  expect(later2.text).toContain('did start a T3 thread')
  expect(w.launches).toHaveLength(2)
})

test('the operator\'s /ledger:go kid --on mini and /ledger:go kid2 --on mini at once each launch their own task there', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedOn(KID), ['dispatch pick kid2 --json']: pickedOn(KID2) }, { cwd: CWD, machines: machines({ launch: launched }) })
  const release = w.hold(SESSION)

  const kid = $.command.run({ command: 'ledger:go', args: 'kid --on mini' })
  await until(() => w.calls.some(([command]) => command === 'session'))
  const kid2 = await $.command.run({ command: 'ledger:go', args: 'kid2 --on mini' })
  release()
  const { text } = await kid

  expect(w.launches.map(({ message }) => message)).toEqual([startLineOf('kid2@github.com/me/repo'), startLineOf('kid@github.com/me/repo')])
  expect(text).toBe(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), launched.link))
  expect(kid2.text).toBe(startLineLaunchedMessage(KID2, 'mini', startLineOf('kid2@github.com/me/repo'), launched.link))
})

test('the operator\'s /ledger:go kid --on mini, held once its pass is written until /ledger:go kid2 --on mini wrote, used and cleared its own, still launches kid, and marks nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedOn(KID), ['dispatch pick kid2 --json']: pickedOn(KID2) }, { cwd: CWD, machines: machines({ launch: launched }) })
  const marks: unknown[] = []
  on('state.set', MARKS, async (_, e, next) => {
    if (e.value !== null) marks.push(e.value)
    return next(e)
  })
  let passWrites = 0
  let release = (): void => undefined
  const released = new Promise<void>(resolve => (release = resolve))
  on('state.set', SELF_LAUNCH, async (_, e, next) => {
    const set = await next(e)
    if (e.value !== null && ++passWrites === 1) await released
    return set
  })

  const kid = $.command.run({ command: 'ledger:go', args: 'kid --on mini' })
  await until(() => passWrites === 1)
  const kid2 = await $.command.run({ command: 'ledger:go', args: 'kid2 --on mini' })
  release()
  const { text } = await kid

  expect(text).toBe(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), launched.link))
  expect(kid2.text).toBe(startLineLaunchedMessage(KID2, 'mini', startLineOf('kid2@github.com/me/repo'), launched.link))
  expect(w.launches.map(({ message }) => message)).toEqual([startLineOf('kid2@github.com/me/repo'), startLineOf('kid@github.com/me/repo')])
  expect(marks).toEqual([])
})

test('a /ledger:go kid --dispatch whose read of the pick ends only after the first run\'s failed launch put the offer back says a run is under way, and launches nothing', plugins, async ($, on) => {
  let reads = 0
  let release = (): void => undefined
  const released = new Promise<void>(resolve => (release = resolve))
  on('state.get', { plugin: 'ledger-t3', key: 'dispatchApproved' }, async (_, e, next) => {
    const read = await next(e)
    reads += 1
    if (reads === 2) await released
    return read
  })
  const { w } = failingLaunchWorld(on, 'T3 refuses')

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const first = $.tool.call(goKid('kid --dispatch'))
  const second = $.tool.call(goKid('kid --dispatch'))
  const failed = await first
  release()
  const overlapping = await second

  expect(failed.deny).toContain('mini refused the runtime mode')
  expect(overlapping.deny).toMatch(UNDER_WAY)
  expect(w.launches).toEqual([LAUNCH])
})

test('a plain /ledger:go kid with dispatch.auto while the model\'s picked /ledger:go kid --dispatch is under way starts nothing and writes no state, and kid launches once', plugins, async ($, on) => {
  const launch = holdFirstLaunch(on)
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  const writes = stateWrites(on)
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  w.reply(PICK, picked(false))
  const dispatching = $.tool.call(goKid('kid --dispatch'))
  await launch.arrived
  const before = writes.length
  const plain = await $.command.run({ command: 'ledger:go', args: 'kid' })
  const written = writes.slice(before)
  launch.release()
  const dispatched = await dispatching

  expect(plain.text).toMatch(UNDER_WAY)
  expect(written).toEqual([])
  expect(dispatched.deny).toBe(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), launched.link))
  expect(w.launches).toEqual([LAUNCH])
})

test('two model T3 launches at once of the message the pass names, on its machine and into its project, let one by at most', plugins, async ($, on) => {
  const { w, direct } = autoWorld(on)
  const pass = holdPass(on)

  const going = $.command.run({ command: 'ledger:go', args: 'kid' })
  await pass.written
  await Promise.all([$.tool.call(launchKid('env-mini', startLineOf('kid@github.com/me/repo'))), $.tool.call(launchKid('env-mini', startLineOf('kid@github.com/me/repo')))])
  pass.release()
  await going

  expect(direct.length + w.launches.length).toBe(1)
})

test('while a launch with dispatch.auto that T3 gave no answer to winds up, its pass not cleared yet, a second /ledger:go kid starts nothing, and the next one finds its thread', plugins, async ($, on) => {
  const w = autoUnansweredWorld(on, { unansweredLaunch: { error: MCP_TIMEOUT, started: true } })
  let hold = true
  let held = (): void => undefined
  let release = (): void => undefined
  const holding = new Promise<void>(resolve => (held = resolve))
  const released = new Promise<void>(resolve => (release = resolve))
  on('state.set', { plugin: 'ledger-t3' }, async (_, e, next) => {
    if (w.launches.length === 0 || !hold) return next(e)
    hold = false
    held()
    await released
    return next(e)
  })

  const first = $.command.run({ command: 'ledger:go', args: 'kid' })
  await holding
  const overlapping = await $.command.run({ command: 'ledger:go', args: 'kid' })
  release()
  await first
  const later = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(overlapping.text).toMatch(PLAIN_UNDER_WAY)
  expect(later.text).toContain(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), STARTED_KID.link))
  expect(w.launches).toEqual([LAUNCH])
})

const ATTEMPT = '2026-12-05T10:00:00.000Z'

for (const [kind, createdAt, launches] of [
  ['an hour before the launch, which it counts as no thread of it, and launches kid on mini', '2026-12-05T09:00:00.000Z', [LAUNCH, LAUNCH]],
  ['a minute before the launch, within the margin for the clock of mini, which it counts as the launch, and launches nothing', '2026-12-05T09:59:00.000Z', [LAUNCH]],
] as const) {
  test(`a lookup after a launch T3 gave no answer to finds a thread titled kid made ${kind}`, plugins, async ($, on) => {
    mock.clock(on, { now: Date.parse(ATTEMPT) })
    const earlier = { ...STARTED_KID, threadId: 'thread-old', link: 't3://env-mini/thread-old', createdAt }
    const w = autoUnansweredWorld(on, { titled: { 'env-mini': [earlier] } })

    await $.command.run({ command: 'ledger:go', args: 'kid' })
    const retried = await $.command.run({ command: 'ledger:go', args: 'kid' })

    expect(titleLists(w)).toEqual([LIST_KID])
    expect(retried.text).toContain(launches.length === 1 ? 'did start a T3 thread' : startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), launched.link))
    expect(w.launches).toEqual([...launches])
  })
}

test('a lookup after a launch T3 gave no answer to counts a thread titled kid with no id, link or creation time as that launch, and launches nothing', plugins, async ($, on) => {
  const w = autoUnansweredWorld(on, { titled: { 'env-mini': [{ title: 'kid', projectId: 'p-mini' }] } })

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  const retried = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(retried.text).toContain('did start a T3 thread')
  expect(retried.text).toContain('a T3 thread titled kid')
  expect(w.launches).toEqual([LAUNCH])
})

test('a lookup whose list of threads names no next cursor at all cannot tell whether more follow, says so, and launches nothing', plugins, async ($, on) => {
  const w = autoUnansweredWorld(on, { titledWithoutCursor: true })

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  const retried = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(retried.text).toContain('no next cursor')
  expect(retried.text).toContain('Nothing was started')
  expect(w.launches).toEqual([LAUNCH])
})

test('after the operator\'s typed /ledger:go kid --dispatch that T3 refuses, the model may not run it again without a new "Start on mini" answer', plugins, async ($, on) => {
  const { w, fix } = failingLaunchWorld(on, 'T3 refuses')

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const typed = await $.command.run({ command: 'ledger:go', args: 'kid --dispatch' })
  fix()
  const retried = await $.tool.call(goKid('kid --dispatch'))

  expect(typed.text).toContain('mini refused the runtime mode')
  expect(typed.text).toMatch(OFFER_KEPT)
  expect(retried.deny).toMatch(UNPICKED)
  expect(w.launches).toEqual([LAUNCH])
})

test('a launch with dispatch.auto that T3 gave no answer to, whose pass then could not be cleared, says a thread may have started, and the next /ledger:go kid looks first', plugins, async ($, on) => {
  const w = autoUnansweredWorld(on, { unansweredLaunch: { error: MCP_TIMEOUT, started: true } })
  let throwsOnce = true
  on('state.set', SELF_LAUNCH, async (_, e, next) => {
    if (e.value !== null || w.launches.length === 0 || !throwsOnce) return next(e)
    throwsOnce = false
    return { deny: 'state store unwritable' }
  })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })
  const later = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(text).toContain(MCP_TIMEOUT)
  expect(text).toMatch(MAY_HAVE_OPENED)
  expect(text).not.toContain('No new T3 thread was opened')
  expect(later.text).toContain(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), STARTED_KID.link))
  expect(w.launches).toEqual([LAUNCH])
})

// Every /ledger:go claims its task by the bare slug of the task it names, as the ledger mod reads its arguments: a --from
// before the target, or the repo after an @, names the same task.

const ANY_UNDER_WAY = /^Another \/ledger:go .+ is under way in this session/

for (const other of ['--from T@E kid', 'kid@github.com/me/repo']) {
  test(`/ledger:go kid and /ledger:go ${other} at once launch kid once, and one run says the other is under way`, plugins, async ($, on) => {
    const replies = { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(false), [`dispatch pick ${other} --json`]: picked(false) }
    const w = world(on, replies, { cwd: CWD, machines: machines({ launch: launched }) })

    const runs = await Promise.all([$.command.run({ command: 'ledger:go', args: 'kid' }), $.command.run({ command: 'ledger:go', args: other })])
    const texts = runs.map(({ text }) => text ?? '')

    expect(w.launches).toEqual([LAUNCH])
    expect(texts).toContain(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), launched.link))
    expect(texts.filter(text => ANY_UNDER_WAY.test(text))).toHaveLength(1)
  })
}

// Every start of a task here looks for the thread of its launch that T3 gave no answer to first, as a launch does: a thread
// found is that launch, and a lookup that fails starts nothing. A take-over is the operator's own choice, and looks for none.

type Driver = Parameters<Parameters<typeof test>[2]>[0]

const DID_START = 'did start a T3 thread'
const LINKS_OFF = 'T3 links are off'
const HOW_TO_GO_ON = /checks again[\s\S]*look in T3 on mini for a thread titled kid\.[\s\S]*another T3 thread makes no such check/

/**
 * A session whose /ledger:go kid with dispatch.auto launched kid on mini with no answer from T3, which started the thread
 * all the same; `replies` and `fields` add to its world, for the start that comes next.
 */
async function afterUnansweredLaunch($: Driver, on: On, replies: Record<string, Reply> = {}, fields: Partial<FakeMachines> = {}) {
  const t3 = machines({ launch: launched, unansweredLaunch: { error: MCP_TIMEOUT, started: true }, titled: { 'env-mini': [] }, ...fields })
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(false), [GO]: started('kid'), ...replies }, { cwd: CWD, machines: t3 })
  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })
  expect(text).toMatch(MAY_HAVE_OPENED)
  return { w, t3 }
}

const STARTS_HERE: [string, Record<string, Reply>, ($: Driver, w: ReturnType<typeof world>, t3: FakeMachines) => Promise<string | undefined>][] = [
  ["the operator's /ledger:go kid --here", {}, async $ => (await $.command.run({ command: 'ledger:go', args: 'kid --here' })).text],
  [
    'the model\'s /ledger:go kid --here after the operator\'s "Start here"',
    {},
    async ($, w) => {
      w.reply(PICK, picked(true))
      w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start here' } })
      await $.tool.call(goKid())
      await $.tool.call(askDispatch)
      return (await $.tool.call(goKid('kid --here'))).deny
    },
  ],
  ["the operator's /ledger:go kid --on <this machine>", { [HOSTS]: hostRecords }, async $ => (await $.command.run({ command: 'ledger:go', args: 'kid --on desk' })).text],
  [
    'a /ledger:go kid whose pick is this machine',
    {},
    async ($, w) => {
      w.reply(PICK, pickedHere)
      return (await $.command.run({ command: 'ledger:go', args: 'kid' })).text
    },
  ],
  [
    'a /ledger:go kid while T3 cannot list the machine links',
    {},
    async ($, w, t3) => {
      t3.linksError = LINKS_OFF
      return (await $.command.run({ command: 'ledger:go', args: 'kid' })).text
    },
  ],
  [
    'a /ledger:go kid --new-thread outside a T3 thread, which goes on here',
    {},
    async ($, w, t3) => {
      t3.linksError = LINKS_OFF
      return (await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })).text
    },
  ],
  [
    "a /ledger:go kid of the session's own task",
    {},
    async ($, w) => {
      w.reply(SESSION, session(CWD, task('kid')))
      return (await $.command.run({ command: 'ledger:go', args: 'kid' })).text
    },
  ],
]

for (const [kind, replies, start] of STARTS_HERE) {
  test(`after a launch T3 gave no answer to, ${kind} first finds the launch's thread on mini, reports it, and starts nothing here`, plugins, async ($, on) => {
    const { w, t3 } = await afterUnansweredLaunch($, on, replies)

    const text = await start($, w, t3)

    expect(text).toContain(DID_START)
    expect(text).toContain(STARTED_KID.link)
    expect(goCalls(w)).toEqual([])
    expect(titleLists(w)).toEqual([LIST_KID])
    expect(w.launches).toEqual([LAUNCH])
  })
}

test('after a launch T3 gave no answer to, a /ledger:go kid --here whose lookup fails starts nothing, and says how to go on', plugins, async ($, on) => {
  const { w } = await afterUnansweredLaunch($, on, {}, { titledError: 'the thread index is rebuilding' })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --here' })

  expect(text).toContain('the thread index is rebuilding')
  expect(text).toContain('Nothing was started')
  expect(text).toMatch(HOW_TO_GO_ON)
  expect(goCalls(w)).toEqual([])
  expect(w.launches).toEqual([LAUNCH])
})

test('a /ledger:go kid --here that cannot read the marks of launches T3 gave no answer to says so, and starts nothing', plugins, async ($, on) => {
  on('state.get', { plugin: 'ledger-t3', key: 'launchUnconfirmed' }, async () => ({ deny: 'state launchUnconfirmed is down' }))
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --here' })

  expect(text).toContain('state launchUnconfirmed is down')
  expect(text).toContain('Nothing was started')
  expect(goCalls(w)).toEqual([])
})

test('once a start here found the thread of a launch T3 gave no answer to, the next /ledger:go kid --here starts kid here with no lookup', plugins, async ($, on) => {
  const { w } = await afterUnansweredLaunch($, on)

  const found = await $.command.run({ command: 'ledger:go', args: 'kid --here' })
  await $.command.run({ command: 'ledger:go', args: 'kid --here' })

  expect(found.text).toContain(DID_START)
  expect(titleLists(w)).toEqual([LIST_KID])
  expect(goCalls(w)).toEqual([GO.split(' ')])
})

test('after a launch T3 gave no answer to, the operator\'s /ledger:go kid --take-over looks for no thread, and takes the task over here', plugins, async ($, on) => {
  const takeOver = ['go', 'kid', '--session', 'session-1', '--take-over', '--json']
  const { w } = await afterUnansweredLaunch($, on, { [takeOver.join(' ')]: started('kid') })

  await $.command.run({ command: 'ledger:go', args: 'kid --take-over' })

  expect(titleLists(w)).toEqual([])
  expect(goCalls(w)).toEqual([takeOver])
})

test('a lookup that fails after a launch T3 gave no answer to says that each later start checks again, where to look, and that the check is this session\'s own', plugins, async ($, on) => {
  const w = unansweredLaunchWorld(on, { started: true, pick: picked(false), titledError: 'the thread index is rebuilding' })

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(text).toContain('Nothing was started')
  expect(text).toMatch(HOW_TO_GO_ON)
  expect(w.launches).toEqual([LAUNCH])
})

// The mark of a launch T3 gave no answer to stands in this module's memory as well: a write of the stored marks that
// throws, or misses on each try, still has the next start look first.

const MARKS = { plugin: 'ledger-t3', key: 'launchUnconfirmed' } as const

for (const [kind, lose] of [
  ['throws', (on: On) => on('state.set', MARKS, async (_, e, next) => (e.value === null ? next(e) : { deny: 'state launchUnconfirmed is down' }))],
  ['misses on each try', (on: On) => on('state.set', MARKS, async (_, e, next) => (e.value === null ? next(e) : { value: { isSet: false, version: 0 } }))],
] as const) {
  test(`after a launch T3 gave no answer to whose mark's write ${kind}, the next /ledger:go kid still finds its thread on mini, and launches no second one`, plugins, async ($, on) => {
    lose(on)
    const w = autoUnansweredWorld(on, { unansweredLaunch: { error: MCP_TIMEOUT, started: true } })

    const first = await $.command.run({ command: 'ledger:go', args: 'kid' })
    const later = await $.command.run({ command: 'ledger:go', args: 'kid' })

    expect(first.text).toMatch(MAY_HAVE_OPENED)
    expect(later.text).toContain(DID_START)
    expect(titleLists(w)).toEqual([LIST_KID])
    expect(w.launches).toEqual([LAUNCH])
  })
}

// A read of the marks can be stale: within one event the engine gives a read of a key the value that event first read,
// though a nested event wrote a newer one since. A write with that value's version misses, and is tried again on a fresh
// read. Here a read held until another launch marked itself stands in for the stale one.

test('a write of the marks after a stale read misses, as the launch of kid marked itself meanwhile, and lands on the retry, which reads them afresh', plugins, async ($, on) => {
  const w = autoUnansweredWorld(on, { unansweredLaunch: { error: MCP_TIMEOUT, started: true, times: 2 } }, { 'dispatch pick kid2 --json': picked(false, KID2) })
  let held = false
  let read = (): void => undefined
  let release = (): void => undefined
  const kid2Read = new Promise<void>(resolve => (read = resolve))
  const released = new Promise<void>(resolve => (release = resolve))
  on('state.get', MARKS, async (_, e, next) => {
    const marks = await next(e)
    if (held || w.launches.length === 0) return marks
    held = true
    read()
    await released
    return marks
  })
  const writes: { marks: string[]; isSet: boolean }[] = []
  on('state.set', MARKS, async (_, e, next) => {
    const set = await next(e)
    writes.push({ marks: Object.keys(e.value ?? {}).sort(), isSet: 'value' in set && set.value?.isSet === true })
    return set
  })

  const kid2 = $.command.run({ command: 'ledger:go', args: 'kid2' })
  await kid2Read
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  release()
  await kid2

  expect(writes).toEqual([
    { marks: ['kid@github.com/me/repo'], isSet: true },
    { marks: ['kid2@github.com/me/repo'], isSet: false },
    { marks: ['kid2@github.com/me/repo', 'kid@github.com/me/repo'], isSet: true },
  ])
})

// A thread in a list by title whose title cannot be read may be the launch's own, so the lookup fails, and starts nothing.

/** Answers each list of threads by title with `page`; registered before the world, so that it answers in its place. */
function titledPage(on: On, page: Record<string, unknown>): void {
  on('mcp.call', { server: 't3-code', tool: 't3_thread_list' } as const, async (_, e, next) =>
    'titleContains' in e.args ? { value: { content: [{ type: 'text', text: JSON.stringify(page) }], isError: false } } : next(e),
  )
}

for (const [kind, threads] of [
  ['an entry that is no object', [null]],
  ['an empty entry', [{}]],
  ['an entry with no title', [{ threadId: 'thread-1', projectId: 'p-mini', link: 't3://env-mini/thread-1' }]],
  ['an entry whose title is no text', [{ threadId: 'thread-1', title: 7, projectId: 'p-mini' }]],
  ['a list of threads that is no list', { kid: STARTED_KID }],
] as const) {
  test(`a lookup after a launch T3 gave no answer to whose list of threads holds ${kind} says why, and launches nothing`, plugins, async ($, on) => {
    titledPage(on, { threads, nextCursor: null })
    const w = autoUnansweredWorld(on)

    await $.command.run({ command: 'ledger:go', args: 'kid' })
    const retried = await $.command.run({ command: 'ledger:go', args: 'kid' })

    expect(retried.text).toContain('Could not check whether the earlier launch of kid@github.com/me/repo on mini started a T3 thread')
    expect(retried.text).toContain('Nothing was started')
    expect(w.launches).toEqual([LAUNCH])
  })
}

// The pass for this mod's own launch names the thread's title too.

test('while the pass for the launch of kid on mini stands, a model\'s T3 launch of the same message into the same project with another title is refused', plugins, async ($, on) => {
  const { w, direct } = autoWorld(on)
  const pass = holdPass(on)

  const going = $.command.run({ command: 'ledger:go', args: 'kid' })
  await pass.written
  const retitled = await $.tool.call({ ...launchKid('env-mini', startLineOf('kid@github.com/me/repo')), title: 'kid, by hand' })
  pass.release()
  const { text } = await going

  expect(retitled.deny).toBe(START_LINE_REFUSED)
  expect(direct).toEqual([])
  expect(text).toBe(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), launched.link))
  expect(w.launches).toEqual([LAUNCH])
})

// An operator's --dispatch uses up only the pick of its own task.

test('the operator\'s /ledger:go kid2 --dispatch, for which this session offered no machine, leaves the "Start on mini" pick of kid, which the model then launches', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const other = await $.command.run({ command: 'ledger:go', args: 'kid2 --dispatch' })
  const dispatched = await $.tool.call(goKid('kid --dispatch'))

  expect(other.text).toContain('offered no other machine for kid2')
  expect(dispatched.deny).toBe(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), launched.link))
  expect(w.launches).toEqual([LAUNCH])
})

// A start here that went on ends the mark of a launch T3 gave no answer to, as the ledger's own claim on the task guards
// it from then on.

test('a /ledger:go kid --here whose lookup found no thread of a launch T3 gave no answer to ends its mark once it went on, so that a later /ledger:go kid of the session\'s own task looks for nothing, even while T3 cannot list threads', plugins, async ($, on) => {
  const t3 = machines({ launch: launched, unansweredLaunch: { error: MCP_TIMEOUT, started: false }, titled: { 'env-mini': [] } })
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(false), [GO]: started('kid') }, { cwd: CWD, machines: t3 })

  const first = await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.command.run({ command: 'ledger:go', args: 'kid --here' })
  t3.titledError = 'the thread index is rebuilding'
  w.reply(SESSION, session(CWD, task('kid')))
  const later = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(first.text).toMatch(MAY_HAVE_OPENED)
  expect(later.text ?? '').not.toContain('Could not check')
  expect(titleLists(w)).toEqual([LIST_KID])
  expect(goCalls(w)).toEqual([GO.split(' '), GO.split(' ')])
})

// A go that ledger go hands to the task's own work thread ends the mark too, as the ledger's claim guards it there. A go
// ends only the mark of its own repo's task when it names that repo.

const OTHER_KEY = 'github.com/me/other'
const handedOffTo = (repo: string) => done({ status: 'started', slug: 'kid', repo, host: 'desk', project: MAIN, thread: 'thread-9', start: 'S-1' })
const sessionOf = (repo?: string) => done({ folder: CWD, removed: false, main: MAIN, ...(repo === undefined ? {} : { repo }), own: false, ledgers: [] })

/** A session whose launch of kid on mini T3 gave no answer to, which marked kid@<key>; T3 lists no thread of it. */
async function markedKid($: Driver, on: On, replies: Record<string, Reply>) {
  const t3 = machines({ launch: launched, unansweredLaunch: { error: MCP_TIMEOUT, started: false }, titled: { 'env-mini': [] } })
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(false), ...replies }, { cwd: CWD, machines: t3 })
  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })
  expect(text).toMatch(MAY_HAVE_OPENED)
  return { w, t3 }
}

test('a /ledger:go kid --here that ledger go hands to its own work thread ends the mark of kid, so that a later /ledger:go kid --here looks for nothing, even while T3 cannot list threads', plugins, async ($, on) => {
  const { w, t3 } = await markedKid($, on, { [GO]: handedOffTo(REPO_KEY) })

  await $.command.run({ command: 'ledger:go', args: 'kid --here' })
  t3.titledError = 'the thread index is rebuilding'
  const later = await $.command.run({ command: 'ledger:go', args: 'kid --here' })

  expect(later.text ?? '').not.toContain('Could not check')
  expect(titleLists(w)).toEqual([LIST_KID])
  expect(goCalls(w)).toEqual([GO.split(' '), GO.split(' ')])
})

for (const [kind, replies] of [
  ['that ledger go starts in this session, in a checkout of another repo,', { [GO]: started('kid') }],
  ['that ledger go hands to its own work thread in another repo', { [GO]: handedOffTo(OTHER_KEY) }],
] as const) {
  test(`a /ledger:go kid --here ${kind} ends no mark of kid@<key>, so that a later /ledger:go kid@<key> --here still looks for its thread`, plugins, async ($, on) => {
    const { w } = await markedKid($, on, replies)
    w.reply(SESSION, sessionOf(OTHER_KEY))

    await $.command.run({ command: 'ledger:go', args: 'kid --here' })
    await $.command.run({ command: 'ledger:go', args: `${KID_TARGET} --here` })

    expect(titleLists(w)).toEqual([LIST_KID, LIST_KID])
  })
}

test('a /ledger:go kid --here whose arm names no repo ends the marks of kid in every repo, as before arms named one', plugins, async ($, on) => {
  const { w, t3 } = await markedKid($, on, { [GO]: started('kid') })
  w.reply(SESSION, sessionOf())

  await $.command.run({ command: 'ledger:go', args: 'kid --here' })
  t3.titledError = 'the thread index is rebuilding'
  const later = await $.command.run({ command: 'ledger:go', args: 'kid --here' })

  expect(later.text ?? '').not.toContain('Could not check')
  expect(titleLists(w)).toEqual([LIST_KID])
})

// An offer is of the task its pick resolved, whether a run names it by its slug or as <slug>@<key>.

/** Each value written to this session's offer, in order. */
function offerWrites(on: On): unknown[] {
  const offers: unknown[] = []
  on('state.set', { plugin: 'ledger-t3', key: 'dispatchOffer' }, async (_, e, next) => {
    offers.push(e.value)
    return next(e)
  })
  return offers
}

test('the operator\'s /ledger:go kid@<key> --here after /ledger:go kid offered mini uses that offer up, so that a later /ledger:go kid --dispatch launches nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true), [`go ${KID_TARGET} --session session-1 --json`]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })
  const offers = offerWrites(on)

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.command.run({ command: 'ledger:go', args: `${KID_TARGET} --here` })
  const dispatched = await $.command.run({ command: 'ledger:go', args: 'kid --dispatch' })

  expect(offers.at(-1)).toBeNull()
  expect(dispatched.text).toContain('offered no other machine for kid')
  expect(w.launches).toEqual([])
})

test('the operator\'s /ledger:go kid@<other repo> --here after /ledger:go kid offered mini for kid@<key> leaves that offer, which a later /ledger:go kid --dispatch launches', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true), [`go kid@${OTHER_KEY} --session session-1 --json`]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })
  const offers = offerWrites(on)

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.command.run({ command: 'ledger:go', args: `kid@${OTHER_KEY} --here` })
  const offered = offers.length
  const dispatched = await $.command.run({ command: 'ledger:go', args: 'kid --dispatch' })

  expect(offered).toBe(1)
  expect(dispatched.text).toBe(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), launched.link))
  expect(w.launches).toEqual([LAUNCH])
})

test('the model\'s /ledger:go kid@<key> --dispatch after the operator\'s "Start on mini" for kid launches kid on mini', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const dispatched = await $.tool.call(goKid(`${KID_TARGET} --dispatch`))

  expect(dispatched.deny).toBe(startLineLaunchedMessage(KID, 'mini', startLineOf('kid@github.com/me/repo'), launched.link))
  expect(w.launches).toEqual([LAUNCH])
})

test('a /ledger:go kid --here whose arm names the repo key in another case ends the mark of kid@<key>, as the store compares keys in any case', plugins, async ($, on) => {
  const { w, t3 } = await markedKid($, on, { [GO]: started('kid') })
  w.reply(SESSION, sessionOf('GitHub.com/Me/Repo'))

  await $.command.run({ command: 'ledger:go', args: 'kid --here' })
  t3.titledError = 'the thread index is rebuilding'
  const later = await $.command.run({ command: 'ledger:go', args: 'kid --here' })

  expect(later.text ?? '').not.toContain('Could not check')
  expect(titleLists(w)).toEqual([LIST_KID])
})

for (const [kind, sessionRepo, used] of [
  ['the repo <key>', REPO_KEY, true],
  ['another repo', OTHER_KEY, false],
] as const) {
  test(`the operator's /ledger:go kid --here in a session of ${kind}, after /ledger:go kid@<key> offered mini, ${used ? 'uses that offer up, so that a later /ledger:go kid@<key> --dispatch launches nothing' : 'leaves that offer, which a later /ledger:go kid@<key> --dispatch launches'}`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: sessionOf(sessionRepo), [LIVE]: wroteLive, [KEYED_PICK]: picked(true), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })

    await $.command.run({ command: 'ledger:go', args: KID_TARGET })
    await $.command.run({ command: 'ledger:go', args: 'kid --here' })
    const dispatched = await $.command.run({ command: 'ledger:go', args: `${KID_TARGET} --dispatch` })

    if (used) expect(dispatched.text).toBe(noDispatchOfferMessage(KID_TARGET))
    expect(w.launches).toEqual(used ? [] : [LAUNCH])
  })
}

test('the model\'s /ledger:go kid@<key> --here after the operator\'s "Start here" for kid starts kid here', plugins, async ($, on) => {
  const goKeyed = `go ${KID_TARGET} --session session-1 --json`
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true), [goKeyed]: started('kid') }, { cwd: CWD, machines: machines() })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start here' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const here = await $.tool.call(goKid(`${KID_TARGET} --here`))

  expect(here.deny).toBeUndefined()
  expect(goCalls(w)).toEqual([goKeyed.split(' ')])
})

test('the model\'s /ledger:go kid@<other repo> --dispatch that a parent run lets it start leaves the relayed --here pick of kid@<key>, which the model then runs', plugins, async ($, on) => {
  const libTarget = `kid@${LIB_KID.key}`
  const goKeyed = `go ${KID_TARGET} --session session-1 --json`
  mock.clock(on, { now: Date.parse(NOW) })
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  const { w } = ownLaunchWorld(
    on,
    {
      'tree run epic --json': done({ parent: 'epic', limit: 2, running: [], start: [LIB_KID] }),
      [`dispatch pick ${libTarget} --json`]: picked(true, LIB_KID),
      [`notes note --task epic launched kid in thread thread-9@env-mini at ${NOW} --json`]: done({ warnings: [] }),
      [goKeyed]: started('kid'),
    },
    session(CWD),
  )

  await $.command.run({ command: 'ledger:go', args: 'epic' })
  await $.prompt.submit({ text: `${RELAYED}\n/ledger:go ${KID_TARGET} --here` })
  const lib = await runGo($, `/ledger:go ${libTarget} --dispatch`)
  const here = await runGo($, `/ledger:go ${KID_TARGET} --here`)

  expect(lib.deny).toContain(launched.link)
  expect(here.deny).toBeUndefined()
  expect(goCalls(w)).toEqual([goKeyed.split(' ')])
})

// A start here looks for the thread first, and uses the offer up only once it goes on.

for (const [kind, replies, start] of [
  ["the operator's /ledger:go kid --here", {}, async ($: Driver) => (await $.command.run({ command: 'ledger:go', args: 'kid --here' })).text],
  [
    "the operator's /ledger:go kid --on <this machine>, which the pick names",
    { [HOSTS]: hostsFail },
    async ($: Driver, w: ReturnType<typeof world>) => {
      w.reply(PICK, pickedWith())
      return (await $.command.run({ command: 'ledger:go', args: 'kid --on desk' })).text
    },
  ],
] as const) {
  test(`after a launch T3 gave no answer to, ${kind} that finds the launch's thread keeps this session's offer of kid`, plugins, async ($, on) => {
    const writes = stateWrites(on)
    const { w } = await afterUnansweredLaunch($, on, replies)
    w.reply(PICK, picked(true))
    await $.command.run({ command: 'ledger:go', args: 'kid' })
    const before = writes.length

    const text = await start($, w)

    expect(text).toContain(DID_START)
    expect(writes.slice(before)).not.toContain('dispatchOffer')
    expect(goCalls(w)).toEqual([])
  })
}

test('after a launch T3 gave no answer to, a /ledger:go kid --here whose read of the offer fails still finds the launch\'s thread first, and starts nothing', plugins, async ($, on) => {
  let offerDown = false
  on('state.get', { plugin: 'ledger-t3', key: 'dispatchOffer' }, async (_, e, next) => (offerDown ? { deny: 'state dispatchOffer is down' } : next(e)))
  const { w } = await afterUnansweredLaunch($, on)
  offerDown = true

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --here' })

  expect(text).toContain(DID_START)
  expect(goCalls(w)).toEqual([])
})

// A pick is the pick of a task by its slug, whatever repo a run names.

test('the operator\'s /ledger:go kid@<key> --dispatch launches kid on mini with the "Start on mini" pick saved for kid and uses it up, so the model\'s /ledger:go kid --dispatch then launches nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  await $.command.run({ command: 'ledger:go', args: 'kid@github.com/me/repo --dispatch' })
  const dispatched = await $.tool.call(goKid('kid --dispatch'))

  expect(dispatched.deny).toMatch(UNPICKED)
  expect(w.launches).toEqual([LAUNCH])
})

test('the model\'s /ledger:go kid --here after the operator\'s "Start here" uses up that pick of kid: a second one is refused', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true), [GO]: started('kid') }, { cwd: CWD, machines: machines() })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start here' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  const first = await $.tool.call(goKid('kid --here'))
  const second = await $.tool.call(goKid('kid --here'))

  expect(first.deny).toBeUndefined()
  expect(second.deny).toMatch(UNPICKED)
  expect(goCalls(w)).toEqual([GO.split(' ')])
})

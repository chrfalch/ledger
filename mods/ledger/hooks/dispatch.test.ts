import { expect, test } from 'claude-code/testing'

import { done, ledgerOf, MAIN, refused, session, task, turnEnd, world, worktreeOf, type FakeMachines } from './fake-ledger.test-helper'

const CWD = worktreeOf('epic')
const SESSION = `session ${CWD} --json`
const REPO_KEY = 'github.com/me/repo'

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
    'env-desk': [{ id: 'p-desk', repositoryIdentity: { canonicalKey: 'GitHub.com/Me/Repo' } }],
    'env-mini': [
      { id: 'p-mini', repositoryIdentity: { canonicalKey: REPO_KEY } },
      { id: 'p-scratch', repositoryIdentity: null },
    ],
  },
  ...fields,
})

const snapshot = {
  here: 'env-desk',
  environments: {
    'env-desk': { reachable: true, busy: 2, projects: [{ id: 'p-desk', repoKey: REPO_KEY }] },
    'env-mini': { reachable: true, busy: 0, projects: [{ id: 'p-mini', repoKey: REPO_KEY }, { id: 'p-scratch', repoKey: null }] },
    'env-old': { reachable: false, busy: null, projects: [] },
  },
}
const liveArgv = ['dispatch', 'live', JSON.stringify(snapshot), '--json']
const LIVE = liveArgv.join(' ')
const wroteLive = done({ file: '/home/.claude/ledger-live.json' })

const remote = { host: 'mini', here: false, environmentId: 'env-mini', projectId: 'p-mini', runtimeMode: 'full-access', model: 'claude-opus-5-5', provider: 'claudeAgent' }
const candidates = [
  { host: 'mini', here: false, busy: 0, freeGb: 120, lowDisk: false },
  { host: 'desk', here: true, busy: 2, freeGb: 300, lowDisk: false },
]
const picked = (ask: boolean) => done({ pick: remote, ask, candidates, excluded: [] })
const pickedHere = done({ pick: { host: 'desk', here: true, model: 'claude-opus-5-5', provider: 'claudeAgent' }, ask: true, candidates: [...candidates].reverse(), excluded: [] })
const PICK = 'dispatch pick kid --json'
const pickArgv = ['dispatch', 'pick', 'kid', '--json']
const GO = 'go kid --session session-1 --json'
const started = (slug: string) => done({ slug, main: MAIN, ledger: ledgerOf(slug), worktree: worktreeOf(slug), branch: `me/${slug}`, promoted: false, chain: [], warnings: [] })
const goCalls = (w: ReturnType<typeof world>) => w.argvs().filter(([command]) => command === 'go')
const pickCalls = (w: ReturnType<typeof world>) => w.argvs().filter(([command, action]) => command === 'dispatch' && action === 'pick')

const DISPATCH_LINE = 'dispatch: mini (running threads: 0 there, 2 here)'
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
const LAUNCH = { environmentId: 'env-mini', projectId: 'p-mini', title: 'kid', modelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' }, runtimeMode: 'full-access', message: 'go kid' }
const launched = { threadId: 'thread-9', link: 't3://env-mini/thread-9' }
const UNPICKED = /only right after the operator picks/

test('/ledger:go writes what T3 knows of each linked machine to the live file before ledger go runs', async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedHere, [GO]: started('kid') }, { cwd: CWD, machines: machines() })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.argvs()).toEqual([['session', CWD, '--json'], liveArgv, pickArgv, ['go', 'kid', '--session', 'session-1', '--json']])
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
  test(`/ledger:go of ${kind} asks T3 nothing, writes no live file and picks no machine`, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [goArgv.join(' ')]: started(goArgv[1]) }, { cwd: CWD, machines: machines() })

    await $.command.run({ command: 'ledger:go', args })

    expect(w.t3Calls).toEqual([])
    expect(w.argvs()).toEqual([['session', CWD, '--json'], [...goArgv]])
  })
}

test('a machine offered in one turn cannot be started with --dispatch in a later turn', async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })

  await $.tool.call(goKid())
  await $.turn.complete(turnEnd)
  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --dispatch' })

  expect(text).toContain('offered no other machine for kid')
  expect(w.launches).toEqual([])
})

test('/ledger:go outside T3 writes no live file, picks no machine, and starts the task as before', async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [GO]: started('kid') }, { cwd: CWD })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.argvs()).toEqual([['session', CWD, '--json'], ['go', 'kid', '--session', 'session-1', '--json']])
  expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic' })
})

test('/ledger:go in a T3 thread that cannot list linked machines starts the task as before', async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [GO]: started('kid') }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.argvs()).toEqual([['session', CWD, '--json'], ['go', 'kid', '--session', 'session-1', '--json']])
})

test('/ledger:go of a backlog task picked for another machine asks where to start it, and starts nothing', async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines() })

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(w.markdown()).toEqual({ command: 'ledger:go', args: `task: kid\nledger: epic\n${DISPATCH_LINE}` })
  expect(goCalls(w)).toEqual([])
  expect(w.launches).toEqual([])
  expect(w.armed).toEqual([])
  expect(w.events).not.toContain('clear')
})

test('/ledger:go with dispatch.auto starts the task on the picked machine in a new T3 thread, and claims and arms nothing', async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(false) }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(w.launches).toEqual([LAUNCH])
  expect(text).toContain('mini')
  expect(text).toContain(launched.link)
  expect(w.markdown()).toBeUndefined()
  expect(goCalls(w)).toEqual([])
  expect(w.argvs().filter(([command]) => command === 'task')).toEqual([])
  expect(w.armed).toEqual([])
  expect(w.events).not.toContain('clear')
})

test('a failed launch on the picked machine says why, and starts nothing here', async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(false) }, { cwd: CWD, machines: machines({ launch: { error: 'mini refused the runtime mode' } }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.launches).toEqual([LAUNCH])
  expect(text).toContain('mini refused the runtime mode')
  expect(goCalls(w)).toEqual([])
  expect(w.armed).toEqual([])
})

for (const pick of ['Start on mini', 'Start on mini (Recommended)']) {
  test(`after the operator picks "${pick}", the model may run /ledger:go kid --dispatch once, which launches the offered pick`, async ($, on) => {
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

test('after the operator picks "Start here", the model may run /ledger:go kid --here, which skips the pick and starts the task here', async ($, on) => {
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

test('the model may not run /ledger:go --dispatch or --here unless the operator picked that option for that task', async ($, on) => {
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

test('a "Start on mini" pick does not outlive its turn', async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini' } })

  await $.tool.call(goKid())
  await $.tool.call(askDispatch)
  await $.turn.complete(turnEnd)

  expect((await $.tool.call(goKid('kid --dispatch'))).deny).toMatch(UNPICKED)
  expect(w.launches).toEqual([])
})

test('the operator may type /ledger:go kid --here, which skips the pick', async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [GO]: started('kid') }, { cwd: CWD, machines: machines() })

  await $.command.run({ command: 'ledger:go', args: 'kid --here' })

  expect(pickCalls(w)).toEqual([])
  expect(goCalls(w)).toEqual([['go', 'kid', '--session', 'session-1', '--json']])
  expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic' })
})

test('/ledger:go kid --dispatch with no machine offered for kid launches nothing', async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --dispatch' })

  expect(text).toContain('/ledger:go kid')
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

for (const [kind, reply] of [
  ['an active task', done({ pick: null, reason: 'kid is active, not in the backlog' })],
  ['a new slug', refused('No task ledger has the slug kid.', 2)],
] as const) {
  test(`/ledger:go of ${kind} picks no machine and goes on as before`, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: reply, [GO]: started('kid') }, { cwd: CWD, machines: machines() })

    await $.command.run({ command: 'ledger:go', args: 'kid' })

    expect(goCalls(w)).toEqual([['go', 'kid', '--session', 'session-1', '--json']])
    expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic' })
    expect(w.launches).toEqual([])
  })
}

const fleetCommand = { command: 'ledger:fleet', args: 'epic' } as const
const fleetSkill = { tool: 'Skill', skill: 'ledger:fleet', args: 'epic' } as const

test('a typed /ledger:fleet writes what T3 knows of each linked machine to the live file, then runs fleet.md', async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive }, { cwd: CWD, machines: machines() })

  await $.command.run(fleetCommand)

  expect(w.argvs()).toEqual([liveArgv])
  expect(w.markdown()).toEqual(fleetCommand)
})

test('/ledger:fleet through the Skill tool writes the live file, then runs fleet.md', async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive }, { cwd: CWD, machines: machines() })

  const answer = await $.tool.call(fleetSkill)

  expect(answer.deny).toBeUndefined()
  expect(w.argvs()).toEqual([liveArgv])
  expect(w.skills).toEqual([{ skill: 'ledger:fleet', args: 'epic' }])
})

test('/ledger:fleet outside T3 writes no live file and runs fleet.md as before', async ($, on) => {
  const w = world(on, {}, { cwd: CWD })

  await $.command.run(fleetCommand)
  const answer = await $.tool.call(fleetSkill)

  expect(w.argvs()).toEqual([])
  expect(w.markdown()).toEqual(fleetCommand)
  expect(answer.deny).toBeUndefined()
  expect(w.skills).toEqual([{ skill: 'ledger:fleet', args: 'epic' }])
})

test('/ledger:fleet runs fleet.md when the live file cannot be written', async ($, on) => {
  const w = world(on, {}, { cwd: CWD, machines: machines() })

  await $.command.run(fleetCommand)
  const answer = await $.tool.call(fleetSkill)

  expect(w.argvs()).toEqual([liveArgv, liveArgv])
  expect(w.markdown()).toEqual(fleetCommand)
  expect(answer.deny).toBeUndefined()
  expect(w.skills).toEqual([{ skill: 'ledger:fleet', args: 'epic' }])
})

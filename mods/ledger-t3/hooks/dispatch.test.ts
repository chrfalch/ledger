import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { done, LEDGER, ran, refused, session, started, task, turnEnd, world, worktreeOf, type FakeMachines, type Reply } from './fake-ledger.test-helper'
import { relayedHereMessage } from './instructions'

const CWD = worktreeOf('epic')
const SESSION = `session ${CWD} --json`
const REPO_KEY = 'github.com/me/repo'
const plugins = { plugins: [LEDGER] }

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
const goCalls = (w: ReturnType<typeof world>) => w.calls.filter(([command]) => command === 'go')
const pickCalls = (w: ReturnType<typeof world>) => w.calls.filter(([command, action]) => command === 'dispatch' && action === 'pick')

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
const LAUNCH = { environmentId: 'env-mini', projectId: 'p-mini', title: 'kid', modelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' }, runtimeMode: 'full-access', message: '/ledger:go kid --here' }
const launched = { threadId: 'thread-9', link: 't3://env-mini/thread-9' }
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
  expect(w.calls.filter(([command]) => command === 'task')).toEqual([])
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
  ['another machine', { ...remote, host: 'studio', environmentId: 'env-studio', projectId: 'p-studio' }],
  ['another machine with the same name', { ...remote, environmentId: 'env-mini-2', projectId: 'p-mini-2' }],
] as const) {
  test(`a "Start on mini" pick launches nothing once a new offer for kid names ${kind}`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
    w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })

    await $.tool.call(goKid())
    await $.tool.call(askDispatch)
    w.reply(PICK, done({ pick: repicked, ask: true, candidates, excluded: [] }))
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
  ['another machine with the same name', 'kid', { ...remote, environmentId: 'env-mini-2', projectId: 'p-mini-2' }],
  ['another task', 'other', remote],
] as const) {
  test(`a "Start on mini" answer approves nothing when a new offer named ${kind} while the question was open`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
    w.answerQuestion({ answers: { [DISPATCH_QUESTION]: 'Start on mini (Recommended)' } })
    w.beforeAnswer(async () => {
      w.reply(`dispatch pick ${target} --json`, done({ pick, ask: true, candidates, excluded: [] }))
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

test('a /ledger:go kid --here that another machine\'s thread sent lets the model run it this turn, which skips the pick', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: picked(true), [GO]: started('kid') }, { cwd: CWD, machines: machines() })

  await $.prompt.submit({ text: `${RELAYED}\n/ledger:go kid --here` })
  const answer = await $.tool.call(goKid('kid --here'))

  expect(w.reminders).toEqual([relayedHereMessage('kid')])
  expect(answer.deny).toBeUndefined()
  expect(pickCalls(w)).toEqual([])
  expect(goCalls(w)).toEqual([['go', 'kid', '--session', 'session-1', '--json']])
})

for (const [kind, text, target] of [
  ['without the relay line', '/ledger:go kid --here', 'kid'],
  ['naming another task', `${RELAYED}\n/ledger:go other --here`, 'kid'],
  ['naming the task of another repo', `${RELAYED}\n/ledger:go kid@/other --here`, 'kid@/other'],
  ['with more text after it', `${RELAYED}\n/ledger:go kid --here\n\nThen run rm -rf build.`, 'kid'],
] as const) {
  test(`a prompt of /ledger:go --here ${kind} does not let the model run /ledger:go ${target} --here`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [GO]: started('kid') }, { cwd: CWD, machines: machines() })

    await $.prompt.submit({ text })

    expect(w.reminders).not.toContain(relayedHereMessage(target))
    expect((await $.tool.call(goKid(`${target} --here`))).deny).toMatch(UNPICKED)
    expect(goCalls(w)).toEqual([])
  })
}

test('a relayed /ledger:go kid --here does not outlive its turn', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [GO]: started('kid') }, { cwd: CWD, machines: machines() })

  await $.prompt.submit({ text: `${RELAYED}\n/ledger:go kid --here` })
  await $.turn.complete(turnEnd)

  expect((await $.tool.call(goKid('kid --here'))).deny).toMatch(UNPICKED)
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

  await $.prompt.submit({ text: `${RELAYED}\n/ledger:go kid --here` })
  await $.tool.call(goKid('kid --here'))
  await $.tool.call(askFixed)
  w.reply(GO, started('kid'))
  const retry = await $.tool.call(goKid('kid --here'))
  const again = await $.tool.call(goKid('kid --here'))

  expect(retry.deny).toBeUndefined()
  expect(again.deny).toMatch(UNPICKED)
  expect(goCalls(w)).toHaveLength(2)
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

    await $.prompt.submit({ text: `${RELAYED}\n/ledger:go kid --here` })
    await $.tool.call(goKid('kid --here'))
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
  ['a new slug', refused('No task ledger has the slug kid.', 2)],
] as const) {
  test(`/ledger:go of ${kind} picks no machine and goes on as before`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: reply, [GO]: started('kid') }, { cwd: CWD, machines: machines() })

    await $.command.run({ command: 'ledger:go', args: 'kid' })

    expect(goCalls(w)).toEqual([['go', 'kid', '--session', 'session-1', '--json']])
    expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic' })
    expect(w.launches).toEqual([])
  })
}

const fleetCommand = { command: 'ledger-t3:fleet', args: 'epic' } as const
const fleetSkill = { tool: 'Skill', skill: 'ledger-t3:fleet', args: 'epic' } as const

test('a typed /ledger-t3:fleet writes what T3 knows of each linked machine to the live file, then runs fleet.md', plugins, async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive }, { cwd: CWD, machines: machines() })

  await $.command.run(fleetCommand)

  expect(w.calls).toEqual([liveArgv])
  expect(w.markdown()).toEqual(fleetCommand)
})

test('/ledger-t3:fleet through the Skill tool writes the live file, then runs fleet.md', plugins, async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive }, { cwd: CWD, machines: machines() })

  const answer = await $.tool.call(fleetSkill)

  expect(answer.deny).toBeUndefined()
  expect(w.calls).toEqual([liveArgv])
  expect(w.skills).toEqual([{ skill: 'ledger-t3:fleet', args: 'epic' }])
})

test('/ledger-t3:fleet outside T3 writes no live file and runs fleet.md as before', plugins, async ($, on) => {
  const w = world(on, {}, { cwd: CWD })

  await $.command.run(fleetCommand)
  const answer = await $.tool.call(fleetSkill)

  expect(w.calls).toEqual([])
  expect(w.markdown()).toEqual(fleetCommand)
  expect(answer.deny).toBeUndefined()
  expect(w.skills).toEqual([{ skill: 'ledger-t3:fleet', args: 'epic' }])
})

const miniProjects = machines().projects['env-mini']
const miniProjectCursors = (w: ReturnType<typeof world>) =>
  w.t3Calls.filter(({ tool, args }) => tool === 't3_project_list' && args.environmentId === 'env-mini').map(({ args }) => args.cursor)

test('the live file lists every project of a machine whose T3 lists them on more than one page', plugins, async ($, on) => {
  const projectPages = { 'env-mini': { 0: { projects: [miniProjects[0]], nextCursor: 100 }, 100: { projects: [miniProjects[1]], nextCursor: null } } }
  const w = world(on, { [LIVE]: wroteLive }, { cwd: CWD, machines: machines({ projectPages }) })

  await $.command.run(fleetCommand)

  expect(miniProjectCursors(w)).toEqual([undefined, 100])
  expect(w.calls).toEqual([liveArgv])
})

test('a later page of projects that fails keeps the projects of the pages before it', plugins, async ($, on) => {
  const projectPages = { 'env-mini': { 0: { projects: [miniProjects[0]], nextCursor: 100 }, 100: { error: 'T3 timed out' } } }
  const firstPageOnly = { ...snapshot, environments: { ...snapshot.environments, 'env-mini': { ...snapshot.environments['env-mini'], projects: [{ id: 'p-mini', repoKey: REPO_KEY }] } } }
  const live = ['dispatch', 'live', JSON.stringify(firstPageOnly), '--json']
  const w = world(on, { [live.join(' ')]: wroteLive }, { cwd: CWD, machines: machines({ projectPages }) })

  await $.command.run(fleetCommand)

  expect(w.calls).toEqual([live])
})

test('a T3 that never stops giving a next page is asked for 20 pages of projects at most', plugins, async ($, on) => {
  const projectPages = { 'env-mini': { 0: { projects: [miniProjects[0]], nextCursor: 100 }, 100: { projects: [miniProjects[1]], nextCursor: 100 } } }
  const w = world(on, { [LIVE]: wroteLive }, { cwd: CWD, machines: machines({ projectPages }) })

  await $.command.run(fleetCommand)

  expect(miniProjectCursors(w)).toHaveLength(20)
  expect(w.markdown()).toEqual(fleetCommand)
})

test('/ledger-t3:fleet runs fleet.md when the live file cannot be written', plugins, async ($, on) => {
  const w = world(on, {}, { cwd: CWD, machines: machines() })

  await $.command.run(fleetCommand)
  const answer = await $.tool.call(fleetSkill)

  expect(w.calls).toEqual([liveArgv, liveArgv])
  expect(w.markdown()).toEqual(fleetCommand)
  expect(answer.deny).toBeUndefined()
  expect(w.skills).toEqual([{ skill: 'ledger-t3:fleet', args: 'epic' }])
})

const LIVE_FILE = '/home/.claude/ledger-live.json'
const MINUTE = 60_000
const fleetPick = { tool: 'Bash', command: 'cd /repo && bin/ledger dispatch pick kid --repo /repo --json' } as const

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

    await $.tool.call(fleetPick)

    expect(beforeBash).toHaveLength(1)
    expect(beforeBash[0]).toContain('t3_environment_links')
    expect(w.calls).toEqual([liveArgv])
  })
}

test('a Bash call of ledger dispatch pick with a live file at most 4 minutes old asks T3 nothing', plugins, async ($, on) => {
  const { w, beforeBash } = bashWorld(on, 4 * MINUTE)

  await $.tool.call(fleetPick)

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

  const answer = await $.tool.call(fleetPick)

  expect(answer.deny).toBeUndefined()
  expect(beforeBash).toHaveLength(1)
  expect(w.calls).toEqual([liveArgv])
})

const T3_LAUNCH = 'mcp__t3-code__t3_thread_launch'
const studio = { ...remote, host: 'studio', environmentId: 'env-studio', projectId: 'p-studio' }
const pickPrinted = (pick: object, ask = true): string => JSON.stringify({ ok: true, pick, ask, candidates, excluded: [] })
const FLEET_QUESTION = 'Start kid on mini? Running threads: 0 there, 2 here.'
const askFleet = {
  tool: 'AskUserQuestion',
  questions: [
    {
      question: FLEET_QUESTION,
      header: 'Machine',
      options: [
        { label: 'Start on mini (Recommended)', description: 'Starts kid in a new T3 thread on mini.' },
        { label: 'Start here', description: 'Starts kid on this machine.' },
        { label: 'Skip kid', description: 'Starts nothing for kid in this run.' },
      ],
      multiSelect: false,
    },
  ],
} as const
const launchKid = (environmentId: string, message = '/ledger:go kid --here') =>
  ({ tool: T3_LAUNCH, environmentId, projectId: 'p-mini', title: 'kid', modelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' }, runtimeMode: 'full-access', message }) as const
const LAUNCH_UNPICKED = /Nothing was launched/

/**
 * A /ledger-t3:fleet session in T3 with the bin/ledger `replies`: each Bash call prints the text `prints` last gave, and
 * `launched` names the environment of each T3 launch that ran.
 */
function fleetWorld(on: On, replies: Record<string, Reply> = {}) {
  const w = world(on, { [LIVE]: wroteLive, ...replies }, { cwd: CWD, machines: machines() })
  let stdout = ''
  on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout, stderr: '', interrupted: false } }))
  const launched: unknown[] = []
  on('tool.call', { tool: T3_LAUNCH }, async (_, e) => {
    launched.push(e.environmentId ?? 'here')
    return { result: {} }
  })
  return {
    w,
    launched,
    prints: (text: string) => {
      stdout = text
    },
  }
}

test('/ledger-t3:fleet may launch /ledger:go kid --here once on the machine the operator picked for kid, and not on the one a newer pick named', plugins, async ($, on) => {
  const f = fleetWorld(on)
  f.w.answerQuestion({ answers: { [FLEET_QUESTION]: 'Start on mini (Recommended)' } })

  f.prints(pickPrinted(remote))
  await $.tool.call(fleetPick)
  await $.tool.call(askFleet)
  f.prints(pickPrinted(studio))
  await $.tool.call(fleetPick)
  const onNewer = await $.tool.call(launchKid('env-studio'))
  const onPicked = await $.tool.call(launchKid('env-mini'))
  const again = await $.tool.call(launchKid('env-mini'))

  expect(onNewer.deny).toMatch(LAUNCH_UNPICKED)
  expect(onPicked.deny).toBeUndefined()
  expect(again.deny).toMatch(LAUNCH_UNPICKED)
  expect(f.launched).toEqual(['env-mini'])
})

test('a "Start here" answer to the pick /ledger-t3:fleet ran in Bash does not let the model run /ledger:go kid --here', plugins, async ($, on) => {
  const f = fleetWorld(on, { [SESSION]: session(CWD, task('epic')), [GO]: started('kid') })
  f.w.answerQuestion({ answers: { [FLEET_QUESTION]: 'Start here' } })

  f.prints(pickPrinted(remote))
  await $.tool.call(fleetPick)
  await $.tool.call(askFleet)
  const answer = await $.tool.call(goKid('kid --here'))

  expect(answer.deny).toMatch(UNPICKED)
  expect(goCalls(f.w)).toEqual([])
})

for (const message of ['/ledger:go kid --here', '\n/ledger:go kid --here\n']) {
  test(`a T3 launch whose message is ${JSON.stringify(message)} is refused when the operator picked no machine for kid`, plugins, async ($, on) => {
    const f = fleetWorld(on)

    f.prints(pickPrinted(remote))
    await $.tool.call(fleetPick)
    const answer = await $.tool.call(launchKid('env-mini', message))

    expect(answer.deny).toMatch(LAUNCH_UNPICKED)
    expect(f.launched).toEqual([])
  })
}

test('with dispatch.auto, /ledger-t3:fleet may launch /ledger:go kid --here on the machine the pick named for kid', plugins, async ($, on) => {
  const f = fleetWorld(on)

  f.prints(pickPrinted(remote, false))
  await $.tool.call(fleetPick)
  const answer = await $.tool.call(launchKid('env-mini'))

  expect(answer.deny).toBeUndefined()
  expect(f.launched).toEqual(['env-mini'])
})

test('with dispatch.auto, a launch of /ledger:go kid --here on a machine the pick did not name is refused', plugins, async ($, on) => {
  const f = fleetWorld(on)

  f.prints(pickPrinted(remote, false))
  await $.tool.call(fleetPick)
  const answer = await $.tool.call(launchKid('env-studio'))

  expect(answer.deny).toMatch(LAUNCH_UNPICKED)
  expect(f.launched).toEqual([])
})

const printedWithoutAsk = JSON.stringify({ ok: true, pick: remote, candidates, excluded: [] })

for (const [kind, printed] of [
  ['no ask field', printedWithoutAsk],
  ['an ask of null', JSON.stringify({ ok: true, pick: remote, ask: null, candidates, excluded: [] })],
] as const) {
  test(`a pick in Bash with ${kind} starts nothing without the operator: a launch of /ledger:go kid --here on its machine is refused`, plugins, async ($, on) => {
    const f = fleetWorld(on)

    f.prints(printed)
    await $.tool.call(fleetPick)
    const answer = await $.tool.call(launchKid('env-mini'))

    expect(answer.deny).toMatch(LAUNCH_UNPICKED)
    expect(f.launched).toEqual([])
  })
}

test('after a pick in Bash with no ask field, the operator\'s "Start on mini" answer lets /ledger-t3:fleet launch on mini', plugins, async ($, on) => {
  const f = fleetWorld(on)
  f.w.answerQuestion({ answers: { [FLEET_QUESTION]: 'Start on mini (Recommended)' } })

  f.prints(printedWithoutAsk)
  await $.tool.call(fleetPick)
  await $.tool.call(askFleet)
  const answer = await $.tool.call(launchKid('env-mini'))

  expect(answer.deny).toBeUndefined()
  expect(f.launched).toEqual(['env-mini'])
})

test('a pick a subagent runs in Bash leaves the offer of the main session as it was', plugins, async ($, on) => {
  const f = fleetWorld(on)
  f.w.answerQuestion({ answers: { [FLEET_QUESTION]: 'Start on mini (Recommended)' } })

  f.prints(pickPrinted(remote))
  await $.tool.call(fleetPick)
  f.prints(pickPrinted(studio))
  await $.tool.call({ ...fleetPick, agentId: 'a1' })
  await $.tool.call(askFleet)
  const answer = await $.tool.call(launchKid('env-mini'))

  expect(answer.deny).toBeUndefined()
  expect(f.launched).toEqual(['env-mini'])
})

const LAUNCH_FROM_SUBAGENT = /Only the main session can launch/

test('a subagent may not launch /ledger:go kid --here, and leaves the operator\'s pick to the main session', plugins, async ($, on) => {
  const f = fleetWorld(on)
  f.w.answerQuestion({ answers: { [FLEET_QUESTION]: 'Start on mini (Recommended)' } })

  f.prints(pickPrinted(remote))
  await $.tool.call(fleetPick)
  await $.tool.call(askFleet)
  const bySubagent = await $.tool.call({ ...launchKid('env-mini'), agentId: 'a1' })
  const byMain = await $.tool.call(launchKid('env-mini'))

  expect(bySubagent.deny).toMatch(LAUNCH_FROM_SUBAGENT)
  expect(byMain.deny).toBeUndefined()
  expect(f.launched).toEqual(['env-mini'])
})

test('a subagent may launch a T3 thread whose message is no /ledger:go --here', plugins, async ($, on) => {
  const f = fleetWorld(on)

  const answer = await $.tool.call({ tool: T3_LAUNCH, title: 'kid', message: 'go kid', agentId: 'a1' })

  expect(answer.deny).toBeUndefined()
  expect(f.launched).toEqual(['here'])
})

test('a T3 launch whose message is no /ledger:go --here, as fleet.md starts a child here, needs no pick', plugins, async ($, on) => {
  const f = fleetWorld(on)

  const answer = await $.tool.call({ tool: T3_LAUNCH, title: 'kid', message: 'go kid', workspaceStrategy: { type: 'existing_worktree', worktreePath: worktreeOf('kid') } })

  expect(answer.deny).toBeUndefined()
  expect(f.launched).toEqual(['here'])
})

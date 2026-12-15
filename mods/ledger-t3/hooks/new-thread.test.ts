import { expect, test } from 'claude-code/testing'

import { done, LEDGER, MAIN, MCP_TOOL_HOOKS, projectAt, ran, refused, session, setupAt, started, startLineOf, task, turnEnd, world, worktreeOf, type FakeMachines } from './fake-ledger.test-helper'
import { noNewThreadMessage, noProjectHere } from './instructions'

// /ledger:go <slug> --new-thread: the task starts in a new T3 thread on the machine the pick chooses, this one included,
// and never in this session.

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

const MINI = { host: 'mini', here: false, environmentId: 'env-mini', setup: setupAt('/mini/repo'), runtimeMode: 'full-access', model: 'claude-opus-5-5', provider: 'claudeAgent' }
const DESK = { host: 'desk', here: true, model: 'claude-opus-5-5', provider: 'claudeAgent', setup: setupAt('/desk/repo') }
const KID = { slug: 'kid', main: MAIN, key: REPO_KEY }
const candidates = [
  { host: 'mini', here: false, busy: 0, capacity: 4 },
  { host: 'desk', here: true, busy: 2, capacity: 2 },
]
const pickedMini = (ask: boolean) => done({ pick: MINI, ask, candidates, alternatives: [MINI, DESK], excluded: [], overridable: [], task: KID })
const pickedDesk = (ask: boolean, askReason?: string) =>
  done({ pick: DESK, ask, ...(askReason === undefined ? {} : { askReason }), candidates: [...candidates].reverse(), alternatives: [DESK, MINI], excluded: [], overridable: [], task: KID })

const RELAYED = '/ledger:go kid@github.com/me/repo --here'
const MODEL = { instanceId: 'claudeAgent', model: 'claude-opus-5-5' }
const START = `task start kid@${REPO_KEY} --session session-1 --default-provider claudeAgent --model claude-opus-5-5 --json`
const startedHere = done({ status: 'started', slug: 'kid', repo: REPO_KEY, host: 'desk', project: MAIN, thread: 'thread-9', start: 'S-1' })
const startCalls = (w: ReturnType<typeof world>) => w.calls.filter(([command, action]) => command === 'task' && action === 'start')
const MINI_LAUNCH = { environmentId: 'env-mini', projectId: 'p-mini', title: 'kid', modelSelection: MODEL, runtimeMode: 'full-access', message: startLineOf('kid@github.com/me/repo') }
const launched = { threadId: 'thread-9', link: 't3://new/thread-9' }

const goKid = (args: string) => ({ tool: 'Skill', skill: 'ledger:go', args }) as const
const goCalls = (w: ReturnType<typeof world>) => w.calls.filter(([command]) => command === 'go')
const ask = (question: string) =>
  ({
    tool: 'AskUserQuestion',
    questions: [
      {
        question,
        header: 'Machine',
        options: [
          { label: 'Start on mini (Recommended)', description: 'Starts kid in a new T3 thread on mini.' },
          { label: 'Start here', description: 'Starts kid in a new T3 thread on this machine.' },
          { label: 'Close', description: 'Starts nothing.' },
        ],
        multiSelect: false,
      },
    ],
  }) as const
const goBody = (args: string | undefined) => `The ledger hook passed:\n\n\`\`\`\n${args ?? ''}\n\`\`\`\n\n1. Write the ledger.`
const UNPICKED = /only right after the operator picks/
const NO_THREAD = /No new T3 thread was opened/

for (const by of ['operator', 'model'] as const) {
  test(`the ${by}'s /ledger:go kid --new-thread picked for this machine with dispatch.auto starts kid in a new T3 thread here, and this session stays as it was`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedDesk(false), [GO]: started('kid'), [START]: startedHere }, { cwd: CWD, machines: machines({ launch: launched }) })

    const reply = by === 'operator' ? (await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })).text : (await $.tool.call(goKid('kid --new-thread'))).deny
    await $.turn.complete(turnEnd)

    expect(startCalls(w)).toEqual([START.split(' ')])
    expect(w.launches).toEqual([])
    expect(reply).toContain('thread-9')
    expect(goCalls(w)).toEqual([])
    expect(w.markdown()).toBeUndefined()
    expect(w.skills).toEqual([])
    expect(w.armed).toEqual([])
    expect(w.events).not.toContain('clear')
  })
}

test('/ledger:go kid --new-thread picked for this machine without dispatch.auto asks a question that names this machine, and "Start on desk" opens a new thread here', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedDesk(true), [GO]: started('kid'), [START]: startedHere }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { 'Start kid on desk?': 'Start on desk (Recommended)' } })

  await $.tool.call(goKid('kid --new-thread'))
  const args = w.skills[0]?.args
  const { text: prompt } = await $.skill.prompt({ skill: 'ledger:go', text: goBody(args) })
  await $.tool.call(ask('Start kid on desk?'))
  const answer = await $.tool.call(goKid('kid --dispatch'))

  expect(args?.split('\n')).toEqual(['task: kid', 'ledger: epic', 'dispatch: desk (running threads: 2 of 2 there, 2 of 2 here)', 'new-thread: desk'])
  for (const part of ['`new-thread:`', 'this machine', '"Start on <machine> (Recommended)"', '"Start here"', '"Close"', '/ledger:go <task> --dispatch']) expect(prompt).toContain(part)
  expect(prompt).not.toContain('starting the task in this session')
  expect(answer.deny).toContain('thread-9')
  expect(startCalls(w)).toEqual([START.split(' ')])
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

test('"Start on desk" for a --new-thread offer an older version stored, its pick of this machine naming a project and no setup, still starts kid with ledger task start, which finds the checkout itself', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedDesk(true), [GO]: started('kid'), [START]: startedHere }, { cwd: CWD, machines: machines({ launch: launched }) })
  const storedOld: string[] = []
  on('state.set', { plugin: 'ledger-t3', key: 'dispatchOffer' }, async (_, e, next) => {
    if (e.value === null) return next(e)
    const { setup: _setup, ...pick } = e.value.pick
    storedOld.push(pick.host)
    return next({ ...e, value: { ...e.value, pick: { ...pick, projectId: 'p-old' } } as typeof e.value })
  })
  w.answerQuestion({ answers: { 'Start kid on desk?': 'Start on desk (Recommended)' } })

  await $.tool.call(goKid('kid --new-thread'))
  await $.tool.call(ask('Start kid on desk?'))
  const answer = await $.tool.call(goKid('kid --dispatch'))

  expect(storedOld).toEqual(['desk'])
  expect(answer.deny).toContain('thread-9')
  expect(startCalls(w)).toEqual([START.split(' ')])
  expect(w.launches).toEqual([])
})

test('"Start on desk" for a --new-thread run picked for this machine, whose ledger task start goes on in this session, lets /ledger:go go on into go.md', plugins, async ($, on) => {
  const inPlace = done({ status: 'in-place', slug: 'kid', repo: REPO_KEY, worktree: worktreeOf('kid'), start: 'S-1' })
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedDesk(true), [GO]: started('kid'), [START]: inPlace }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { 'Start kid on desk?': 'Start on desk (Recommended)' } })

  await $.tool.call(goKid('kid --new-thread'))
  await $.tool.call(ask('Start kid on desk?'))
  const answer = await $.tool.call(goKid('kid --dispatch'))

  expect(answer.deny).toBeUndefined()
  expect(startCalls(w)).toEqual([START.split(' ')])
  expect(goCalls(w)).toHaveLength(1)
  expect(w.skills.at(-1)?.args).toContain('task: kid')
  expect(w.launches).toEqual([])
})

test('/ledger:go kid --new-thread picked for this machine with a reason to ask hands that reason to the question, and the answer still opens a new thread here', plugins, async ($, on) => {
  const reason = 'This machine is away until 18:00 by its dispatch.hosts schedule, and no other machine can take the task.'
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedDesk(true, reason), [GO]: started('kid'), [START]: startedHere }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { 'Start kid on desk?': 'Start on desk' } })

  await $.tool.call(goKid('kid --new-thread'))
  await $.tool.call(ask('Start kid on desk?'))
  const answer = await $.tool.call(goKid('kid --dispatch'))

  expect(w.skills[0]?.args).toContain(`reason: ${reason}`)
  expect(answer.deny).toContain('thread-9')
  expect(startCalls(w)).toEqual([START.split(' ')])
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

test('after "Start here" in the question of a --new-thread run picked for another machine, --dispatch opens a new thread on this machine, and --here is refused', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedMini(true), [GO]: started('kid'), [START]: startedHere }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { 'Start kid on mini?': 'Start here' } })

  await $.tool.call(goKid('kid --new-thread'))
  await $.tool.call(ask('Start kid on mini?'))
  const here = await $.tool.call(goKid('kid --here'))
  const dispatched = await $.tool.call(goKid('kid --dispatch'))

  expect(w.skills[0]?.args?.split('\n')).toEqual(['task: kid', 'ledger: epic', 'dispatch: mini (running threads: 0 of 4 there, 2 of 2 here)', 'new-thread: desk'])
  expect(here.deny).toMatch(UNPICKED)
  expect(dispatched.deny).toContain('thread-9')
  expect(startCalls(w)).toEqual([START.split(' ')])
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

// This machine holds two checkouts of the repo, each a T3 project; its host record names /Users/me/repo.

const CHECKOUT = '/Users/me/repo'
const DESK_AT_CHECKOUT = { ...DESK, setup: setupAt(CHECKOUT) }
const TWO_CHECKOUTS = { 'env-desk': [projectAt('p-second', '/Users/me/second/repo'), projectAt('p-repo', CHECKOUT)], 'env-mini': [] }

test('/ledger:go kid --new-thread picked for this machine with a runtime mode launches in the project of the checkout its host record names', plugins, async ($, on) => {
  const desk = { ...DESK_AT_CHECKOUT, runtimeMode: 'approval-required' }
  const pick = done({ pick: desk, ask: false, candidates: [...candidates].reverse(), alternatives: [desk, MINI], excluded: [], overridable: [], task: KID })
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pick, [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched, projects: TWO_CHECKOUTS }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

  expect(w.launches.map(({ environmentId, projectId }) => ({ environmentId, projectId }))).toEqual([{ environmentId: 'env-desk', projectId: 'p-repo' }])
  expect(text).toContain(launched.link)
})

test('after "Start here" in the question of a --new-thread run, a model\'s own T3 launch on this machine is refused with the advice to run /ledger:go kid --dispatch', plugins, async ($, on) => {
  const pick = done({ pick: MINI, ask: true, candidates, alternatives: [MINI, DESK_AT_CHECKOUT], excluded: [], overridable: [], task: KID })
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pick, [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched, projects: TWO_CHECKOUTS }) })
  w.answerQuestion({ answers: { 'Start kid on mini?': 'Start here' } })

  await $.tool.call(goKid('kid --new-thread'))
  await $.tool.call(ask('Start kid on mini?'))
  const direct = await $.tool.call({ tool: 'mcp__t3-code__t3_thread_launch', environmentId: 'env-desk', projectId: 'p-second', title: 'kid', message: RELAYED })

  expect(direct.deny).toContain('/ledger:go kid --dispatch')
  expect(w.launches).toEqual([])
})

test('/ledger:go kid --new-thread picked for another machine with dispatch.auto launches there, as a plain /ledger:go does', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedMini(false) }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

  expect(w.launches).toEqual([MINI_LAUNCH])
  expect(text).toContain(launched.link)
  expect(goCalls(w)).toEqual([])
})

test('after "Start on mini" in the question of a --new-thread run, --dispatch launches on mini, as for a plain /ledger:go', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedMini(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { 'Start kid on mini?': 'Start on mini (Recommended)' } })

  await $.tool.call(goKid('kid --new-thread'))
  await $.tool.call(ask('Start kid on mini?'))
  const answer = await $.tool.call(goKid('kid --dispatch'))

  expect(answer.deny).toContain(launched.link)
  expect(w.launches).toEqual([MINI_LAUNCH])
})

/** The T3 thread this session runs in, as T3 sets it in the session's environment. */
const inThread = (on: Parameters<typeof world>[0]) => on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? 'T-asking' : undefined }))

const TREE = 'tree show kid --json'
const noChildren = done({ slug: 'kid', main: MAIN, goal: '', children: [] })

test('/ledger:go kid --new-thread in a T3 thread that names no machine for this session stops, opens no thread, and starts nothing here', plugins, async ($, on) => {
  inThread(on)
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [TREE]: noChildren, [GO]: started('kid') }, { cwd: CWD, machines: machines({ linksError: 'links are off' }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

  expect(text).toMatch(NO_THREAD)
  expect(text).toContain('Nothing was started')
  expect(goCalls(w)).toEqual([])
  expect(w.markdown()).toBeUndefined()
  expect(w.armed).toEqual([])
})

for (const by of ['operator', 'model'] as const) {
  test(`the ${by}'s /ledger:go kid --new-thread outside T3 switches to kid in this session, as a plain /ledger:go does`, plugins, async ($, on) => {
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [GO]: started('kid') }, { cwd: CWD })

    const reply = by === 'operator' ? (await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })).text : (await $.tool.call(goKid('kid --new-thread'))).deny

    expect(reply ?? '').not.toMatch(NO_THREAD)
    expect(goCalls(w)).toEqual([GO.split(' ')])
    expect(w.armed).toEqual([{ mode: 'go', slug: 'kid', sessionId: 'session-1', repo: 'github.com/me/repo' }])
    expect(w.launches).toEqual([])
  })
}

const EPIC_TREE = 'tree show big --json'
const GO_BIG = 'go big --session session-1 --json'

test('/ledger:go of a parent with --new-thread in a T3 thread stops and says where to run it, so this thread does not become its coordinator', plugins, async ($, on) => {
  inThread(on)
  const tree = done({ slug: 'big', main: MAIN, goal: '', children: [{ slug: 'kid', status: 'backlog' }] })
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [EPIC_TREE]: tree, [LIVE]: wroteLive, [GO_BIG]: started('big') }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'big --new-thread' })

  expect(text).toContain('/ledger:go big')
  expect(text).toMatch(/parent/)
  expect(text).toMatch(NO_THREAD)
  expect(w.calls.filter(([command, action]) => command === 'tree' && action === 'run')).toEqual([])
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
  expect(w.armed).toEqual([])
})

test('/ledger:go kid --new-thread in a T3 thread, kid being no parent, goes on to the pick and opens a new thread here', plugins, async ($, on) => {
  inThread(on)
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [TREE]: noChildren, [LIVE]: wroteLive, [PICK]: pickedDesk(false), [GO]: started('kid'), [START]: startedHere }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

  expect(text).toContain('thread-9')
  expect(startCalls(w)).toEqual([START.split(' ')])
  expect(w.launches).toEqual([])
  expect(w.calls.filter(([command, action]) => command === 'tree' && action === 'run')).toEqual([])
  expect(goCalls(w)).toEqual([])
})

for (const code of ['no-such-task', 'not-a-parent']) {
  test(`/ledger:go kid --new-thread in a T3 thread whose parent check fails with the code ${code} goes on to the pick, which says why nothing starts`, plugins, async ($, on) => {
    inThread(on)
    const reason = 'No task ledger has the slug kid.'
    const tree = ran(1, JSON.stringify({ ok: false, error: `No task ledger has the slug kid in the repo at ${MAIN}.`, code }))
    const w = world(on, { [SESSION]: session(CWD, task('epic')), [TREE]: tree, [LIVE]: wroteLive, [PICK]: done({ pick: null, reason }), [GO]: started('kid') }, { cwd: CWD, machines: machines() })

    const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

    expect(text).toContain(reason)
    expect(text).not.toContain('is a parent task')
    expect(text).toMatch(NO_THREAD)
    expect(w.launches).toEqual([])
    expect(goCalls(w)).toEqual([])
  })
}

test('/ledger:go kid --new-thread in a T3 thread whose parent check fails for another reason stops with that reason, and picks no machine', plugins, async ($, on) => {
  inThread(on)
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [TREE]: refused('the store is locked'), [LIVE]: wroteLive, [PICK]: pickedDesk(false), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

  expect(text).toContain('Could not check whether kid is a parent task')
  expect(text).toContain('the store is locked')
  expect(text).toMatch(NO_THREAD)
  expect(w.calls.filter(([command, action]) => command === 'dispatch' && action === 'pick')).toEqual([])
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

/** This machine as the pick gives it with no checkout of the repo and no clone possible. */
const NO_SETUP = 'its repos folder is unknown (its ledger is older than this check, or its reposFolder setting is invalid)'
const { setup: _setup, ...DESK_SETTINGS } = DESK
const DESK_NO_SETUP = { ...DESK_SETTINGS, problem: NO_SETUP }

test('the question of a --new-thread run picked for another machine, where T3 has no project here, is told to leave "Start here" out', plugins, async ($, on) => {
  const pick = done({ pick: MINI, ask: true, candidates, alternatives: [MINI, DESK_NO_SETUP], excluded: [], overridable: [], task: KID })
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pick, [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })

  await $.tool.call(goKid('kid --new-thread'))
  const args = w.skills[0]?.args
  const { text: prompt } = await $.skill.prompt({ skill: 'ledger:go', text: goBody(args) })
  const startHere = prompt.slice(prompt.indexOf('2. "Start here"'), prompt.indexOf('3. "Close"')).replace(/\s+/g, ' ')

  expect(args?.split('\n')).toEqual(['task: kid', 'ledger: epic', 'dispatch: mini (running threads: 0 of 4 there, 2 of 2 here)', `new-thread: desk (T3 has no project here for ${REPO_KEY}, and ${NO_SETUP})`])
  expect(startHere).toContain('Leave it out')
  expect(startHere).toContain('T3 has no project here')
  expect(w.launches).toEqual([])
})

test('/ledger:go kid --new-thread picked for this machine where T3 has no project for its repo stops, says why, and starts nothing here', plugins, async ($, on) => {
  const pick = done({ pick: DESK_NO_SETUP, ask: false, candidates: [...candidates].reverse(), alternatives: [DESK_NO_SETUP, MINI], excluded: [], overridable: [], task: KID })
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pick, [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

  expect(text).toBe(noNewThreadMessage('kid', noProjectHere('desk', REPO_KEY, NO_SETUP)))
  expect(startCalls(w)).toEqual([])
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

test('after "Start on mini", a --new-thread run whose pick gives this machine no setup uses that pick up, so --dispatch launches nothing', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedMini(true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { 'Start kid on mini?': 'Start on mini (Recommended)' } })

  await $.tool.call(goKid('kid --new-thread'))
  await $.tool.call(ask('Start kid on mini?'))
  w.reply(PICK, done({ pick: DESK_NO_SETUP, ask: false, candidates: [...candidates].reverse(), alternatives: [DESK_NO_SETUP, MINI], excluded: [], overridable: [], task: KID }))
  await $.tool.call(goKid('kid --new-thread'))
  const answer = await $.tool.call(goKid('kid --dispatch'))

  expect(answer.deny).not.toContain(launched.link)
  expect(w.launches).toEqual([])
})

test('a failed launch of /ledger:go kid --new-thread on this machine says no thread was opened, and starts nothing here', plugins, async ($, on) => {
  const noThread = done({ status: 'refused', reason: 'No thread opened for kid: T3 is busy' })
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedDesk(false), [GO]: started('kid'), [START]: noThread }, { cwd: CWD, machines: machines({ launch: { error: 'T3 is busy' } }) })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

  expect(startCalls(w)).toEqual([START.split(' ')])
  expect(w.launches).toEqual([])
  expect(text).toContain('T3 is busy')
  expect(text).toMatch(NO_THREAD)
  expect(goCalls(w)).toEqual([])
  expect(w.armed).toEqual([])
})

test('/ledger:go of a task not in the backlog with --new-thread stops with the reason, and starts nothing here', plugins, async ($, on) => {
  const reason = 'kid is active, not in the backlog'
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: done({ pick: null, reason }), [GO]: started('kid') }, { cwd: CWD, machines: machines() })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

  expect(text).toContain(reason)
  expect(text).toMatch(NO_THREAD)
  expect(goCalls(w)).toEqual([])
})

for (const args of ['kid --new-thread --here', 'kid --here --new-thread', 'kid --new-thread --dispatch', 'kid --new-thread --on mini', 'kid --on mini --new-thread']) {
  for (const by of ['operator', 'model'] as const) {
    test(`the ${by}'s /ledger:go ${args} is refused, as --new-thread leaves the machine to the pick, and starts nothing`, plugins, async ($, on) => {
      const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedDesk(false), [GO]: started('kid') }, { cwd: CWD, machines: machines({ launch: launched }) })

      const reply = by === 'operator' ? (await $.command.run({ command: 'ledger:go', args })).text : (await $.tool.call(goKid(args))).deny

      expect(reply).toContain('--new-thread')
      expect(reply).toContain('Nothing was started')
      expect(w.calls).toEqual([])
      expect(w.launches).toEqual([])
    })
  }
}

// R1 (LLP 0004): a new task started from anywhere starts on the recommended machine in one work thread, with no relay
// thread. Here the start is asked in a T3 thread that sits in no project, in a folder outside any repo, for a task of a
// repo this machine has a checkout and a T3 project of.

const NOWHERE = '/home'
const KID_AT = `kid@${REPO_KEY}`

test('R1: /ledger:go of a task here from a folder outside any repo starts it with one ledger task start, with no relayed /ledger:go --here and no launch of this mod', plugins, async ($, on) => {
  inThread(on)
  const w = world(
    on,
    {
      [`session ${NOWHERE} --json`]: done({ folder: NOWHERE, removed: false, own: false, ledgers: [] }),
      [`tree show ${KID_AT} --json`]: noChildren,
      [LIVE]: wroteLive,
      [`dispatch pick ${KID_AT} --json`]: pickedDesk(false),
      [`task start ${KID_AT} --session session-1 --default-provider claudeAgent --model claude-opus-5-5 --json`]: done({ status: 'started', slug: 'kid', repo: REPO_KEY, host: 'desk', project: MAIN, thread: 'thread-9', start: 'S-1' }),
    },
    { cwd: NOWHERE, machines: machines({ launch: launched }) },
  )

  const { text } = await $.command.run({ command: 'ledger:go', args: `${KID_AT} --new-thread` })

  expect(w.calls.filter(([command, action]) => command === 'task' && action === 'start')).toEqual([['task', 'start', KID_AT, '--session', 'session-1', '--default-provider', 'claudeAgent', '--model', 'claude-opus-5-5', '--json']])
  expect(w.mcpCalls.filter(({ tool }) => tool === 't3_thread_launch')).toEqual([])
  expect(w.launches).toEqual([])
  expect(w.sends).toEqual([])
  expect(text).not.toContain(RELAYED)
  expect(text).toContain('thread-9')
  expect(goCalls(w)).toEqual([])
})

const START_ON_MINI = `task start kid@${REPO_KEY} --on mini --runtime-mode full-access --session session-1 --default-provider claudeAgent --model claude-opus-5-5 --json`

test('a start here that ledger task start confirms ends the mark of an earlier launch of kid that T3 gave no answer to, so the next launch looks for no thread', plugins, async ($, on) => {
  const t3 = machines({ launch: launched, unansweredLaunch: { error: 'MCP error -32001: Request timed out', started: false }, titled: { 'env-mini': [] } })
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedMini(false), [START]: startedHere }, { cwd: CWD, machines: t3 })
  const lookups = () => w.t3Calls.filter(({ tool, args }) => tool === 't3_thread_list' && 'titleContains' in args)

  const unanswered = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })
  w.reply(PICK, pickedDesk(false))
  const here = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })
  w.reply(PICK, pickedMini(false))
  const later = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

  expect(unanswered.text).toMatch(/may have opened/)
  expect(here.text).toContain('thread-9')
  expect(startCalls(w)).toEqual([START_ON_MINI.split(' '), START.split(' '), START_ON_MINI.split(' ')])
  expect(lookups()).toHaveLength(1)
  expect(later.text).toContain(launched.link)
  expect(w.launches).toEqual([MINI_LAUNCH, MINI_LAUNCH])
})

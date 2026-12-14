import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { done, LEDGER, MAIN, MCP_TOOL_HOOKS, projectAt, refused, setupAt, turnEnd, world, worktreeOf, type FakeMachines } from './fake-ledger.test-helper'
import { QUICK_IN_T3, quickNotStartedMessage, quickWorkMessage, STALE_PICK } from './instructions'

// /ledger:quick in T3: the quick work starts in a new T3 thread on the machine `ledger dispatch pick --quick` chooses,
// this one included.

const CWD = worktreeOf('epic')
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
const QUICK_PICK = `dispatch pick --quick --repo ${CWD} --json`

const MINI = { host: 'mini', here: false, environmentId: 'env-mini', setup: setupAt('/mini/repo'), runtimeMode: 'full-access', model: 'claude-opus-5-5', provider: 'claudeAgent' }
const DESK = { host: 'desk', here: true, model: 'claude-opus-5-5', provider: 'claudeAgent', setup: setupAt('/desk/repo') }
const candidates = [
  { host: 'mini', here: false, busy: 0, capacity: 4 },
  { host: 'desk', here: true, busy: 2, capacity: 2 },
]
const quickPicked = (pick: typeof MINI | typeof DESK, ask: boolean) =>
  done({ pick, ask, candidates, alternatives: [pick, pick === MINI ? DESK : MINI], excluded: [], overridable: [], quick: { main: MAIN, key: REPO_KEY } })

const REQUEST = 'Fix the typo in the README'
const MODEL = { instanceId: 'claudeAgent', model: 'claude-opus-5-5' }
const launched = { threadId: 'thread-9', link: 't3://new/thread-9' }
const T3_LAUNCH = 'mcp__t3-code__t3_thread_launch'

const quick = () => ({ command: 'ledger:quick', args: REQUEST }) as const
const QUESTION = 'Do the quick work on mini?'
const askQuick = (question = QUESTION) =>
  ({
    tool: 'AskUserQuestion',
    questions: [
      {
        question,
        header: 'Machine',
        options: [
          { label: 'Start on mini (Recommended)', description: 'Does the work in a new T3 thread on mini.' },
          { label: 'Close', description: 'Starts nothing.' },
        ],
        multiSelect: false,
      },
    ],
  }) as const

/**
 * The request is the message after one short line that says the work has no task and is done in the new thread itself,
 * so that its model does not hand it on again.
 */
function expectQuickMessage(message: unknown): void {
  const [first = '', ...rest] = String(message).split('\n')
  expect(first).toMatch(/quick work/i)
  expect(first).toMatch(/no task/i)
  expect(first).toMatch(/in this thread/i)
  expect(first).toContain('/ledger:quick')
  expect(rest.join('\n')).toBe(REQUEST)
}

test('/ledger:quick with dispatch.auto starts the request in a new T3 thread on the picked machine, and does no work here', plugins, async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, false) }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run(quick())

  expect(w.launches).toHaveLength(1)
  const [launch] = w.launches
  expect({ ...launch, message: undefined, title: undefined }).toEqual({ environmentId: 'env-mini', projectId: 'p-mini', modelSelection: MODEL, runtimeMode: 'full-access', message: undefined, title: undefined })
  expectQuickMessage(launch?.message)
  expect(text).toContain(launched.link)
  expect(w.markdown()).toBeUndefined()
})

test('/ledger:quick with dispatch.auto picked for this machine starts the request in a new T3 thread here', plugins, async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(DESK, false) }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run(quick())

  expect(w.launches.map(({ environmentId, projectId }) => ({ environmentId, projectId }))).toEqual([{ environmentId: 'env-desk', projectId: 'p-desk' }])
  expectQuickMessage(w.launches[0]?.message)
  expect(text).toContain(launched.link)
  expect(w.markdown()).toBeUndefined()
})

// This machine holds two checkouts of the repo, each a T3 project; its host record names /Users/me/repo.

const CHECKOUT = '/Users/me/repo'
const SECOND_CHECKOUT = projectAt('p-second', '/Users/me/second/repo')
const quickHere = (pick: object) => done({ pick, ask: false, candidates, alternatives: [pick, MINI], excluded: [], overridable: [], quick: { main: MAIN, key: REPO_KEY } })

test('/ledger:quick picked for this machine launches in the project of the checkout its host record names, not the first project of its repo', plugins, async ($, on) => {
  const t3 = machines({ launch: launched, projects: { 'env-desk': [SECOND_CHECKOUT, projectAt('p-repo', CHECKOUT)], 'env-mini': [] } })
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickHere({ ...DESK, setup: setupAt(CHECKOUT) }) }, { cwd: CWD, machines: t3 })

  const { text } = await $.command.run(quick())

  expect(w.launches.map(({ environmentId, projectId }) => ({ environmentId, projectId }))).toEqual([{ environmentId: 'env-desk', projectId: 'p-repo' }])
  expect(text).toContain(launched.link)
})

test('/ledger:quick picked for this machine with no setup says why it has no project here, and opens no thread', plugins, async ($, on) => {
  const problem = `${REPO_KEY} has no remote to clone`
  const { setup: _setup, ...settings } = DESK
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickHere({ ...settings, problem }) }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run(quick())

  expect(w.launches).toEqual([])
  expect(text).toBe(quickNotStartedMessage(`T3 has no project on desk for ${REPO_KEY}, and ${problem}`))
})

/** The body of quick.md as the engine expands it, with the ledger mod's arguments in its block. */
const quickBody = (args: string | undefined) => `The ledger hook passed:\n\n\`\`\`\n${args ?? ''}\n\`\`\`\n\n1. Do the request here.`

test('a typed /ledger:quick whose pick asks runs quick.md with the machine line, which gets the question first, and the operator\'s "Start on mini" answer launches there once', plugins, async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [QUESTION]: 'Start on mini (Recommended)' } })

  await $.command.run(quick())
  const args = w.markdown()?.args
  const body = quickBody(args)
  const { text } = await $.skill.prompt({ skill: 'ledger:quick', text: body })
  expect(w.launches).toEqual([])
  const answered = await $.tool.call(askQuick())
  const again = await $.tool.call(askQuick())

  expect(args?.split('\n')).toEqual([`request: ${REQUEST}`, 'quick-machine: mini (running threads: 0 of 4 there, 2 of 2 here)'])
  expect(text).toEndWith(`\n\n${body}`)
  for (const part of ['AskUserQuestion', 'quick work', '"Start on <machine> (Recommended)"', '"Close"', 'none of the steps below']) expect(text.slice(0, -body.length)).toContain(part)
  expect(w.launches).toHaveLength(1)
  expect(w.launches[0]?.environmentId).toBe('env-mini')
  expectQuickMessage(w.launches[0]?.message)
  expect(answered.context?.join('\n')).toContain(launched.link)
  expect(again.context ?? []).toEqual([])
})

test('the operator\'s "Start on mini" answer to a quick-work offer an older version stored launches nothing and says to pick again', plugins, async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  on('state.set', { plugin: 'ledger-t3', key: 'quickOffer' }, async (_, e, next) => {
    if (e.value === null) return next(e)
    const { setup: _setup, ...site } = e.value.site
    return next({ ...e, value: { ...e.value, site: { ...site, projectId: 'p-old' } } as typeof e.value })
  })
  w.answerQuestion({ answers: { [QUESTION]: 'Start on mini (Recommended)' } })

  await $.command.run(quick())
  await $.skill.prompt({ skill: 'ledger:quick', text: quickBody(w.markdown()?.args) })
  const answered = await $.tool.call(askQuick())

  expect(answered.context?.join('\n')).toContain(quickNotStartedMessage(STALE_PICK))
  expect(w.launches).toEqual([])
})

test('a /ledger:quick through the Skill tool whose pick asks runs quick.md with the machine line, which gets the question first, and the operator\'s "Start on mini" answer launches there once', plugins, async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [QUESTION]: 'Start on mini (Recommended)' } })

  const called = await $.tool.call({ tool: 'Skill', skill: 'ledger:quick', args: REQUEST })
  const args = w.skills[0]?.args
  const body = quickBody(args)
  const { text } = await $.skill.prompt({ skill: 'ledger:quick', text: body })
  expect(w.launches).toEqual([])
  const answered = await $.tool.call(askQuick())
  const again = await $.tool.call(askQuick())

  expect(called.deny).toBeUndefined()
  expect(args?.split('\n')).toEqual([`request: ${REQUEST}`, 'quick-machine: mini (running threads: 0 of 4 there, 2 of 2 here)'])
  expect(text).toStartWith(`${QUICK_IN_T3}\n\n`)
  expect(text).toEndWith(`\n\n${body}`)
  expect(w.launches).toHaveLength(1)
  expect(w.launches[0]?.environmentId).toBe('env-mini')
  expectQuickMessage(w.launches[0]?.message)
  expect(answered.context?.join('\n')).toContain(launched.link)
  expect(again.context ?? []).toEqual([])
})

const RELAY = '[T3 Code: the agent in T3 thread "t1" sent this message, not the user.]'

for (const [kind, prompt] of [
  ['as T3 relays it', `${RELAY}\n${quickWorkMessage(REQUEST)}`],
  ['with a blank line and leading spaces after the relay line', `${RELAY}\n\n  ${quickWorkMessage(REQUEST)}`],
  ['with no relay line', quickWorkMessage(REQUEST)],
] as const) {
  test(`a session whose prompt is the quick-work message ${kind} does that work itself: its /ledger:quick launches no other thread`, plugins, async ($, on) => {
    const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, false) }, { cwd: CWD, machines: machines({ launch: launched }) })

    await $.prompt.submit({ text: prompt })
    await $.turn.complete(turnEnd)
    await $.command.run(quick())

    expect(w.launches).toEqual([])
    expect(w.markdown()).toEqual({ command: 'ledger:quick', args: REQUEST })
  })
}

test('the quick-work mark of one session does not keep the next session, after a /clear, from launching its quick work', plugins, async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, false) }, { cwd: CWD, machines: machines({ launch: launched }) })

  await $.prompt.submit({ text: `${RELAY}\n${quickWorkMessage(REQUEST)}` })
  w.newSession('session-2')
  await $.command.run(quick())

  expect(w.launches).toHaveLength(1)
})

test('a prompt that only quotes the quick-work line below its first line does not mark the session', plugins, async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, false) }, { cwd: CWD, machines: machines({ launch: launched }) })

  await $.prompt.submit({ text: `Why did this arrive?\n${quickWorkMessage(REQUEST)}` })
  await $.command.run(quick())

  expect(w.launches).toHaveLength(1)
})

test('a /ledger:quick whose pick of this machine asks for a reason hands quick.md that reason after the machine line', plugins, async ($, on) => {
  const reason = 'This machine is away until 18:00 by its dispatch.hosts schedule, and no other machine can take the task.'
  const pick = done({ pick: DESK, ask: true, askReason: reason, candidates, alternatives: [DESK], excluded: [], overridable: [], quick: { main: MAIN, key: REPO_KEY } })
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: pick }, { cwd: CWD, machines: machines({ launch: launched }) })

  await $.command.run(quick())

  expect(w.markdown()?.args?.split('\n')).toEqual([`request: ${REQUEST}`, 'quick-machine: desk (running threads: 2 of 2 there, 2 of 2 here)', `reason: ${reason}`])
  expect(w.launches).toEqual([])
})

test('quick.md whose arguments hold no machine line stays as it was', plugins, async ($, on) => {
  world(on, {}, { cwd: CWD })
  const body = quickBody(REQUEST)

  const { text } = await $.skill.prompt({ skill: 'ledger:quick', text: body })

  expect(text).toBe(body)
})

for (const answer of ['Close', 'use lab please']) {
  test(`the answer "${answer}" to the quick-work question launches nothing`, plugins, async ($, on) => {
    const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, true) }, { cwd: CWD, machines: machines({ launch: launched }) })
    w.answerQuestion({ answers: { [QUESTION]: answer } })

    await $.command.run(quick())
    await $.tool.call(askQuick())

    expect(w.launches).toEqual([])
  })
}

test('a "Start on mini" answer to a question that is not about the quick work launches nothing', plugins, async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { 'Start kid on mini?': 'Start on mini (Recommended)' } })

  await $.command.run(quick())
  await $.tool.call(askQuick('Start kid on mini?'))

  expect(w.launches).toEqual([])
})

test('the quick-work offer does not outlive its turn', plugins, async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  w.answerQuestion({ answers: { [QUESTION]: 'Start on mini (Recommended)' } })

  await $.command.run(quick())
  await $.turn.complete(turnEnd)
  await $.tool.call(askQuick())

  expect(w.launches).toEqual([])
})

for (const [kind, newer] of [
  ['fails', refused('the store is locked')],
  ['picks no machine', done({ pick: null, reason: `${CWD} is not in a git repository` })],
  ['gives this machine no setup', quickHere({ host: 'desk', here: true, model: 'claude-opus-5-5', provider: 'claudeAgent', problem: `${REPO_KEY} has no remote to clone` })],
] as const) {
  test(`a later /ledger:quick whose pick ${kind} uses up the earlier quick-work offer, so the "Start on mini" answer to the earlier question launches nothing`, plugins, async ($, on) => {
    const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, true) }, { cwd: CWD, machines: machines({ launch: launched }) })
    w.answerQuestion({ answers: { [QUESTION]: 'Start on mini (Recommended)' } })

    await $.command.run(quick())
    w.reply(QUICK_PICK, newer)
    await $.command.run(quick())
    await $.tool.call(askQuick())

    expect(w.launches).toEqual([])
  })
}

test('/ledger:quick in a folder outside any checkout picks no machine, so the work goes on here', plugins, async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: done({ pick: null, reason: `${CWD} is not in a git repository` }) }, { cwd: CWD, machines: machines({ launch: launched }) })

  await $.command.run(quick())

  expect(w.launches).toEqual([])
  expect(w.markdown()).toEqual({ command: 'ledger:quick', args: REQUEST })
})

test('/ledger:quick outside T3 picks no machine, so the work goes on here', plugins, async ($, on) => {
  const w = world(on, {}, { cwd: CWD })

  await $.command.run(quick())

  expect(w.calls).toEqual([])
  expect(w.markdown()).toEqual({ command: 'ledger:quick', args: REQUEST })
})

/** The T3 thread this session runs in, as T3 sets it in the session's environment. */
const inThread = (on: On) => on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? 'T-asking' : undefined }))

test('/ledger:quick in a T3 thread where T3 names no machine for this session stops, opens no thread, and does no work here', plugins, async ($, on) => {
  inThread(on)
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, false) }, { cwd: CWD, machines: machines({ linksError: 'links are off' }) })

  const { text } = await $.command.run(quick())

  expect(text).toMatch(/No new T3 thread was opened/)
  expect(text).toContain('Nothing was started')
  expect(w.launches).toEqual([])
  expect(w.markdown()).toBeUndefined()
})

test('/ledger:quick outside a T3 thread, where T3 names no machine for this session, does the work here', plugins, async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, false) }, { cwd: CWD, machines: machines({ linksError: 'links are off' }) })

  await $.command.run(quick())

  expect(w.launches).toEqual([])
  expect(w.markdown()).toEqual({ command: 'ledger:quick', args: REQUEST })
})

test('a quick-work thread in a T3 thread where T3 names no machine for this session does its own /ledger:quick work', plugins, async ($, on) => {
  inThread(on)
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, false) }, { cwd: CWD, machines: machines({ linksError: 'links are off' }) })

  await $.prompt.submit({ text: `${RELAY}\n${quickWorkMessage(REQUEST)}` })
  await $.command.run(quick())

  expect(w.launches).toEqual([])
  expect(w.markdown()).toEqual({ command: 'ledger:quick', args: REQUEST })
})

test('an answer to another question that says "quick work" leaves the quick-work offer for its own question', plugins, async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, true) }, { cwd: CWD, machines: machines({ launch: launched }) })
  const other = 'Should this quick work also update the docs?'
  const options = [
    { label: 'Yes', description: 'Updates the docs too.' },
    { label: 'No', description: 'Leaves the docs as they are.' },
  ]

  await $.command.run(quick())
  w.answerQuestion({ answers: { [other]: 'Yes' } })
  await $.tool.call({ tool: 'AskUserQuestion', questions: [{ question: other, header: 'Docs', options, multiSelect: false }] })
  w.answerQuestion({ answers: { [QUESTION]: 'Start on mini (Recommended)' } })
  const answered = await $.tool.call(askQuick())

  expect(w.launches).toHaveLength(1)
  expect(w.launches[0]?.environmentId).toBe('env-mini')
  expect(answered.context?.join('\n')).toContain(launched.link)
})

test('/ledger:quick whose pick fails stops, opens no thread, and does no work here', plugins, async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: refused('the store is locked') }, { cwd: CWD, machines: machines({ launch: launched }) })

  const { text } = await $.command.run(quick())

  expect(text).toContain('the store is locked')
  expect(text).toMatch(/No new T3 thread was opened/)
  expect(w.launches).toEqual([])
  expect(w.markdown()).toBeUndefined()
})

test('a failed quick launch says no thread was opened, and does no work here', plugins, async ($, on) => {
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, false) }, { cwd: CWD, machines: machines({ launch: { error: 'mini refused the runtime mode' } }) })

  const { text } = await $.command.run(quick())

  expect(text).toContain('mini refused the runtime mode')
  expect(text).toMatch(/No new T3 thread was opened/)
  expect(w.markdown()).toBeUndefined()
})

// The launch guard: only this mod's own launch of quick work passes.

/** A session whose quick work launches with dispatch.auto; `direct` names the message of each launch the model made itself. */
function guardWorld(on: On) {
  const w = world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, false) }, { cwd: CWD, machines: machines({ launch: launched }) })
  const direct: unknown[] = []
  on('tool.call', { tool: T3_LAUNCH }, async (_, e) => {
    direct.push(e.message)
    return { result: {} }
  })
  return { w, direct }
}

for (const agentId of ['a1', undefined]) {
  test(`a model's own T3 launch of the quick-work message${agentId === undefined ? '' : ' from a subagent'} is refused`, plugins, async ($, on) => {
    const { w, direct } = guardWorld(on)
    await $.command.run(quick())
    const message = w.launches[0]?.message

    const answer = await $.tool.call({ tool: T3_LAUNCH, environmentId: 'env-mini', projectId: 'p-mini', title: 'quick', message, ...(agentId === undefined ? {} : { agentId }) })

    expect(typeof message).toBe('string')
    expect(answer.deny).toMatch(/Nothing was launched/)
    expect(direct).toEqual([])
  })
}

test('while the pass for the launch of quick work on mini stands, a model\'s T3 launch of the same message on mini into another project is refused', plugins, async ($, on) => {
  const { w, direct } = guardWorld(on)
  let message: unknown
  let release = (): void => undefined
  const released = new Promise<void>(resolve => (release = resolve))
  const written = new Promise<void>(wrote => {
    on('state.set', { plugin: 'ledger-t3', key: 'selfLaunch' }, async (_, e, next) => {
      const set = await next(e)
      if (e.value && 'message' in e.value) {
        message = e.value.message
        wrote()
        await released
      }
      return set
    })
  })

  const going = $.command.run(quick())
  await written
  const inOtherProject = await $.tool.call({ tool: T3_LAUNCH, environmentId: 'env-mini', projectId: 'p-other', title: 'quick', message })
  release()
  const { text } = await going

  expect(inOtherProject.deny).toMatch(/Nothing was launched/)
  expect(direct).toEqual([])
  expect(text).toContain(launched.link)
  expect(w.launches).toHaveLength(1)
})

test('a quick launch that T3 gives no answer to says a thread may have started, not that none was opened', plugins, async ($, on) => {
  const t3 = machines({ launch: launched, unansweredLaunch: { error: 'MCP error -32001: Request timed out', started: true } })
  world(on, { [LIVE]: wroteLive, [QUICK_PICK]: quickPicked(MINI, false) }, { cwd: CWD, machines: t3 })

  const { text } = await $.command.run(quick())

  expect(text).toContain('Request timed out')
  expect(text).toMatch(/may have started/)
  expect(text).not.toMatch(/No new T3 thread was opened/)
  expect(text).not.toContain('Nothing was started')
})

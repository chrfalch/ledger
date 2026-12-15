import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { done, LEDGER, MAIN, MCP_TOOL_HOOKS, projectAt, ran, refused, session, sessionAt, setupAt, started, startLineOf, titleAt, titled, world, worktreeOf, type FakeMachines, type Reply } from './fake-ledger.test-helper'
import { childAskHereMessage, childPickMessage, childStartingMessage, childUnderWayMessage, dispatchUnpickedMessage, goUnderWayMessage, launchedMessage, launchFailedMessage, launchMayStartMessage, launchNotRecordedMessage, launchUnpickedMessage, noLocalProjectMessage, onByModelMessage, parentRunFailedMessage, startLineLaunchedMessage } from './instructions'

// /ledger:go of a parent in T3 starts each child that `ledger tree run` names in a T3 thread of its own, which asks this
// thread, not the operator, its questions; the session stays on the parent.

const plugins = { plugins: [LEDGER, MCP_TOOL_HOOKS] }
const SESSION = `session ${MAIN} --json`
const REPO_KEY = 'github.com/me/repo'
const PARENT_THREAD = 'T-epic'
const HERE = 'env-desk'
const FROM = `${PARENT_THREAD}@${HERE}`

const MACHINES: FakeMachines = {
  here: HERE,
  links: [{ environmentId: 'env-mini', label: 'mini', status: 'reachable' }],
  busy: { 'env-desk': 2, 'env-mini': 0 },
  projects: {
    'env-desk': [projectAt('p-desk', '/desk/repo')],
    'env-mini': [projectAt('p-mini', '/mini/repo')],
    'env-lab': [projectAt('p-lab', '/lab/repo')],
  },
  currentThread: PARENT_THREAD,
  launch: { threadId: 'thread-9', link: 't3://env-mini/thread-9' },
}
const snapshot = {
  here: HERE,
  environments: {
    'env-desk': { reachable: true, busy: 2, projects: [{ id: 'p-desk', repoKey: REPO_KEY, workspaceRoot: '/desk/repo' }] },
    'env-mini': { reachable: true, busy: 0, projects: [{ id: 'p-mini', repoKey: REPO_KEY, workspaceRoot: '/mini/repo' }] },
  },
}
const LIVE = ['dispatch', 'live', JSON.stringify(snapshot), '--json'].join(' ')

const remote = { host: 'mini', here: false, environmentId: 'env-mini', setup: setupAt('/mini/repo'), runtimeMode: 'full-access', model: 'claude-opus-5-5', provider: 'claudeAgent' }
const candidates = [
  { host: 'mini', here: false, busy: 0, capacity: 4, freeGb: 120, lowDisk: false },
  { host: 'desk', here: true, busy: 2, capacity: 2, freeGb: 300, lowDisk: false },
]
const child = (slug: string) => ({ slug, key: REPO_KEY, main: MAIN })
const picked = (slug: string, ask: boolean): Reply => done({ pick: remote, ask, candidates, excluded: [], task: child(slug) })

/** The replies of `ledger dispatch pick` for `slug`, named by its slug alone or with the key of its repo. */
const picks = (slug: string, ask: boolean): Record<string, Reply> => ({
  [`dispatch pick ${slug} --json`]: picked(slug, ask),
  [`dispatch pick ${slug}@${REPO_KEY} --json`]: picked(slug, ask),
})

const treeRun = (start: string[], running: string[] = []): Record<string, Reply> => ({
  'tree run epic --json': done({ parent: 'epic', limit: 2, running, start: start.map(child) }),
})

const relayedGo = (slug: string) => `/ledger:go ${slug}@${REPO_KEY} --here --from ${FROM}`

const NOW = '2026-12-06T09:30:00.000Z'

/** A parent session in the main checkout, in the T3 thread PARENT_THREAD on this machine, env-desk, at NOW. */
function parentWorld(on: On, replies: Record<string, Reply>, titles: Record<string, string> = {}) {
  mock.clock(on, { now: Date.parse(NOW) })
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  return world(on, { [SESSION]: session(MAIN), [LIVE]: done({ file: '/home/.claude/ledger-live.json' }), ...replies }, { cwd: MAIN, machines: MACHINES, titles })
}

const goCalls = (w: ReturnType<typeof world>) => w.calls.filter(([command]) => command === 'go')

// The parent ledger records each launch, so that `ledger tree run` counts the child as running before its thread claims it.

const launchNote = (slug: string, environment: string) => ['notes', 'note', '--task', 'epic', `launched ${slug} in thread thread-9@${environment} at ${NOW}`, '--json']
const noted = (...notes: string[][]): Record<string, Reply> => Object.fromEntries(notes.map(note => [note.join(' '), done({ warnings: [] })]))
const noteCalls = (w: ReturnType<typeof world>) => w.calls.filter(([command, action]) => command === 'notes' && action === 'note')

/** The body of go.md as the engine expands it, with the ledger mod's arguments in its block. */
const body = (args: string | undefined) => `The ledger hook passed:\n\n\`\`\`\n${args ?? ''}\n\`\`\`\n\n4. End your reply.`

type Path = 'typed' | 'Skill'

/** The arguments of go.md, when the typed command or the Skill tool expanded it. */
const goMdArgs = (w: ReturnType<typeof world>, path: Path): string | undefined =>
  path === 'typed' ? w.markdown()?.args : w.skills.find(({ skill }) => skill === 'ledger:go')?.args

/**
 * Runs /ledger:go epic typed or through the Skill tool. `shown` reaches the operator alone: a typed command's text runs no
 * model turn, and the model reads the Skill tool's deny as a refusal. `prompt` is what the model acts on: go.md as the hooks
 * expand it, when it runs, and the context of an allowed Skill result.
 */
async function goEpic($: Parameters<Parameters<typeof test>[2]>[0], w: ReturnType<typeof world>, path: Path): Promise<{ shown: string; prompt: string }> {
  const prompt: string[] = []
  let shown: string
  if (path === 'typed') {
    shown = (await $.command.run({ command: 'ledger:go', args: 'epic' })).text ?? ''
  } else {
    const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'epic' })
    shown = answer.deny ?? ''
    prompt.push(...(answer.context ?? []))
  }
  const args = goMdArgs(w, path)
  if (args !== undefined) prompt.push((await $.skill.prompt({ skill: 'ledger:go', text: body(args) })).text)
  return { shown, prompt: prompt.join('\n') }
}

for (const path of ['typed', 'Skill'] as const) {
  test(`/ledger:go of a parent ${path} launches each child tree run names in a T3 thread that runs /ledger:go <child>@<key> --here --from this thread`, plugins, async ($, on) => {
    const w = parentWorld(on, { ...treeRun(['c1', 'c2']), ...picks('c1', false), ...picks('c2', false) })

    await goEpic($, w, path)

    expect(w.launches.map(({ message }) => message)).toEqual([relayedGo('c1'), relayedGo('c2')])
    expect(w.launches.map(({ environmentId }) => environmentId)).toEqual(['env-mini', 'env-mini'])
    expect(w.calls.filter(([command, action]) => command === 'tree' && action === 'run')).toEqual([['tree', 'run', 'epic', '--json']])
  })

  test(`/ledger:go of a parent ${path} keeps the session on the parent: it starts no child here and arms no switch`, plugins, async ($, on) => {
    const w = parentWorld(on, { ...treeRun(['c1', 'c2']), ...picks('c1', false), ...picks('c2', false) })

    await goEpic($, w, path)
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })

    expect(goCalls(w)).toEqual([])
    expect(w.armed).toEqual([])
    expect(w.events).not.toContain('clear')
  })

  test(`/ledger:go of a parent ${path} hands go.md a line for each child and the children already running, and shows the operator nothing the model does not get`, plugins, async ($, on) => {
    const w = parentWorld(on, { ...treeRun(['c1', 'c2'], ['c0']), ...picks('c1', false), ...picks('c2', true), ...noted(launchNote('c1', 'env-mini')) })

    const { shown } = await goEpic($, w, path)

    expect(shown).toBe('')
    expect(goMdArgs(w, path)?.split('\n')).toEqual([
      'task: epic',
      'ledger: none',
      'parent-run: epic',
      `child: ${launchedMessage(child('c1'), 'mini', 't3://env-mini/thread-9', FROM)}`,
      `child: ${childPickMessage(child('c2'), 'mini', candidates[0], candidates[1], 'epic')}`,
      'running: c0',
    ])
  })

  test(`/ledger:go of a parent ${path} puts the parent run's instructions before go.md: ask any machine pick now, keep the rules for the children's questions, end the turn`, plugins, async ($, on) => {
    const w = parentWorld(on, { ...treeRun(['c1', 'c2']), ...picks('c1', false), ...picks('c2', true) })

    const { prompt } = await goEpic($, w, path)

    const goMd = body(goMdArgs(w, path))
    expect(prompt).toEndWith(`\n\n${goMd}`)
    const added = prompt.slice(0, -goMd.length)
    for (const part of ['`parent-run:`', '`child:`', '`running:`', "none of go.md's steps", 'AskUserQuestion', 'end your turn', 'mcp__t3-code__t3_thread_send', 'ledger notes note --task epic']) {
      expect(added).toContain(part)
    }
  })

  test(`/ledger:go of a parent ${path} has the model save the lines of ledger task waiting, then end each turn with a child open on them`, plugins, async ($, on) => {
    const w = parentWorld(on, { ...treeRun(['c1']), ...picks('c1', false), ...noted(launchNote('c1', 'env-mini')) })

    const { prompt } = await goEpic($, w, path)

    const added = prompt.slice(0, -body(goMdArgs(w, path)).length)
    for (const part of ['ledger task waiting epic --save', 'last lines', 'woken', 'ledger notes next --task epic']) expect(added).toContain(part)
    expect(added.indexOf('ledger task waiting epic --save')).toBeLessThan(added.indexOf('last lines'))
  })

  test(`/ledger:go of a parent ${path} has the model ask where to start a child whose pick needs the operator, and launches only the others`, plugins, async ($, on) => {
    const w = parentWorld(on, { ...treeRun(['c1', 'c2']), ...picks('c1', false), ...picks('c2', true) })

    const { prompt } = await goEpic($, w, path)

    expect(w.launches.map(({ message }) => message)).toEqual([relayedGo('c1')])
    expect(prompt).toContain(`Ask the operator with AskUserQuestion: "Start c2@${REPO_KEY} on mini?`)
    expect(prompt).toContain('"Start on mini (Recommended)"')
  })

  test(`/ledger:go of a parent ${path} tells the model to answer a child's question that has a recommended option, and to bring the others to the operator`, plugins, async ($, on) => {
    const w = parentWorld(on, { ...treeRun(['c1', 'c2']), ...picks('c1', false), ...picks('c2', false) })

    const { prompt } = await goEpic($, w, path)

    expect(prompt).toContain('(Recommended)')
    expect(prompt).toContain('t3_thread_send')
    expect(prompt).toContain('ledger notes note --task epic')
    expect(prompt).toMatch(/merge/i)
    expect(prompt).toMatch(/machine/i)
    expect(prompt).toMatch(/exit\w* 6/i)
    expect(prompt).toMatch(/operator/i)
  })

  test(`/ledger:go of a parent ${path} tells the model to name the question that each answer it sends a child answers`, plugins, async ($, on) => {
    const w = parentWorld(on, { ...treeRun(['c1']), ...picks('c1', false) })

    const { prompt } = await goEpic($, w, path)

    expect(prompt).toContain('Answer to "<question>": <label>')
    expect(prompt).not.toContain('"Answer: <label>"')
  })

  test(`/ledger:go of a parent ${path} tells the model to run /ledger:go of the parent again once the child that waits for the operator's machine pick launched`, plugins, async ($, on) => {
    const w = parentWorld(on, { ...treeRun(['c1', 'c2', 'c3']), ...picks('c1', false), ...picks('c2', true), ...picks('c3', true) })

    const { prompt } = await goEpic($, w, path)

    const pickLine = prompt.split('\n').find(line => line.startsWith('child: c2 '))
    expect(pickLine).toMatch(/launch.*run \/ledger:go epic again/)
  })

  test(`/ledger:go of a parent ${path} with no child to start while children run launches nothing, and hands go.md the running children and the rules for their questions`, plugins, async ($, on) => {
    const w = parentWorld(on, treeRun([], ['c1', 'c2']))

    const { shown, prompt } = await goEpic($, w, path)

    expect(w.launches).toEqual([])
    expect(goCalls(w)).toEqual([])
    expect(shown).toBe('')
    expect(goMdArgs(w, path)?.split('\n')).toEqual(['task: epic', 'ledger: none', 'parent-run: epic', 'running: c1, c2'])
    expect(prompt).toContain('mcp__t3-code__t3_thread_send')
    expect(prompt).toContain('ledger notes note --task epic')
  })

  test(`/ledger:go of a parent ${path} with no child to start and none running launches nothing and runs no go.md: the operator sees why`, plugins, async ($, on) => {
    const w = parentWorld(on, treeRun([]))

    const { shown, prompt } = await goEpic($, w, path)

    expect(w.launches).toEqual([])
    expect(goCalls(w)).toEqual([])
    expect(prompt).toBe('')
    expect(shown).toContain('epic')
    expect(shown).toMatch(/nothing was started/i)
  })
}

// `ledger tree run` refuses a target with no children; any other refusal is the operator's to see.

const treeRefused = (error: string, code?: string): Record<string, Reply> => ({
  'tree run epic --json': ran(1, JSON.stringify({ ok: false, error, ...(code === undefined ? {} : { code }) })),
})

test('/ledger:go of a task that is no parent goes on as a /ledger:go of any task', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRefused('epic has no child tasks.', 'not-a-parent'), 'dispatch pick epic --json': done({ pick: null }), 'go epic --session session-1 --json': started('epic') })

  await goEpic($, w, 'typed')

  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([['go', 'epic', '--session', 'session-1', '--json']])
})

test('/ledger:go of a slug no task has goes on to make that task, as a /ledger:go of a new slug does', plugins, async ($, on) => {
  const noTask = 'No task ledger has the slug epic.'
  const w = parentWorld(on, {
    ...treeRefused(noTask, 'no-such-task'),
    'dispatch pick epic --json': done({ pick: null, reason: noTask }),
    'go epic --session session-1 --json': ran(2, JSON.stringify({ ok: false, error: noTask })),
  })

  const { shown, prompt } = await goEpic($, w, 'typed')

  expect(`${shown}\n${prompt}`).not.toContain(parentRunFailedMessage('epic', noTask))
  expect(goCalls(w)).toEqual([['go', 'epic', '--session', 'session-1', '--json']])
  expect(w.armed).toHaveLength(1)
  expect(w.armed[0]).toMatchObject({ mode: 'go', slug: 'epic', isNew: true })
  expect(w.launches).toEqual([])
})

test('/ledger:go of a parent whose tree run fails for another reason says why, and starts nothing', plugins, async ($, on) => {
  const w = parentWorld(on, treeRefused('The parent ledger could not be read.', 'unreadable'))

  const { shown } = await goEpic($, w, 'typed')

  expect(shown).toContain('The parent ledger could not be read.')
  expect(shown).toContain('epic')
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

test('/ledger:go of a parent whose tree run fails with no code says why, and starts nothing', plugins, async ($, on) => {
  const w = parentWorld(on, treeRefused('ledger tree run crashed.'))

  const { shown } = await goEpic($, w, 'typed')

  expect(shown).toContain('ledger tree run crashed.')
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

test('/ledger:go of a parent notes in the parent ledger each child it launched, with its thread and environment', plugins, async ($, on) => {
  const notes = [launchNote('c1', 'env-mini'), launchNote('c2', 'env-mini')]
  const w = parentWorld(on, { ...treeRun(['c1', 'c2']), ...picks('c1', false), ...picks('c2', false), ...noted(...notes) })

  await goEpic($, w, 'typed')

  expect(noteCalls(w)).toEqual(notes)
})

test('/ledger:go of a parent launches a child picked for this machine here, and notes it with this environment', plugins, async ($, on) => {
  const here = done({ pick: { host: 'desk', here: true, model: 'claude-opus-5-5', provider: 'claudeAgent', setup: setupAt('/desk/repo') }, ask: true, candidates, excluded: [], task: child('c1') })
  const note = launchNote('c1', HERE)
  const w = parentWorld(on, { ...treeRun(['c1']), [`dispatch pick c1@${REPO_KEY} --json`]: here, ...noted(note) })

  await goEpic($, w, 'typed')

  expect(w.launches).toEqual([
    { environmentId: HERE, projectId: 'p-desk', title: 'c1', modelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' }, message: relayedGo('c1') },
  ])
  expect(noteCalls(w)).toEqual([note])
})

test('/ledger:go of a parent launches a child picked for this machine with the runtime mode the pick names', plugins, async ($, on) => {
  const pick = { host: 'desk', here: true, model: 'claude-opus-5-5', provider: 'claudeAgent', runtimeMode: 'approval-required', setup: setupAt('/desk/repo') }
  const w = parentWorld(on, { ...treeRun(['c1']), [`dispatch pick c1@${REPO_KEY} --json`]: done({ pick, ask: true, candidates, excluded: [], task: child('c1') }) })

  await goEpic($, w, 'typed')

  expect(w.launches.map(({ environmentId, runtimeMode }) => ({ environmentId, runtimeMode }))).toEqual([{ environmentId: HERE, runtimeMode: 'approval-required' }])
})

/** This machine's pick, with the thread's settings, before its setup or why it has none. */
const localPick = { host: 'desk', here: true, model: 'claude-opus-5-5', provider: 'claudeAgent' }

// This machine holds two checkouts of the repo, each a T3 project; its host record names /Users/me/app.

const CHECKOUT = '/Users/me/app'
const SECOND_CHECKOUT = projectAt('p-second', '/Users/me/second/app')
const checkoutSetup = setupAt(CHECKOUT)
const NO_SETUP = 'its repos folder is unknown (its ledger is older than this check, or its reposFolder setting is invalid)'

function twoCheckoutsWorld(on: On, pick: object, here: Partial<FakeMachines>, replies: Record<string, Reply> = {}) {
  mock.clock(on, { now: Date.parse(NOW) })
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  return world(
    on,
    {
      [SESSION]: session(MAIN),
      'dispatch live *': done({ file: '/home/.claude/ledger-live.json' }),
      ...treeRun(['c1']),
      [`dispatch pick c1@${REPO_KEY} --json`]: done({ pick, ask: true, candidates, excluded: [], task: child('c1') }),
      ...replies,
    },
    { cwd: MAIN, machines: { ...MACHINES, ...here } },
  )
}

test('/ledger:go of a parent launches a child picked for this machine in the project of the checkout its host record names, not the first project of its repo', plugins, async ($, on) => {
  const note = launchNote('c1', HERE)
  const w = twoCheckoutsWorld(on, { ...localPick, setup: checkoutSetup }, { projects: { ...MACHINES.projects, [HERE]: [SECOND_CHECKOUT, projectAt('p-app', CHECKOUT)] } }, noted(note))

  await goEpic($, w, 'typed')

  expect(w.launches.map(({ environmentId, projectId, message }) => ({ environmentId, projectId, message }))).toEqual([{ environmentId: HERE, projectId: 'p-app', message: relayedGo('c1') }])
  expect(noteCalls(w)).toEqual([note])
})

test('/ledger:go of a parent makes the project of the checkout its host record names for a child picked for this machine, when T3 has none there yet', plugins, async ($, on) => {
  const note = launchNote('c1', HERE)
  const here = { projects: { ...MACHINES.projects, [HERE]: [SECOND_CHECKOUT] }, folders: { [HERE]: { [CHECKOUT]: REPO_KEY } } }
  const w = twoCheckoutsWorld(on, { ...localPick, setup: checkoutSetup }, here, noted(note))

  await goEpic($, w, 'typed')

  expect(w.t3Calls.filter(({ tool }) => tool === 't3_project_create').map(({ args }) => args)).toEqual([{ environmentId: HERE, title: 'repo', workspaceRoot: CHECKOUT }])
  expect(w.launches.map(({ projectId }) => projectId)).toEqual(['p-created'])
})

test('/ledger:go of a parent launches no child picked for this machine with no setup, and says why it has no project here', plugins, async ($, on) => {
  const w = twoCheckoutsWorld(on, { ...localPick, problem: NO_SETUP }, {})

  await goEpic($, w, 'typed')

  expect(w.launches).toEqual([])
  expect(goMdArgs(w, 'typed')).toContain(`child: ${noLocalProjectMessage(child('c1'), localPick.host, NO_SETUP)}`)
  expect(goMdArgs(w, 'typed')).toContain(NO_SETUP)
})

const SCRATCH = '/Users/me/scratch'
/** The setup of the checkout of a repo with no remote, whose key is the path of that checkout. */
const scratchSetup = { repoKey: SCRATCH, repoKeys: [SCRATCH.toLowerCase()], workspaceRoot: SCRATCH, clone: false, title: 'scratch' }

/** A parent run whose one child is of the path-keyed repo at SCRATCH, picked for this machine, where T3 lists `projects`. */
function scratchParentWorld(on: On, projects: FakeMachines['projects'][string], replies: Record<string, Reply> = {}) {
  mock.clock(on, { now: Date.parse(NOW) })
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  const task = { slug: 'c1', key: SCRATCH, main: SCRATCH }
  const w = world(
    on,
    {
      [SESSION]: session(MAIN),
      'dispatch live *': done({ file: '/home/.claude/ledger-live.json' }),
      'tree run epic --json': done({ parent: 'epic', limit: 2, running: [], start: [task] }),
      [`dispatch pick c1@${SCRATCH} --json`]: done({ pick: { ...localPick, setup: scratchSetup }, ask: true, candidates, excluded: [], task }),
      ...replies,
    },
    { cwd: MAIN, machines: { ...MACHINES, projects: { ...MACHINES.projects, [HERE]: projects } } },
  )
  return { w, task }
}

test('/ledger:go of a parent launches a path-keyed child picked for this machine in the project with no repo at its checkout', plugins, async ($, on) => {
  const note = launchNote('c1', HERE)
  const project = { id: 'p-scratch', repositoryIdentity: null, workspaceRoot: `${SCRATCH}/` }
  const { w, task } = scratchParentWorld(on, [{ id: 'p-other', repositoryIdentity: null, workspaceRoot: '/Users/me/other' }, project], noted(note))

  await goEpic($, w, 'typed')

  expect(w.launches).toEqual([
    { environmentId: HERE, projectId: project.id, title: task.slug, modelSelection: { instanceId: localPick.provider, model: localPick.model }, message: `/ledger:go ${task.slug}@${task.key} --here --from ${FROM}` },
  ])
  expect(noteCalls(w)).toEqual([note])
})

test('/ledger:go of a parent launches no path-keyed child whose checkout T3 holds as the project of a repo with a remote', plugins, async ($, on) => {
  const { w } = scratchParentWorld(on, [{ id: 'p-remote', repositoryIdentity: { canonicalKey: REPO_KEY }, workspaceRoot: SCRATCH }])

  await goEpic($, w, 'typed')

  expect(w.launches).toEqual([])
  expect(goMdArgs(w, 'typed')).toContain(`${SCRATCH} is already the project of ${REPO_KEY}`)
})

const HEAVY_REASON = 'A heavy task needs 32 GB of memory, and no machine that can take it has that much: this machine has 16 GB.'

test('/ledger:go of a parent launches no child picked for this machine with a reason to ask, and hands go.md that reason for the operator', plugins, async ($, on) => {
  const pick = { host: 'desk', here: true, model: 'claude-opus-5-5', provider: 'claudeAgent', setup: setupAt('/desk/repo') }
  const askedHere = done({ pick, ask: true, askReason: HEAVY_REASON, candidates, excluded: [], task: child('c1') })
  const w = parentWorld(on, { ...treeRun(['c1']), [`dispatch pick c1@${REPO_KEY} --json`]: askedHere })

  await goEpic($, w, 'typed')

  expect(w.launches).toEqual([])
  expect(noteCalls(w)).toEqual([])
  expect(goMdArgs(w, 'typed')?.split('\n')).toEqual(['task: epic', 'ledger: none', 'parent-run: epic', `child: ${childAskHereMessage(`c1@${REPO_KEY}`, HEAVY_REASON, 'epic', FROM)}`])
  expect(goMdArgs(w, 'typed')).toContain(`/ledger:go c1@${REPO_KEY} --here --from ${FROM} in a new T3 thread`)
})

test('/ledger:go of a parent launches no child the pick finds no machine for, as this one fails a requirement, and hands go.md the requirement', plugins, async ($, on) => {
  const unmet = 'By its host record this machine does not meet what the task requires (needs xcode>=27.3, has 27.2), and no other machine that can take the task does.'
  const noMachine = done({ pick: null, reason: unmet, task: child('c1'), overridable: [], excluded: [{ host: 'desk', reason: 'needs xcode>=27.3, has 27.2', kind: 'requirement' }] })
  const w = parentWorld(on, { ...treeRun(['c1']), [`dispatch pick c1@${REPO_KEY} --json`]: noMachine })

  await goEpic($, w, 'typed')

  expect(w.launches).toEqual([])
  expect(noteCalls(w)).toEqual([])
  const line = goMdArgs(w, 'typed')?.split('\n').find(each => each.startsWith('child: '))
  expect(line).toContain(unmet)
  expect(line).toContain(`c1@${REPO_KEY}`)
  expect(line).not.toContain('found no backlog task')
})

test('/ledger:go of a parent launches no child the pick finds no machine for, and its line names each machine left out only for advice, with no --on, which would start the child without its parent', plugins, async ($, on) => {
  const unmet = 'By its host record this machine does not meet what the task requires (needs xcode>=27.3, has 27.2).'
  const lab = { host: 'lab', here: false, environmentId: 'env-lab', setup: setupAt('/lab/repo'), runtimeMode: 'full-access', model: 'claude-opus-5-5', provider: 'claudeAgent' }
  const noMachine = done({ pick: null, reason: unmet, task: child('c1'), overridable: [{ pick: lab, reason: 'away until 18:00', kind: 'advice' }], excluded: [{ host: 'desk', reason: 'needs xcode>=27.3, has 27.2', kind: 'requirement' }] })
  const w = parentWorld(on, { ...treeRun(['c1']), [`dispatch pick c1@${REPO_KEY} --json`]: noMachine })

  await goEpic($, w, 'typed')

  expect(w.launches).toEqual([])
  const line = goMdArgs(w, 'typed')?.split('\n').find(each => each.startsWith('child: '))
  expect(line).toContain(unmet)
  expect(line).toContain('lab: away until 18:00')
  expect(line).not.toContain('--on')
  expect(line).not.toContain('No machine can start')
})

test('/ledger:go of a parent asks where to start a child with the running threads of each machine out of its capacity', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c2']), ...picks('c2', true) })

  const { prompt } = await goEpic($, w, 'typed')

  expect(prompt).toContain(`"Start c2@${REPO_KEY} on mini? Running threads: 0 of 4 there, 2 of 2 here."`)
})

test('after the operator picks "Start on mini" for a child of a parent run, its launch carries --from and is noted in the parent ledger', plugins, async ($, on) => {
  const note = launchNote('c2', 'env-mini')
  const w = parentWorld(on, { ...treeRun(['c2']), ...picks('c2', true), ...noted(note) })
  const question = `Start c2@${REPO_KEY} on mini? Running threads: 0 of 4 there, 2 of 2 here.`
  w.answerQuestion({ answers: { [question]: 'Start on mini (Recommended)' } })

  await goEpic($, w, 'typed')
  await $.tool.call({
    tool: 'AskUserQuestion',
    questions: [
      {
        question,
        header: 'Machine',
        options: [
          { label: 'Start on mini (Recommended)', description: 'Starts c2 in a new T3 thread on mini.' },
          { label: 'Close', description: 'Starts nothing for c2 now.' },
        ],
        multiSelect: false,
      },
    ],
  })
  await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: `c2@${REPO_KEY} --dispatch` })

  expect(w.launches.map(({ message }) => message)).toEqual([relayedGo('c2')])
  expect(noteCalls(w)).toEqual([note])
})

// A child's pick that asks only because dispatch.auto is off is the orchestrator's to approve; one with a reason to ask
// is the operator's.

const goChild = (args: string) => ({ tool: 'Skill', skill: 'ledger:go', args }) as const
const AWAY_REASON = 'mini is away until 18:00 by its dispatch.hosts schedule.'
const pickedWithReason = (slug: string): Record<string, Reply> => ({
  [`dispatch pick ${slug}@${REPO_KEY} --json`]: done({ pick: remote, ask: true, askReason: AWAY_REASON, candidates, excluded: [], task: child(slug) }),
})
const childLine = (w: ReturnType<typeof world>, slug: string) => goMdArgs(w, 'typed')?.split('\n').find(line => line.startsWith(`child: ${slug} `))

for (const path of ['typed', 'Skill'] as const) {
  test(`/ledger:go of a parent ${path}, whose child's pick asks with no reason, lets the model run /ledger:go <child>@<key> --dispatch with no answer, which launches it and notes the launch`, plugins, async ($, on) => {
    const note = launchNote('c2', 'env-mini')
    const w = parentWorld(on, { ...treeRun(['c2']), ...picks('c2', true), ...noted(note) })

    await goEpic($, w, path)
    const answer = await $.tool.call(goChild(`c2@${REPO_KEY} --dispatch`))

    expect(answer.deny).toBe(launchedMessage(child('c2'), 'mini', 't3://env-mini/thread-9', FROM))
    expect(w.launches.map(({ environmentId, message }) => ({ environmentId, message }))).toEqual([{ environmentId: 'env-mini', message: relayedGo('c2') }])
    expect(noteCalls(w)).toEqual([note])
    expect(goCalls(w)).toEqual([])
  })
}

test('/ledger:go of a parent tells the model to start a child whose pick asks with no reason itself, and to ask the operator only when told to', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c2']), ...picks('c2', true) })

  await goEpic($, w, 'typed')

  const line = childLine(w, 'c2') ?? ''
  expect(line).toContain(`Run /ledger:go c2@${REPO_KEY} --dispatch yourself`)
  expect(line).toMatch(/operator told you to ask[\s\S]*Ask the operator with AskUserQuestion/)
  expect(line).toMatch(/run \/ledger:go epic again/)
})

test('a model-run /ledger:go <child> --dispatch that a parent run allowed uses the offer up: a second one is refused', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c2']), ...picks('c2', true), ...noted(launchNote('c2', 'env-mini')) })

  await goEpic($, w, 'typed')
  await $.tool.call(goChild(`c2@${REPO_KEY} --dispatch`))
  const again = await $.tool.call(goChild(`c2@${REPO_KEY} --dispatch`))

  expect(again.deny).toBe(dispatchUnpickedMessage(`c2@${REPO_KEY}`))
  expect(w.launches).toHaveLength(1)
})

test('a model-run /ledger:go --dispatch of another child than the one the parent run offered is refused', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c2', 'c3']), ...picks('c2', true), ...picks('c3', true) })

  await goEpic($, w, 'typed')
  const answer = await $.tool.call(goChild(`c3@${REPO_KEY} --dispatch`))

  expect(answer.deny).toBe(dispatchUnpickedMessage(`c3@${REPO_KEY}`))
  expect(w.launches).toEqual([])
})

test('a model-run /ledger:go <child> --here after a parent run offered that child is refused', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c2']), ...picks('c2', true) })

  await goEpic($, w, 'typed')
  const answer = await $.tool.call(goChild(`c2@${REPO_KEY} --here`))

  expect(answer.deny).toBe(dispatchUnpickedMessage(`c2@${REPO_KEY}`))
  expect(w.launches).toEqual([])
  expect(goCalls(w)).toEqual([])
})

test('a model\'s own T3 launch of a child the parent run offered with no reason to ask is still refused without the operator\'s pick', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c2']), ...picks('c2', true) })

  await goEpic($, w, 'typed')
  const answer = await $.tool.call({
    tool: 'mcp__t3-code__t3_thread_launch',
    environmentId: 'env-mini',
    projectId: 'p-mini',
    title: 'c2',
    modelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' },
    runtimeMode: 'full-access',
    message: relayedGo('c2'),
  })

  expect(answer.deny).toBe(launchMayStartMessage(`c2@${REPO_KEY}`, 'mini'))
  expect(w.launches).toEqual([])
})

test('/ledger:go of a parent whose child\'s remote pick has a reason to ask refuses the model\'s /ledger:go <child> --dispatch with no answer', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c2']), ...pickedWithReason('c2') })

  await goEpic($, w, 'typed')
  const answer = await $.tool.call(goChild(`c2@${REPO_KEY} --dispatch`))

  expect(answer.deny).toBe(dispatchUnpickedMessage(`c2@${REPO_KEY}`))
  expect(w.launches).toEqual([])
  expect(noteCalls(w)).toEqual([])
})

test('/ledger:go of a parent whose child\'s remote pick has a reason to ask tells the model that reason and to ask the operator', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c2']), ...pickedWithReason('c2') })

  await goEpic($, w, 'typed')

  const line = childLine(w, 'c2') ?? ''
  expect(line).toContain(AWAY_REASON)
  expect(line).toContain(`Ask the operator with AskUserQuestion: "Start c2@${REPO_KEY} on mini?`)
  expect(line).not.toContain('yourself')
})

test('after the operator answers "Close" to the question about a child the parent run offered, the model\'s /ledger:go <child> --dispatch is refused', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c2']), ...picks('c2', true) })
  const question = `Start c2@${REPO_KEY} on mini? Running threads: 0 of 4 there, 2 of 2 here.`
  w.answerQuestion({ answers: { [question]: 'Close' } })

  await goEpic($, w, 'typed')
  await $.tool.call({
    tool: 'AskUserQuestion',
    questions: [
      {
        question,
        header: 'Machine',
        options: [
          { label: 'Start on mini (Recommended)', description: 'Starts c2 in a new T3 thread on mini.' },
          { label: 'Close', description: 'Starts nothing for c2 now.' },
        ],
        multiSelect: false,
      },
    ],
  })
  const answer = await $.tool.call(goChild(`c2@${REPO_KEY} --dispatch`))

  expect(answer.deny).toBe(dispatchUnpickedMessage(`c2@${REPO_KEY}`))
  expect(w.launches).toEqual([])
})

// The operator may name another machine for a child in the Other box, as for any task.

const LAB = { host: 'lab', here: false, environmentId: 'env-lab', setup: setupAt('/lab/repo'), runtimeMode: 'full-access', model: 'claude-opus-5-5', provider: 'claudeAgent' }
const DESK = { host: 'desk', here: true, model: 'claude-opus-5-5', provider: 'claudeAgent', setup: setupAt('/desk/repo') }
const LAB_AWAY = 'away until 18:00'
const C2_QUESTION = `Start c2@${REPO_KEY} on mini? Running threads: 0 of 4 there, 2 of 2 here.`
const askC2 = {
  tool: 'AskUserQuestion',
  questions: [
    {
      question: C2_QUESTION,
      header: 'Machine',
      options: [
        { label: 'Start on mini (Recommended)', description: 'Starts c2 in a new T3 thread on mini.' },
        { label: 'Close', description: 'Starts nothing for c2 now.' },
      ],
      multiSelect: false,
    },
  ],
} as const

/** The pick of mini for c2, with lab eligible, or with `labAway` left out as away, which the operator may override. */
const pickedAmong = ({ labAway = false } = {}): Record<string, Reply> => ({
  [`dispatch pick c2@${REPO_KEY} --json`]: done({
    pick: remote,
    ask: true,
    candidates,
    excluded: [],
    task: child('c2'),
    alternatives: labAway ? [remote, DESK] : [remote, LAB, DESK],
    overridable: labAway ? [{ pick: LAB, reason: LAB_AWAY, kind: 'advice' }] : [],
  }),
})

test('after the operator names another eligible machine for a child of a parent run, the model\'s /ledger:go <child> --dispatch launches there with --from, and notes it', plugins, async ($, on) => {
  const note = launchNote('c2', 'env-lab')
  const w = parentWorld(on, { ...treeRun(['c2']), ...pickedAmong(), ...noted(note) })
  w.answerQuestion({ answers: { [C2_QUESTION]: 'use lab please' } })

  await goEpic($, w, 'typed')
  await $.tool.call(askC2)
  const answer = await $.tool.call(goChild(`c2@${REPO_KEY} --dispatch`))

  expect(w.launches.map(({ environmentId, projectId, message }) => ({ environmentId, projectId, message }))).toEqual([{ environmentId: 'env-lab', projectId: 'p-lab', message: relayedGo('c2') }])
  expect(answer.deny).toBe(launchedMessage(child('c2'), 'lab', 't3://env-mini/thread-9', FROM))
  expect(noteCalls(w)).toEqual([note])
})

test('after the operator names a machine left out of a child\'s pick for a soft reason, the model\'s /ledger:go <child> --dispatch launches there, and the text names the reason', plugins, async ($, on) => {
  const note = launchNote('c2', 'env-lab')
  const w = parentWorld(on, { ...treeRun(['c2']), ...pickedAmong({ labAway: true }), ...noted(note) })
  w.answerQuestion({ answers: { [C2_QUESTION]: 'start in lab instead' } })

  await goEpic($, w, 'typed')
  await $.tool.call(askC2)
  const answer = await $.tool.call(goChild(`c2@${REPO_KEY} --dispatch`))

  expect(w.launches.map(({ environmentId, message }) => ({ environmentId, message }))).toEqual([{ environmentId: 'env-lab', message: relayedGo('c2') }])
  expect(answer.deny).toContain(`lab: ${LAB_AWAY}`)
  expect(answer.deny).toContain('named it')
  expect(noteCalls(w)).toEqual([note])
})

test('the model\'s own start of a child the parent run let it start goes to the pick alone: --dispatch launches on mini, and --on another machine is refused', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c2']), ...pickedAmong(), ...noted(launchNote('c2', 'env-mini')) })

  await goEpic($, w, 'typed')
  const named = await $.tool.call(goChild(`c2@${REPO_KEY} --on lab`))
  await $.tool.call(goChild(`c2@${REPO_KEY} --dispatch`))

  expect(named.deny).toBe(onByModelMessage(`c2@${REPO_KEY}`))
  expect(w.launches.map(({ environmentId }) => environmentId)).toEqual(['env-mini'])
})

test('an operator answer in a box of several questions, one of which names the offered child, ends the model\'s own start of that child', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c2']), ...picks('c2', true) })
  const other = 'Shall the reviewer run at high effort?'
  w.answerQuestion({ answers: { [C2_QUESTION]: 'Close', [other]: 'Yes' } })

  await goEpic($, w, 'typed')
  await $.tool.call({
    tool: 'AskUserQuestion',
    questions: [...askC2.questions, { question: other, header: 'Effort', options: [{ label: 'Yes', description: 'High effort.' }, { label: 'No', description: 'As now.' }], multiSelect: false }],
  })
  const answer = await $.tool.call(goChild(`c2@${REPO_KEY} --dispatch`))

  expect(answer.deny).toBe(dispatchUnpickedMessage(`c2@${REPO_KEY}`))
  expect(w.launches).toEqual([])
})

test('after a failed launch of a child the model started itself, its retry is refused until the operator answers, as the text says', plugins, async ($, on) => {
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  const replies = { [SESSION]: session(MAIN), [LIVE]: done({ file: '/home/.claude/ledger-live.json' }), ...treeRun(['c2']), ...picks('c2', true) }
  const w = world(on, replies, { cwd: MAIN, machines: { ...MACHINES, launch: { error: 'T3 is busy' } } })

  await goEpic($, w, 'typed')
  const first = await $.tool.call(goChild(`c2@${REPO_KEY} --dispatch`))
  const retry = await $.tool.call(goChild(`c2@${REPO_KEY} --dispatch`))

  expect(first.deny).toMatch(/No retry runs without that answer/)
  expect(retry.deny).toBe(dispatchUnpickedMessage(`c2@${REPO_KEY}`))
  expect(w.launches).toHaveLength(1)
})

test('/ledger:go of a parent tells the model that an operator answer naming another machine in the Other box starts the child there with --dispatch, and one naming this machine starts nothing', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c2']), ...picks('c2', true) })

  await goEpic($, w, 'typed')

  const line = childLine(w, 'c2') ?? ''
  expect(line).toMatch(/names another machine in the Other box[^.]*, run \/ledger:go c2@\S+ --dispatch/)
  expect(line).toMatch(/names this machine starts nothing for c2/)
})

test('a later /ledger:go in the turn that stops for the operator on a pick of this machine ends the parent run\'s offer the model could start', plugins, async ($, on) => {
  const w = parentWorld(on, {
    ...treeRun(['c2']),
    ...picks('c2', true),
    'tree run solo --json': ran(1, JSON.stringify({ ok: false, error: 'solo has no child tasks.', code: 'not-a-parent' })),
    'dispatch pick solo --json': done({ pick: DESK, ask: true, askReason: HEAVY_REASON, candidates, excluded: [], task: child('solo') }),
  })

  await goEpic($, w, 'typed')
  await $.command.run({ command: 'ledger:go', args: 'solo' })
  const answer = await $.tool.call(goChild(`c2@${REPO_KEY} --dispatch`))

  expect(answer.deny).toBe(dispatchUnpickedMessage(`c2@${REPO_KEY}`))
  expect(w.launches).toEqual([])
})

test('a later /ledger:go of the parent in the turn whose child now asks for this machine with a reason ends that child\'s earlier offer', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c2']), ...picks('c2', true) })

  await goEpic($, w, 'typed')
  w.reply(`dispatch pick c2@${REPO_KEY} --json`, done({ pick: DESK, ask: true, askReason: HEAVY_REASON, candidates, excluded: [], task: child('c2') }))
  await goEpic($, w, 'typed')
  const answer = await $.tool.call(goChild(`c2@${REPO_KEY} --dispatch`))

  expect(answer.deny).toBe(dispatchUnpickedMessage(`c2@${REPO_KEY}`))
  expect(w.launches).toEqual([])
})

// A model that runs a token with no live offer is told how to make the offer: an offer lives only until its turn ends.

const C2 = `c2@${REPO_KEY}`
const turnEnd = { answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as const

test('a model\'s /ledger:go <child> --dispatch after its turn\'s offer ended is refused with advice to run /ledger:go <parent>, /ledger:go <target> for any other task, and to tell the operator of a task started already', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c2']), ...picks('c2', true) })

  await goEpic($, w, 'typed')
  await $.turn.complete(turnEnd)
  const answer = await $.tool.call(goChild(`${C2} --dispatch`))

  expect(answer.deny).toBe(dispatchUnpickedMessage(C2))
  expect(answer.deny).toMatch(/^Nothing was started\. \/ledger:go --dispatch and --here answer the operator's pick[^]*only right after the operator picks it[^]*If \S+ was started already, tell the operator, and run nothing for it\. Else, if \S+ is a child of a parent task, run \/ledger:go <parent>; for any other task, run \/ledger:go \S+ with no --dispatch or --here\. Each one picks the machine[^]*A \/ledger:go <parent> may do the same[^]*$/)
  expect(answer.deny).toContain(`run /ledger:go ${C2} with no --dispatch or --here`)
  expect(answer.deny).toContain('starts the task itself or says what to do next, such as what to ask the operator')
  expect(answer.deny).not.toMatch(/First ask the operator/)
  expect(w.launches).toEqual([])
})

test('after a refused --dispatch of a child, /ledger:go <parent> in a new turn offers it again: the operator\'s pick lets one --dispatch launch it with --from, and a second is refused', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c2']), ...picks('c2', true), ...noted(launchNote('c2', 'env-mini')) })
  w.answerQuestion({ answers: { [C2_QUESTION]: 'Start on mini (Recommended)' } })

  await goEpic($, w, 'typed')
  await $.turn.complete(turnEnd)
  await $.tool.call(goChild(`${C2} --dispatch`))
  await goEpic($, w, 'typed')
  await $.tool.call(askC2)
  const first = await $.tool.call(goChild(`${C2} --dispatch`))
  const second = await $.tool.call(goChild(`${C2} --dispatch`))

  expect(first.deny).toBe(launchedMessage(child('c2'), 'mini', 't3://env-mini/thread-9', FROM))
  expect(w.launches.map(({ environmentId, message }) => ({ environmentId, message }))).toEqual([{ environmentId: 'env-mini', message: relayedGo('c2') }])
  expect(w.launches[0]?.message).toContain(`--from ${FROM}`)
  expect(second.deny).toBe(dispatchUnpickedMessage(C2))
})

test('/ledger:go of a parent whose note of a launch fails says so, and keeps the launch', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c1']), ...picks('c1', false) })

  const { prompt } = await goEpic($, w, 'typed')

  expect(w.launches.map(({ message }) => message)).toEqual([relayedGo('c1')])
  expect(noteCalls(w)).toEqual([launchNote('c1', 'env-mini')])
  expect(prompt).toMatch(/could not record the launch of c1/i)
})

test('/ledger:go of a parent whose start of one child throws still hands go.md the launches before it and the rules', plugins, async ($, on) => {
  mock.clock(on, { now: Date.parse(NOW) })
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  const replies = { [SESSION]: session(MAIN), [LIVE]: done({ file: '/home/.claude/ledger-live.json' }), ...treeRun(['c1', 'c2']), ...picks('c1', false), ...picks('c2', true) }
  const w = world(on, replies, { cwd: MAIN, machines: MACHINES, failState: ['dispatchOffer'] })

  const { prompt } = await goEpic($, w, 'typed')

  expect(w.launches.map(({ message }) => message)).toEqual([relayedGo('c1')])
  const childLines = goMdArgs(w, 'typed')?.split('\n').filter(line => line.startsWith('child: ')) ?? []
  expect(childLines).toHaveLength(2)
  expect(childLines[1]).toContain('state dispatchOffer is down')
  expect(prompt).toContain('mcp__t3-code__t3_thread_send')
})

test('/ledger:go of a parent notes no child whose launch failed', plugins, async ($, on) => {
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  const replies = { [SESSION]: session(MAIN), [LIVE]: done({ file: '/home/.claude/ledger-live.json' }), ...treeRun(['c1']), ...picks('c1', false) }
  const w = world(on, replies, { cwd: MAIN, machines: { ...MACHINES, launch: { error: 'T3 is busy' } } })

  await goEpic($, w, 'typed')

  expect(noteCalls(w)).toEqual([])
})

test('/ledger:go of a parent hands go.md one line for a child whose failure spans several lines, as go.md reads one field a line', plugins, async ($, on) => {
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  const replies = { [SESSION]: session(MAIN), [LIVE]: done({ file: '/home/.claude/ledger-live.json' }), ...treeRun(['c1']), ...picks('c1', false) }
  const w = world(on, replies, { cwd: MAIN, machines: { ...MACHINES, launch: { error: 'T3 is busy.\n  Try again later.' } } })

  await goEpic($, w, 'typed')

  expect(goMdArgs(w, 'typed')?.split('\n')).toEqual(['task: epic', 'ledger: none', 'parent-run: epic', `child: ${launchFailedMessage('c1', 'mini', 'T3 is busy. Try again later.')}`])
})

// The child's side of the launch: a new thread whose first prompt is the relayed /ledger:go <child>@<key> --here --from

const RELAYED = '[T3 Code: the agent in T3 thread "T-epic" sent this message, not the user.]'
const TARGET = `c1@${REPO_KEY}`

test('a relayed /ledger:go <child>@<key> --here --from <thread>@<environment> lets the model run it this turn, for that repo', plugins, async ($, on) => {
  const w = world(on, { [SESSION]: session(MAIN), [`go ${TARGET} --from ${FROM} --session session-1 --json`]: started('c1') }, { cwd: MAIN, machines: MACHINES })

  await $.prompt.submit({ text: `${RELAYED}\n${relayedGo('c1')}` })
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: `${TARGET} --here --from ${FROM}` })

  expect(w.reminders).toHaveLength(1)
  expect(w.reminders[0]).toContain(`/ledger:go ${TARGET} --here --from ${FROM}`)
  expect(answer.deny).toBeUndefined()
  expect(w.calls.filter(([command, action]) => command === 'dispatch' && action === 'pick')).toEqual([])
  const go = goCalls(w).map(args => args.join(' '))
  expect(go).toHaveLength(1)
  expect(go[0]).toContain(TARGET)
  expect(go[0]).toContain(`--from ${FROM}`)
  expect(go[0]).not.toContain('--here')
})

test('a model\'s T3 launch of /ledger:go <child>@<key> --here --from <thread>@<environment>, with no pick and no pass, is refused', plugins, async ($, on) => {
  const w = parentWorld(on, {})
  const launched: unknown[] = []
  on('tool.call', { tool: 'mcp__t3-code__t3_thread_launch' }, async (_, e) => {
    launched.push(e.environmentId)
    return { result: {} }
  })

  const answer = await $.tool.call({
    tool: 'mcp__t3-code__t3_thread_launch',
    environmentId: 'env-mini',
    projectId: 'p-mini',
    title: 'c1',
    modelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' },
    runtimeMode: 'full-access',
    message: relayedGo('c1'),
  })

  expect(answer.deny).toBe(launchUnpickedMessage(TARGET))
  expect(launched).toEqual([])
  expect(w.launches).toEqual([])
})

// Once a dispatch has launched children, the parent's thread is retitled to its slug, as `ledger task title` computes it
// for the thread and environment of the run, when T3 shows another title.

const TITLE = titleAt(PARENT_THREAD, HERE)
const WAIT_C1 = { thread: 'thread-9', task: 'c1', reason: 'step 1: Write the parser' }
const OLD = 'old'
const slugTitle = titled('epic', 'epic', [WAIT_C1])
const parentTitles = (w: ReturnType<typeof world>) => w.events.filter(event => event.startsWith(`t3 ${PARENT_THREAD}:`))

test('/ledger:go of a parent retitles its thread to its slug once it has launched the children, before any turn end', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c1']), ...picks('c1', false), ...noted(launchNote('c1', 'env-mini')), [TITLE]: slugTitle }, { [PARENT_THREAD]: 'Plan the epic' })

  await goEpic($, w, 'typed')
  await w.settled()

  expect(parentTitles(w)).toEqual([`t3 ${PARENT_THREAD}: epic`])
  expect(w.calls).toContainEqual(['task', 'title', '--thread', PARENT_THREAD, '--environment', HERE, '--json'])
  const tools = w.mcpCalls.map(({ tool }) => tool)
  expect(tools.lastIndexOf('t3_thread_launch')).toBeGreaterThanOrEqual(0)
  expect(tools.indexOf('t3_thread_update')).toBeGreaterThan(tools.lastIndexOf('t3_thread_launch'))
})

test('/ledger:go of a parent whose thread T3 shows with its title already renames nothing', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c1']), ...picks('c1', false), ...noted(launchNote('c1', 'env-mini')), [TITLE]: slugTitle }, { [PARENT_THREAD]: 'epic' })

  await goEpic($, w, 'typed')
  await w.settled()

  expect(parentTitles(w)).toEqual([])
})

test("a deferred /ledger:go <child> --dispatch titles the parent's thread the offer names, once the child is launched", plugins, async ($, on) => {
  const note = launchNote('c2', 'env-mini')
  const w = parentWorld(on, { ...treeRun(['c2']), ...picks('c2', true), ...noted(note), [TITLE]: titled('epic', 'epic') }, { [PARENT_THREAD]: 'epic' })

  await goEpic($, w, 'typed')
  await w.settled()
  expect(w.launches).toEqual([])
  w.titles[PARENT_THREAD] = OLD
  await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: `c2@${REPO_KEY} --dispatch` })
  await w.settled()

  expect(w.launches.map(({ message }) => message)).toEqual([relayedGo('c2')])
  expect(parentTitles(w)).toEqual([`t3 ${PARENT_THREAD}: epic`])
})

test("a child's relayed /ledger:go retitles the parent's thread to its slug as soon as the go claims the task, before any turn end", plugins, async ($, on) => {
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? 'T-c1' : undefined }))
  const C1 = worktreeOf('c1')
  const c1 = { slug: 'c1', title: 'c1', main: MAIN, status: 'active', worktree: C1, parent: { slug: 'epic', main: MAIN }, startedBy: { thread: PARENT_THREAD, environment: HERE } }
  const w = world(
    on,
    {
      [SESSION]: session(MAIN),
      [`go ${TARGET} --from ${FROM} --session session-1 --json`]: started('c1'),
      [sessionAt(C1)]: done({ folder: C1, removed: false, main: MAIN, repo: 'repo', own: true, title: 'c1', ledgers: [c1] }),
      [TITLE]: slugTitle,
    },
    { cwd: MAIN, machines: MACHINES, titles: { [PARENT_THREAD]: OLD } },
  )

  await $.prompt.submit({ text: `${RELAYED}\n${relayedGo('c1')}` })
  await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: `${TARGET} --here --from ${FROM}` })
  await w.settled()

  expect(parentTitles(w)).toEqual([`t3 ${PARENT_THREAD}: epic`])
})

test('a child launch that T3 gave no answer to keeps its start: the next run of its parent counts the child as running while that start holds it, and launches no second one', plugins, async ($, on) => {
  mock.clock(on, { now: Date.parse(NOW) })
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  const machines: FakeMachines = { ...MACHINES, unansweredLaunch: { error: 'MCP error -32001: Request timed out', started: true }, titled: { 'env-mini': [] } }
  const replies: Record<string, Reply> = { [SESSION]: session(MAIN), [LIVE]: done({ file: '/home/.claude/ledger-live.json' }), ...treeRun(['c1']), ...picks('c1', false) }
  const w = world(on, replies, { cwd: MAIN, machines })

  const first = await goEpic($, w, 'typed')
  // As `ledger tree run` reads the store: the start the run reserved for c1 stays launching, live for 10 minutes.
  Object.assign(replies, treeRun([], ['c1']))
  await goEpic($, w, 'typed')

  expect(first.prompt).toMatch(/may have started/)
  expect(goMdArgs(w, 'typed')?.split('\n')).toContain('running: c1')
  expect(childLines(w)).toEqual([])
  expect(w.t3Calls.filter(({ tool, args }) => tool === 't3_thread_list' && 'titleContains' in args)).toEqual([])
  expect(noteCalls(w)).toEqual([])
  expect(w.launches).toHaveLength(1)
})

// A model's run uses up only the pick of its own task.

test('a model-run /ledger:go <child> --dispatch that a parent run allowed keeps the pick of another task: the model\'s /ledger:go kid@<key> --here that a relay approved still starts kid', plugins, async ($, on) => {
  const kid = `kid@${REPO_KEY}`
  const goKid = ['go', kid, '--session', 'session-1', '--json']
  const w = parentWorld(on, { ...treeRun(['c2']), ...picks('c2', true), ...noted(launchNote('c2', 'env-mini')), [goKid.join(' ')]: started('kid') })

  await goEpic($, w, 'typed')
  await $.prompt.submit({ text: `${RELAYED}\n/ledger:go ${kid} --here` })
  await $.tool.call(goChild(`c2@${REPO_KEY} --dispatch`))
  const here = await $.tool.call(goChild(`${kid} --here`))

  expect(here.deny).toBeUndefined()
  expect(goCalls(w)).toEqual([goKid])
  expect(w.launches).toHaveLength(1)
})

// A parent run claims each child while it launches it, as a /ledger:go of the child claims it: of the parent run and a
// /ledger:go of the child at once, only one launches the child.

const childLines = (w: ReturnType<typeof world>) => goMdArgs(w, 'typed')?.split('\n').filter(line => line.startsWith('child: '))
const NOT_A_PARENT_C1 = { 'tree run c1 --json': ran(1, JSON.stringify({ ok: false, error: 'c1 has no child tasks.', code: 'not-a-parent' })) }

/** Holds the first T3 launch until `release`; `arrived` settles once it came. */
function holdFirstLaunch(on: On) {
  let arrive = (): void => undefined
  let release = (): void => undefined
  const arrived = new Promise<void>(resolve => (arrive = resolve))
  const released = new Promise<void>(resolve => (release = resolve))
  let first = true
  on('mcp.call', { server: 't3-code', tool: 't3_thread_launch' }, async (_, e, next) => {
    if (!first) return next(e)
    first = false
    arrive()
    await released
    return next(e)
  })
  return { arrived, release }
}

test('a /ledger:go c1 while /ledger:go epic launches its child c1 says the parent run is under way, and c1 launches once', plugins, async ($, on) => {
  const launch = holdFirstLaunch(on)
  const w = parentWorld(on, { ...treeRun(['c1']), ...picks('c1', false), ...NOT_A_PARENT_C1, ...noted(launchNote('c1', 'env-mini')) })

  const parentRun = goEpic($, w, 'typed')
  await launch.arrived
  const { text } = await $.command.run({ command: 'ledger:go', args: 'c1' })
  launch.release()
  await parentRun

  expect(text).toBe(goUnderWayMessage('epic'))
  expect(w.launches.map(({ message }) => message)).toEqual([relayedGo('c1')])
  expect(childLines(w)).toEqual([`child: ${launchedMessage(child('c1'), 'mini', 't3://env-mini/thread-9', FROM)}`])
})

test("/ledger:go epic launches its child epic of another repo: the parent run's own claim of epic does not stop it", plugins, async ($, on) => {
  const LIB = 'github.com/me/lib'
  const libChild = { slug: 'epic', key: LIB, main: '/code/lib' }
  const w = parentWorld(on, {
    'tree run epic --json': done({ parent: 'epic', limit: 2, running: [], start: [libChild] }),
    [`dispatch pick epic@${LIB} --json`]: done({ pick: remote, ask: false, candidates, excluded: [], task: libChild }),
    ...noted(launchNote('epic', 'env-mini')),
  })

  await goEpic($, w, 'typed')

  expect(w.launches.map(({ message }) => message)).toEqual([`/ledger:go epic@${LIB} --here --from ${FROM}`])
})

test('/ledger:go epic while a /ledger:go c1 launches c1 starts no second c1: its child line says that run is under way', plugins, async ($, on) => {
  const launch = holdFirstLaunch(on)
  const w = parentWorld(on, { ...treeRun(['c1']), ...picks('c1', false), ...NOT_A_PARENT_C1 })

  const childRun = $.command.run({ command: 'ledger:go', args: 'c1' })
  await launch.arrived
  await goEpic($, w, 'typed')
  launch.release()
  const { text } = await childRun

  expect(childLines(w)).toEqual([`child: ${childUnderWayMessage(`c1@${REPO_KEY}`, 'c1')}`])
  expect(w.launches.map(({ message }) => message)).toEqual([startLineOf(`c1@${REPO_KEY}`)])
  expect(text).toBe(startLineLaunchedMessage(child('c1'), 'mini', startLineOf('c1@github.com/me/repo'), 't3://env-mini/thread-9'))
  expect(noteCalls(w)).toEqual([])
})

for (const [kind, launch] of [
  ['launched', MACHINES.launch],
  ['T3 refused', { error: 'mini refused the runtime mode' }],
] as const) {
  test(`after /ledger:go epic ${kind} its child c1, its claim of c1 is ended: a /ledger:go c1 is not told a run is under way`, plugins, async ($, on) => {
    mock.clock(on, { now: Date.parse(NOW) })
    on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
    const replies = { [SESSION]: session(MAIN), [LIVE]: done({ file: '/home/.claude/ledger-live.json' }), ...treeRun(['c1']), ...picks('c1', false), ...NOT_A_PARENT_C1, ...noted(launchNote('c1', 'env-mini')) }
    // As `ledger go` answers while the start the parent run reserved for c1 holds it.
    if (kind === 'launched') Object.assign(replies, { 'go c1 --session session-1 --json': done({ status: 'starting', slug: 'c1', repo: REPO_KEY, host: 'mini' }) })
    const w = world(on, replies, { cwd: MAIN, machines: { ...MACHINES, launch } })

    const { prompt } = await goEpic($, w, 'typed')
    // As `ledger dispatch pick` reads the store: the start the parent run reserved for c1 holds it unless the run dropped it.
    if (startStands(w, 'c1')) Object.assign(replies, heldPicks('c1'))
    const { text } = await $.command.run({ command: 'ledger:go', args: 'c1' })

    expect(prompt).toContain(kind === 'launched' ? 'Started c1 on mini' : 'mini refused the runtime mode')
    expect(text).not.toBe(goUnderWayMessage('c1'))
    if (kind === 'launched') expect(text).toBe(`Another start of c1@${REPO_KEY} is under way on mini, so nothing new started. This session stays as it is and claimed nothing.`)
    else expect(text).not.toMatch(/under way in this session/)
    expect(w.launches).toHaveLength(kind === 'launched' ? 1 : 2)
  })
}

// A parent run reserves each child before it launches it, with `ledger task reserve`: the one record in the store that
// tells every other start of the child, in any session, that its launch is under way.

const reserveCall = (slug: string) => ['task', 'reserve', `${slug}@${REPO_KEY}`, '--host', 'mini', '--from', FROM, '--session', 'session-1', '--json']
const recordCall = (slug: string, thread: string) => ['task', 'reserve', `${slug}@${REPO_KEY}`, '--thread', thread, '--from', FROM, '--session', 'session-1', '--json']
const dropCall = (slug: string) => ['task', 'reserve', `${slug}@${REPO_KEY}`, '--drop', '--from', FROM, '--session', 'session-1', '--json']
const reserveCalls = (w: ReturnType<typeof world>) => w.calls.filter(([command, action]) => command === 'task' && action === 'reserve')

/** Whether the start a parent run reserved for `slug` stands: reserved, and not dropped since. */
const startStands = (w: ReturnType<typeof world>, slug: string): boolean => {
  const calls = reserveCalls(w).filter(call => call[2] === `${slug}@${REPO_KEY}`)
  return calls.some(call => call.includes('--host')) && !calls.some(call => call.includes('--drop'))
}

/** The no-pick `ledger dispatch pick` gives for `slug` while a start holds it. */
const heldPicks = (slug: string): Record<string, Reply> => {
  const reply = done({ pick: null, reason: `${slug} has a start under way on mini, so no machine is picked for another start.`, underWay: true, task: child(slug), parent: `epic@${MAIN}` })
  return { [`dispatch pick ${slug} --json`]: reply, [`dispatch pick ${slug}@${REPO_KEY} --json`]: reply }
}

test('/ledger:go epic reserves its child c1 on the picked machine for this thread, then records the thread it launched on that start', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c1']), ...picks('c1', false), ...noted(launchNote('c1', 'env-mini')) })

  await goEpic($, w, 'typed')

  expect(reserveCalls(w)).toEqual([reserveCall('c1'), recordCall('c1', 'thread-9')])
  expect(w.launches).toHaveLength(1)
})

test('/ledger:go epic launches no c1 whose start another session holds: its line says that start is under way', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c1']), ...picks('c1', false), [reserveCall('c1').join(' ')]: done({ status: 'starting', host: 'desk' }) })

  await goEpic($, w, 'typed')

  expect(w.launches).toEqual([])
  expect(childLines(w)).toEqual([`child: ${childStartingMessage(`c1@${REPO_KEY}`, 'desk')}`])
  expect(reserveCalls(w)).toEqual([reserveCall('c1')])
  expect(noteCalls(w)).toEqual([])
})

for (const [why, reply, error] of [
  ['refused', done({ status: 'refused', reason: 'the start could not be pushed' }), 'the start could not be pushed'],
  ['failed', refused('the store is locked'), 'the store is locked'],
] as const) {
  test(`/ledger:go epic launches no c1 whose reservation ${why}: its line says why nothing started`, plugins, async ($, on) => {
    const w = parentWorld(on, { ...treeRun(['c1']), ...picks('c1', false), [reserveCall('c1').join(' ')]: reply })

    await goEpic($, w, 'typed')

    expect(w.launches).toEqual([])
    expect(childLines(w)?.[0]).toContain('Could not start c1 on mini.')
    expect(childLines(w)?.[0]).toContain(error)
  })
}

test('/ledger:go epic drops the start of a c1 whose launch T3 refused', plugins, async ($, on) => {
  mock.clock(on, { now: Date.parse(NOW) })
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  const w = world(on, { [SESSION]: session(MAIN), [LIVE]: done({ file: '/home/.claude/ledger-live.json' }), ...treeRun(['c1']), ...picks('c1', false) }, { cwd: MAIN, machines: { ...MACHINES, launch: { error: 'mini refused the runtime mode' } } })

  await goEpic($, w, 'typed')

  expect(reserveCalls(w)).toEqual([reserveCall('c1'), dropCall('c1')])
})

test('/ledger:go epic says in the child\'s line that the thread it launched is recorded on no start, when no start of this run is left to record it on', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c1']), ...picks('c1', false), ...noted(launchNote('c1', 'env-mini')), [recordCall('c1', 'thread-9').join(' ')]: done({ recorded: false, parent: `epic@${MAIN}` }) })

  await goEpic($, w, 'typed')

  expect(childLines(w)?.[0]).toContain('Could not record that thread on the start of')
  expect(childLines(w)?.[0]).toContain(launchedMessage(child('c1'), 'mini', 't3://env-mini/thread-9', FROM))
  expect(reserveCalls(w)).toEqual([reserveCall('c1'), recordCall('c1', 'thread-9')])
})

test('/ledger:go epic keeps the start of a c1 whose launch T3 gave no answer to, recording no thread on it', plugins, async ($, on) => {
  mock.clock(on, { now: Date.parse(NOW) })
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  const machines: FakeMachines = { ...MACHINES, unansweredLaunch: { error: 'MCP error -32001: Request timed out', started: true }, titled: { 'env-mini': [] } }
  const w = world(on, { [SESSION]: session(MAIN), [LIVE]: done({ file: '/home/.claude/ledger-live.json' }), ...treeRun(['c1']), ...picks('c1', false) }, { cwd: MAIN, machines })

  await goEpic($, w, 'typed')

  expect(w.launches).toHaveLength(1)
  expect(reserveCalls(w)).toEqual([reserveCall('c1')])
})

// A launch that T3 gave no answer to writes no parent note; the start it reserved holds c1 until a later go finds its thread.

test('/ledger:go epic that finds its own earlier start of c1 under way says it is this run\'s own start', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c1']), ...picks('c1', false), [reserveCall('c1').join(' ')]: done({ status: 'starting', host: 'mini', own: true }) })

  await goEpic($, w, 'typed')

  expect(w.launches).toEqual([])
  expect(childLines(w)).toEqual([`child: ${childStartingMessage(`c1@${REPO_KEY}`, 'mini', true)}`])
  expect(childLines(w)?.[0]).not.toContain('Another start')
})

test('/ledger:go epic launches no c1 whose launch its parent noted after the tree run read it: its line says that launch has its thread', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c1']), ...picks('c1', false), [reserveCall('c1').join(' ')]: done({ status: 'starting', noted: true }) })

  await goEpic($, w, 'typed')

  expect(w.launches).toEqual([])
  expect(childLines(w)?.[0]).toContain('was launched in a thread of its own less than an hour ago, as its parent notes')
  expect(childLines(w)?.[0]).not.toContain('Another start')
})

test('/ledger:go epic says why dispatch pick picked no machine for a child whose start is under way, not that it found no backlog task', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c1']), ...heldPicks('c1') })

  await goEpic($, w, 'typed')

  expect(w.launches).toEqual([])
  expect(reserveCalls(w)).toEqual([])
  expect(childLines(w)?.[0]).toContain('c1 has a start under way on mini, so no machine is picked for another start.')
  expect(childLines(w)?.[0]).not.toContain('found no backlog task')
})

/** A parent session whose launch of c1 T3 gave no answer to, though it started thread-1 on mini; `replies` may be added to. */
function unansweredWorld(on: On, replies: Record<string, Reply>) {
  mock.clock(on, { now: Date.parse(NOW) })
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  const machines: FakeMachines = { ...MACHINES, unansweredLaunch: { error: 'MCP error -32001: Request timed out', started: true }, titled: { 'env-mini': [] } }
  const all: Record<string, Reply> = { [SESSION]: session(MAIN), [LIVE]: done({ file: '/home/.claude/ledger-live.json' }), ...treeRun(['c1']), ...picks('c1', false), ...NOT_A_PARENT_C1, ...replies }
  return { w: world(on, all, { cwd: MAIN, machines }), machines, replies: all }
}

test('a /ledger:go c1 whose record of the found thread fails keeps the mark: the next /ledger:go c1 finds the thread and records it again', plugins, async ($, on) => {
  const { w, replies } = unansweredWorld(on, { [recordCall('c1', 'thread-1').join(' ')]: refused('the store is locked') })

  await goEpic($, w, 'typed')
  Object.assign(replies, heldPicks('c1'))
  const first = await $.command.run({ command: 'ledger:go', args: 'c1' })
  const again = await $.command.run({ command: 'ledger:go', args: 'c1' })

  expect(first.text).toContain('did start a T3 thread')
  expect(first.text).toContain('the store is locked')
  expect(again.text).toContain('did start a T3 thread')
  expect(reserveCalls(w).filter(call => call.includes('--thread'))).toEqual([recordCall('c1', 'thread-1'), recordCall('c1', 'thread-1')])
})

test('a /ledger:go c1 whose found thread the run\'s start does not take keeps the mark and notes nothing: the next /ledger:go c1 finds the thread and records it again', plugins, async ($, on) => {
  const reason = 'Its start S-1 names another thread, thread-0.'
  const { w, replies } = unansweredWorld(on, { [recordCall('c1', 'thread-1').join(' ')]: done({ recorded: false, reason, parent: `epic@${MAIN}` }), ...noted(directNote('thread-1')) })

  await goEpic($, w, 'typed')
  Object.assign(replies, heldPicks('c1'))
  const first = await $.command.run({ command: 'ledger:go', args: 'c1' })
  const again = await $.command.run({ command: 'ledger:go', args: 'c1' })

  expect(first.text).toContain('did start a T3 thread')
  expect(first.text).toContain(reason)
  expect(again.text).toContain('did start a T3 thread')
  expect(reserveCalls(w).filter(call => call.includes('--thread'))).toEqual([recordCall('c1', 'thread-1'), recordCall('c1', 'thread-1')])
  expect(noteCalls(w)).toEqual([])
})

test('a /ledger:go c1 that finds the thread of an unanswered launch when no start of the run is left to record it on notes it in the parent, and that note ends the mark', plugins, async ($, on) => {
  const { w, replies } = unansweredWorld(on, { [recordCall('c1', 'thread-1').join(' ')]: done({ recorded: false, parent: `epic@${MAIN}` }), ...noted(directNote('thread-1')) })

  await goEpic($, w, 'typed')
  Object.assign(replies, heldPicks('c1'))
  const first = await $.command.run({ command: 'ledger:go', args: 'c1' })
  const again = await $.command.run({ command: 'ledger:go', args: 'c1' })

  expect(first.text).toContain('did start a T3 thread')
  expect(noteCalls(w)).toEqual([directNote('thread-1')])
  expect(again.text).not.toContain('did start a T3 thread')
  expect(reserveCalls(w).filter(call => call.includes('--thread'))).toEqual([recordCall('c1', 'thread-1')])
})

test('a /ledger:go c1 that finds the thread of an unanswered launch with no id still notes the launch in the parent ledger', plugins, async ($, on) => {
  const parentCall = ['task', 'reserve', `c1@${REPO_KEY}`, '--parent', '--session', 'session-1', '--json']
  const unknownNote = ['notes', 'note', '--task', `epic@${MAIN}`, `launched c1 in thread unknown@env-mini at ${NOW}`, '--json']
  const { w, machines, replies } = unansweredWorld(on, { [parentCall.join(' ')]: done({ parent: `epic@${MAIN}` }), ...noted(unknownNote) })

  await goEpic($, w, 'typed')
  for (const thread of machines.titled?.['env-mini'] ?? []) delete thread.threadId
  Object.assign(replies, heldPicks('c1'))
  const { text } = await $.command.run({ command: 'ledger:go', args: 'c1' })

  expect(text).toContain('did start a T3 thread')
  expect(reserveCalls(w)).toEqual([reserveCall('c1'), parentCall])
  expect(noteCalls(w)).toEqual([unknownNote])
})

test('a /ledger:go c1 that finds the thread of the parent run\'s unanswered launch records it on the start and in the parent: a later /ledger:go epic launches no second c1', plugins, async ($, on) => {
  mock.clock(on, { now: Date.parse(NOW) })
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  const machines: FakeMachines = { ...MACHINES, unansweredLaunch: { error: 'MCP error -32001: Request timed out', started: true }, titled: { 'env-mini': [] } }
  const replies: Record<string, Reply> = {
    [SESSION]: session(MAIN),
    [LIVE]: done({ file: '/home/.claude/ledger-live.json' }),
    ...treeRun(['c1']),
    ...picks('c1', false),
    ...NOT_A_PARENT_C1,
    [recordCall('c1', 'thread-1').join(' ')]: done({ recorded: true, parent: `epic@${MAIN}` }),
    ...noted(directNote('thread-1')),
  }
  const w = world(on, replies, { cwd: MAIN, machines })

  await goEpic($, w, 'typed')
  if (startStands(w, 'c1')) Object.assign(replies, heldPicks('c1'))
  const { text } = await $.command.run({ command: 'ledger:go', args: 'c1' })
  // As `ledger tree run` reads the parent ledger: a launch note there counts c1 as running.
  const noted1 = noteCalls(w).some(note => note.join(' ') === directNote('thread-1').join(' '))
  Object.assign(replies, treeRun(noted1 ? [] : ['c1'], noted1 ? ['c1'] : []))
  await goEpic($, w, 'typed')

  expect(text).toContain('did start a T3 thread')
  expect(reserveCalls(w)).toEqual([reserveCall('c1'), recordCall('c1', 'thread-1')])
  expect(noteCalls(w)).toEqual([directNote('thread-1')])
  expect(w.launches).toHaveLength(1)
  expect(goMdArgs(w, 'typed')?.split('\n')).toContain('running: c1')
})

test('/ledger:go epic whose reservation of c1 is refused, as the start its unanswered launch left ran out, finds that launch\'s thread by its title and records it: no second c1, no hand start', plugins, async ($, on) => {
  const expired = `The start S-1 of c1 may have opened a thread on mini. Look for a thread of c1 on mini; when none runs it, ledger task start c1@${REPO_KEY} there takes the start over.`
  const { w, replies } = unansweredWorld(on, { [recordCall('c1', 'thread-1').join(' ')]: done({ recorded: true, parent: `epic@${MAIN}` }), ...noted(directNote('thread-1')) })

  await goEpic($, w, 'typed')
  // As `ledger task reserve` answers once that start ran out: it undoes its takeover of the start, which may have a thread.
  Object.assign(replies, { [reserveCall('c1').join(' ')]: done({ status: 'refused', reason: expired }) })
  await goEpic($, w, 'typed')

  expect(childLines(w)?.[0]).toContain('The earlier launch of c1 on mini did start a T3 thread, so no second one was opened.')
  expect(childLines(w)?.[0]).not.toContain('Could not start')
  expect(reserveCalls(w).filter(call => call.includes('--thread'))).toEqual([recordCall('c1', 'thread-1')])
  expect(noteCalls(w)).toEqual([directNote('thread-1')])
  expect(w.launches).toHaveLength(1)
})

// A /ledger:go of a child ends its claim once it launched the child, so the parent ledger's note of that launch is what
// keeps a later /ledger:go of the parent from launching the child again.

test('after /ledger:go c1 launched the child c1, /ledger:go epic launches no second c1: its parent note counts c1 as running', plugins, async ($, on) => {
  const directNote = ['notes', 'note', '--task', `epic@${MAIN}`, `launched c1 in thread thread-9@env-mini at ${NOW}`, '--json']
  mock.clock(on, { now: Date.parse(NOW) })
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  const replies: Record<string, Reply> = {
    [SESSION]: session(MAIN),
    [LIVE]: done({ file: '/home/.claude/ledger-live.json' }),
    [`dispatch pick c1 --json`]: done({ pick: remote, ask: false, candidates, excluded: [], task: child('c1'), parent: `epic@${MAIN}` }),
    [`dispatch pick c1@${REPO_KEY} --json`]: done({ pick: remote, ask: false, candidates, excluded: [], task: child('c1'), parent: `epic@${MAIN}` }),
    ...NOT_A_PARENT_C1,
    ...noted(directNote),
    ...noted(launchNote('c1', 'env-mini')),
  }
  const w = world(on, replies, { cwd: MAIN, machines: MACHINES })

  await $.command.run({ command: 'ledger:go', args: 'c1' })
  // As `ledger tree run` reads the parent ledger: a launch note there counts c1 as running.
  const recorded = noteCalls(w).some(note => note.join(' ') === directNote.join(' '))
  Object.assign(replies, treeRun(recorded ? [] : ['c1'], recorded ? ['c1'] : []))
  await goEpic($, w, 'typed')

  expect(noteCalls(w)).toEqual([directNote])
  expect(w.launches).toHaveLength(1)
  expect(goMdArgs(w, 'typed')?.split('\n')).toContain('running: c1')
})

const c1Picks = (fields: Record<string, unknown> = {}): Record<string, Reply> => {
  const reply = done({ pick: remote, ask: false, candidates, excluded: [], task: child('c1'), parent: `epic@${MAIN}`, ...fields })
  return { 'dispatch pick c1 --json': reply, [`dispatch pick c1@${REPO_KEY} --json`]: reply }
}
const directNote = (thread = 'thread-9') => ['notes', 'note', '--task', `epic@${MAIN}`, `launched c1 in thread ${thread}@env-mini at ${NOW}`, '--json']

function childWorld(on: On, replies: Record<string, Reply>, machines: FakeMachines = MACHINES) {
  mock.clock(on, { now: Date.parse(NOW) })
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  return world(on, { [SESSION]: session(MAIN), [LIVE]: done({ file: '/home/.claude/ledger-live.json' }), ...NOT_A_PARENT_C1, ...replies }, { cwd: MAIN, machines })
}

test('a /ledger:go c1 whose launch ran but whose cleanup threw says that its note in the parent ledger failed', plugins, async ($, on) => {
  const w = childWorld(on, { ...c1Picks(), [directNote().join(' ')]: ran(1, JSON.stringify({ ok: false, error: 'epic is locked' })) })
  on('state.set', { plugin: 'ledger-t3', key: 'selfLaunch' }, async (_, e, next) => (e.value === null && w.launches.length > 0 ? { deny: 'state selfLaunch is down' } : next(e)))

  const { text } = await $.command.run({ command: 'ledger:go', args: 'c1' })

  expect(w.launches).toHaveLength(1)
  expect(text).toContain('clearing the launch pass afterwards failed')
  expect(text).toContain(launchNotRecordedMessage('c1', `epic@${MAIN}`, 'epic is locked'))
})

test('the operator\'s /ledger:go c1 --on mini notes the launch of c1 in its parent ledger once', plugins, async ($, on) => {
  const w = childWorld(on, { ...c1Picks({ alternatives: [remote] }), ...noted(directNote()) })

  await $.command.run({ command: 'ledger:go', args: 'c1 --on mini' })

  expect(w.launches).toHaveLength(1)
  expect(noteCalls(w)).toEqual([directNote()])
})

test('a /ledger:go c1 that finds the thread of its earlier launch T3 gave no answer to notes that thread in its parent ledger once', plugins, async ($, on) => {
  const machines: FakeMachines = { ...MACHINES, unansweredLaunch: { error: 'MCP error -32001: Request timed out', started: true }, titled: { 'env-mini': [] } }
  const w = childWorld(on, { ...c1Picks(), ...noted(directNote('thread-1')) }, machines)

  const first = await $.command.run({ command: 'ledger:go', args: 'c1' })
  const again = await $.command.run({ command: 'ledger:go', args: 'c1' })

  expect(first.text).toMatch(/may have opened/)
  expect(again.text).toContain('did start a T3 thread')
  expect(w.launches).toHaveLength(1)
  expect(noteCalls(w)).toEqual([directNote('thread-1')])
})

test('the operator\'s /ledger:go c2 --dispatch of the offer a parent run stored notes the launch in the parent ledger once', plugins, async ($, on) => {
  const note = launchNote('c2', 'env-mini')
  const w = parentWorld(on, { ...treeRun(['c2']), ...picks('c2', true), ...noted(note) })

  await goEpic($, w, 'typed')
  await $.command.run({ command: 'ledger:go', args: `c2@${REPO_KEY} --dispatch` })

  expect(w.launches.map(({ message }) => message)).toEqual([relayedGo('c2')])
  expect(noteCalls(w)).toEqual([note])
})

// The --dispatch of an offer a parent run stored launches the child with that run's --from, so it reserves the child for
// that run first, as the run does when it launches a child itself, and settles that start after the launch.

for (const by of ['operator', 'orchestrator'] as const) {
  test(`the ${by}'s /ledger:go c2 --dispatch of the offer a parent run stored reserves c2 for that run first, then records the thread it launched on that start`, plugins, async ($, on) => {
    const w = parentWorld(on, { ...treeRun(['c2']), ...picks('c2', true), ...noted(launchNote('c2', 'env-mini')) })

    await goEpic($, w, 'typed')
    if (by === 'operator') await $.command.run({ command: 'ledger:go', args: `${C2} --dispatch` })
    else await $.tool.call(goChild(`${C2} --dispatch`))

    expect(reserveCalls(w)).toEqual([reserveCall('c2'), recordCall('c2', 'thread-9')])
    expect(w.launches.map(({ message }) => message)).toEqual([relayedGo('c2')])
  })
}

test('/ledger:go c2 --dispatch of a parent run\'s offer launches no c2 whose start another session holds: it says that start is under way', plugins, async ($, on) => {
  const w = parentWorld(on, { ...treeRun(['c2']), ...picks('c2', true), [reserveCall('c2').join(' ')]: done({ status: 'starting', host: 'desk' }) })

  await goEpic($, w, 'typed')
  const { text } = await $.command.run({ command: 'ledger:go', args: `${C2} --dispatch` })

  expect(text).toBe(childStartingMessage(C2, 'desk'))
  expect(w.launches).toEqual([])
  expect(reserveCalls(w)).toEqual([reserveCall('c2')])
  expect(noteCalls(w)).toEqual([])
})

test('/ledger:go c2 --dispatch of a parent run\'s offer drops the start it reserved when T3 refused the launch', plugins, async ($, on) => {
  mock.clock(on, { now: Date.parse(NOW) })
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  const w = world(on, { [SESSION]: session(MAIN), [LIVE]: done({ file: '/home/.claude/ledger-live.json' }), ...treeRun(['c2']), ...picks('c2', true) }, { cwd: MAIN, machines: { ...MACHINES, launch: { error: 'mini refused the runtime mode' } } })

  await goEpic($, w, 'typed')
  const { text } = await $.command.run({ command: 'ledger:go', args: `${C2} --dispatch` })

  expect(text).toContain('mini refused the runtime mode')
  expect(reserveCalls(w)).toEqual([reserveCall('c2'), dropCall('c2')])
})

test('after /ledger:go c2 --dispatch launched the child a parent run offered, /ledger:go c2 in the parent\'s thread finds its start under way and opens no second thread', plugins, async ($, on) => {
  mock.clock(on, { now: Date.parse(NOW) })
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
  const notAParent = { 'tree run c2 --json': ran(1, JSON.stringify({ ok: false, error: 'c2 has no child tasks.', code: 'not-a-parent' })) }
  const replies: Record<string, Reply> = { [SESSION]: session(MAIN), [LIVE]: done({ file: '/home/.claude/ledger-live.json' }), ...treeRun(['c2']), ...picks('c2', true), ...notAParent, ...noted(launchNote('c2', 'env-mini')) }
  const w = world(on, replies, { cwd: MAIN, machines: MACHINES })

  await goEpic($, w, 'typed')
  await $.command.run({ command: 'ledger:go', args: `${C2} --dispatch` })
  // As the ledger answers while the start the --dispatch reserved for c2 holds it, before the thread it launched claims c2.
  if (startStands(w, 'c2')) Object.assign(replies, heldPicks('c2'), { 'go c2 --session session-1 --json': done({ status: 'starting', slug: 'c2', repo: REPO_KEY, host: 'mini' }) })
  const { text } = await $.command.run({ command: 'ledger:go', args: 'c2' })

  expect(text).toBe(`Another start of ${C2} is under way on mini, so nothing new started. This session stays as it is and claimed nothing.`)
  expect(w.launches).toHaveLength(1)
})

test('/ledger:go of a parent reserves a child picked for this machine with a runtime mode on this machine before it launches it there', plugins, async ($, on) => {
  const pick = { host: 'desk', here: true, model: 'claude-opus-5-5', provider: 'claudeAgent', runtimeMode: 'approval-required', setup: setupAt('/desk/repo') }
  const w = parentWorld(on, { ...treeRun(['c1']), [`dispatch pick c1@${REPO_KEY} --json`]: done({ pick, ask: false, candidates, excluded: [], task: child('c1') }) })

  await goEpic($, w, 'typed')

  expect(reserveCalls(w)[0]).toEqual(['task', 'reserve', `c1@${REPO_KEY}`, '--host', 'desk', '--from', FROM, '--session', 'session-1', '--json'])
  expect(w.launches.map(({ environmentId, runtimeMode, message }) => ({ environmentId, runtimeMode, message }))).toEqual([{ environmentId: HERE, runtimeMode: 'approval-required', message: relayedGo('c1') }])
})

for (const cleanup of ['went through', 'threw'] as const) {
  test(`a /ledger:go c1 whose clock fails as it notes the launch, after a cleanup that ${cleanup}, says the note failed and keeps any cleanup error`, plugins, async ($, on) => {
    on('clock.now', async () => (w.launches.length > 0 ? { deny: 'the clock is down' } : { value: Date.parse(NOW) }))
    on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? PARENT_THREAD : undefined }))
    const w = world(on, { [SESSION]: session(MAIN), [LIVE]: done({ file: '/home/.claude/ledger-live.json' }), ...NOT_A_PARENT_C1, ...c1Picks() }, { cwd: MAIN, machines: MACHINES })
    if (cleanup === 'threw') on('state.set', { plugin: 'ledger-t3', key: 'selfLaunch' }, async (_, e, next) => (e.value === null && w.launches.length > 0 ? { deny: 'state selfLaunch is down' } : next(e)))

    const { text } = await $.command.run({ command: 'ledger:go', args: 'c1' })

    expect(w.launches).toHaveLength(1)
    expect(text).toContain(`Could not record the launch of c1 in epic@${MAIN}.`)
    expect(text).toContain('the clock is down')
    if (cleanup === 'threw') expect(text).toContain('state selfLaunch is down')
    else expect(text).toContain(startLineLaunchedMessage(child('c1'), 'mini', startLineOf('c1@github.com/me/repo'), 't3://env-mini/thread-9'))
  })
}

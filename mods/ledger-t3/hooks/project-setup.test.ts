import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { done, LEDGER, MAIN, MCP_TOOL_HOOKS, projectAt, session, started, startLineOf, task, world, worktreeOf, type FakeMachines, type FakeProject, type Reply } from './fake-ledger.test-helper'
import { STALE_PICK } from './instructions'

// A machine whose T3 has no project for the task's repo is picked with the setup of one: before the launch there, the mod
// clones the repo when asked, registers the project, and gives it the icon of the repo's project elsewhere.

const plugins = { plugins: [LEDGER, MCP_TOOL_HOOKS] }
const CWD = worktreeOf('epic')
const SESSION = `session ${CWD} --json`
const REPO_KEY = 'github.com/me/repo'
const LIVE = 'dispatch live *'
const wroteLive = done({ file: '/home/.claude/ledger-live.json' })
const PICK = 'dispatch pick kid --json'
const QUICK_PICK = `dispatch pick --quick --repo ${CWD} --json`
const KID = { slug: 'kid', main: MAIN, key: REPO_KEY }
const MODEL = { instanceId: 'claudeAgent', model: 'claude-opus-5-5' }
const launched = { threadId: 'thread-9', link: 't3://env-mini/thread-9' }

const ICON = { kind: 'lucide', name: 'apple', color: 'green' }
const OLD_KEY = 'github.com/me/old-repo'
const SETUP = {
  repoKey: REPO_KEY,
  repoKeys: [REPO_KEY, OLD_KEY],
  cloneUrl: 'https://github.com/me/repo.git',
  workspaceRoot: '/Users/me/repos/github.com/me/repo',
  clone: true,
  title: 'repo',
  projectIcon: ICON,
  faviconPath: 'public/favicon.png',
}
type Setup = Omit<typeof SETUP, 'cloneUrl' | 'projectIcon' | 'faviconPath'> & { cloneUrl?: string; projectIcon?: typeof ICON; faviconPath?: string }
const setupPick = (setup: Setup = SETUP) => ({ host: 'mini', here: false, environmentId: 'env-mini', setup, runtimeMode: 'full-access', model: 'claude-opus-5-5', provider: 'claudeAgent' })
const candidates = [
  { host: 'mini', here: false, busy: 0, capacity: 4 },
  { host: 'desk', here: true, busy: 2, capacity: 2 },
]
const picked = (ask: boolean, setup?: Setup) => done({ pick: setupPick(setup), ask, candidates, excluded: [], task: KID })

/** Machines where mini's T3 has a scratch project only, none for the repo; `mini` lists other projects there. */
const machines = (fields: Partial<FakeMachines> = {}, mini: FakeProject[] = [{ id: 'p-scratch', repositoryIdentity: null }]): FakeMachines => ({
  here: 'env-desk',
  links: [{ environmentId: 'env-mini', label: 'mini', status: 'reachable' }],
  busy: { 'env-desk': 2, 'env-mini': 0 },
  projects: { 'env-desk': [{ id: 'p-desk', repositoryIdentity: { canonicalKey: REPO_KEY } }], 'env-mini': mini },
  launch: launched,
  ...fields,
})

const SETUP_TOOLS = new Set(['t3_project_clone', 't3_project_create', 't3_project_update', 't3_project_delete', 't3_thread_launch'])
/** The mod's calls that set up a project or launch a thread, in order, as `<tool> <args>`. */
const setupCalls = (w: ReturnType<typeof world>) => w.t3Calls.filter(({ tool }) => SETUP_TOOLS.has(tool)).map(({ tool, args }) => ({ tool, args }))

const CLONE = { tool: 't3_project_clone', args: { environmentId: 'env-mini', remoteUrl: SETUP.cloneUrl, destinationPath: SETUP.workspaceRoot } }
const CREATE = { tool: 't3_project_create', args: { environmentId: 'env-mini', title: 'repo', workspaceRoot: SETUP.workspaceRoot } }
/** The folder of the repo on mini, with the checkout `key` there, or a folder of no repo. */
const folderOf = (key: string | null) => ({ folders: { 'env-mini': { [SETUP.workspaceRoot]: key } } })
const UPDATE = { tool: 't3_project_update', args: { environmentId: 'env-mini', projectId: 'p-created', projectIcon: ICON, faviconPath: SETUP.faviconPath } }
const DELETE = { tool: 't3_project_delete', args: { environmentId: 'env-mini', projectId: 'p-created' } }
const launchIn = (projectId: string, slug = 'kid', message = `/ledger:go ${slug}@${REPO_KEY} --here`) => ({
  tool: 't3_thread_launch',
  args: { environmentId: 'env-mini', projectId, title: slug, modelSelection: MODEL, runtimeMode: 'full-access', message },
})
/** The launch of the start line of kid that `ledger task start --on` gives, the mod's own launch of a pick. */
const launchLineIn = (projectId: string, key = REPO_KEY) => launchIn(projectId, 'kid', startLineOf(`kid@${key}`))
/** The ids of the projects the mod read back from T3, in order. */
const reads = (w: ReturnType<typeof world>) => w.t3Calls.filter(({ tool }) => tool === 't3_project_read').map(({ args }) => args.projectId)

const { cloneUrl: _cloneUrl, ...IN_CHECKOUT } = SETUP
/** The setup of the checkout the host record of mini names, which needs no clone. */
const CHECKOUT = { ...IN_CHECKOUT, clone: false }
/** A project of the repo at another checkout of it on mini. */
const SECOND = projectAt('p-second', '/Users/me/second/repo')
/** A repo with no remote, whose key is the path of its checkout, and whose project T3 names no repo for. */
const PATH_KEY = '/users/me/src/notes'
const pathPicked = done({
  pick: setupPick({ repoKey: PATH_KEY, repoKeys: [PATH_KEY], workspaceRoot: PATH_KEY, clone: false, title: 'notes' }),
  ask: false,
  candidates,
  excluded: [],
  task: { ...KID, key: PATH_KEY },
})

/** The milliseconds of each clock.sleep, which ends at once. */
function sleepsOf(on: On): number[] {
  const sleeps: number[] = []
  on('clock.sleep', async (_, e) => {
    sleeps.push(e.ms)
    return { value: undefined }
  })
  return sleeps
}

const goWorld = (on: On, pick: Reply, t3: FakeMachines = machines()) => ({
  ...world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pick }, { cwd: CWD, machines: t3 }),
  sleeps: sleepsOf(on),
})
const goKid = ($: Parameters<Parameters<typeof test>[2]>[0]) => $.command.run({ command: 'ledger:go', args: 'kid' })

test('the live snapshot keeps the title, icon and favicon path T3 gives a project, and leaves out each one T3 gives as null', plugins, async ($, on) => {
  const mini: FakeProject[] = [
    { id: 'p-mini', repositoryIdentity: { canonicalKey: REPO_KEY }, title: 'repo', projectIcon: ICON, faviconPath: '/Users/me/.t3/projects/x/assets/icon.svg' },
    { id: 'p-rn', repositoryIdentity: null, title: 'react-native', faviconPath: 'packages/new-app-screen/src/assets/react-dark.png', projectIcon: null },
    { id: 'p-bare', repositoryIdentity: null, title: null, faviconPath: null, projectIcon: null },
    { id: 'p-odd', repositoryIdentity: null, title: '', projectIcon: { kind: 'svg', name: 'x' } },
  ]
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: done({ pick: null }), ['go kid --session session-1 --json']: started('kid') }, { cwd: CWD, machines: machines({}, mini) })

  await goKid($)

  const live = w.calls.find(([command, action]) => command === 'dispatch' && action === 'live')
  expect(JSON.parse(live?.[2] ?? '{}').environments['env-mini'].projects).toEqual([
    { id: 'p-mini', repoKey: REPO_KEY, title: 'repo', projectIcon: ICON, faviconPath: '/Users/me/.t3/projects/x/assets/icon.svg' },
    { id: 'p-rn', repoKey: null, title: 'react-native', faviconPath: 'packages/new-app-screen/src/assets/react-dark.png' },
    { id: 'p-bare', repoKey: null },
    { id: 'p-odd', repoKey: null },
  ])
})

test('a pick with a setup clones the repo when its folder is missing, registers it, gives it its icon, then launches the task in the new project', plugins, async ($, on) => {
  const w = goWorld(on, picked(false))

  const { text } = await goKid($)

  expect(setupCalls(w)).toEqual([CREATE, CLONE, CREATE, UPDATE, launchLineIn('p-created')])
  expect(text).toContain(launched.link)
  expect(text).toContain(`cloned ${REPO_KEY} to ${SETUP.workspaceRoot}`)
})

test('a setup of a checkout that is already on the machine registers it with no clone', plugins, async ($, on) => {
  const w = goWorld(on, picked(false, CHECKOUT), machines(folderOf(REPO_KEY)))

  const { text } = await goKid($)

  expect(setupCalls(w)).toEqual([CREATE, UPDATE, launchLineIn('p-created')])
  expect(text).toContain(launched.link)
})

// T3 answers a create with no repo for the new project, and names it only on a read a moment later.

test('a project whose repo T3 names only a moment after the register is read again until it does, then the task launches in it', plugins, async ($, on) => {
  const w = goWorld(on, picked(false), machines({ identityLag: 2 }))

  const { text } = await goKid($)

  expect(setupCalls(w)).toEqual([CREATE, CLONE, CREATE, UPDATE, launchLineIn('p-created')])
  expect(reads(w)).toEqual(['p-created', 'p-created', 'p-created'])
  expect(w.sleeps).toHaveLength(2)
  expect(text).toContain(launched.link)
})

test('a project T3 names no repo for within three seconds of the register is removed, and nothing is launched', plugins, async ($, on) => {
  const w = goWorld(on, picked(false), machines({ identityLag: 99 }))

  const { text } = await goKid($)

  expect(setupCalls(w)).toEqual([CREATE, CLONE, CREATE, DELETE])
  expect(w.sleeps.length).toBeGreaterThan(0)
  expect(w.sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(3000)
  expect(w.launches).toEqual([])
  expect(text).toContain(`T3 could not set up a project for ${REPO_KEY} on mini: ${SETUP.workspaceRoot} holds something other than a checkout of ${REPO_KEY}`)
})

test('a setup of the checkout the host record names, where the folder now holds another repo, removes the project it registered there, and launches nothing', plugins, async ($, on) => {
  const w = goWorld(on, picked(false, CHECKOUT), machines(folderOf('github.com/them/other')))

  const { text } = await goKid($)

  expect(setupCalls(w)).toEqual([CREATE, DELETE])
  expect(w.launches).toEqual([])
  expect(text).toContain(`T3 could not set up a project for ${REPO_KEY} on mini: ${SETUP.workspaceRoot} holds something other than a checkout of ${REPO_KEY}`)
})

test('a clone that T3 reads as a checkout of another repo loses the project registered of it, and launches nothing', plugins, async ($, on) => {
  const otherUrl = 'https://github.com/them/other.git'
  const w = goWorld(on, picked(false, { ...SETUP, cloneUrl: otherUrl }))

  const { text } = await goKid($)

  expect(setupCalls(w)).toEqual([CREATE, { ...CLONE, args: { ...CLONE.args, remoteUrl: otherUrl } }, CREATE, DELETE])
  expect(w.launches).toEqual([])
  expect(text).toContain(`${SETUP.workspaceRoot} holds something other than a checkout of ${REPO_KEY}`)
})

test('a read of the new project that fails removes it, launches nothing, and the text names T3\'s error', plugins, async ($, on) => {
  const w = goWorld(on, picked(false), machines({ read: { error: 'database is locked' } }))

  const { text } = await goKid($)

  expect(setupCalls(w)).toEqual([CREATE, CLONE, CREATE, DELETE])
  expect(w.launches).toEqual([])
  expect(text).toContain(`T3 could not set up a project for ${REPO_KEY} on mini:`)
  expect(text).toContain('database is locked')
})

test('a setup of a repo with no remote registers its checkout, which T3 names no repo for, with no wait', plugins, async ($, on) => {
  const w = goWorld(on, pathPicked, machines({ folders: { 'env-mini': { [PATH_KEY]: null } } }))

  const { text } = await goKid($)

  expect(setupCalls(w)).toEqual([{ tool: 't3_project_create', args: { environmentId: 'env-mini', title: 'notes', workspaceRoot: PATH_KEY } }, launchLineIn('p-created', PATH_KEY)])
  expect(reads(w)).toEqual(['p-created'])
  expect(w.sleeps).toEqual([])
  expect(text).toContain(launched.link)
})

for (const setup of [SETUP, CHECKOUT]) {
  test(`a register that hands back a project T3 listed before, of another repo, leaves that project as it is, and launches nothing (clone: ${setup.clone})`, plugins, async ($, on) => {
    // T3 lists the folder in other case, so the list before the register does not find it in the folder of the setup.
    const listed = { id: 'p-other', repositoryIdentity: { canonicalKey: 'github.com/them/other' }, workspaceRoot: SETUP.workspaceRoot.replace('/repo', '/Repo') }
    const w = goWorld(on, picked(false, setup), machines({ create: { id: 'p-other', repositoryIdentity: null } }, [listed]))

    const { text } = await goKid($)

    expect(setupCalls(w)).toEqual([CREATE])
    expect(w.launches).toEqual([])
    expect(text).toContain(`${SETUP.workspaceRoot} holds something other than a checkout of ${REPO_KEY}`)
  })
}

test('a clone that fails after a register that failed keeps both of T3\'s errors in the text', plugins, async ($, on) => {
  const w = goWorld(on, picked(false), machines({ clone: { error: 'destination is not empty' } }))

  const { text } = await goKid($)

  expect(w.launches).toEqual([])
  expect(text).toContain(`T3 could not set up a project for ${REPO_KEY} on mini: destination is not empty`)
  expect(text).toContain(`workspace root does not exist: ${SETUP.workspaceRoot}`)
})

for (const nextCursor of ['1', -1, 1.5, undefined]) {
  test(`a list of the machine's projects whose next cursor is ${JSON.stringify(nextCursor) ?? 'missing'} is not whole, so nothing is set up or launched, while the live snapshot keeps its page`, plugins, async ($, on) => {
    const pages = { 'env-mini': { 0: { projects: [{ id: 'p-scratch', repositoryIdentity: null }], nextCursor } } }
    const w = goWorld(on, picked(false), machines({ projectPages: pages }))

    const { text } = await goKid($)

    expect(setupCalls(w)).toEqual([])
    expect(text).toContain(`T3 could not set up a project for ${REPO_KEY} on mini: the list of its projects failed.`)
    const live = w.calls.find(([command, action]) => command === 'dispatch' && action === 'live')
    expect(JSON.parse(live?.[2] ?? '{}').environments['env-mini'].projects).toEqual([{ id: 'p-scratch', repoKey: null }])
  })
}

test('a setup with no icon and no favicon path updates nothing', plugins, async ($, on) => {
  const { projectIcon: _icon, faviconPath: _favicon, ...plain } = SETUP
  const w = goWorld(on, picked(false, plain))

  await goKid($)

  expect(setupCalls(w)).toEqual([CREATE, CLONE, CREATE, launchLineIn('p-created')])
})

for (const [step, fields, calls] of [
  ['clone', { clone: { error: 'destination is not empty' } }, [CREATE, CLONE]],
  ['register', { create: { error: 'workspace root is already a project' } }, [CREATE, CLONE, CREATE]],
] as const) {
  test(`a setup whose ${step} fails launches nothing, and the text names the machine and T3's error`, plugins, async ($, on) => {
    const w = goWorld(on, picked(false), machines(fields))

    const { text } = await goKid($)

    expect(setupCalls(w)).toEqual([...calls])
    expect(w.launches).toEqual([])
    expect(text).toContain(`T3 could not set up a project for ${REPO_KEY} on mini: ${Object.values(fields)[0]?.error}`)
    expect(text).toMatch(/Nothing was started\.$/)
  })
}

test('a register that names no project id launches nothing, and says so', plugins, async ($, on) => {
  const w = goWorld(on, picked(false), machines({ create: { title: 'repo' } }))

  const { text } = await goKid($)

  expect(w.launches).toEqual([])
  expect(text).toContain(`T3 could not set up a project for ${REPO_KEY} on mini: t3_project_create named no project id`)
})

test('a register that T3 answers with a project at another folder launches nothing, says where, and leaves a project T3 listed before in place', plugins, async ($, on) => {
  const parent = { id: 'p-parent', title: 'repos', workspaceRoot: '/Users/me/repos', repositoryIdentity: null }
  const w = goWorld(on, picked(false, CHECKOUT), machines({ create: parent, ...folderOf(REPO_KEY) }, [parent]))

  const { text } = await goKid($)

  expect(setupCalls(w)).toEqual([CREATE])
  expect(reads(w)).toEqual([])
  expect(text).toContain(`T3 could not set up a project for ${REPO_KEY} on mini: T3 gave the project at /Users/me/repos, not one at ${SETUP.workspaceRoot}`)
})

/**
 * Has T3 answer `tool` with the project at the folder `root`, or at none for undefined; gives how many answers it changed.
 * It takes the call before the world does, so it must be set before the world.
 */
function answeredAt(on: On, tool: 't3_project_create' | 't3_project_read', root: string | undefined): { changed: number } {
  const changes = { changed: 0 }
  on('mcp.call', { server: 't3-code', tool }, async (_, e, next) => {
    const answered = await next(e)
    if (!('value' in answered) || answered.value?.isError) return answered
    const text = answered.value?.content?.[0]?.text
    if (text === undefined) throw new Error(`${tool} answered with no text to change`)
    const { workspaceRoot: _root, ...project } = JSON.parse(text) as Record<string, unknown>
    changes.changed++
    return { value: { ...answered.value, content: [{ type: 'text', text: JSON.stringify(root === undefined ? project : { ...project, workspaceRoot: root }) }] } }
  })
  return changes
}

test('a register that T3 answers with a project at its folder and a trailing slash is used', plugins, async ($, on) => {
  const created = answeredAt(on, 't3_project_create', `${SETUP.workspaceRoot}/`)
  const w = goWorld(on, picked(false, CHECKOUT), machines(folderOf(REPO_KEY)))

  await goKid($)

  expect(created.changed).toBe(1)
  expect(setupCalls(w)).toEqual([CREATE, UPDATE, launchLineIn('p-created')])
})

for (const [created, readBack, why] of [
  [undefined, '/Users/me/repos', `T3 read the project back at /Users/me/repos, not at ${SETUP.workspaceRoot}`],
  [SETUP.workspaceRoot, '/Users/me/repos', `T3 read the project back at /Users/me/repos, not at ${SETUP.workspaceRoot}`],
  [undefined, undefined, `T3 named no folder for the project it made of ${SETUP.workspaceRoot}`],
] as const) {
  test(`a register that T3 answers ${created === undefined ? 'with no folder' : 'at its folder'} and reads back ${readBack === undefined ? 'with no folder' : 'at another folder'} removes the project it made, launches nothing, and says why`, plugins, async ($, on) => {
    answeredAt(on, 't3_project_create', created)
    answeredAt(on, 't3_project_read', readBack)
    const w = goWorld(on, picked(false, CHECKOUT), machines(folderOf(REPO_KEY)))

    const { text } = await goKid($)

    expect(setupCalls(w)).toEqual([CREATE, DELETE])
    expect(w.launches).toEqual([])
    expect(text).toContain(`T3 could not set up a project for ${REPO_KEY} on mini: ${why}`)
  })
}

test('a register whose first read back names no repo at another folder, and whose later read names the repo and no folder, removes the project it made', plugins, async ($, on) => {
  let read = 0
  on('mcp.call', { server: 't3-code', tool: 't3_project_read' }, async (_, e, next) => {
    const answered = await next(e)
    if (!('value' in answered) || answered.value?.isError) return answered
    const text = answered.value?.content?.[0]?.text
    if (text === undefined) throw new Error('t3_project_read answered with no text to change')
    const { workspaceRoot: _root, repositoryIdentity, ...project } = JSON.parse(text) as Record<string, unknown>
    const first = read++ === 0
    const changed = first ? { ...project, repositoryIdentity: null, workspaceRoot: '/Users/me/repos' } : { ...project, repositoryIdentity }
    return { value: { ...answered.value, content: [{ type: 'text', text: JSON.stringify(changed) }] } }
  })
  const w = goWorld(on, picked(false, CHECKOUT), machines(folderOf(REPO_KEY)))

  const { text } = await goKid($)

  expect(read).toBeGreaterThan(1)
  expect(setupCalls(w)).toEqual([CREATE, DELETE])
  expect(w.launches).toEqual([])
  expect(text).toContain(`T3 read the project back at /Users/me/repos, not at ${SETUP.workspaceRoot}`)
})

test('a register that T3 answers with no folder is used once T3 reads it back at the folder of the setup', plugins, async ($, on) => {
  const created = answeredAt(on, 't3_project_create', undefined)
  const readBack = answeredAt(on, 't3_project_read', `${SETUP.workspaceRoot}/`)
  const w = goWorld(on, picked(false, CHECKOUT), machines(folderOf(REPO_KEY)))

  await goKid($)

  expect([created.changed, readBack.changed]).toEqual([1, 1])
  expect(setupCalls(w)).toEqual([CREATE, UPDATE, launchLineIn('p-created')])
})

test('an icon that T3 cannot set still launches the task, and the text says the icon was not set', plugins, async ($, on) => {
  const w = goWorld(on, picked(false), machines({ update: { error: 'faviconPath must name an image' } }))

  const { text } = await goKid($)

  expect(setupCalls(w)).toEqual([CREATE, CLONE, CREATE, UPDATE, launchLineIn('p-created')])
  expect(text).toContain(launched.link)
  expect(text).toContain('Its icon was not set. faviconPath must name an image.')
})

/** Saves each offer as an older version of this mod did: its pick names the project p-old of the repo, and no setup. */
function savedBeforeSetups(on: On): void {
  on('state.set', { plugin: 'ledger-t3', key: 'dispatchOffer' }, async (_, e, next) => {
    if (e.value === null) return next(e)
    const { setup: _setup, ...pick } = e.value.pick
    return next({ ...e, value: { ...e.value, pick: { ...pick, projectId: 'p-old' } } as typeof e.value })
  })
}

test('the operator\'s "Start on mini" pick of an offer an older version stored launches nothing, says to pick again, and keeps no offer', plugins, async ($, on) => {
  const w = goWorld(on, picked(true))
  savedBeforeSetups(on)
  const question = 'Start kid on mini?'
  w.answerQuestion({ answers: { [question]: 'Start on mini (Recommended)' } })
  const asked = { tool: 'AskUserQuestion', questions: [{ question, header: 'Machine', options: [{ label: 'Start on mini (Recommended)', description: 'Starts kid on mini.' }, { label: 'Close', description: 'Starts nothing.' }], multiSelect: false }] } as const

  await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' })
  await $.tool.call(asked)
  const dispatched = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid --dispatch' })
  await $.tool.call(asked)
  const again = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid --dispatch' })

  expect(setupCalls(w)).toEqual([])
  expect(dispatched.deny).toContain(STALE_PICK)
  expect(again.deny).not.toContain(STALE_PICK)
  expect(w.launches).toEqual([])
})

test('the operator\'s pick of another machine from an offer an older version stored reserves nothing there: no ledger task start runs for it', plugins, async ($, on) => {
  const w = goWorld(on, picked(true))
  savedBeforeSetups(on)
  const question = 'Start kid on mini?'
  w.answerQuestion({ answers: { [question]: 'Start on mini (Recommended)' } })
  const asked = { tool: 'AskUserQuestion', questions: [{ question, header: 'Machine', options: [{ label: 'Start on mini (Recommended)', description: 'Starts kid on mini.' }, { label: 'Close', description: 'Starts nothing.' }], multiSelect: false }] } as const

  await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' })
  await $.tool.call(asked)
  const dispatched = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid --dispatch' })

  expect(dispatched.deny).toContain(STALE_PICK)
  expect(w.calls.filter(([command, action]) => command === 'task' && (action === 'start' || action === 'drop-start'))).toEqual([])
})

test('the operator\'s "Start on mini" pick of a machine with a setup sets the project up there before the launch', plugins, async ($, on) => {
  const w = goWorld(on, picked(true))
  const question = 'Start kid on mini?'
  w.answerQuestion({ answers: { [question]: 'Start on mini (Recommended)' } })

  await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' })
  await $.tool.call({ tool: 'AskUserQuestion', questions: [{ question, header: 'Machine', options: [{ label: 'Start on mini (Recommended)', description: 'Starts kid on mini.' }, { label: 'Close', description: 'Starts nothing.' }], multiSelect: false }] })
  const dispatched = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid --dispatch' })

  expect(setupCalls(w)).toEqual([CREATE, CLONE, CREATE, UPDATE, launchLineIn('p-created')])
  expect(dispatched.deny).toContain(launched.link)
})

test('a model\'s own T3 launch for the operator\'s "Start on mini" pick of a machine with a setup is refused, and leaves the pick to /ledger:go kid --dispatch', plugins, async ($, on) => {
  const w = goWorld(on, picked(true))
  const question = 'Start kid on mini?'
  w.answerQuestion({ answers: { [question]: 'Start on mini (Recommended)' } })
  const passed: unknown[] = []
  on('tool.call', { tool: 'mcp__t3-code__t3_thread_launch' }, async (_, e) => {
    passed.push(e.projectId)
    return { result: {} }
  })

  await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' })
  await $.tool.call({ tool: 'AskUserQuestion', questions: [{ question, header: 'Machine', options: [{ label: 'Start on mini (Recommended)', description: 'Starts kid on mini.' }, { label: 'Close', description: 'Starts nothing.' }], multiSelect: false }] })
  const direct = await $.tool.call({ tool: 'mcp__t3-code__t3_thread_launch', ...launchIn('p-scratch').args })

  expect(passed).toEqual([])
  expect(direct.deny).toContain('/ledger:go kid --dispatch')

  const dispatched = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid --dispatch' })

  expect(setupCalls(w)).toEqual([CREATE, CLONE, CREATE, UPDATE, launchLineIn('p-created')])
  expect(dispatched.deny).toContain(launched.link)
})

test('a model\'s own T3 launch for the operator\'s "Start on mini" pick is refused with the advice to run /ledger:go kid --dispatch, also when mini has the project at the folder of the setup', plugins, async ($, on) => {
  const atRoot = { id: 'p-root', repositoryIdentity: { canonicalKey: REPO_KEY }, workspaceRoot: SETUP.workspaceRoot }
  const w = goWorld(on, picked(true, CHECKOUT), machines({}, [SECOND, atRoot]))
  const question = 'Start kid on mini?'
  w.answerQuestion({ answers: { [question]: 'Start on mini (Recommended)' } })

  await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' })
  await $.tool.call({ tool: 'AskUserQuestion', questions: [{ question, header: 'Machine', options: [{ label: 'Start on mini (Recommended)', description: 'Starts kid on mini.' }, { label: 'Close', description: 'Starts nothing.' }], multiSelect: false }] })
  const direct = await $.tool.call({ tool: 'mcp__t3-code__t3_thread_launch', ...launchIn('p-second').args })

  expect(direct.deny).toContain('/ledger:go kid --dispatch')
  expect(direct.deny).not.toContain('has no T3 project')
  expect(w.launches).toEqual([])
})

test('a model\'s own T3 launch on mini, which the operator picked with a setup, is refused after a later pick of the task offers lab, and uses nothing up', plugins, async ($, on) => {
  const w = goWorld(on, picked(true))
  const question = 'Start kid on mini?'
  w.answerQuestion({ answers: { [question]: 'Start on mini (Recommended)' } })
  const passed: unknown[] = []
  on('tool.call', { tool: 'mcp__t3-code__t3_thread_launch' }, async (_, e) => {
    passed.push(e.projectId)
    return { result: {} }
  })
  const lab = { host: 'lab', here: false, environmentId: 'env-lab', setup: { ...CHECKOUT, workspaceRoot: '/lab/repo' }, runtimeMode: 'full-access', model: 'claude-opus-5-5', provider: 'claudeAgent' }

  await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' })
  await $.tool.call({ tool: 'AskUserQuestion', questions: [{ question, header: 'Machine', options: [{ label: 'Start on mini (Recommended)', description: 'Starts kid on mini.' }, { label: 'Close', description: 'Starts nothing.' }], multiSelect: false }] })
  w.reply(PICK, done({ pick: lab, ask: true, candidates, excluded: [], task: KID }))
  await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' })
  const direct = await $.tool.call({ tool: 'mcp__t3-code__t3_thread_launch', ...launchIn('p-scratch').args })
  const again = await $.tool.call({ tool: 'mcp__t3-code__t3_thread_launch', ...launchIn('p-scratch').args })

  expect(passed).toEqual([])
  expect(direct.deny).toContain('/ledger:go kid --dispatch')
  expect(again.deny).toBe(direct.deny)
})

test('the operator\'s /ledger:go kid --on mini, a machine with a setup, sets the project up there, then launches the task in it', plugins, async ($, on) => {
  const w = goWorld(on, done({ pick: setupPick(), ask: true, candidates, excluded: [], task: KID, alternatives: [setupPick()] }))

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --on mini' })

  expect(setupCalls(w)).toEqual([CREATE, CLONE, CREATE, UPDATE, launchLineIn('p-created')])
  expect(text).toContain(launched.link)
  expect(text).toContain(`cloned ${REPO_KEY} to ${SETUP.workspaceRoot}`)
})

// The host record names only the repos of active tasks, so the folder a setup clones into may hold a checkout already.
for (const [kind, key] of [
  ['the repo', REPO_KEY],
  ['the repo under an alias, in other case', 'GitHub.com/Me/Old-Repo'],
] as const) {
  test(`a setup that clones into a folder that holds a checkout of ${kind} registers that checkout, with no clone`, plugins, async ($, on) => {
    const w = goWorld(on, picked(false), machines(folderOf(key)))

    const { text } = await goKid($)

    expect(setupCalls(w)).toEqual([CREATE, UPDATE, launchLineIn('p-created')])
    expect(text).toContain(`made a project of the checkout ${SETUP.workspaceRoot}`)
    expect(text).not.toContain('cloned')
  })
}

for (const [kind, key] of [
  ['another repo', 'github.com/them/other'],
  ['no repo', null],
] as const) {
  test(`a setup that clones into a folder that holds ${kind} removes the project it registered there, and launches nothing`, plugins, async ($, on) => {
    const w = goWorld(on, picked(false), machines(folderOf(key)))

    const { text } = await goKid($)

    expect(setupCalls(w)).toEqual([CREATE, { tool: 't3_project_delete', args: { environmentId: 'env-mini', projectId: 'p-created' } }])
    expect(w.launches).toEqual([])
    expect(text).toContain(`T3 could not set up a project for ${REPO_KEY} on mini: ${SETUP.workspaceRoot} holds something other than a checkout of ${REPO_KEY}`)
  })
}

test('a project in the folder of the setup that T3 lists with no repo is no checkout of the repo, and nothing is set up or launched', plugins, async ($, on) => {
  const w = goWorld(on, picked(false), machines({}, [{ id: 'p-folder', repositoryIdentity: null, workspaceRoot: SETUP.workspaceRoot }]))

  const { text } = await goKid($)

  expect(setupCalls(w)).toEqual([])
  expect(text).toContain(`T3 could not set up a project for ${REPO_KEY} on mini: ${SETUP.workspaceRoot} is already a T3 project with no repo, so it is no checkout of ${REPO_KEY}`)
})

test('a project in the folder of a repo with no remote that T3 lists with no repo, its folder spelled with a trailing slash, is used as it is', plugins, async ($, on) => {
  const w = goWorld(on, pathPicked, machines({}, [{ id: 'p-notes', repositoryIdentity: null, workspaceRoot: `${PATH_KEY}/` }]))

  await goKid($)

  expect(setupCalls(w)).toEqual([launchLineIn('p-notes', PATH_KEY)])
})

test('a project of another repo in the folder of the setup, spelled with a trailing slash, is never used either', plugins, async ($, on) => {
  const w = goWorld(on, picked(false), machines({}, [{ id: 'p-other', repositoryIdentity: { canonicalKey: 'github.com/them/other' }, workspaceRoot: `${SETUP.workspaceRoot}/` }]))

  const { text } = await goKid($)

  expect(setupCalls(w)).toEqual([])
  expect(text).toContain(`T3 could not set up a project for ${REPO_KEY} on mini: ${SETUP.workspaceRoot} is already the project of github.com/them/other`)
})

test('a project of another repo in the folder of the setup is never used, and nothing is set up or launched', plugins, async ($, on) => {
  const w = goWorld(on, picked(false), machines({}, [{ id: 'p-other', repositoryIdentity: { canonicalKey: 'github.com/them/other' }, workspaceRoot: SETUP.workspaceRoot }]))

  const { text } = await goKid($)

  expect(setupCalls(w)).toEqual([])
  expect(text).toContain(`T3 could not set up a project for ${REPO_KEY} on mini: ${SETUP.workspaceRoot} is already the project of github.com/them/other`)
})

// A machine can hold two checkouts of one repo, each a project: the launch takes the one at the folder of the setup.

test('a project of the repo that T3 lists at another folder is never used: T3 makes the project of the folder of the setup, and the task launches in it', plugins, async ($, on) => {
  const w = goWorld(on, picked(false, CHECKOUT), machines(folderOf(REPO_KEY), [SECOND]))

  const { text } = await goKid($)

  expect(setupCalls(w)).toEqual([CREATE, UPDATE, launchLineIn('p-created')])
  expect(text).toContain(launched.link)
})

test('a project of the repo at the folder of the setup is used as it is, though T3 lists one of the repo at another folder first', plugins, async ($, on) => {
  const atRoot = { id: 'p-root', repositoryIdentity: { canonicalKey: 'GitHub.com/Me/Repo' }, workspaceRoot: `${SETUP.workspaceRoot}/` }
  const w = goWorld(on, picked(false, CHECKOUT), machines({}, [SECOND, atRoot]))

  await goKid($)

  expect(setupCalls(w)).toEqual([launchLineIn('p-root')])
})

test('a project of an alias of the repo at the folder of the setup is used as it is', plugins, async ($, on) => {
  const w = goWorld(on, picked(false, CHECKOUT), machines({}, [{ id: 'p-old', repositoryIdentity: { canonicalKey: OLD_KEY }, workspaceRoot: SETUP.workspaceRoot }]))

  await goKid($)

  expect(setupCalls(w)).toEqual([launchLineIn('p-old')])
})

test('a list of the machine\'s projects that fails on any page sets nothing up and launches nothing, and the text names the machine and the error', plugins, async ($, on) => {
  const pages = { 'env-mini': { 0: { projects: [{ id: 'p-scratch', repositoryIdentity: null }], nextCursor: 1 }, 1: { error: 'database is locked' } } }
  const w = goWorld(on, picked(false), machines({ projectPages: pages }))

  const { text } = await goKid($)

  expect(setupCalls(w)).toEqual([])
  expect(text).toContain(`T3 could not set up a project for ${REPO_KEY} on mini:`)
  expect(text).toContain('database is locked')
  expect(text).toMatch(/Nothing was started\.$/)
})

const REQUEST = 'Fix the typo in the README'
const quickWorld = (on: On, t3: FakeMachines = machines()) =>
  world(on, { [LIVE]: wroteLive, [QUICK_PICK]: done({ pick: setupPick(), ask: false, candidates, excluded: [], quick: { main: MAIN, key: REPO_KEY } }) }, { cwd: CWD, machines: t3 })

test('quick work picked for a machine with a setup sets the project up there, then launches the work in it', plugins, async ($, on) => {
  const w = quickWorld(on)

  const { text } = await $.command.run({ command: 'ledger:quick', args: REQUEST })

  expect(setupCalls(w).map(({ tool }) => tool)).toEqual(['t3_project_create', 't3_project_clone', 't3_project_create', 't3_project_update', 't3_thread_launch'])
  expect(w.launches[0]?.projectId).toBe('p-created')
  expect(text).toContain(launched.link)
})

test('quick work whose setup fails opens no thread, and the text names the machine and T3\'s error', plugins, async ($, on) => {
  const w = quickWorld(on, machines({ clone: { error: 'destination is not empty' } }))

  const { text } = await $.command.run({ command: 'ledger:quick', args: REQUEST })

  expect(w.launches).toEqual([])
  expect(text).toContain(`T3 could not set up a project for ${REPO_KEY} on mini: destination is not empty`)
  expect(text).toMatch(/No new T3 thread was opened/)
})

test('a child of a parent run picked for a machine with a setup sets the project up there, then launches the child in it', plugins, async ($, on) => {
  const NOW = '2026-12-06T09:30:00.000Z'
  mock.clock(on, { now: Date.parse(NOW) })
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? 'T-epic' : undefined }))
  const child = { slug: 'c1', key: REPO_KEY, main: MAIN }
  const childPick = done({ pick: setupPick(), ask: false, candidates, excluded: [], task: child })
  const note = ['notes', 'note', '--task', 'epic', `launched c1 in thread thread-9@env-mini at ${NOW}`, '--json']
  const w = world(
    on,
    {
      [`session ${MAIN} --json`]: session(MAIN),
      [LIVE]: wroteLive,
      'tree run epic --json': done({ parent: 'epic', limit: 2, running: [], start: [child] }),
      [`dispatch pick c1@${REPO_KEY} --json`]: childPick,
      [note.join(' ')]: done({ warnings: [] }),
    },
    { cwd: MAIN, machines: { ...machines(), currentThread: 'T-epic' } },
  )

  await $.command.run({ command: 'ledger:go', args: 'epic' })

  expect(setupCalls(w)).toEqual([CREATE, CLONE, CREATE, UPDATE, launchIn('p-created', 'c1', `/ledger:go c1@${REPO_KEY} --here --from T-epic@env-desk`)])
  expect(w.calls).toContainEqual(note)
})

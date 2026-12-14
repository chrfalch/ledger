import type { EngineInterface } from 'claude-code'

import { ledgerJson, message, type ProjectIcon, type ProjectSetup } from './cli'
import { sentence } from './instructions'

type T3Answer = { value: Record<string, unknown> } | { error: string; unanswered?: true }

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * The JSON object a T3 Code tool answers with, or its error. `unanswered` marks an error that is no answer of T3, as when
 * the call timed out, or an answer that is no error but holds no JSON object: T3 may have done what the call asked.
 */
export async function callT3($: EngineInterface, tool: string, args: Record<string, unknown>): Promise<T3Answer> {
  try {
    const { content, isError, structuredContent } = await $.mcp.call('t3-code', tool, args)
    const text = content.find(block => block.type === 'text')?.text ?? ''
    const value = structuredContent ?? parsed(text)
    if (isError) return { error: isRecord(value) && typeof value.message === 'string' ? value.message : text || `${tool} failed` }
    return isRecord(value) ? { value } : { error: `${tool} answered with no JSON object`, unanswered: true }
  } catch (error) {
    return { error: message(error), unanswered: true }
  }
}

type LiveProject = { id: string; repoKey: string | null; workspaceRoot?: string; title?: string; projectIcon?: ProjectIcon; faviconPath?: string }
type LiveEnvironment = { reachable: boolean; busy: number | null; projects: LiveProject[] }
export type LiveMachines = { here: string; environments: Record<string, LiveEnvironment> }

/**
 * Whether a link status means its machine answers. Only "unreachable" means it is down. Any other status, such as
 * "expired", says nothing about the machine, so its environment is left out and its host counts as unknown, not offline.
 */
const LINK_REACHABLE = new Map<unknown, boolean>([
  ['reachable', true],
  ['unreachable', false],
])

/** Waiting threads wait on a person, so they leave a machine free. */
const BUSY_STATUSES = ['running', 'starting', 'preparing', 'queued']

/** `{[key]: value}` when `value` is a nonempty string, else nothing; T3 gives null for a field a project lacks. */
const textField = <Key extends string>(key: Key, value: unknown): { [K in Key]?: string } =>
  // A computed key widens the object to a string index, which this one key is not.
  (typeof value === 'string' && value !== '' ? { [key]: value } : {}) as { [K in Key]?: string }

const ICON_KINDS: readonly ProjectIcon['kind'][] = ['lucide', 'emoji', 'monogram']

/** T3's icon of a project, with only the fields `ledger dispatch live` takes: one it does not take would refuse the whole snapshot. */
function iconField(icon: unknown): { projectIcon?: ProjectIcon } {
  const kind = isRecord(icon) ? ICON_KINDS.find(each => each === icon.kind) : undefined
  if (!isRecord(icon) || kind === undefined) return {}
  return { projectIcon: { kind, ...textField('name', icon.name), ...textField('emoji', icon.emoji), ...textField('text', icon.text), ...textField('color', icon.color) } }
}

/** The repo key T3 names for `project`, in lowercase; null when it names none. */
function repoKeyOf(project: Record<string, unknown>): string | null {
  const identity = project.repositoryIdentity
  return isRecord(identity) && typeof identity.canonicalKey === 'string' && identity.canonicalKey !== '' ? identity.canonicalKey.toLowerCase() : null
}

/** The folder T3 names as the root of `project`; undefined when it names none. */
const rootOf = (project: Record<string, unknown>): string | undefined =>
  typeof project.workspaceRoot === 'string' && project.workspaceRoot !== '' ? project.workspaceRoot : undefined

function liveProject(project: unknown): LiveProject[] {
  if (!isRecord(project) || typeof project.id !== 'string' || project.id === '') return []
  const root = rootOf(project)
  return [
    {
      id: project.id,
      repoKey: repoKeyOf(project),
      ...(root === undefined ? {} : { workspaceRoot: root }),
      ...textField('title', project.title),
      ...iconField(project.projectIcon),
      ...textField('faviconPath', project.faviconPath),
    },
  ]
}

/** Bounds the pages read, so that a server whose next cursor never ends cannot keep the hook waiting. */
const MAX_PROJECT_PAGES = 20

const isCursor = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0

/**
 * Every project T3 lists for `target`, page by page; a page that fails ends the list with the projects before it, and
 * `error` says why the list is not whole, as it does when the pages run past the bound. T3's cursor is a whole number of 0
 * or more, and its next cursor is null on the last page. Any other next cursor ends the list too: as its last page, or,
 * when `strict`, as a list that is not whole.
 */
async function liveProjects($: EngineInterface, target: { environmentId?: string }, { strict = false } = {}): Promise<{ projects: LiveProject[]; error?: string }> {
  const projects: LiveProject[] = []
  let cursor: number | undefined
  for (let page = 0; page < MAX_PROJECT_PAGES; page++) {
    const answer = await callT3($, 't3_project_list', { ...target, limit: 100, ...(cursor === undefined ? {} : { cursor }) })
    if ('error' in answer) return { projects, error: answer.error }
    if (!Array.isArray(answer.value.projects)) return { projects, error: 't3_project_list answered with no list of projects' }
    projects.push(...answer.value.projects.flatMap(liveProject))
    const next = answer.value.nextCursor
    if (next === null || (!strict && !isCursor(next))) return { projects }
    if (!isCursor(next)) return { projects, error: `t3_project_list answered with a next cursor that is no whole number of 0 or more: ${JSON.stringify(next) ?? 'none'}` }
    cursor = next
  }
  return { projects, error: `T3 listed more than ${MAX_PROJECT_PAGES} pages of projects` }
}

/** `target` names a linked environment; none is this machine's. A call that fails leaves its busy count unknown or its projects out. */
async function liveEnvironment($: EngineInterface, target: { environmentId?: string }): Promise<LiveEnvironment> {
  const [threads, projects] = await Promise.all([
    callT3($, 't3_thread_list', { ...target, allProjects: true, statuses: BUSY_STATUSES, limit: 1 }),
    liveProjects($, target).then(({ projects }) => projects),
  ])
  const total = 'value' in threads ? threads.value.total : undefined
  return {
    reachable: true,
    busy: typeof total === 'number' && Number.isInteger(total) && total >= 0 ? total : null,
    projects,
  }
}

/** This machine's T3 environment and its links to others; undefined outside T3, when links are off, or on a failure. */
export async function environmentLinks($: EngineInterface): Promise<{ here: string; linked: unknown[] } | undefined> {
  const links = await callT3($, 't3_environment_links', {})
  if ('error' in links) return undefined
  const { environmentId: here, links: linked } = links.value
  return typeof here === 'string' && here !== '' && Array.isArray(linked) ? { here, linked } : undefined
}

/**
 * Asks T3 Code what runs on this machine and each linked one, and has `ledger dispatch live` write it to the live file.
 * Undefined, with nothing written, outside T3 or when links are off; bin/ledger's error when the write fails.
 */
export async function readLiveMachines($: EngineInterface): Promise<LiveMachines | { error: string } | undefined> {
  const links = await environmentLinks($)
  if (links === undefined) return undefined
  const { here, linked } = links
  const others = linked.flatMap(link => {
    if (!isRecord(link) || typeof link.environmentId !== 'string' || link.environmentId === '' || link.environmentId === here) return []
    const reachable = LINK_REACHABLE.get(link.status)
    return reachable === undefined ? [] : [{ id: link.environmentId, reachable }]
  })
  const entries = await Promise.all([
    liveEnvironment($, {}).then(environment => [here, environment] as const),
    ...others.map(async ({ id, reachable }) => [id, reachable ? await liveEnvironment($, { environmentId: id }) : { reachable, busy: null, projects: [] }] as const),
  ])
  const machines = { here, environments: Object.fromEntries(entries) }
  const wrote = await ledgerJson<{ file: string }>($, ['dispatch', 'live', JSON.stringify(machines)])
  return wrote.ok ? machines : { error: wrote.error }
}

/** Under the five minutes after which `ledger dispatch pick` ignores the live file, so that a pick never reads one about to expire. */
const LIVE_REFRESH_AFTER_MS = 4 * 60_000

/**
 * Whether the live file, ~/.claude/ledger-live.json as dispatch.ts in bin/ledger names it, was written at most
 * LIVE_REFRESH_AFTER_MS ago by its `writtenAt`; a file that is missing or unreadable is not.
 */
export async function liveFileFresh($: EngineInterface): Promise<boolean> {
  try {
    const home = await $.env.get('HOME')
    if (home === undefined) return false
    const live = parsed(await $.fs.read(`${home}/.claude/ledger-live.json`))
    const writtenAt = isRecord(live) && typeof live.writtenAt === 'string' ? Date.parse(live.writtenAt) : NaN
    const age = (await $.clock.now()) - writtenAt
    return age >= 0 && age <= LIVE_REFRESH_AFTER_MS
  } catch {
    return false
  }
}

/** A machine to start a thread on, and the thread's settings; with no runtime mode set, T3 uses its default. */
type ThreadSite = { host: string; environmentId: string; model: string; provider: string; runtimeMode?: string }

/** Where a launch starts a thread: a picked machine, or this one, with the setup of its project at its checkout of the repo. */
export type LaunchSite = ThreadSite & { setup: ProjectSetup }

/** What a launch's setup did on the machine: whether T3 cloned the repo, and why the project got no icon when it did not. */
export type SetUp = { cloned: boolean; iconError?: string }

const stripTrailingSlash = (folder: string): string => (folder.length > 1 ? folder.replace(/\/+$/, '') || '/' : folder)

/** A repo with no remote has the path of its checkout as its key, and T3 names no repo for a project of it. */
const hasNoRemote = ({ repoKey }: ProjectSetup): boolean => repoKey.startsWith('/')

/** Whether T3's repo key of a project, null for none, makes it a project of the repo of `setup`. */
const isOfRepo = (setup: ProjectSetup, repoKey: string | null): boolean => (repoKey === null ? hasNoRemote(setup) : setup.repoKeys.includes(repoKey))

/**
 * The T3 project on the machine `environmentId` whose root is the folder of `setup` (LLP 0004, "Project and checkout"). A
 * project T3 lists at that root is used as it is when it is of the repo, or has no repo for a repo with no remote; one of
 * the repo at another root is another checkout, and never used. Any other project at that root stops the setup, as that
 * folder is no checkout of the repo. With none there, the folder is registered, after a clone when `setup` asks for one,
 * and then given its icon. A list that is not whole stops it too, as the project may be on a page T3 did not give.
 * `setUp` when this call made the project, with an `iconError` when only its icon failed, which leaves it fit to launch in.
 */
export async function setupProject(
  $: EngineInterface,
  environmentId: string,
  setup: ProjectSetup,
): Promise<{ projectId: string; setUp?: SetUp } | { error: string }> {
  const listed = await liveProjects($, { environmentId }, { strict: true })
  if (listed.error !== undefined) return { error: `the list of its projects failed. ${listed.error}` }
  const { projects } = listed
  const folder = stripTrailingSlash(setup.workspaceRoot)
  const project = projects.find(({ workspaceRoot }) => workspaceRoot !== undefined && stripTrailingSlash(workspaceRoot) === folder)
  if (project !== undefined) {
    if (isOfRepo(setup, project.repoKey)) return { projectId: project.id }
    const holder = project.repoKey === null ? 'a T3 project with no repo' : `the project of ${project.repoKey}`
    return { error: `${setup.workspaceRoot} is already ${holder}, so it is no checkout of ${setup.repoKey}` }
  }
  const registered = await registerFolder($, environmentId, setup, new Set(projects.map(({ id }) => id)))
  if ('error' in registered) return registered
  const { id, cloned } = registered
  const { projectIcon, faviconPath } = setup
  const look = { ...(projectIcon === undefined ? {} : { projectIcon }), ...(faviconPath === undefined ? {} : { faviconPath }) }
  if (Object.keys(look).length === 0) return { projectId: id, setUp: { cloned } }
  const updated = await callT3($, 't3_project_update', { environmentId, projectId: id, ...look })
  return { projectId: id, setUp: 'error' in updated ? { cloned, iconError: updated.error } : { cloned } }
}

/**
 * The project T3 registers of the folder of `setup`, and whether it cloned the repo there first. A setup that clones tries
 * the register first: the host record names only the repos of active tasks, so the folder may hold a checkout of the repo
 * already, and a clone into it would fail every time. Only a register that fails, as for a missing folder, leads to the
 * clone.
 */
async function registerFolder(
  $: EngineInterface,
  environmentId: string,
  setup: ProjectSetup,
  listed: ReadonlySet<string>,
): Promise<{ id: string; cloned: boolean } | { error: string }> {
  const existing = await register($, environmentId, setup, listed)
  if ('id' in existing) return { id: existing.id, cloned: false }
  if ('error' in existing) return existing
  if (!setup.clone) return { error: existing.notCreated }
  if (setup.cloneUrl === undefined) return { error: 'the setup names no address to clone the repo from' }
  const cloned = await callT3($, 't3_project_clone', { environmentId, remoteUrl: setup.cloneUrl, destinationPath: setup.workspaceRoot })
  if ('error' in cloned) return { error: `${sentence(cloned.error)} T3 tried the clone because it could not make a project of ${setup.workspaceRoot}: ${existing.notCreated}` }
  const created = await register($, environmentId, setup, listed)
  if ('id' in created) return { id: created.id, cloned: true }
  return { error: 'error' in created ? created.error : created.notCreated }
}

/** The waits before each read again of a new project whose repo T3 has not named yet: 3 s in all. */
const IDENTITY_WAITS_MS = [250, 750, 2000]

/** Whether `root` is the folder of `setup`, a slash at the end aside. */
const isFolderOf = (setup: ProjectSetup, root: string): boolean => stripTrailingSlash(root) === stripTrailingSlash(setup.workspaceRoot)

/**
 * The project `t3_project_create` makes of the folder of `setup`, once T3 reads it back as a project of the repo at that
 * folder. The create answers before T3 names the repo, so a read that names none is tried again after each of
 * IDENTITY_WAITS_MS, unless the repo has no remote, for which T3 names none. A project T3 gives or reads back at another
 * folder, at none, or as anything else, is removed, unless T3 listed it before the create, as then it is not this setup's
 * to remove. `notCreated` when the create itself failed, as for a missing folder.
 */
async function register(
  $: EngineInterface,
  environmentId: string,
  setup: ProjectSetup,
  listed: ReadonlySet<string>,
): Promise<{ id: string } | { notCreated: string } | { error: string }> {
  const created = await callT3($, 't3_project_create', { environmentId, title: setup.title, workspaceRoot: setup.workspaceRoot })
  if ('error' in created) return { notCreated: created.error }
  const [project] = liveProject(created.value)
  if (project === undefined) return { error: 't3_project_create named no project id' }
  const { id, workspaceRoot } = project
  const wrong =
    workspaceRoot !== undefined && !isFolderOf(setup, workspaceRoot)
      ? `T3 gave the project at ${workspaceRoot}, not one at ${setup.workspaceRoot}`
      : await notReadBack($, environmentId, id, setup, workspaceRoot)
  if (wrong === undefined) return { id }
  if (listed.has(id)) return { error: wrong }
  const deleted = await callT3($, 't3_project_delete', { environmentId, projectId: id })
  return { error: 'error' in deleted ? `${wrong}, and the project T3 made of it was not removed: ${deleted.error}` : wrong }
}

/**
 * Why T3 does not read back the project `projectId` it made of the folder of `setup` as a project of the repo of `setup`
 * at that folder; undefined when it does. The folder of the create's answer, `created`, stands when the read names none.
 */
async function notReadBack($: EngineInterface, environmentId: string, projectId: string, setup: ProjectSetup, created: string | undefined): Promise<string | undefined> {
  const read = await readBack($, environmentId, projectId, hasNoRemote(setup) ? [] : IDENTITY_WAITS_MS)
  if ('error' in read) return `T3 could not read back the project it made of ${setup.workspaceRoot}: ${read.error}`
  const notRepo = notOfRepo(setup, read.repoKey)
  if (notRepo !== undefined) return notRepo
  // Every folder a read named counts, as a later read that names none must not hide an earlier one at another folder.
  const other = read.roots.find((root) => !isFolderOf(setup, root))
  if (other !== undefined) return `T3 read the project back at ${other}, not at ${setup.workspaceRoot}`
  if (read.roots.length === 0 && created === undefined) return `T3 named no folder for the project it made of ${setup.workspaceRoot}`
  return undefined
}

/** Why the project T3 made of the folder of `setup`, which it reads as of the repo `repoKey`, is no project of the repo of `setup`; undefined when it is one. */
function notOfRepo(setup: ProjectSetup, repoKey: string | null): string | undefined {
  if (isOfRepo(setup, repoKey)) return undefined
  return `${setup.workspaceRoot} holds something other than a checkout of ${setup.repoKey}: T3 reads ${repoKey === null ? 'no repo' : `a checkout of ${repoKey}`} there`
}

type ReadBack = { repoKey: string | null; roots: string[] }

/**
 * What T3 reads back of the project `projectId`: the repo key it names, read again after each of `waits` while it names
 * none, null when it never does, and the folder each read named.
 */
async function readBack($: EngineInterface, environmentId: string, projectId: string, waits: readonly number[]): Promise<ReadBack | { error: string }> {
  const roots: string[] = []
  const read = async (): Promise<ReadBack | { error: string }> => {
    const answer = await callT3($, 't3_project_read', { environmentId, projectId })
    if ('error' in answer) return answer
    const root = rootOf(answer.value)
    if (root !== undefined) roots.push(root)
    return { repoKey: repoKeyOf(answer.value), roots }
  }
  let last = await read()
  for (const wait of waits) {
    if ('error' in last || last.repoKey !== null) return last
    await $.clock.sleep(wait)
    last = await read()
  }
  return last
}

/**
 * Starts `message` in a new T3 Code thread titled `title` at `site`; the thread's link and its id when T3 gives one, or why
 * it did not start. `unanswered` when T3 gave no answer, so that the thread may have started all the same.
 */
export async function launchT3Thread(
  $: EngineInterface,
  site: ThreadSite & { projectId: string },
  title: string,
  message: string,
): Promise<{ thread: string; threadId?: string } | { error: string; unanswered?: true }> {
  const launched = await callT3($, 't3_thread_launch', {
    environmentId: site.environmentId,
    projectId: site.projectId,
    title,
    modelSelection: { instanceId: site.provider, model: site.model },
    ...(site.runtimeMode === undefined ? {} : { runtimeMode: site.runtimeMode }),
    message,
  })
  if ('error' in launched) return launched
  const { link, threadId } = launched.value
  const id = typeof threadId === 'string' ? { threadId } : {}
  return { thread: typeof link === 'string' ? link : (id.threadId ?? 'a new thread'), ...id }
}

/** Bounds the pages a lookup of a thread reads, as MAX_PROJECT_PAGES does for projects. */
const MAX_THREAD_PAGES = 20

/** How much earlier than a launch the clock of the machine that made its thread may stamp it, as in tools/ledger/t3-client.ts. */
const CLOCK_MARGIN_MS = 5 * 60_000

/** Whether T3 stamps `thread` as made before `at`, less the margin; one with no time it can read may be newer. */
const madeBefore = (thread: Record<string, unknown>, at: number | undefined): boolean =>
  at !== undefined && typeof thread.createdAt === 'string' && Date.parse(thread.createdAt) < at - CLOCK_MARGIN_MS

const isTitled = (thread: unknown): thread is Record<string, unknown> & { title: string } => isRecord(thread) && typeof thread.title === 'string'

/**
 * The thread titled exactly `title` in the project `projectId` on the machine `environmentId`, made from `at` on when it
 * is given, among those T3 lists, page by page, with a title that holds it: its link, or else its id, with its id when T3
 * gives one. A thread of that title that T3 does not stamp as older counts, so that no doubt leads to a second launch.
 * Null when T3 lists none; why not, when a page failed, gave no next cursor, or the pages run past the bound, as the
 * thread may be on a page T3 did not give, or when a page lists a thread whose title cannot be read, as it may be that
 * thread. Only a next cursor of null ends the list.
 */
export async function findT3Thread(
  $: EngineInterface,
  { environmentId, projectId, title, at }: { environmentId: string; projectId: string; title: string; at?: number },
): Promise<{ thread: string; threadId?: string } | { error: string } | null> {
  let cursor: number | undefined
  for (let page = 0; page < MAX_THREAD_PAGES; page++) {
    const listed = await callT3($, 't3_thread_list', { environmentId, projectId, titleContains: title, ...(cursor === undefined ? {} : { cursor }) })
    if ('error' in listed) return { error: listed.error }
    const { threads } = listed.value
    if (!Array.isArray(threads)) return { error: 't3_thread_list answered with no list of threads' }
    const found = threads.filter(isTitled).find(thread => thread.title === title && !madeBefore(thread, at))
    if (found !== undefined) {
      const id = typeof found.threadId === 'string' ? { threadId: found.threadId } : {}
      return { thread: typeof found.link === 'string' ? found.link : (id.threadId ?? `a T3 thread titled ${title}`), ...id }
    }
    if (!threads.every(isTitled)) return { error: 't3_thread_list answered with a thread whose title cannot be read' }
    if (!('nextCursor' in listed.value)) return { error: 't3_thread_list answered with no next cursor, so more threads may follow' }
    const { nextCursor } = listed.value
    if (nextCursor === null) return null
    if (!isCursor(nextCursor)) return { error: `t3_thread_list answered with a next cursor that is no whole number of 0 or more: ${JSON.stringify(nextCursor) ?? 'none'}` }
    cursor = nextCursor
  }
  return { error: `T3 listed more than ${MAX_THREAD_PAGES} pages of threads whose title holds ${title}` }
}

/** Renames the calling T3 Code thread, or `thread` on the machine `environmentId` when given; false outside T3 or on a failure. */
export async function renameT3Thread($: EngineInterface, title: string, thread?: { threadId: string; environmentId?: string }): Promise<boolean> {
  try {
    const { isError } = await $.mcp.call('t3-code', 't3_thread_update', { action: 'rename', ...thread, title })
    return !isError
  } catch {
    return false
  }
}

/**
 * Settles the T3 Code thread `threadId`, on the machine `environmentId` when given, which T3 does at the end of the
 * thread's turn when it is the calling one; why not, outside T3 or on a failure.
 */
export async function settleT3Thread($: EngineInterface, threadId: string, environmentId?: string): Promise<{ settled: true } | { error: string }> {
  try {
    const { content, isError } = await $.mcp.call('t3-code', 't3_thread_organize', { action: 'settle', threadId, ...(environmentId === undefined ? {} : { environmentId }) })
    if (!isError) return { settled: true }
    const detail = content.flatMap(block => (block.type === 'text' && block.text.trim() !== '' ? [block.text.trim()] : [])).join(' ')
    return { error: detail === '' ? 't3_thread_organize answered with an error' : `t3_thread_organize answered with an error: ${detail}` }
  } catch (error) {
    return { error: message(error) }
  }
}

function jsonText(content: unknown): unknown {
  const first: unknown = Array.isArray(content) ? content[0] : undefined
  if (typeof first !== 'object' || first === null || !('text' in first) || typeof first.text !== 'string') return undefined
  try {
    return JSON.parse(first.text)
  } catch {
    return undefined
  }
}

/** The id of the calling T3 Code thread, from t3_thread_list; why there is none outside T3, outside a thread, or on a failure. */
export async function findCurrentT3Thread($: EngineInterface): Promise<{ thread: string } | { error: string }> {
  try {
    const listed: { isError?: boolean; structuredContent?: unknown; content?: unknown } = await $.mcp.call('t3-code', 't3_thread_list', { limit: 1 })
    if (listed.isError) return { error: 't3_thread_list answered with an error' }
    // A client may drop structuredContent; T3 also sends the same result as a JSON text block.
    const list = listed.structuredContent ?? jsonText(listed.content)
    const thread = typeof list === 'object' && list !== null && 'currentThreadId' in list ? list.currentThreadId : undefined
    return typeof thread === 'string' ? { thread } : { error: 't3_thread_list names no calling thread' }
  } catch (error) {
    return { error: `t3-code could not list the threads: ${message(error)}` }
  }
}

/** The id of the calling T3 Code thread, from t3_thread_list; undefined outside T3, outside a thread, or on a failure. */
export async function currentT3ThreadId($: EngineInterface): Promise<string | undefined> {
  const found = await findCurrentT3Thread($)
  return 'thread' in found ? found.thread : undefined
}

/**
 * Queues `text` in a fresh run of the T3 Code thread `threadId`, which T3 starts once the thread's turn ends; why not,
 * outside T3 or on a failure.
 */
export async function queueInFreshT3Run($: EngineInterface, threadId: string, text: string): Promise<{ queued: true } | { error: string }> {
  try {
    const { content, isError, structuredContent } = await $.mcp.call('t3-code', 't3_thread_send', { threadId, message: text, mode: 'queue', freshContext: true })
    if (!isError) return { queued: true }
    const detail = content
      .flatMap(block => (block.type === 'text' && block.text.trim() !== '' ? [block.text.trim()] : []))
      .join(' ')
    const structured = isRecord(structuredContent) && typeof structuredContent.message === 'string' ? structuredContent.message.trim() : ''
    const parsedDetail = structured === '' ? parsed(detail) : undefined
    const parsedMessage = isRecord(parsedDetail) && typeof parsedDetail.message === 'string' ? parsedDetail.message.trim() : ''
    const parts = structured !== ''
      ? detail !== '' && detail !== structured ? [structured, detail] : [structured]
      : [parsedMessage !== '' ? parsedMessage : detail].filter(part => part !== '')
    const reason = parts.join(': ')
    return { error: reason !== '' ? `t3_thread_send answered with an error: ${reason}` : 't3_thread_send answered with an error' }
  } catch (error) {
    return { error: message(error) }
  }
}

/** Queues `message` in the T3 Code thread `threadId`, on the machine `environmentId` when given; false outside T3 or on a failure. */
export async function sendToT3Thread($: EngineInterface, threadId: string, message: string, environmentId?: string): Promise<boolean> {
  try {
    const { isError } = await $.mcp.call('t3-code', 't3_thread_send', { threadId, ...(environmentId === undefined ? {} : { environmentId }), mode: 'queue', message })
    return !isError
  } catch {
    return false
  }
}

/** Takes the settle off the calling T3 Code thread, so a task started in it after a retire keeps it active; false outside T3 or on a failure. */
export async function unsettleT3Thread($: EngineInterface): Promise<boolean> {
  try {
    const { isError } = await $.mcp.call('t3-code', 't3_thread_organize', { action: 'unsettle' })
    return !isError
  } catch {
    return false
  }
}

import type { EngineInterface } from 'claude-code'

import { ledgerJson, message, relayedGo, type DispatchPick, type DispatchTask } from './cli'

type T3Answer = { value: Record<string, unknown> } | { error: string }

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** The JSON object a T3 Code tool answers with, or its error. */
export async function callT3($: EngineInterface, tool: string, args: Record<string, unknown>): Promise<T3Answer> {
  try {
    const { content, isError, structuredContent } = await $.mcp.call('t3-code', tool, args)
    const text = content.find(block => block.type === 'text')?.text ?? ''
    const value = structuredContent ?? parsed(text)
    if (isError) return { error: isRecord(value) && typeof value.message === 'string' ? value.message : text || `${tool} failed` }
    return isRecord(value) ? { value } : { error: `${tool} answered with no JSON object` }
  } catch (error) {
    return { error: message(error) }
  }
}

type LiveProject = { id: string; repoKey: string | null; workspaceRoot?: string }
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

function liveProject(project: unknown): LiveProject[] {
  if (!isRecord(project) || typeof project.id !== 'string' || project.id === '') return []
  const identity = project.repositoryIdentity
  const key = isRecord(identity) && typeof identity.canonicalKey === 'string' && identity.canonicalKey !== '' ? identity.canonicalKey.toLowerCase() : null
  const root = typeof project.workspaceRoot === 'string' && project.workspaceRoot !== '' ? project.workspaceRoot : undefined
  return [{ id: project.id, repoKey: key, ...(root === undefined ? {} : { workspaceRoot: root }) }]
}

/** Bounds the pages read, so that a server whose next cursor never ends cannot keep the hook waiting. */
const MAX_PROJECT_PAGES = 20

/**
 * Every project T3 lists for `target`, page by page; a page that fails ends the list with the projects before it. T3's
 * cursor is a whole number of 0 or more, and its next cursor is null or missing on the last page.
 */
async function liveProjects($: EngineInterface, target: { environmentId?: string }): Promise<LiveProject[]> {
  const projects: LiveProject[] = []
  let cursor: number | undefined
  for (let page = 0; page < MAX_PROJECT_PAGES; page++) {
    const answer = await callT3($, 't3_project_list', { ...target, limit: 100, ...(cursor === undefined ? {} : { cursor }) })
    if ('error' in answer || !Array.isArray(answer.value.projects)) break
    projects.push(...answer.value.projects.flatMap(liveProject))
    const next = answer.value.nextCursor
    if (typeof next !== 'number' || !Number.isInteger(next) || next < 0) break
    cursor = next
  }
  return projects
}

/** `target` names a linked environment; none is this machine's. A call that fails leaves its busy count unknown or its projects out. */
async function liveEnvironment($: EngineInterface, target: { environmentId?: string }): Promise<LiveEnvironment> {
  const [threads, projects] = await Promise.all([
    callT3($, 't3_thread_list', { ...target, allProjects: true, statuses: BUSY_STATUSES, limit: 1 }),
    liveProjects($, target),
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

/** Where launchT3Thread starts a thread: a picked machine, or this one, where with no runtime mode set T3 uses its default. */
export type LaunchSite = Omit<DispatchPick, 'here' | 'runtimeMode'> & { runtimeMode?: string }

/**
 * Starts `/ledger:go <slug>@<key> --here` in a new T3 Code thread on the picked machine; the thread's link and its id when
 * T3 gives one, or why it did not start. A bare `go <slug>` would make the model there run /ledger:go, which picks a
 * machine again and can send the task on; a slug without its repo could start a task of the same slug in another repo there.
 */
export async function launchT3Thread(
  $: EngineInterface,
  site: LaunchSite,
  task: DispatchTask,
  from?: string,
): Promise<{ thread: string; threadId?: string } | { error: string }> {
  const launched = await callT3($, 't3_thread_launch', {
    environmentId: site.environmentId,
    projectId: site.projectId,
    title: task.slug,
    modelSelection: { instanceId: site.provider, model: site.model },
    ...(site.runtimeMode === undefined ? {} : { runtimeMode: site.runtimeMode }),
    message: relayedGo(task, from),
  })
  if ('error' in launched) return launched
  const { link, threadId } = launched.value
  const id = typeof threadId === 'string' ? { threadId } : {}
  return { thread: typeof link === 'string' ? link : (id.threadId ?? 'a new thread'), ...id }
}

/** Renames the calling T3 Code thread, whose title /rename leaves as it was; false outside T3 or on a failure. */
export async function renameT3Thread($: EngineInterface, title: string): Promise<boolean> {
  try {
    const { isError } = await $.mcp.call('t3-code', 't3_thread_update', { action: 'rename', title })
    return !isError
  } catch {
    return false
  }
}

/**
 * Settles the T3 Code thread `threadId`, which T3 does at the end of the thread's turn when it is the calling one; false
 * outside T3 or on a failure.
 */
export async function settleT3Thread($: EngineInterface, threadId: string): Promise<boolean> {
  try {
    const { isError } = await $.mcp.call('t3-code', 't3_thread_organize', { action: 'settle', threadId })
    return !isError
  } catch {
    return false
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

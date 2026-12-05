import type { EngineInterface } from 'claude-code'

import { ledgerJson } from './cli'
import { callT3, isRecord } from './t3'

/** Bounds the pages read per machine, so that a server whose next cursor never ends cannot keep the command waiting. */
const MAX_THREAD_PAGES = 10
const RECENT_MS = 24 * 60 * 60_000
const QUIET_AFTER_MS = 30 * 60_000

const ACTIVE = new Set(['running', 'starting', 'preparing', 'queued'])
const FINISHED = new Set(['completed', 'idle'])
const FAILED = new Set(['failed', 'interrupted', 'cancelled', 'rolled_back'])

type Section = 'needs' | 'running' | 'finished'
type Machine = { name: string; environmentId?: string; here: boolean }
type Thread = { threadId: string; link: string; status: string; updatedAt: number; blockedOnThreadWait: boolean }
type TaskRow = { slug: string; thread?: string; environment?: string; stage?: string; pr?: string | number; parent?: { slug: string }; next?: string }
type Shown = { machine: Machine; thread: Thread; section: Section; state: string; task?: TaskRow }
type MachineThreads = { machine: Machine; threads: Thread[]; current?: string; cut: boolean; pageError?: string } | { machine: Machine; error: string }

const oneLine = (text: string): string => text.trim().split(/\s*\n\s*/).join(' ')
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

function threadOf(item: unknown): Thread[] {
  if (!isRecord(item) || item.relationshipToParent != null) return []
  const { threadId, link, title, status, updatedAt } = item
  if (!nonEmpty(threadId)) return []
  return [
    {
      threadId,
      link: nonEmpty(link) ? link : nonEmpty(title) ? title : threadId,
      status: typeof status === 'string' ? status : 'unknown',
      updatedAt: typeof updatedAt === 'string' ? Date.parse(updatedAt) : NaN,
      blockedOnThreadWait: item.blockedOnThreadWait === true,
    },
  ]
}

/** Every unsettled top-level thread of `machine`; this machine is asked with no environment, so that T3 names the calling thread. */
async function machineThreads($: EngineInterface, machine: Machine): Promise<MachineThreads> {
  const threads: Thread[] = []
  const seen = new Set<string>()
  let current: string | undefined
  let cursor: unknown
  const target = machine.here ? {} : { environmentId: machine.environmentId }
  for (let page = 0; page < MAX_THREAD_PAGES; page++) {
    const answer = await callT3($, 't3_thread_list', { ...target, allProjects: true, includeSubagents: false, settled: false, limit: 100, ...(cursor == null ? {} : { cursor }) })
    if ('error' in answer) return page === 0 ? { machine, error: answer.error } : { machine, threads, current, cut: false, pageError: answer.error }
    if (page === 0 && nonEmpty(answer.value.currentThreadId)) current = answer.value.currentThreadId
    // A thread that moves between two page reads is listed on both pages.
    for (const thread of Array.isArray(answer.value.threads) ? answer.value.threads.flatMap(threadOf) : []) {
      if (!seen.has(thread.threadId)) threads.push(thread)
      seen.add(thread.threadId)
    }
    cursor = answer.value.nextCursor
    if (cursor == null) return { machine, threads, current, cut: false }
  }
  return { machine, threads, current, cut: true }
}

const REQUEST_LIST_KEYS = ['requestIds', 'ids', 'requests', 'items']

function firstRequestId(answer: Record<string, unknown>): string | undefined {
  const listed = REQUEST_LIST_KEYS.map(key => answer[key]).find(Array.isArray) ?? Object.values(answer).find(Array.isArray) ?? []
  for (const entry of listed) {
    if (nonEmpty(entry)) return entry
    if (isRecord(entry) && nonEmpty(entry.requestId)) return entry.requestId
    if (isRecord(entry) && nonEmpty(entry.id)) return entry.id
  }
  return undefined
}

function questionOf(request: Record<string, unknown>): string {
  const questions = request.questions
  const first: unknown = Array.isArray(questions) ? questions[0] : undefined
  const candidates = [request.question, isRecord(first) ? first.question : undefined, request.header, request.prompt, request.text]
  const found = candidates.find(nonEmpty)
  return found === undefined ? 'a question' : oneLine(found)
}

/** T3 lists questions only; a waiting thread with none most likely waits on an approval, which it does not list. */
async function waitingState($: EngineInterface, threadId: string, environmentId: string | undefined): Promise<string> {
  const target = { threadId, ...(environmentId === undefined ? {} : { environmentId }) }
  const listed = await callT3($, 't3_pending_request', { action: 'list', ...target })
  if ('error' in listed) return 'waiting for you'
  const requestId = firstRequestId(listed.value)
  if (requestId === undefined) return 'probably a permission prompt'
  const read = await callT3($, 't3_pending_request', { action: 'read', ...target, requestId })
  return `waiting for you: ${'error' in read ? 'a question' : questionOf(read.value)}`
}

function quietFor(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h`
}

async function stateOf($: EngineInterface, thread: Thread, environmentId: string | undefined, now: number): Promise<{ section: Section; state: string }> {
  const { status, updatedAt } = thread
  if (status === 'waiting') return { section: 'needs', state: await waitingState($, thread.threadId, environmentId) }
  if (FAILED.has(status)) return { section: 'needs', state: status === 'failed' ? 'failed' : `failed: ${status.replaceAll('_', ' ')}` }
  if (FINISHED.has(status)) return { section: 'finished', state: 'finished' }
  if (!ACTIVE.has(status)) return { section: 'running', state: status.replaceAll('_', ' ') }
  if (thread.blockedOnThreadWait) return { section: 'running', state: 'running, waiting on another thread' }
  return now - updatedAt > QUIET_AFTER_MS ? { section: 'needs', state: `quiet for ${quietFor(now - updatedAt)}` } : { section: 'running', state: 'running' }
}

/** Old threads drop off, but one that waits, failed or went quiet needs the operator however long ago it stopped. */
const kept = ({ status, updatedAt, blockedOnThreadWait }: Thread, now: number): boolean =>
  now - updatedAt <= RECENT_MS || status === 'waiting' || FAILED.has(status) || (ACTIVE.has(status) && !blockedOnThreadWait)

/**
 * A task recorded in a thread of this id: one on the machine's environment first, else one with no environment. When T3
 * does not name this machine's environment, any environment but a linked machine's may be this machine's.
 */
const taskOf = (tasks: TaskRow[], threadId: string, { environmentId }: Machine, linkedIds: Set<string>): TaskRow | undefined => {
  const inThread = tasks.filter(row => row.thread === threadId)
  return (
    inThread.find(row => environmentId !== undefined && row.environment === environmentId) ??
    inThread.find(row => !row.environment || (environmentId === undefined && !linkedIds.has(row.environment)))
  )
}

function taskDetails({ slug, parent, stage, pr, next }: TaskRow): string {
  const facts = [`Task ${slug}`, ...(parent ? [`under ${parent.slug}`] : []), ...(stage ? [`stage ${stage}`] : []), ...(pr ? [`PR ${pr}`] : [])]
  const nextStep = next ? oneLine(next) : ''
  return ` ${facts.join(', ')}.${nextStep ? ` Next: ${nextStep}` : ''}`
}

function shownLine({ machine, thread, section, state, task }: Shown): string {
  const head = `- ${machine.name}: ${thread.link} — `
  if (section === 'finished') return `${head}${state}${task ? `, task ${task.slug}` : ''}.`
  return `${head}${state}${/[.?!]$/.test(state) ? '' : '.'}${task ? taskDetails(task) : ''}`
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`

const SECTIONS: [Section, string][] = [
  ['needs', 'Needs you'],
  ['running', 'Running'],
  ['finished', 'Finished'],
]

export async function statusText($: EngineInterface): Promise<string> {
  const now = await $.clock.now()
  const linksCall = callT3($, 't3_environment_links', {})
  // One bin/ledger at a time: with no packages installed, each run starts npm ci in the same folder.
  const listed = await ledgerJson<{ tasks: TaskRow[] }>($, ['list', '--no-pr-check'])
  const hosts = await ledgerJson<{ hosts: { host: string; environment?: string }[] }>($, ['hosts'])
  const links = await linksCall
  const hostOf = new Map(hosts.ok ? hosts.hosts.flatMap(({ host, environment }) => (environment ? [[environment, host] as const] : [])) : [])
  const notes: string[] = []
  const unchecked: string[] = []
  if (!listed.ok) notes.push(`Could not read the task list: ${listed.error}`)

  const hereId = 'value' in links && nonEmpty(links.value.environmentId) ? links.value.environmentId : undefined
  const here: Machine = { name: (hereId && hostOf.get(hereId)) || 'this machine', environmentId: hereId, here: true }
  const linked = ('value' in links && Array.isArray(links.value.links) ? links.value.links : []).filter(
    (link): link is Record<string, unknown> & { environmentId: string } => isRecord(link) && nonEmpty(link.environmentId) && link.environmentId !== hereId,
  )
  const linkedIds = new Set(linked.map(({ environmentId }) => environmentId))
  const reachable: Machine[] = []
  const offline: string[] = []
  if ('error' in links) {
    unchecked.push(`Could not list the other machines (${links.error}), so this shows this machine only.`)
  } else {
    for (const link of linked) {
      const name = hostOf.get(link.environmentId) ?? (nonEmpty(link.label) ? link.label : 'a linked machine')
      if (link.status === 'reachable') reachable.push({ name, environmentId: link.environmentId, here: false })
      else offline.push(`- ${name} is offline${link.status === 'unreachable' || !nonEmpty(link.status) ? '' : ` (its link is ${link.status})`}.`)
    }
  }

  const answered = await Promise.all([here, ...reachable].map(machine => machineThreads($, machine)))
  const tasks = listed.ok ? listed.tasks : []
  const shown: Shown[] = []
  for (const result of answered) {
    const { machine } = result
    if ('error' in result) {
      unchecked.push(`Could not list the threads on ${machine.name}: ${result.error}`)
      continue
    }
    if (result.pageError !== undefined) unchecked.push(`The thread list for ${machine.name} is incomplete: ${result.pageError}`)
    if (result.cut) unchecked.push(`${machine.name} had more threads than ${MAX_THREAD_PAGES} pages; the rest are not listed.`)
    const threads = result.threads.filter(thread => !(machine.here && thread.threadId === result.current) && kept(thread, now))
    shown.push(
      ...(await Promise.all(
        threads.map(async thread => ({ machine, thread, ...(await stateOf($, thread, machine.environmentId, now)), task: taskOf(tasks, thread.threadId, machine, linkedIds) })),
      )),
    )
  }
  shown.sort((a, b) => (b.thread.updatedAt || 0) - (a.thread.updatedAt || 0))

  const count = (section: Section) => shown.filter(each => each.section === section).length
  const blocks: string[][] = []
  if (unchecked.length > 0) blocks.push(unchecked)
  else if (count('needs') === 0) blocks.push(['Nothing needs you right now.'])
  for (const [section, heading] of SECTIONS) {
    const sectionLines = shown.filter(each => each.section === section).map(shownLine)
    if (sectionLines.length > 0) blocks.push([heading, ...sectionLines])
  }
  if (offline.length > 0) blocks.push(['Offline', ...offline])
  if (notes.length > 0) blocks.push(notes)
  const machines = answered.filter(result => result.machine.here || !('error' in result)).length
  blocks.push([`${plural(count('needs'), 'needs you', 'need you')}, ${count('running')} running, ${count('finished')} finished on ${plural(machines, 'machine', 'machines')}.`])
  return blocks.map(block => block.join('\n')).join('\n\n')
}

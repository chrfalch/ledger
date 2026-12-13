import type { EngineInterface } from 'claude-code'

import { ledgerJson } from './cli'
import { readSession, type Session } from './session'
import type { NamedTask } from './shell'
import { callT3, environmentLinks, isRecord, renameT3Thread } from './t3'

/** A T3 thread, on the machine of the T3 environment `environment`. */
export type ThreadAt = { thread: string; environment: string }

/** The longest each call of the title work may take: one that answers later counts as failed, and the work goes on. */
const CALL_MS = 5_000

/** `<thread>@<environment>`, as the `from` of a parent's run writes it. */
export function threadAt(text: string): ThreadAt | undefined {
  const at = text.lastIndexOf('@')
  return at > 0 && at < text.length - 1 ? { thread: text.slice(0, at), environment: text.slice(at + 1) } : undefined
}

/** The timer that calls `expire` once CALL_MS have passed; undefined when the clock cannot set one. */
async function callLimit($: EngineInterface, expire: () => void) {
  try {
    return await $.clock.after(CALL_MS, expire)
  } catch {
    return undefined
  }
}

/** What `call` gives, or undefined once CALL_MS have passed. */
export async function within<T>($: EngineInterface, call: () => Promise<T>): Promise<T | undefined> {
  let expire = () => {}
  const expired = new Promise<undefined>(resolve => (expire = () => resolve(undefined)))
  const timer = await callLimit($, expire)
  // A clock that cannot time the call, as in a test that mocks none, leaves it to take as long as it takes.
  if (timer === undefined) return call()
  try {
    return await Promise.race([call(), expired])
  } finally {
    try {
      timer.cancel()
    } catch {}
  }
}

/**
 * The session's own T3 thread, from T3CODE_THREAD_ID; null outside T3, where it is not set. Undefined when the read fails
 * or takes too long, as the session may then run in T3 all the same.
 */
async function ownThread($: EngineInterface): Promise<string | null | undefined> {
  try {
    const read = await within($, async () => ({ thread: await $.env.get('T3CODE_THREAD_ID') }))
    if (read === undefined) return undefined
    return read.thread === undefined || read.thread === '' ? null : read.thread
  } catch {
    return undefined
  }
}

/** The session in `folder`, as readSession reads it; undefined once CALL_MS have passed. */
export function sessionWithin($: EngineInterface, folder: string): Promise<Session | undefined> {
  return within($, () => readSession($, folder, CALL_MS))
}

/**
 * The title `ledger task title` computes for the thread `at`; undefined for a thread that no one task records, and unless
 * the run exits 0 with a whole answer.
 */
async function computedTitle($: EngineInterface, { thread, environment }: ThreadAt): Promise<string | undefined> {
  const titled = await within($, () => ledgerJson<{ slug?: unknown; title?: unknown }>($, ['task', 'title', '--thread', thread, '--environment', environment], CALL_MS))
  return titled?.ok === true && typeof titled.slug === 'string' && typeof titled.title === 'string' ? titled.title : undefined
}

/** Gives the thread `target` names `title` when T3 shows another; a thread whose title T3 cannot read is left as it is. */
async function showTitle($: EngineInterface, target: { threadId: string; environmentId?: string }, title: string): Promise<void> {
  const read = await within($, () => callT3($, 't3_thread_read', { ...target, limit: 1, runLimit: 1 }))
  const shown = read !== undefined && 'value' in read && isRecord(read.value.thread) ? read.value.thread.title : undefined
  if (typeof shown === 'string' && shown !== title) await within($, () => renameT3Thread($, title, target))
}

/**
 * Gives the thread `at` the title `ledger task title` computes for it. A read that fails renames nothing, so no wait ends
 * on a store that could not be read, and nor does a thread that no one task records.
 */
async function retitle($: EngineInterface, at: ThreadAt, here: string): Promise<void> {
  const title = await computedTitle($, at)
  if (title !== undefined) await showTitle($, { threadId: at.thread, ...(at.environment === here ? {} : { environmentId: at.environment }) }, title)
}

/**
 * The thread of the parent's run that started the task `named`: the task with its slug that the session in its folder
 * lists, or else in the main checkout of that folder's repo, as a linked worktree lists only its own; with no slug, the
 * folder's own task. Undefined for a task no parent's run started, and when a read fails.
 */
async function startedBy($: EngineInterface, { folder, slug }: NamedTask): Promise<ThreadAt | undefined> {
  const named = (session: Session | undefined) =>
    slug === undefined ? (session?.own === true && session.ledgers.length === 1 ? session.ledgers[0] : undefined) : session?.ledgers.find(ledger => ledger.slug === slug)
  const here = await sessionWithin($, folder)
  let task = named(here)
  if (task === undefined && slug !== undefined && here?.main !== undefined && here.main !== here.folder) task = named(await sessionWithin($, here.main))
  const by = task?.startedBy
  return by?.environment === undefined ? undefined : { thread: by.thread, environment: by.environment }
}

/** startedBy in T3 alone, so that a session outside it, or one that cannot tell, reads nothing. */
export async function startedByOf($: EngineInterface, task: NamedTask): Promise<ThreadAt | undefined> {
  return typeof (await ownThread($)) === 'string' ? startedBy($, task) : undefined
}

// One chain for all the title work of the session, so that a read that ends late never renames after a newer one.
let titling: Promise<void> = Promise.resolve()
const queued = new Set<string>()

/**
 * Runs `work` once the title work before it has ended, so that no hook waits on it. A `key` already queued, and not yet
 * started, is not queued again: that work reads the store when it starts.
 */
function later($: EngineInterface, key: string, work: () => Promise<void>): void {
  if (queued.has(key)) return
  queued.add(key)
  titling = titling
    .then(() => {
      queued.delete(key)
      return work()
    })
    .catch(() => {})
  // An engine that keeps no session up for it leaves the work to run as long as the process does.
  try {
    $.session.waitUntil(titling)
  } catch {}
}

/**
 * Gives the session's own thread `thread` the title `ledger task title` computes for it on this machine's environment;
 * with no environment known, as when links are off, nothing.
 */
async function titleOwnThread($: EngineInterface, thread: string): Promise<void> {
  const here = (await within($, () => environmentLinks($)))?.here
  if (here !== undefined) await retitle($, { thread, environment: here }, here)
}

const threadTitle = { plugin: 'ledger-t3', key: 'threadTitle' } as const

/**
 * Gives the calling thread `title`, once per session and title, for a session that knows no thread of its own. A rename
 * that fails, or takes too long, leaves the title to the next one.
 */
async function titleCallingThread($: EngineInterface, title: string): Promise<void> {
  const sessionId = await $.session.id()
  const { value: last } = await $.state.get(threadTitle)
  if (last?.sessionId === sessionId && last.title === title && last.renamed) return
  await $.state.set(threadTitle, { sessionId, title, renamed: (await within($, () => renameT3Thread($, title))) === true })
}

/** What gives the session's title: the newest one, which the next title work of the session's own thread takes. */
let sessionTitle: (() => Promise<string | undefined>) | undefined

/**
 * Titles the session's own thread, after the title work before it, so that no hook waits on it. In T3 the thread takes
 * the title `ledger task title` computes for it, which shows a parent's waits. Outside T3, where the session knows no
 * thread of its own, the calling thread takes the session's title (D43) that `title` gives, once per session and title.
 * A session that cannot tell whether it runs in T3 renames nothing.
 */
export function titleOwnThreadLater($: EngineInterface, title?: () => Promise<string | undefined>): void {
  if (title !== undefined) sessionTitle = title
  later($, 'own', async () => {
    const titled = sessionTitle
    sessionTitle = undefined
    const thread = await ownThread($)
    if (typeof thread === 'string') await titleOwnThread($, thread)
    else if (thread === null && titled !== undefined) {
      const named = await titled()
      if (named !== undefined) await titleCallingThread($, named)
    }
  })
}

/** Retitles the thread `find` names, after the title work before it; in T3 alone, so that a session outside it, or one that cannot tell, reads nothing. */
function retitleLater($: EngineInterface, key: string, find: () => Promise<ThreadAt | undefined>): void {
  later($, key, async () => {
    if (typeof (await ownThread($)) !== 'string') return
    const here = (await within($, () => environmentLinks($)))?.here
    if (here === undefined) return
    const at = await find()
    if (at !== undefined) await retitle($, at, here)
  })
}

/** Retitles `at`, after the title work before it. */
export function titleThreadLater($: EngineInterface, at: ThreadAt): void {
  retitleLater($, `${at.thread}@${at.environment}`, async () => at)
}

/** Retitles the thread of the parent's run that started `task`, after the title work before it. */
export function titleStartedByLater($: EngineInterface, task: NamedTask): void {
  retitleLater($, `started by ${task.slug ?? ''}@${task.folder}`, () => startedBy($, task))
}

/**
 * Retitles the session's own thread, which may be a parent's, and the thread of the parent's run that started the
 * session's own task, after the title work before them.
 */
export function titleThreadsLater($: EngineInterface): void {
  titleOwnThreadLater($)
  retitleLater($, 'started by', async () => startedBy($, { folder: await $.session.cwd() }))
}

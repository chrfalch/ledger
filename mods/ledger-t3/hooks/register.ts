import type { EngineInterface, PluginState, Register } from 'claude-code'

import { dropClearPicked, endClearAsked, noteClearAsked, takeClearPicked, takeRelayedClear } from './clear-point'
import { message } from './cli'
import {
  answerQuickOffer,
  approveAnswer,
  approveRelayedHere,
  dropApproval,
  endGoRun,
  endLaunchMarks,
  forgetPicks,
  goRunOf,
  holdsStartId,
  noteQuickThread,
  offerWritten,
  ownLaunchRefusal,
  quickOfferShown,
  RELAYED_HERE,
  relayedHere,
  startsTask,
  takeGoStart,
  takeGoToken,
  takeQuickStart,
  takeSelfLaunch,
  t3Thread,
} from './dispatch'
import {
  askedParentMessage,
  childQuestionMessage,
  CONTINUE_TYPED,
  CONTINUE_TYPED_FALLBACK,
  DEPLOY_IN_T3,
  DISPATCH_FIELD,
  DISPATCH_IN_T3,
  DISPATCH_NEW_THREAD_IN_T3,
  goCheckFailedMessage,
  HELP_IN_T3,
  instructionLeftOutMessage,
  isQuickWork,
  LAUNCH_FROM_SUBAGENT,
  NEW_THREAD_FIELD,
  newTaskNotQueuedMessage,
  notQueuedInT3Message,
  PARENT_RUN_FIELD,
  parentRunInT3,
  prWatchInstruction,
  queuedByMessage,
  queueInstruction,
  QUICK_IN_T3,
  QUICK_LAUNCH_REFUSED,
  QUICK_MACHINE_FIELD,
  quickNotStartedMessage,
  START_LINE_REFUSED,
  statusFailedMessage,
  UNTRACKED_TASK_LAUNCH,
} from './instructions'
import { readSession, type Session } from './session'
import { carriesStart, fieldOfEach, scriptCarriesStart } from './send-guard'
import { endedByScript, endedTask, isLedgerClaim, runsDispatchPick, runsLedgerTaskPr, type NamedTask } from './shell'
import { statusText } from './status'
import {
  currentT3ThreadId,
  environmentLinks,
  findCurrentT3Thread,
  isRecord,
  liveFileFresh,
  queueInFreshT3Run,
  readLiveMachines,
  sendToT3Thread,
  settleT3Thread,
  unsettleT3Thread,
} from './t3'
import { sessionWithin, startedByOf, within, titleOwnThreadLater, titleStartedByLater, titleThreadLater, titleThreadsLater } from './title'

// The ledger mod's state, which this mod reads and may not write. The ledger mod's types describe it as the add-on contract.
const ledgerArmed = { plugin: 'ledger', key: 'armed' } as const
const ledgerTitled = { plugin: 'ledger', key: 'titled' } as const

type Arm = PluginState['ledger']['armed']

/** A typed /ledger:next or /ledger:go: nothing starts its new session, so T3 may queue `go <slug>` for it. */
const typedSwitch = (arm: Arm | undefined): arm is Extract<Arm, { mode: 'next' | 'go' }> => (arm?.mode === 'next' || arm?.mode === 'go') && arm.typed === true

async function armed($: EngineInterface): Promise<Arm | undefined> {
  return (await $.state.get(ledgerArmed)).value
}

/** Queues `go <slug>` in a fresh run of the calling T3 Code thread, as the model is told to; the log line why not, outside a thread or on a failure. */
async function queueGo($: EngineInterface, slug: string): Promise<string | undefined> {
  const found = await findCurrentT3Thread($)
  if ('error' in found) return notQueuedInT3Message(slug, found.error)
  const sent = await queueInFreshT3Run($, found.thread, `go ${slug}`)
  return 'error' in sent ? notQueuedInT3Message(slug, sent.error, found.thread) : undefined
}

/**
 * Queues `go <slug>` for a typed /ledger:go of an existing task; whether it did. A typed go it does not queue gets a log
 * line why, as nothing else would show that the session waits for someone to type it.
 */
async function continueTypedGo($: EngineInterface, arm: Arm): Promise<boolean> {
  if (!typedSwitch(arm) || arm.mode !== 'go') return false
  const why = 'isNew' in arm ? newTaskNotQueuedMessage(arm.slug) : await queueGo($, arm.slug)
  if (why !== undefined) await log($, why)
  return why === undefined
}

async function log($: EngineInterface, line: string): Promise<void> {
  try {
    await $.ui.log(line)
  } catch {}
  await trace($, line)
}

/** The write of the log file this module queued last, which the next one waits for. */
let traced = Promise.resolve()

/**
 * Appends `line`, after its ISO time and a tab, to ~/.claude/ledger-t3.log, which outlives the session that wrote it. The
 * engine's fs cannot append, so every line rewrites the whole file: this session's lines are written one at a time, but a
 * line another session writes between a read and its write is lost. A line that cannot be kept is dropped. Only a missing
 * file starts empty, so a read that fails cannot wipe the log; the newest TRACE_LINES lines of the file are kept.
 */
function trace($: EngineInterface, line: string): Promise<void> {
  traced = traced.then(() => appendTrace($, line))
  return traced
}

async function appendTrace($: EngineInterface, line: string): Promise<void> {
  try {
    const home = await $.env.get('HOME')
    if (home === undefined) return
    const file = `${home}/.claude/ledger-t3.log`
    // A refused read must leave the file alone, and a message that names ENOENT is no proof that the file is missing.
    const text = (await $.fs.exists(file)) ? await $.fs.read(file) : ''
    const lines = `${text}\n${new Date(await $.clock.now()).toISOString()}\t${line}`.split('\n').filter(Boolean)
    await $.fs.write(file, `${lines.slice(-TRACE_LINES).join('\n')}\n`)
  } catch {}
}

const TRACE_LINES = 1000

/** The title the ledger mod last gave this session, which the thread follows. */
async function followedTitle($: EngineInterface): Promise<string | undefined> {
  const { value } = await $.state.get(ledgerTitled)
  return value && value.sessionId === (await $.session.id()) ? value.title : undefined
}

/**
 * The title of the task `slug` that the session claimed, as the session lists it, or else the main checkout, as a linked
 * worktree's session lists only its own task; the bare slug when neither lists it.
 */
async function claimedTitle($: EngineInterface, slug: string): Promise<string> {
  const listed = (session: Session | undefined) => session?.ledgers.find(ledger => ledger.slug === slug)?.title
  const here = await sessionWithin($, await $.session.cwd())
  let title = listed(here)
  if (title === undefined && here?.main !== undefined && here.main !== here.folder) title = listed(await sessionWithin($, here.main))
  return title ?? slug
}

type Questions = Parameters<typeof childQuestionMessage>[3]

/**
 * Where a question went: the parent's thread, or the operator's box. A box that came after a relay attempt has the
 * reason to log; one for a task no parent's run started has none, as it never was a relay.
 */
type ParentAsk = { relayed: true; thread: string; slug: string } | { relayed: false; reason?: string }

/**
 * How far a relay got, so a time limit can say where it hit. Before the session's T3 thread is known the question may be
 * no relay at all, so nothing is logged then.
 */
type RelayProgress = { stage: 'thread' | 'lookup' | 'found' | 'sending'; expired: boolean }

/**
 * Sends the questions of the question box of the session's own task to its parent, at the address `ledger session` gives
 * a task with a parent signal, which answers them for the operator. No send starts once `progress` has expired, as the
 * box shows by then.
 */
async function askParent($: EngineInterface, questions: Questions, progress: RelayProgress): Promise<ParentAsk> {
  try {
    const thisThread = await $.env.get('T3CODE_THREAD_ID')
    if (thisThread === undefined || thisThread === '') return { relayed: false }
    progress.stage = 'lookup'
    const session = await readSession($, await $.session.cwd())
    const task = session?.own === true && session.ledgers.length === 1 ? session.ledgers[0] : undefined
    const parent = task?.parentAddress
    if (task === undefined || parent === undefined || parent.thread === thisThread) return { relayed: false }
    progress.stage = 'found'
    const here = (await environmentLinks($))?.here
    // Unknown links leave the environment in: a send to this machine by its id beats one to the wrong machine.
    const elsewhere = parent.environment !== here ? parent.environment : undefined
    const text = childQuestionMessage(task.slug, thisThread, here, questions)
    if (progress.expired) return { relayed: false }
    progress.stage = 'sending'
    const sent = await sendToT3Thread($, parent.thread, text, elsewhere)
    return sent ? { relayed: true, thread: parent.thread, slug: task.slug } : { relayed: false, reason: `the send to ${parent.thread} failed` }
  } catch (error) {
    const found = progress.stage === 'found' || progress.stage === 'sending'
    return { relayed: false, reason: found ? `error: ${message(error)}` : undefined }
  }
}

/**
 * The longest a question waits on its relay to the parent's thread; the operator gets the box after that. It leaves room
 * for a slow lookup or send on a busy machine, yet never lets an unanswered send hold the box.
 */
const PARENT_ASK_LIMIT_MS = 15_000

const LIMIT_HIT: Record<RelayProgress['stage'], string | undefined> = {
  thread: undefined,
  lookup: 'while finding the task',
  found: 'before the send',
  sending: 'during the send; the question may still reach the parent',
}

/** The parent's thread that the question went to, or undefined for the operator's box; a relay attempt logs either. */
async function askParentWithin($: EngineInterface, questions: Questions): Promise<string | undefined> {
  const progress: RelayProgress = { stage: 'thread', expired: false }
  let expire = () => {}
  const expired = new Promise<ParentAsk>(resolve => {
    expire = () => {
      progress.expired = true
      const when = LIMIT_HIT[progress.stage]
      resolve({ relayed: false, reason: when === undefined ? undefined : `time limit of ${PARENT_ASK_LIMIT_MS} ms ${when}` })
    }
  })
  const start = await $.clock.now().catch(() => undefined)
  const timer = start === undefined ? undefined : await relayLimit($, expire)
  // A relay with no time limit could hold the box for good.
  if (start === undefined || timer === undefined) return undefined
  const asked = await Promise.race([askParent($, questions, progress), expired])
  try {
    timer.cancel()
  } catch {
    // A failed cancel must not also show the operator a question the parent's thread already has.
  }
  await logRelay($, asked, start)
  return asked.relayed ? asked.thread : undefined
}

/** The timer that calls `expire` at the relay's time limit; undefined when the clock cannot set one. */
async function relayLimit($: EngineInterface, expire: () => void) {
  try {
    return await $.clock.after(PARENT_ASK_LIMIT_MS, expire)
  } catch {
    return undefined
  }
}

/** A relay attempt's line; one that cannot be written must not change where the question went. */
async function logRelay($: EngineInterface, asked: ParentAsk, start: number): Promise<void> {
  if (!asked.relayed && asked.reason === undefined) return
  try {
    const ms = (await $.clock.now()) - start
    await log($, asked.relayed
      ? `Relayed a question of ${asked.slug} to the parent's thread ${asked.thread} in ${ms} ms.`
      : `A question went to the operator, not the parent's thread: ${asked.reason} (after ${ms} ms).`)
  } catch {}
}

// A copy of the queue's layout in tools/ledger/settle-queue.ts, which is the source of truth.
/** One entry of the settle queue, a file that `ledger task retire` and `abandon` add once they deleted the active ledger. */
type SettleEntry = { thread: string; environment?: string; nonce?: string }

const settleQueue = (home: string): string => `${home}/.claude/ledger-t3-settle`

/** An entry's file; a dot name is one bin/ledger still writes, or one a drain took. */
const isEntryFile = (name: string): boolean => !name.startsWith('.') && name.endsWith('.json')

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value !== ''

/** The entry `text` holds; undefined when it is malformed, as when its thread, or its environment when it has one, is no non-empty string. */
function settleEntry(text: string): SettleEntry | undefined {
  try {
    const entry: unknown = JSON.parse(text)
    if (!isRecord(entry)) return undefined
    const { thread, environment, nonce } = entry
    // An environment that names no machine is no sign that the thread is on this one, where a settle with none would go.
    if (!isNonEmptyString(thread) || (environment !== undefined && !isNonEmptyString(environment))) return undefined
    return { thread, ...(environment === undefined ? {} : { environment }), ...(isNonEmptyString(nonce) ? { nonce } : {}) }
  } catch {
    return undefined
  }
}

const isMissing = (error: unknown): boolean => message(error).includes('ENOENT')

/** The entry files of the settle queue, oldest first; none when the folder is missing, or, with a trace, unreadable. */
async function queuedFiles($: EngineInterface, queue: string): Promise<string[]> {
  try {
    // Every Bash call drains, and until the first retire there is no folder: a check is cheaper than a failed list.
    if (!(await $.fs.exists(queue))) return []
    return (await $.fs.list(queue)).map(({ name }) => name).filter(isEntryFile).sort()
  } catch (error) {
    if (!isMissing(error)) await trace($, `Could not list the settle queue ${queue}: ${message(error)}`)
    return []
  }
}

/**
 * Takes the entry `name` for this session by renaming it, which only one session can do; its text, or undefined when
 * another session took it first. The taken file is removed once read, as what it held is this session's to settle; one
 * that cannot be read is kept for a person.
 */
async function takeEntry($: EngineInterface, queue: string, name: string): Promise<string | undefined> {
  const taken = `${queue}/.${name}.${await $.session.id()}`
  try {
    await $.fs.rename(`${queue}/${name}`, taken)
  } catch (error) {
    if (!isMissing(error)) await trace($, `Could not take the settle queue entry ${name}: ${message(error)}`)
    return undefined
  }
  let text: string
  try {
    text = await $.fs.read(taken)
  } catch (error) {
    await trace($, `Could not read the settle queue entry ${taken}, which is kept: ${message(error)}`)
    return undefined
  }
  await $.fs.remove(taken).catch(async (error: unknown) => trace($, `Could not remove the taken settle queue entry ${taken}: ${message(error)}`))
  return text
}

/**
 * This session's T3 thread and HOME; undefined once a read takes too long, which leaves the queue alone, as outside T3,
 * so that a hung read holds up neither the claim that waits on its drop nor the drains queued behind it.
 */
const threadAndHome = ($: EngineInterface): Promise<{ thread: string | undefined; home: string | undefined } | undefined> =>
  within($, async () => ({ thread: await t3Thread($), home: await $.env.get('HOME') }))

/**
 * Drops each queued settle of the calling thread, as a task was just claimed in it: a retire of its earlier task may have
 * queued it with no drain since, and a later drain would settle the thread the new task works in. Each is taken as a
 * drain takes it, so the other entries stay queued.
 */
async function dropQueuedSettlesHere($: EngineInterface): Promise<void> {
  try {
    const { thread, home } = (await threadAndHome($)) ?? {}
    if (thread === undefined || home === undefined) return
    const queue = settleQueue(home)
    for (const name of await queuedFiles($, queue)) {
      let text: string
      try {
        text = await $.fs.read(`${queue}/${name}`)
      } catch (error) {
        // A missing entry is one another session's drain took since the list.
        if (!isMissing(error)) await trace($, `Could not read the settle queue entry ${name} to drop a settle of the T3 thread ${thread}, in which a task was claimed, so it stays queued: ${message(error)}`)
        continue
      }
      if (settleEntry(text)?.thread !== thread) continue
      if ((await takeEntry($, queue, name)) !== undefined) await trace($, `Dropped the queued settle of the T3 thread ${thread} (entry ${name}): a task was claimed in it.`)
    }
  } catch (error) {
    await trace($, `The settle queue could not be checked for the thread a task was claimed in: ${message(error)}`)
  }
}

/**
 * The longest a drain waits on one T3 call. Each drain of the session waits on the one before it, so a t3-code server
 * that never answers would otherwise stop every later settle of the session.
 */
const T3_CALL_LIMIT_MS = 5_000

const TIMED_OUT = Symbol('timed out')

/** The timer that calls `expire` once T3_CALL_LIMIT_MS pass; undefined when the clock cannot set one. */
async function t3CallLimit($: EngineInterface, expire: () => void) {
  try {
    return await $.clock.after(T3_CALL_LIMIT_MS, expire)
  } catch {
    return undefined
  }
}

/** What `call` answers, or TIMED_OUT once T3_CALL_LIMIT_MS pass first. With no timer to set, the call has no limit. */
async function withinT3Limit<T>($: EngineInterface, call: Promise<T>): Promise<T | typeof TIMED_OUT> {
  let expire = () => {}
  const expired = new Promise<typeof TIMED_OUT>(resolve => (expire = () => resolve(TIMED_OUT)))
  const timer = await t3CallLimit($, expire)
  try {
    return await Promise.race([call, expired])
  } finally {
    try {
      timer?.cancel()
    } catch {
      // A cancel that throws would replace the call's answer.
    }
  }
}

/** This machine's T3 environment, or undefined when T3 cannot say; a lookup that times out says so in the log file. */
async function thisMachine($: EngineInterface): Promise<string | undefined> {
  const links = await withinT3Limit($, environmentLinks($))
  if (links !== TIMED_OUT) return links?.here
  await trace($, `T3 did not say in ${T3_CALL_LIMIT_MS} ms which machine this is, so each settle names the environment its entry records.`)
  return undefined
}

/**
 * Settles each thread in the settle queue, whatever command queued it and however it ran, and logs each settle and each
 * entry it skips to the log file only, as a retire adds nothing to the transcript. A session outside a T3 thread leaves
 * the queue to one that has a t3-code server to settle with.
 */
async function drainSettleQueue($: EngineInterface): Promise<void> {
  try {
    const { thread, home } = (await threadAndHome($)) ?? {}
    if (thread === undefined || home === undefined) return
    const queue = settleQueue(home)
    let here: Promise<string | undefined> | undefined
    const thisMachineAskedOnce = (): Promise<string | undefined> => (here ??= thisMachine($))
    for (const name of await queuedFiles($, queue)) {
      const text = await takeEntry($, queue, name)
      if (text === undefined) continue
      const entry = settleEntry(text)
      if (entry === undefined) {
        await trace($, `Skipped the malformed settle queue entry ${name}: ${text.trim()}`)
        continue
      }
      const named = `the T3 thread ${entry.thread}${entry.environment === undefined ? '' : ` on ${entry.environment}`}${entry.nonce === undefined ? '' : ` (queue entry ${entry.nonce})`}`
      // A settle of a thread on this machine goes to T3 exactly as it did before the queue recorded environments. When T3
      // cannot say which machine this is, the environment goes as recorded, so a thread elsewhere still reaches its machine.
      const elsewhere = entry.environment !== undefined && entry.environment !== (await thisMachineAskedOnce()) ? entry.environment : undefined
      // Logged before the call, so that a call that never ends still shows which thread it was for.
      await trace($, `Settling ${named}.`)
      const settled = await withinT3Limit($, settleT3Thread($, entry.thread, elsewhere))
      await trace(
        $,
        settled === TIMED_OUT
          ? `Settling ${named} got no answer in ${T3_CALL_LIMIT_MS} ms; T3 may still settle it.`
          : 'error' in settled
            ? `Settling ${named} failed: ${settled.error}`
            : `Settled ${named}.`,
      )
    }
  } catch (error) {
    await trace($, `The settle queue could not be drained: ${message(error)}`)
  }
}

/** The drains of this session, one after another, so that two never take entries at once. */
let draining: Promise<void> = Promise.resolve()

/** Whether a drain waits on `draining` and has not yet started; it lists the queue when it starts, so a second adds nothing. */
let drainWaiting = false

/**
 * Waits for this session's drains to end, for at most T3_CALL_LIMIT_MS. A claim waits so that a settle of its thread that
 * a drain has already taken lands before the claim's unsettle, not after it. When the clock cannot set a timer it does not
 * wait at all, as a drain that hangs would then hold the claim up for good.
 */
async function drainsEnded($: EngineInterface): Promise<void> {
  let expire = () => {}
  const expired = new Promise<void>(resolve => (expire = resolve))
  const timer = await t3CallLimit($, expire)
  if (timer === undefined) return
  try {
    await Promise.race([draining, expired])
  } finally {
    try {
      timer.cancel()
    } catch {}
  }
}

/** Drains the settle queue once the drains before it have ended, so that no hook waits on T3 or on the files. */
function drainSettleQueueLater($: EngineInterface): void {
  if (drainWaiting) return
  drainWaiting = true
  draining = draining
    .then(() => {
      drainWaiting = false
      return drainSettleQueue($)
    })
    .catch(() => {})
  // An engine that keeps no session up for it leaves the drain to run as long as the process does.
  try {
    $.session.waitUntil(draining)
  } catch {}
}

/** The line `ledger task claim` prints when it claims a task, as it does only with exit 0. */
const CLAIMED = /^(?:claimed|took over) (\S+)(?: from session \S+)?$/

/**
 * The task a claim run in `folder` claimed: in the worktree its answer names, where the task goes on in this session, or
 * else in `folder` for `ledger task claim`, which names no worktree, by its answer or the line it prints.
 */
function claimedTask(stdout: string, folder: string): NamedTask | undefined {
  const [, printed] = CLAIMED.exec(stdout.trim()) ?? []
  if (printed !== undefined) return { folder, slug: printed }
  try {
    const { slug, worktree, claim } = JSON.parse(stdout) as { slug?: unknown; worktree?: unknown; claim?: unknown }
    if (typeof slug !== 'string' || slug === '') return undefined
    if (typeof worktree === 'string' && worktree !== '') return { folder: worktree, slug }
    return claim === undefined ? undefined : { folder, slug }
  } catch {
    return undefined
  }
}

const RECORDED_PR = /^Recorded PR (\S+) on (\S+); the task is waiting\.$/m

/** The PR and task that `ledger task pr` recorded, from the line it prints. */
function recordedPr(stdout: string): { url: string; slug: string } | undefined {
  const [, url, slug] = RECORDED_PR.exec(stdout) ?? []
  return url === undefined || slug === undefined ? undefined : { url, slug }
}

/** Whether `slug` is the session's own task and a child with a parent signal, whose PR its own thread watches. */
async function isOwnChildTask($: EngineInterface, slug: string): Promise<boolean> {
  const session = await readSession($, await $.session.cwd())
  const own = session?.own === true ? session.ledgers[0] : undefined
  return own?.slug === slug && own.startedBy !== undefined
}

const withT3Help = (help: string): string => `${help}\n${HELP_IN_T3}`

// The hook sees the model's raw input: the name may be missing, or carry a leading slash the Skill tool strips later.
const skillName = (skill: string | undefined): string => (skill ?? '').trim().replace(/^\//, '')

/** The `task:` and `ledger:` lines the ledger mod writes for go.md, which it passes on or refuses as they are. */
const isGoFields = (args: string | undefined): boolean => /^(task|ledger):/.test(args ?? '')

/** The ledger mod's continue line and its type-go line, up to the slug. */
const TYPE_GO = `${CONTINUE_TYPED}\n${CONTINUE_TYPED_FALLBACK}`

/** The slug at the start of `text`, which a closing tag may follow at once. */
const leadingSlug = (text: string): string | undefined => /^[^\s<]+/.exec(text)?.[0]

/** The slug the first type-go line in `text` names. */
function typeGoSlug(text: string): string | undefined {
  const at = text.indexOf(TYPE_GO)
  return at === -1 ? undefined : leadingSlug(text.slice(at + TYPE_GO.length))
}

/** `text` with each type-go line that names `slug` itself, not a longer slug that starts with it, swapped for `swap`. */
function swapTypeGo(text: string, slug: string, swap: string): string {
  const [before = '', ...after] = text.split(TYPE_GO)
  return after.reduce((swapped, rest) => (leadingSlug(rest) === slug ? `${swapped}${swap}${rest.slice(slug.length)}` : `${swapped}${TYPE_GO}${rest}`), before)
}

/**
 * The ledger mod's current arming, as this mod saw it written: a new object at each write of an arm that is not complete,
 * so that a send can tell whether the arming it went out under still stands. Its arm stands in for one that cannot be
 * read. undefined until this mod sees an arming.
 */
let arming: { arm: Arm } | undefined

/**
 * The slug of the `go <slug>` the model queued in a fresh run of this thread under the current arming. Each arming forgets
 * it, so a go queued under an earlier arm never stands for a later one.
 */
let queuedSlug: string | undefined

/**
 * The ledger mod's arm, or, when it cannot be read, the arm of the current arming. The read's error only when this mod saw
 * no arming either.
 */
const currentArm = ($: EngineInterface): Promise<{ arm: Arm | undefined } | { error: unknown }> =>
  armed($).then(
    arm => ({ arm }),
    (error: unknown) => arming ?? { error },
  )

export const register: Register = on => {
  // A claim at a `go <slug>` prompt, before the prompt goes on: a thread settled by a retire becomes active again, and
  // takes the claimed task's title once the prompt has gone on.
  on('state.set', { plugin: 'ledger', key: 'claimedTask' }, async ($, e, next) => {
    const written = await next(e)
    if (e.value) {
      await drainsEnded($)
      await dropQueuedSettlesHere($)
      const { slug } = e.value
      await unsettleT3Thread($)
      titleOwnThreadLater($, () => claimedTitle($, slug))
    }
    return written
  })

  // This mod alone starts the new session of a typed switch, as the ledger mod never clears one: T3 starts a `go <slug>`
  // queued with fresh context as a new run of the thread once the turn ends. When the turn end completes the arm of a
  // typed /ledger:go of an existing task whose go the model did not queue, the go is queued here, before the write goes
  // on, so it does not depend on the write. A new task is left out, as go.md may not make it. A go the model queued but
  // this mod missed is queued twice, and the second run finds the task claimed; none is lost. The log file says who
  // queued the go of each completed typed switch.
  on('state.set', { plugin: 'ledger', key: 'armed' }, async ($, e, next) => {
    const arm = e.value
    if (arm?.phase === 'complete') {
      const byModel = typedSwitch(arm) && queuedSlug === arm.slug
      const byAddOn = !byModel && (await continueTypedGo($, arm))
      queuedSlug = undefined
      try {
        return await next(e)
      } finally {
        if (typedSwitch(arm)) await trace($, queuedByMessage(arm.mode, arm.slug, byModel ? 'the model' : byAddOn ? 'ledger-t3' : undefined))
      }
    }
    arming = { arm }
    queuedSlug = undefined
    const written = await next(e)
    // ledger go claimed the task for this session; go.md has yet to make a new one.
    if (arm?.mode === 'go' && !('isNew' in arm)) {
      await endLaunchMarks($, arm.slug, arm.repo)
      await drainsEnded($)
      await dropQueuedSettlesHere($)
      await unsettleT3Thread($)
    }
    return written
  })

  // Only a send to this thread counts, matched against the arm it was sent under, and only while the arming it was sent
  // under stands: an arming written while T3 answers queued nothing. The arming is compared after the last await, so no
  // arming slips in after it. A send T3 refused queues nothing.
  on('tool.call', { tool: 'mcp__t3-code__t3_thread_send' }, async ($, e, next) => {
    const sentUnder = arming
    const arm = await armed($)
    const sent = await next(e)
    if (e.agentId !== undefined || sent.deny !== undefined || sent.isError === true) return sent
    if (
      typedSwitch(arm) &&
      e.mode === 'queue' &&
      e.freshContext === true &&
      typeof e.message === 'string' &&
      e.message.trim() === `go ${arm.slug}` &&
      typeof e.threadId === 'string' &&
      e.threadId === (await currentT3ThreadId($)) &&
      sentUnder === arming
    ) {
      queuedSlug = arm.slug
    }
    return sent
  }).catch(async ($, e, next) => next(e))

  // /rename must wait for the turn end, but the thread can take the new worktree's task as soon as the session enters it.
  on('tool.call', { tool: 'EnterWorktree' }, async ($, e, next) => {
    const entered = await next(e)
    if (e.agentId !== undefined || entered.deny !== undefined || entered.isError === true) return entered
    titleOwnThreadLater($, async () => (await sessionWithin($, await $.session.cwd()))?.title)
    return entered
  }).catch(async ($, e, next) => next(e))

  // Any Bash call may have run a retire, in whatever shell line and with whatever exit status.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    drainSettleQueueLater($)
    return ran
  }).catch(async ($, e, next) => next(e))

  // A retire removes the task's worktree and archives its ledger, so the thread that started each task a script ends is
  // read before the script runs, and retitled to its slug once the script has ended.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (!/\b(retire|abandon|park)\b/.test(e.command)) return next(e)
    const folder = await within($, () => $.session.cwd()).catch(() => undefined)
    if (folder === undefined) return next(e)
    const ended = endedByScript(e.command, folder)
    const startedBy = await Promise.all(ended.map(task => startedByOf($, task)))
    const ran = await next(e)
    for (const at of startedBy) if (at !== undefined) titleThreadLater($, at)
    return ran
  }).catch(async ($, e, next) => next(e))

  // Once a child task's PR is recorded, the task waits and only the session-start check would look at the PR again; in T3
  // the child's own thread watches it instead. A subagent gets nothing: it cannot end the main session's turn to wait.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    if (e.agentId !== undefined || ran.deny !== undefined || ran.isError === true || !runsLedgerTaskPr(e.command)) return ran
    const recorded = recordedPr(ran.result?.stdout ?? '')
    if (recorded === undefined || (await currentT3ThreadId($)) === undefined || !(await isOwnChildTask($, recorded.slug))) return ran
    return { ...ran, context: [...(ran.context ?? []), prWatchInstruction(recorded.url)] }
  }).catch(async ($, e, next) => next(e))

  // /ledger:retire, typed or through the Skill tool, runs bin/ledger itself.
  on('command.run', { command: 'ledger:retire' }, async ($, e, next) => {
    const answer = await next(e)
    drainSettleQueueLater($)
    return answer
  }).catch(async ($, e, next) => next(e))

  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    const answer = await next(e)
    if (skillName(e.skill) === 'ledger:retire') drainSettleQueueLater($)
    return answer
  }).catch(async ($, e, next) => next(e))

  // The thread that started a task is read before a retire, abandon or park that bin/ledger runs ends it, as on Bash. A
  // claim makes that thread wait on the task, which the session may enter only later, so the task is looked up in the
  // worktree the claim names, or else in the folder it ran in.
  on('process.run', async ($, e, next) => {
    const folder = e.init?.cwd ?? (await within($, () => $.session.cwd()).catch(() => undefined))
    const ended = folder === undefined ? undefined : endedTask(e.argv, folder)
    const startedBy = ended === undefined ? undefined : await startedByOf($, ended)
    const ran = await next(e)
    const result = 'value' in ran ? ran.value : undefined
    if (startedBy !== undefined) titleThreadLater($, startedBy)
    const claimed = folder !== undefined && result?.exitCode === 0 && isLedgerClaim(e.argv) ? claimedTask(result.stdout, folder) : undefined
    if (claimed !== undefined) titleStartedByLater($, claimed)
    return ran
  })

  // The ledger mod names the session at a turn end that does not clear, and a session that knows no T3 thread of its own
  // gives the calling thread the same title then. The main session's picks of a machine end with every turn, also one
  // that this hook leaves to the ledger mod. Every turn end, however it ended, retitles a parent's thread to its slug.
  on('turn.complete', async ($, e, next) => {
    // For an entry no hook above drained, such as one a retire in a terminal queued during the turn.
    drainSettleQueueLater($)
    if (e.agentId !== undefined) return next(e)
    await forgetPicks($)
    const follows = e.reason === 'answer' && !(await armed($))
    const completed = await next(e)
    if (follows) titleOwnThreadLater($, () => followedTitle($))
    titleThreadsLater($)
    return completed
  }).catch(async ($, e, next) => next(e))

  on('skill.prompt', async ($, e, next) => {
    const prompt = await next(e)
    if (e.skill === 'ledger:deploy') return { ...prompt, text: `${DEPLOY_IN_T3}\n\n${prompt.text}` }
    if (e.skill === 'ledger:quick') {
      const asks = prompt.text.split('\n').some(line => line.startsWith(`${QUICK_MACHINE_FIELD} `))
      return asks ? { ...prompt, text: `${QUICK_IN_T3}\n\n${prompt.text}` } : prompt
    }
    if (e.skill !== 'ledger:go' && e.skill !== 'ledger:next') return prompt
    const lines = prompt.text.split('\n')
    if (e.skill === 'ledger:go' && lines.some(line => line.startsWith(`${DISPATCH_FIELD} `))) {
      const question = lines.some(line => line.startsWith(`${NEW_THREAD_FIELD} `)) ? DISPATCH_NEW_THREAD_IN_T3 : DISPATCH_IN_T3
      return { ...prompt, text: `${question}\n\n${prompt.text}` }
    }
    const parent = e.skill === 'ledger:go' ? lines.find(line => line.startsWith(`${PARENT_RUN_FIELD} `))?.slice(PARENT_RUN_FIELD.length + 1) : undefined
    if (parent !== undefined) return { ...prompt, text: `${parentRunInT3(parent)}\n\n${prompt.text}` }
    if (!lines.includes(CONTINUE_TYPED)) return prompt
    const isFallback = (line: string, at: number) => lines[at - 1] === CONTINUE_TYPED && line.startsWith(CONTINUE_TYPED_FALLBACK)
    const current = await currentArm($)
    // When neither the arm nor an arming is known, the ledger mod's own line under the marker still names the slug.
    const named = lines.find(isFallback)?.slice(CONTINUE_TYPED_FALLBACK.length).trim()
    const slug = 'arm' in current ? (typedSwitch(current.arm) ? current.arm.slug : undefined) : named
    if (!slug) {
      const why = 'arm' in current ? 'No typed /ledger:go or /ledger:next is armed.' : `The ledger mod's arm could not be read: ${message(current.error)}`
      await log($, instructionLeftOutMessage(e.skill, why))
      return prompt
    }
    // The ledger mod's own line under the marker tells the model to have the operator type go, which would win over the
    // instruction to queue it.
    const instruction = queueInstruction(slug)
    const text = lines.flatMap((line, at) => (line === CONTINUE_TYPED ? [line, instruction] : isFallback(line, at) ? [] : [line])).join('\n')
    return { ...prompt, text }
  })

  // A typed command's arguments reach the model in a row of their own, where the ledger mod's type-go line would contradict
  // the markdown above. The row may wrap them in tags, so the two lines are matched as text, not as whole lines, and only
  // in the row of the command that armed the switch, for its slug alone. When the arm cannot be read, the current arming
  // stands for it, as for the prompt; with no arming either, a /ledger:go or /ledger:next row is swapped with the slug its
  // type-go line names.
  on('session.append', { door: 'command' }, async ($, e, next) => {
    const isText = (block: { type: string; text?: unknown }): block is { type: 'text'; text: string } => block.type === 'text' && typeof block.text === 'string'
    const texts = e.message.content.filter(isText).map(block => block.text)
    const named = texts.map(typeGoSlug).find(slug => slug !== undefined)
    const mode = texts.map(text => /<command-name>\/ledger:(go|next)<\/command-name>/.exec(text)?.[1]).find(found => found !== undefined)
    if (named === undefined || mode === undefined) return next(e)
    const current = await currentArm($)
    const slug = 'arm' in current ? (typedSwitch(current.arm) && current.arm.mode === mode ? current.arm.slug : undefined) : named
    if (slug === undefined) return next(e)
    const queue = `${CONTINUE_TYPED}\n${queueInstruction(slug)}`
    const content = e.message.content.map(block => (isText(block) ? { ...block, text: swapTypeGo(block.text, slug, queue) } : block))
    return next({ ...e, message: { ...e.message, content } })
  }).catch(async ($, e, next) => next(e))

  on('command.run', { command: 'ledger:help' }, async ($, e, next) => {
    // Typed as always a string, but `claude plugin test` leaves it undefined when the caller omits it.
    const answer = await next({ ...e, args: e.args ?? '' })
    return { ...answer, text: withT3Help(answer.text ?? '') }
  })

  // The ledger mod answers /ledger:help through the Skill tool with a result whose context holds the list; its deny is an
  // error, which no help line belongs under.
  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    const answer = await next(e)
    return skillName(e.skill) === 'ledger:help' && answer.deny === undefined ? { ...answer, context: [...(answer.context ?? []), HELP_IN_T3] } : answer
  })

  // The ledger mod's /ledger:go knows no --dispatch or --here: this hook takes the token off and claims the task with its
  // run while the mod runs, so that the mod's `ledger.goStart` reaches takeGoStart with it, and no other run of the task
  // goes on meanwhile.
  on('command.run', { command: 'ledger:go' }, async ($, e, next) => {
    if (isGoFields(e.args)) return next(e)
    const taken = await takeGoToken($, e.args ?? '', 'operator')
    if ('text' in taken) return taken
    try {
      return await next({ ...e, args: taken.args })
    } finally {
      endGoRun(taken.claim)
    }
  }).catch(async ($, e, next) => (next.called ? next(e) : { text: goCheckFailedMessage(next.error.message ?? next.error.kind) }))

  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    // The ledger mod refuses a subagent's /ledger:go only after this hook, so a subagent's call goes on before any pick is
    // used up: the operator's pick belongs to the main session.
    if (skillName(e.skill) !== 'ledger:go' || e.agentId !== undefined || isGoFields(e.args)) return next(e)
    const taken = await takeGoToken($, e.args ?? '', 'model')
    if ('text' in taken) return { deny: taken.text }
    try {
      return await next({ ...e, args: taken.args })
    } finally {
      endGoRun(taken.claim)
    }
  }).catch(async ($, e, next) => (next.called ? next(e) : { deny: goCheckFailedMessage(next.error.message ?? next.error.kind) }))

  // A hook that throws here is skipped and the write lands as the ledger mod made it, which starts the task here.
  on('state.set', { plugin: 'ledger', key: 'goStart' }, async ($, e, next) => {
    if (!e.value) return next(e)
    return next({ ...e, value: await takeGoStart($, e.value, goRunOf(e.value.target)) })
  })

  // Any failure of takeQuickStart stops the work, as a thread may have opened for it. Only a throw of the write itself
  // skips this hook, and the quick work then goes on in this session.
  on('state.set', { plugin: 'ledger', key: 'quickStart' }, async ($, e, next) => {
    if (!e.value) return next(e)
    const stop = await takeQuickStart($, e.value).catch((error: unknown) => ({ text: quickNotStartedMessage(message(error)) }))
    return next(stop === undefined ? e : { ...e, value: { ...e.value, stop } })
  })

  // The hook answers /ledger-t3:status itself, so that code, not the model, builds the list; status.md is its fallback.
  on('command.run', { command: 'ledger-t3:status' }, async $ => ({ text: await statusText($) })).catch(async ($, e, next) => ({
    text: statusFailedMessage(next.error.message ?? next.error.kind),
  }))

  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    if (skillName(e.skill) !== 'ledger-t3:status') return next(e)
    return { result: { success: true, commandName: 'ledger-t3:status', status: 'inline' as const }, context: [await statusText($)] }
  }).catch(async ($, e, next) => (next.called ? next(e) : { deny: statusFailedMessage(next.error.message ?? next.error.kind) }))

  // `ledger dispatch pick` ignores a live file more than five minutes old.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (runsDispatchPick(e.command) && !(await liveFileFresh($))) await readLiveMachines($)
    return next(e)
  }).catch(async ($, e, next) => next(e))

  // `ledger task start` and the mailbox send a start command or a mailbox line from their own t3 process, which runs
  // through no hook, so no Bash or tool call that sends one is theirs (send-guard.ts).
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => (scriptCarriesStart(e.command) ? { deny: START_LINE_REFUSED } : next(e)))
  on('tool.call', { tool: 'mcp__t3-code__t3_thread_send' }, async ($, e, next) => (carriesStart(e.message) ? { deny: START_LINE_REFUSED } : next(e)))
  // These T3 tools start a turn with text too: a thread or worktree handoff or an import with its continuationPrompt, an
  // import's messages as its history, and create_threads with each thread's prompt (T3 0.1.15's schemas).
  on('tool.call', { tool: 'mcp__t3-code__t3_thread_handoff' }, async ($, e, next) => (carriesStart(e.continuationPrompt) ? { deny: START_LINE_REFUSED } : next(e)))
  on('tool.call', { tool: 'mcp__t3-code__t3_worktree_handoff' }, async ($, e, next) => (carriesStart(e.continuationPrompt) ? { deny: START_LINE_REFUSED } : next(e)))
  on('tool.call', { tool: 'mcp__t3-code__t3_thread_import' }, async ($, e, next) =>
    [e.continuationPrompt, ...fieldOfEach(e.messages, 'text')].some(carriesStart) ? { deny: START_LINE_REFUSED } : next(e),
  )
  on('tool.call', { tool: 'mcp__t3-code__create_threads' }, async ($, e, next) => (fieldOfEach(e.threads, 'prompt').some(carriesStart) ? { deny: START_LINE_REFUSED } : next(e)))

  // The receiving machine runs a launch's /ledger:go --here with no pick of its own, so only this mod's own launch passes,
  // after the operator's pick of the machine. Any other task start is refused: its thread records no started-by, so the
  // child's questions would never reach the parent.
  on('tool.call', { tool: 'mcp__t3-code__t3_thread_launch' }, async ($, e, next) => {
    const message = typeof e.message === 'string' ? e.message.trim() : undefined
    const call = { environmentId: e.environmentId, projectId: e.projectId, title: e.title }
    // Only this mod's own launch of the start line `ledger task start --on` gave passes.
    if (message !== undefined && holdsStartId(message)) {
      return e.agentId === undefined && (await takeSelfLaunch($, { message }, call)) ? next(e) : { deny: START_LINE_REFUSED }
    }
    // Quick work has no pick a model could answer, so only this mod's own launch of it passes.
    if (message !== undefined && isQuickWork(message)) {
      return e.agentId === undefined && (await takeSelfLaunch($, { message }, call)) ? next(e) : { deny: QUICK_LAUNCH_REFUSED }
    }
    const target = message === undefined ? undefined : RELAYED_HERE.exec(message)?.[1]
    if (target === undefined) {
      if (message !== undefined && startsTask(message)) return { deny: UNTRACKED_TASK_LAUNCH }
      return carriesStart(message) ? { deny: START_LINE_REFUSED } : next(e)
    }
    // Before the pass is checked, so that a subagent cannot use up this session's own launch.
    if (e.agentId !== undefined) return { deny: LAUNCH_FROM_SUBAGENT }
    if (await takeSelfLaunch($, { target }, call)) return next(e)
    // Even with the pick, the model's own launch is refused: the pick stays for /ledger:go --dispatch, which launches from code.
    return { deny: await ownLaunchRefusal($, target, e.environmentId) }
  }).catch(async ($, e, next) => (next.called ? next(e) : { deny: goCheckFailedMessage(next.error.message ?? next.error.kind) }))

  // A child task its parent's thread started asks that thread, which answers for the operator, and waits for its reply.
  // Any newer box, of any origin, ends the note of an earlier clear-point question and the parent's pick, as the ledger
  // mod's write after a box would; a box this hook sends to the parent never reaches that write.
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    endClearAsked()
    dropClearPicked()
    if (e.agentId !== undefined || e.answers !== undefined) return next(e)
    const parent = await askParentWithin($, e.questions)
    if (parent === undefined) return next(e)
    await noteClearAsked($, parent, e.questions)
    return { deny: askedParentMessage(parent) }
  }).catch(async ($, e, next) => next(e))

  // The host refuses a write of the ledger mod's state, so the relayed pick answers the mod's read of its approval
  // instead. Every read uses the pick up, before the read itself can fail, so it approves /ledger:next once at most.
  on('state.get', { plugin: 'ledger', key: 'clearApproved' }, async ($, e, next) => {
    const picked = takeClearPicked()
    const read = await next(e)
    if (picked === undefined || read.value === undefined || picked !== (await $.session.id())) return read
    return { value: { ...read.value, value: true } }
  }).catch(async ($, e, next) => next(e))

  // The mod writes its approval at each answer, at its use and at the turn's end; each ends the relayed pick too, even
  // when the mod's own write fails.
  on('state.set', { plugin: 'ledger', key: 'clearApproved' }, async ($, e, next) => {
    dropClearPicked()
    return next(e)
  })

  // The offer is taken before the box shows, so that an answer approves the machine the operator saw.
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    const shown = offerWritten()
    const asked = await next(e)
    await approveAnswer($, asked, shown, e.agentId === undefined && e.answers === undefined)
    return asked
  }).catch(async ($, e, next) => {
    // The operator's answer is handed back, never asked again; a pick that was not written approves nothing.
    const asked = await next(e)
    await dropApproval($)
    return asked
  })

  // The operator's answer to the quick-work question launches the work itself, and hands the model the launch's text.
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    const shown = e.agentId === undefined && e.answers === undefined ? await quickOfferShown($) : undefined
    const asked = await next(e)
    const text = await answerQuickOffer($, asked, e.questions, shown)
    return text === undefined ? asked : { ...asked, context: [...(asked.context ?? []), text] }
  }).catch(async ($, e, next) => next(e))

  // T3 delivers a launch on another machine, or the parent's reply to a relayed question, as a plain prompt after its
  // relay line, which only the model can act on. T3 writes that line, not the model, so the parent's relayed pick of the
  // clear point may approve /ledger:next. A launch of quick work marks the session, so that it does the work itself.
  // Every prompt retitles the threads as a turn end does: a parent wakes to a prompt once a child has ended.
  on('prompt.submit', async ($, e, next) => {
    const clear = await takeRelayedClear($, e.text).catch(() => undefined)
    if (e.command === undefined) await noteQuickThread($, e.text).catch(() => undefined)
    const relayed = e.command === undefined ? relayedHere(e.text) : undefined
    const here = relayed === undefined ? undefined : await approveRelayedHere($, relayed)
    const lines = [clear, here].filter(line => line !== undefined)
    const submitted = await next(lines.length === 0 ? e : { ...e, context: [...(e.context ?? []), ...lines] })
    titleThreadsLater($)
    return submitted
  }).catch(async ($, e, next) => next(e))
}

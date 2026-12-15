import type { EngineInterface, PluginState, Register, ToolCallResult } from 'claude-code'

import { CLEAR_POINT_TIMEOUT_MS, ledgerAnswer, ledgerBin, ledgerJson, ledgerText, type Answer, type Answered, type Arrival, LONG_TIMEOUT_MS, message, METER_TIMEOUT_MS, ownTask, readSession, type AutoPruned, type Cleaned, type GoAnswer, type Metered, type OwnTask, type Parked, type RetirePlan, type Session, type Shown, type Started, type TaskStart, type Touched } from './cli'
import {
  carriedOnMessage,
  claimFailedMessage,
  claimNeedsOperatorMessage,
  CLEAR_POINT_OPTION,
  clearPointReminder,
  continueTypedArgs,
  descriptionMessage,
  FIXED_IT_OPTION,
  formatLedgers,
  GO_FROM_SUBAGENT,
  GO_USAGE,
  goArgs,
  goDeniedMessage,
  handBackHint,
  heldMessage,
  HELP,
  installFailedMessage,
  isDescription,
  isGoArgs,
  isNewSlug,
  isRepoKeyShape,
  lookupFailedMessage,
  mailboxReceipt,
  midTurnClearPointReminder,
  MOVE_ID,
  movedMessage,
  type MovedByRequest,
  needsOperatorLine,
  newThreadMixMessage,
  NEXT_FROM_SUBAGENT,
  nextAfterSwitchMessage,
  noLedgerMessage,
  notCheckedMessage,
  notClearedMessage,
  notCreatedMessage,
  notMovedMessage,
  notResumedMessage,
  notStartedMessage,
  oneSwitchPerTurnMessage,
  PARENT_USAGE,
  PARK_USAGE,
  parkArgs,
  parkFailedMessage,
  QUICK_FROM_SUBAGENT,
  QUICK_USAGE,
  quickStartUnreadMessage,
  READABLE_SLUG,
  removedFolderMessage,
  retireHint,
  ROOT_USAGE,
  SCAN_DROPPED,
  secondDeliveryMessage,
  skillFailedMessage,
  slugExpectedMessage,
  startAsksMessage,
  startedElsewhereMessage,
  startFailedMessage,
  startNeedsOperatorMessage,
  goStartUnreadMessage,
  TAKE_OVER_OPTION,
  TAKE_OVER_UNPICKED,
  taskName,
  threadStartMessage,
  touchStoppedMessage,
  typedOnlyMessage,
  unknownMoveMessage,
  type BranchFacts,
  type CarriedOn,
  type Switch,
  type GoFields,
} from './ledger'
import { withoutT3Note } from './t3-note'

type Armed = NonNullable<PluginState['ledger']['armed']>
type GoArm = Extract<Armed, { mode: 'go' }>
type NextArm = Extract<Armed, { mode: 'next' }>
type PreviousTask = NonNullable<GoArm['previous']>
type GoStart = NonNullable<PluginState['ledger']['goStart']>
type QuickStart = NonNullable<PluginState['ledger']['quickStart']>

const armed = { plugin: 'ledger', key: 'armed' } as const
const titled = { plugin: 'ledger', key: 'titled' } as const
const claimedTask = { plugin: 'ledger', key: 'claimedTask' } as const
const enteredFolder = { plugin: 'ledger', key: 'enteredFolder' } as const
const clearApproved = { plugin: 'ledger', key: 'clearApproved' } as const
const takeOverApproved = { plugin: 'ledger', key: 'takeOverApproved' } as const
const clearPoint = { plugin: 'ledger', key: 'clearPoint' } as const
const touched = { plugin: 'ledger', key: 'touched' } as const
const touchStopped = { plugin: 'ledger', key: 'touchStopped' } as const
const meteredFolder = { plugin: 'ledger', key: 'meteredFolder' } as const
const heldTask = { plugin: 'ledger', key: 'heldTask' } as const
const handover = { plugin: 'ledger', key: 'handover' } as const
const sessionStart = { plugin: 'ledger', key: 'sessionStart' } as const
const prOpened = { plugin: 'ledger', key: 'prOpened' } as const
const lookupStopped = { plugin: 'ledger', key: 'lookupStopped' } as const
const goStart = { plugin: 'ledger', key: 'goStart' } as const
const quickStart = { plugin: 'ledger', key: 'quickStart' } as const

/** `ledger go` exits 2 when no task has the slug. */
const NO_SUCH_TASK = 2

/** `ledger go` exits 5 when the task started but its package install failed; the worktree and ledger stay. */
const INSTALL_FAILED = 5

const TAKE_OVER = '--take-over'

/** `--from <thread>@<environment>`: the T3 thread of the parent task that launched this child, which `ledger go` records. */
const FROM_OPTION = /(?:^|\s+)--from\s+(\S+)/

function withoutFrom(given: string): { rest: string; from?: string } {
  const found = FROM_OPTION.exec(given)
  if (found === null) return { rest: given }
  return { rest: `${given.slice(0, found.index)}${given.slice(found.index + found[0].length)}`.trim(), from: found[1] }
}

const NEW_THREAD = '--new-thread'

/** The words with which another mod's /ledger:go picks where the task starts, a pick --new-thread leaves to that mod. */
const PLACE_WORDS = ['--here', '--dispatch', '--on']

/** `given` without --new-thread, or why it cannot go with the other words. */
function withoutNewThread(given: string): { rest: string; newThread: boolean } | { text: string } {
  const parts = given.split(/\s+/)
  if (!parts.includes(NEW_THREAD)) return { rest: given, newThread: false }
  const place = parts.find(part => PLACE_WORDS.includes(part))
  if (place !== undefined) return { text: newThreadMixMessage(place) }
  return { rest: parts.filter(part => part !== NEW_THREAD).join(' '), newThread: true }
}

/** bin/ledger writes a claim's activity at most this often, so a touch sooner would change nothing. */
const TOUCH_EVERY_MS = 15 * 60_000

/**
 * The switch a /ledger:go or model-started /ledger:next call is starting, from its armed check until it armed the switch or
 * gave up. It is set before the first await, so a second call that overlaps the first cannot also pass the check.
 * It assumes the hooks module is loaded once per session; a second instance would hold its own reservation.
 */
let switchStarting: Switch | undefined

/** The arm of a new-task go whose `ledger task start` did not go on in place this turn; a later in-place start of it this turn arms it again. */
let setAsideArm: GoArm | undefined

/**
 * The arm as this module last wrote it, which the turn end falls back on for a typed switch when it cannot read the arm.
 * It assumes the hooks module is loaded once per session, as switchStarting does.
 */
let lastArm: Armed | null = null

/**
 * The typed switch the turn end last ended, serialised. When the store refuses both its completion write and its disarm,
 * the arm stays stored as armed, and this stops a later turn end from ending that switch again.
 */
let endedTyped: string | undefined

async function writeArm($: EngineInterface, value: Armed | null): Promise<void> {
  await $.state.set(armed, value)
  lastArm = value
  if (value !== null && value.phase !== 'complete') endedTyped = undefined
}

const words = (args: string | undefined): string[] => (args ?? '').split(/\s+/).filter(word => word !== '')

const basename = (folder: string): string => folder.slice(folder.lastIndexOf('/') + 1)

const previousOf = ({ slug, worktree, main, parent }: OwnTask): PreviousTask => ({
  slug,
  worktree,
  ...(main === undefined ? {} : { main }),
  ...(parent === undefined ? {} : { parent }),
})

/** The session's own task as `ledger notes --task` takes it, for the `ledger:` line of a command's markdown. */
const ownName = ({ slug, main }: OwnTask, here: string | undefined): string => (main === undefined ? slug : taskName({ slug, main }, here))

/**
 * `{ typed: true }` when no person was at the prompt as this session started: an Agent SDK host cuts the turn of a
 * prompt the mod submits, so the operator types `go <slug>`. A start not recorded for this session counts as a person's.
 */
async function typing($: EngineInterface): Promise<{ typed?: true }> {
  try {
    const { value } = await $.state.get(sessionStart)
    return value?.interactive === false && value.sessionId === (await $.session.id()) ? { typed: true } : {}
  } catch {
    return {}
  }
}

/** next.md takes no argument of its own, so whatever was passed is dropped, and a needs-operator: line is only ever the mod's. */
const withNextArgs = <E extends { args?: string }>(e: E, { typed, slug }: NextArm): E => ({ ...e, args: typed ? continueTypedArgs(slug) : '' })

/**
 * The needs-operator: line for next.md or close.md, whose session lookup exited 6. The session must not clear, so a clear
 * armed earlier in the turn is dropped; and the turn end does not look the session up again.
 */
async function askOperator($: EngineInterface, error: string): Promise<string> {
  await writeArm($, null)
  await $.state.set(lookupStopped, true)
  return needsOperatorLine(error)
}

/** The fields go.md reads from what `ledger go` did, each task named as the operator types it in the repo at `here`. */
function goFields({ worktree, promoted, chain, parent, children = [], unparked, marked, warnings }: Started, here: string): GoFields {
  return {
    ...(unparked === undefined ? {} : { unparked }),
    ...(parent === undefined ? {} : { parent: taskName(parent, here) }),
    ...(children.length === 0 ? {} : { children: children.map(child => `${taskName(child, here)} (${child.status})`) }),
    ...(promoted ? { promoted: worktree } : {}),
    ...(chain.length === 0 ? {} : { picked: chain.map(ref => taskName(ref, here)) }),
    ...(marked === undefined ? {} : { marked: marked.ledger }),
    warnings,
  }
}

/**
 * Everything /ledger:go does before go.md runs: read this session's ledger, let `ledger go` start the task, and arm the
 * clear. A text says why the task was not started, or where a task of another repo was started; `askArgs` hand go.md the
 * claim of the session that holds the task, or why a person must act first, for go.md to ask the operator. Then the clear
 * is not armed, and a clear this turn already armed stays.
 * The model may take over only the held task the operator picked "Take over" for, once per pick. Another mod may stop the
 * run before `ledger go`, such as one that starts the task of a --new-thread run in a new session, or name its retry after
 * a stop for a person, through `ledger.goStart`.
 */
async function startGo(
  $: EngineInterface,
  input: string,
  by: 'operator' | 'model',
): Promise<{ target: string; fields: GoFields; args: string; arm: GoArm } | { askArgs: string } | { text: string }> {
  const { rest: withThread, from: named } = withoutFrom(input.trim())
  const thread = withoutNewThread(withThread)
  if ('text' in thread) return thread
  const { rest: given, newThread } = thread
  const takeOver = given === TAKE_OVER || given.endsWith(` ${TAKE_OVER}`)
  const target = takeOver ? given.slice(0, -TAKE_OVER.length).trim() : given
  if (target === '') return { text: GO_USAGE }
  if (isDescription(target)) return { text: descriptionMessage(target) }
  if (switchStarting !== undefined) return { text: oneSwitchPerTurnMessage(switchStarting, target) }
  switchStarting = { mode: 'go', slug: target }
  try {
    const from = named ?? (takeOver ? await heldFrom($, target) : undefined)
    if (takeOver && by === 'model') {
      const { value: approved } = await $.state.get(takeOverApproved)
      if (approved !== target) return { text: TAKE_OVER_UNPICKED }
      await $.state.set(takeOverApproved, null)
      await $.state.set(heldTask, null)
    }
    const { value: alreadyArmed } = await $.state.get(armed)
    if (alreadyArmed) return { text: oneSwitchPerTurnMessage(alreadyArmed, target) }
    const sessionId = await $.session.id()
    const session = await readSession($)
    if (!session.ok) return session.needsOperator ? await needsOperatorArgs($, sessionId, target, undefined, session.error) : { text: lookupFailedMessage(session.error) }
    const own = ownTask(session)
    const here = session.main
    const ledger = own && ownName(own, here)
    const start = await handGoStart($, { phase: 'start', sessionId, target, ownTask: ledger === target, takeOver, ...(newThread ? { newThread: true as const } : {}) })
    if ('unread' in start) return { text: goStartUnreadMessage(target, start.unread) }
    const stop = start.phase === 'start' ? start.stop : undefined
    if (stop !== undefined) return 'text' in stop ? stop : { askArgs: [goArgs(target, ledger, {}), ...stop.lines].join('\n') }
    const typed = await typing($)
    const started = await ledgerJson<GoAnswer>($, ['go', target, ...(from === undefined ? [] : ['--from', from]), '--session', sessionId, ...(takeOver ? [TAKE_OVER] : [])], LONG_TIMEOUT_MS)
    // The task's own work thread runs it, so this session neither follows it nor clears.
    if (started.ok && (started.status === 'started' || started.status === 'starting')) {
      // A report that fails only leaves another mod's own guard of the task in place.
      if (started.status === 'started') await $.state.set(goStart, { phase: 'handedOff', sessionId, target, slug: started.slug, repo: started.repo }).catch(() => undefined)
      return { text: threadStartMessage(started) }
    }
    let arm: GoArm
    let fields: GoFields
    if (started.ok) {
      // A parent's thread launched this session for the child alone, so it follows the child into its repo.
      if (started.main !== here && from === undefined) return { text: startedElsewhereMessage(started) }
      const same = own !== undefined && own.slug === started.slug && own.main === started.main
      // The session's key names the task's repo only when ledger go started the task in the session's checkout.
      const repo = started.main === here && session.repo !== undefined ? { repo: session.repo } : {}
      arm = { mode: 'go', slug: started.slug, sessionId, ...typed, ...(own === undefined ? {} : same ? { worktree: own.worktree } : { previous: previousOf(own) }), ...repo }
      fields = { ...goFields(started, here), ...typed }
    } else if (started.held !== undefined) {
      await recordHeld($, sessionId, target, from)
      return { askArgs: goArgs(target, ledger, { held: started.held }) }
    } else if (started.needsOperator) {
      return await needsOperatorArgs($, sessionId, target, ledger, started.error)
    } else if (started.exitCode === NO_SUCH_TASK && isNewSlug(target) && here !== undefined) {
      arm = { mode: 'go', slug: target, sessionId, ...typed, isNew: true, main: here, ...(own === undefined ? {} : { previous: previousOf(own) }) }
      fields = { isNew: true, ...typed }
    } else if (started.exitCode === INSTALL_FAILED) {
      return { text: installFailedMessage(target, started.error) }
    } else {
      return { text: startFailedMessage(target, started.error) }
    }
    await writeArm($, arm)
    return { target: arm.slug, fields, args: goArgs(arm.slug, ledger, fields), arm }
  } finally {
    switchStarting = undefined
  }
}

/**
 * Writes `run` and reads it back, so that another mod's `state.set` hook can change it: GoStart and QuickStart in the
 * types. A write that fails reached no mod. A read that fails after the write leaves `unread`, as a mod may have acted on
 * it. The engine takes only a literal state reference at each call site, so the caller writes and reads.
 */
async function handOff<T>(run: T, write: () => Promise<unknown>, read: () => Promise<T | null | undefined>): Promise<T | { unread: string }> {
  try {
    await write()
  } catch {
    return run
  }
  try {
    return (await read()) ?? run
  } catch (error) {
    return { unread: message(error) }
  }
}

const handGoStart = ($: EngineInterface, run: GoStart) =>
  handOff(run, () => $.state.set(goStart, run), async () => (await $.state.get(goStart)).value)

const handQuickStart = ($: EngineInterface, run: QuickStart) =>
  handOff(run, () => $.state.set(quickStart, run), async () => (await $.state.get(quickStart)).value)

/**
 * Everything /ledger:quick does before quick.md runs: hand the request to other mods. An answer ends the command: the
 * text of a mod that took the work elsewhere, or why it did not run. `args` are quick.md's, with a mod's lines after the
 * request. With neither, quick.md does the work in this session.
 */
async function startQuick($: EngineInterface, args: string | undefined): Promise<Answered | { args: string } | undefined> {
  const request = (args ?? '').trim()
  if (request === '') return { text: QUICK_USAGE, ok: false }
  const run = await handQuickStart($, { sessionId: await $.session.id(), request, cwd: await $.session.cwd() })
  if ('unread' in run) return { text: quickStartUnreadMessage(run.unread), ok: false }
  if (run.stop === undefined) return undefined
  return 'text' in run.stop ? { text: run.stop.text, ok: true } : { args: [`request: ${request}`, ...run.stop.lines].join('\n') }
}

/** go.md's question for a cause only a person can clear, with the retry another mod named for this run. */
async function needsOperatorArgs($: EngineInterface, sessionId: string, target: string, ledger: string | undefined, error: string): Promise<{ askArgs: string }> {
  const stopped = await handGoStart($, { phase: 'stopped', sessionId, target })
  return { askArgs: goArgs(target, ledger, { needsOperator: error, retry: 'phase' in stopped && stopped.phase === 'stopped' ? stopped.retry : undefined }) }
}

/**
 * Everything /ledger:next does before next.md runs: read this session's ledger and arm the clear. A text says why it
 * cannot; `askArgs` are next.md's, for a lookup that needs the operator. Then nothing is armed.
 */
async function armNext($: EngineInterface): Promise<{ arm: NextArm } | { text: string } | { askArgs: string }> {
  const session = await readSession($)
  if (!session.ok) return session.needsOperator ? { askArgs: await askOperator($, session.error) } : { text: lookupFailedMessage(session.error) }
  if (session.removed) return { text: removedFolderMessage(session.folder) }
  const own = ownTask(session)
  if (own === undefined) return { text: noLedgerMessage(session.folder) }
  const arm: NextArm = { mode: 'next', slug: own.slug, previous: previousOf(own), ...(await typing($)) }
  await writeArm($, arm)
  return { arm }
}

/**
 * Everything a model-started /ledger:next does before next.md runs: use up the operator's pick, then arm the clear as the
 * typed command does. A text says why it did not; then nothing is armed.
 */
async function startNext($: EngineInterface, args: string): Promise<{ arm: NextArm } | { text: string } | { askArgs: string }> {
  if (switchStarting !== undefined) return { text: nextAfterSwitchMessage(switchStarting) }
  switchStarting = { mode: 'next' }
  try {
    const { value: approved } = await $.state.get(clearApproved)
    if (approved !== true) return { text: typedOnlyMessage('ledger:next', args) }
    await $.state.set(clearApproved, false)
    const { value: alreadyArmed } = await $.state.get(armed)
    if (alreadyArmed) return { text: nextAfterSwitchMessage(alreadyArmed) }
    return await armNext($)
  } finally {
    switchStarting = undefined
  }
}

/**
 * Clears the switch a /ledger:go or /ledger:next call armed, unless something armed another since. State hands back
 * copies, not `arm`. Known limit: in the test harness $.state.get returns this hook's own last write, so an arm made
 * meanwhile may be cleared too. The cost is one missed clear.
 */
async function disarm($: EngineInterface, arm: GoArm | NextArm): Promise<void> {
  const { value } = await $.state.get(armed)
  if (value?.mode === arm.mode && value.slug === arm.slug) await writeArm($, null)
}

/** The answer of the hooks after /ledger:go or /ledger:next; when they fail, the switch it armed is undone first. */
async function disarmedOnFailure<T>($: EngineInterface, arm: GoArm | NextArm, answer: Promise<T>): Promise<T> {
  try {
    return await answer
  } catch (error) {
    await disarm($, arm)
    throw error
  }
}

async function parkOther($: EngineInterface, slug: string, reason: string): Promise<string> {
  const parked = await ledgerJson<Parked>($, ['task', 'park', slug, '--reason', reason])
  return parked.ok ? `Parked ${slug}. Parked: ${parked.parked.date} — ${parked.parked.reason}` : `Could not park ${slug}. ${parked.error}`
}

/** `currentRepo` is the key `repo` is an alias of, for a ledger still filed under an old key. */
type Listed = { tasks: { slug: string; repo: string; currentRepo?: string; main?: string; host?: string }[] }

/**
 * Whether the repo at `main` has a live task `slug`. With `remoteRepo`, the repo key of that repo, the key alone decides:
 * one key is one repo in every clone, so the task's main may be another clone's, here or on another machine. An error
 * when `ledger list` failed.
 */
async function hasTask($: EngineInterface, slug: string, main: string, { remoteRepo }: { remoteRepo?: string } = {}): Promise<boolean | { error: string }> {
  const listed = await ledgerJson<Listed>($, ['list'])
  const inRepo = (task: Listed['tasks'][number]): boolean => (remoteRepo === undefined ? task.main === main : (task.currentRepo ?? task.repo) === remoteRepo)
  return listed.ok ? listed.tasks.some(task => task.slug === slug && inRepo(task)) : { error: listed.error }
}

/** What `ledger task retire --dry-run` tells of the branch of a finished task; a failed dry run only makes the hint plainer. */
async function branchFacts($: EngineInterface, slug: string): Promise<BranchFacts> {
  const plan = await ledgerJson<RetirePlan>($, ['task', 'retire', slug, '--dry-run'], LONG_TIMEOUT_MS)
  if (!plan.ok || plan.worktree === undefined) return undefined
  return { ...plan.worktree, blockedBy: plan.blocked ? plan.blockers.map(({ reason }) => reason) : [] }
}

/**
 * Shown as the switch ends, after the clear if there is one, because the model may have just finished the last step. The
 * lines are only advice: when the retire dry run fails, the retire line leaves out the branch facts. `handsBack` is false
 * after /ledger:go, which moves on to the task it names; after /ledger:next a child task hands control back to its parent
 * and names no other child. `finished` is what cleanUp found of the task, which also pruned its build folders; unknown
 * shows nothing. The retire dry run asks git and gh whether the branch is merged, which can take seconds.
 */
async function showRetireHint($: EngineInterface, previous: PreviousTask, handsBack: boolean, finished: boolean | undefined): Promise<void> {
  if (!finished) return
  await $.ui.log(retireHint(previous.slug, await branchFacts($, previous.slug)))
  const { parent, main: here } = previous
  if (handsBack && parent !== undefined) await $.ui.log(handBackHint(previous.slug, taskName({ slug: parent.slug, main: parent.main ?? here ?? '' }, here)))
}

/** A /ledger:next or /ledger:go with no person at the prompt, whose new session another mod may start by itself. */
const isTypedSwitch = (arm: Armed): arm is NextArm | GoArm => (arm.mode === 'next' || arm.mode === 'go') && arm.typed === true

/**
 * The arm at the turn end. A typed switch this module armed ends even when the arm cannot be read, as its new session may
 * start by itself and needs the claims released; any other arm that cannot be read stops the turn end.
 */
async function readArm($: EngineInterface): Promise<Armed | null | undefined> {
  try {
    return (await $.state.get(armed)).value
  } catch (error) {
    if (lastArm !== null && isTypedSwitch(lastArm)) return lastArm
    throw error
  }
}

/** The worktree of the task a clear leaves, whose build folders the clean-up prunes once that task is finished. */
function leftWorktree(arm: Armed): string | undefined {
  if (arm.mode === 'park') return undefined
  if (arm.mode === 'go') return arm.previous?.worktree ?? arm.worktree
  return arm.mode === 'close' ? arm.worktree : arm.previous.worktree
}

/**
 * At a clear point: prunes the build folders of the finished task of `worktree`, then deletes what belongs to no task,
 * and shows one line on all that freed. Whether that task is finished; undefined when the clean-up failed. The line is
 * only advice, so a failure shows none.
 */
async function cleanUp($: EngineInterface, worktree: string | undefined): Promise<boolean | undefined> {
  try {
    const cleaned = await ledgerJson<Cleaned>($, ['worktrees', 'auto-clean', '--session', await $.session.id(), ...(worktree === undefined ? [] : ['--worktree', worktree])], LONG_TIMEOUT_MS)
    if (!cleaned.ok) return undefined
    if (cleaned.message) await $.ui.log(cleaned.message)
    return cleaned.finished
  } catch {
    return undefined
  }
}

/**
 * The simple commands of a shell script, each as its words with the quotes taken off. A command ends at ;, &, |, (, ), a
 * backquote or a newline outside quotes. A comment, the body of a here-document, the values of an array assignment
 * name=( … ), and a redirect's target and file descriptor number, as in 2>/dev/null or 2>&1, belong to no command. Text in
 * double quotes stays one word, with any command substitution in it.
 */
function shellCommands(script: string): string[][] {
  const commands: string[][] = [[]]
  const bodies: { end: string; tabs: boolean }[] = []
  let word: string | undefined
  let delimiter: { tabs: boolean } | undefined
  let inArray = false
  let redirectTarget = false
  const endWord = (): void => {
    if (word === undefined) return
    if (delimiter !== undefined) bodies.push({ end: word, tabs: delimiter.tabs })
    else if (redirectTarget) redirectTarget = false
    else if (!inArray) commands[commands.length - 1].push(word)
    word = undefined
    delimiter = undefined
  }
  const endCommand = (): void => {
    endWord()
    delimiter = undefined
    redirectTarget = false
    if (commands[commands.length - 1].length > 0) commands.push([])
  }
  /** Where the line after the here-document bodies that start at `at` begins. */
  const afterBodies = (at: number): number => {
    for (const { end, tabs } of bodies.splice(0)) {
      while (at < script.length) {
        const newline = script.indexOf('\n', at)
        const stop = newline === -1 ? script.length : newline
        const line = script.slice(at, stop)
        at = stop + 1
        if ((tabs ? line.replace(/^\t+/, '') : line) === end) break
      }
    }
    return at
  }
  let at = 0
  while (at < script.length) {
    const char = script[at]
    if (char === "'") {
      const close = script.indexOf("'", at + 1)
      const stop = close === -1 ? script.length : close
      word = (word ?? '') + script.slice(at + 1, stop)
      at = stop + 1
    } else if (char === '"') {
      let text = ''
      for (at += 1; at < script.length && script[at] !== '"'; at += 1) {
        if (script[at] === '\\') at += 1
        text += script[at] ?? ''
      }
      word = (word ?? '') + text
      at += 1
    } else if (char === '\\') {
      if (script[at + 1] !== '\n') word = (word ?? '') + (script[at + 1] ?? '')
      at += 2
    } else if (char === '#' && word === undefined) {
      const newline = script.indexOf('\n', at)
      at = newline === -1 ? script.length : newline
    } else if (char === '(' && word !== undefined && ARRAY_ASSIGNMENT.test(word)) {
      endWord()
      inArray = true
      at += 1
    } else if (inArray && ' \t\n)'.includes(char)) {
      endWord()
      if (char === ')') inArray = false
      at += 1
    } else if (char === '\n') {
      endCommand()
      at = afterBodies(at + 1)
    } else if (char === '&' && (script[at + 1] === '>' || '<>'.includes(script[at - 1] ?? ''))) {
      // A redirect such as 2>&1, >&2 or &> file, not the end of a command.
      endWord()
      at += 1
    } else if (';&|()`'.includes(char)) {
      endCommand()
      at += 1
    } else if (script.startsWith('<<<', at)) {
      endWord()
      at += 3
    } else if (script.startsWith('<<', at)) {
      endWord()
      delimiter = { tabs: script[at + 2] === '-' }
      at += delimiter.tabs ? 3 : 2
    } else if ('<>'.includes(char)) {
      if (word !== undefined && /^\d+$/.test(word)) word = undefined
      endWord()
      redirectTarget = true
      at += 1
    } else if (' \t'.includes(char)) {
      endWord()
      at += 1
    } else {
      word = (word ?? '') + char
      at += 1
    }
  }
  endCommand()
  return commands.filter(words => words.length > 0)
}

/** Words after which a command still starts: reserved words of the shell, and the builtin `command`. */
const BEFORE_COMMAND = new Set(['!', '{', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'command'])

const ASSIGNMENT = /^[A-Za-z_]\w*=/

const ARRAY_ASSIGNMENT = /^[A-Za-z_]\w*\+?=$/

/** The words of a simple command from the program on, past its variable assignments and the reserved words before it. */
function programWords(words: string[]): string[] {
  const start = words.findIndex(word => !ASSIGNMENT.test(word) && !BEFORE_COMMAND.has(word))
  return start === -1 ? [] : words.slice(start)
}

/** Whether a simple command runs `gh pr create` without -h or --help, which would only print its help. */
function isGhPrCreate(words: string[]): boolean {
  const [gh, pr, create, ...rest] = programWords(words)
  return gh === 'gh' && pr === 'pr' && create === 'create' && !rest.some(word => word === '-h' || word === '--help')
}

const runsGhPrCreate = (command: string): boolean => shellCommands(command).some(isGhPrCreate)

/** The slugs a script starts with `ledger task start`, by any path to ledger: its `--slug`, or the slug of its task name. */
function startedSlugs(command: string): string[] {
  return shellCommands(command).flatMap(words => {
    const [program = '', group, action, ...rest] = programWords(words)
    if (basename(program) !== 'ledger' || group !== 'task' || action !== 'start') return []
    const at = rest.indexOf('--slug')
    const joined = rest.find(word => word.startsWith('--slug='))?.slice('--slug='.length)
    const name = joined ?? (at === -1 ? rest.find(word => !word.startsWith('-')) : rest[at + 1])
    return name === undefined ? [] : [name.split('@', 1)[0] ?? name]
  })
}

type StartOutcome = 'started' | 'starting' | 'in-place' | 'asks' | 'refused'

/** The status `ledger task start` printed: its first line, a question with `- ` options, or its JSON. */
function startOutcome(stdout: string): StartOutcome | undefined {
  const text = stdout.trim()
  if (text.startsWith('{')) {
    try {
      const { status } = JSON.parse(text) as { status?: unknown }
      return status === 'started' || status === 'starting' || status === 'in-place' || status === 'asks' || status === 'refused' ? status : undefined
    } catch {
      return undefined
    }
  }
  const first = /^(started|starting|in place|refused)\s/.exec(text)?.[1]
  if (first !== undefined) return first === 'in place' ? 'in-place' : (first as StartOutcome)
  return /\n- \S/.test(text) ? 'asks' : undefined
}

/** Whether a tool call may open a PR: `gh pr create` in Bash, or an MCP tool whose name ends in pull_request_create. */
const opensPr = (tool: string, command: unknown): boolean => (tool === 'Bash' ? typeof command === 'string' && runsGhPrCreate(command) : tool.endsWith('pull_request_create'))

/**
 * After a turn that may have opened a PR some other way than `ledger task pr`, records it on the session's own task and
 * sheds its worktree, as `ledger task pr` does. The mark is used once; a failure leaves the PR for `ledger task pr`, and
 * so does a turn whose session lookup stopped for a person, which looks the session up no more.
 */
async function recordOpenedPr($: EngineInterface, lookupStoppedThisTurn: boolean): Promise<void> {
  try {
    const sessionId = await $.session.id()
    const { value } = await $.state.get(prOpened)
    if (value?.sessionId !== sessionId) return
    await $.state.set(prOpened, null)
    if (lookupStoppedThisTurn) return
    const session = await readSession($)
    const own = session.ok ? ownTask(session) : undefined
    if (own === undefined) return
    const recorded = await ledgerJson<Shown>($, ['task', 'auto-pr', own.worktree], LONG_TIMEOUT_MS)
    if (recorded.ok && recorded.message) await $.ui.log(recorded.message)
  } catch {}
}

/**
 * Names the session after its task with /rename, because a hook's sessionTitle does not reach Remote Control in VS Code.
 * Only a new title runs /rename: a new task, which replaces a title the operator gave too. A failed /rename is tried again
 * next turn; it is not worth a line in the transcript.
 */
async function titleSession($: EngineInterface, title: string): Promise<void> {
  try {
    const sessionId = await $.session.id()
    const { value: last } = await $.state.get(titled)
    // A title from before titles were kept per session is a plain string, and so names no session.
    if (last?.sessionId !== sessionId || last.title !== title) {
      await $.command.run({ command: 'rename', args: title })
      await $.state.set(titled, { sessionId, title })
    }
  } catch {}
}

/** The context size once it reaches this session's next clear point. */
async function clearPointDue($: EngineInterface, every: number): Promise<{ sessionId: string; tokens: number } | undefined> {
  if (every <= 0) return undefined
  const { tokens } = (await $.session.usage()).context
  if (tokens === undefined) return undefined
  const sessionId = await $.session.id()
  const { value } = await $.state.get(clearPoint)
  return tokens < (value?.sessionId === sessionId ? value.threshold : every) ? undefined : { sessionId, tokens }
}

/** No clear point is offered while an agent runs: a clear would cut it off. */
const agentRuns = async ($: EngineInterface): Promise<boolean> => (await $.agent.list()).some(({ status }) => status === 'running')

/** Marks a clear-point offer for the next prompt. The offer is only advice, so a failure skips it, as a failed rename does. */
async function markClearPoint($: EngineInterface, every: number): Promise<void> {
  try {
    const due = await clearPointDue($, every)
    if (due !== undefined && !(await agentRuns($))) await $.state.set(clearPoint, { sessionId: due.sessionId, threshold: due.tokens + every, pending: due.tokens })
  } catch {}
}

/**
 * Set when a tool call of this turn passed the clear point while an agent ran, or in a session with an armed switch or
 * with no unfinished task of its own, so neither the later calls of the turn nor its end list the agents or look the
 * session up again. The turn end resets it. It assumes the hooks module is loaded once per session, as switchStarting does.
 */
let clearPointQuiet = false

/** The last mid-turn check, which the next one waits for, so tool calls that overlap cannot both pass one clear point. */
let clearPointCheck: Promise<unknown> = Promise.resolve()

function checkClearPointInTurn($: EngineInterface, every: number): Promise<string | undefined> {
  const advice = clearPointCheck.then(() => midTurnClearPoint($, every))
  clearPointCheck = advice.catch(() => undefined)
  return advice
}

/**
 * The advice for a tool result once the context passes the clear point in the middle of a turn. It is marked as given,
 * so neither the turn end nor the next prompt repeats it. Only past the clear point does it read the arm and the session.
 */
async function midTurnClearPoint($: EngineInterface, every: number): Promise<string | undefined> {
  if (clearPointQuiet) return undefined
  const due = await clearPointDue($, every)
  if (due === undefined) return undefined
  const session = (await agentRuns($)) || (await $.state.get(armed)).value ? undefined : await readSession($, CLEAR_POINT_TIMEOUT_MS)
  const own = session?.ok ? ownTask(session) : undefined
  if (own === undefined || own.finished) {
    clearPointQuiet = true
    return undefined
  }
  await $.state.set(clearPoint, { sessionId: due.sessionId, threshold: due.tokens + every, pending: null })
  return midTurnClearPointReminder(due.tokens)
}

/** The context size of this session's marked offer, which the prompt now carries; `undefined` when there is none. */
async function takeClearPoint($: EngineInterface): Promise<number | undefined> {
  const { value } = await $.state.get(clearPoint)
  if (value === undefined || value.pending === null || value.sessionId !== (await $.session.id())) return undefined
  await $.state.set(clearPoint, { ...value, pending: null })
  return value.pending
}

/**
 * Whether `ledger mailbox receive` found mailbox message `id` seen before on this host. Any other answer, a failure
 * included, counts as a first delivery, as a duplicate costs less than a lost message.
 */
async function seenBefore($: EngineInterface, id: string): Promise<boolean> {
  const answer = await ledgerJson<{ receipt: unknown }>($, ['mailbox', 'receive', id], METER_TIMEOUT_MS)
  return answer.ok && answer.receipt === 'seen'
}

/** The first line a host puts on a message that another session's agent sent, such as `[<host>: the agent in … sent this message, not the user.]`. */
const AGENT_RELAY = /^\[[^\]:]+: the agent in .* sent this message, not the user\.\]$/

/**
 * A prompt's text after the relay line or one T3 note (LLP 0004, "T3's note"), and whether either came first: such a
 * prompt is not typed, as a T3 note only ever denies.
 */
function relayBody(text: string): { body: string; relayed: boolean } {
  const trimmed = text.trim()
  const [first = '', ...rest] = trimmed.split(/\r?\n/)
  if (AGENT_RELAY.test(first)) return { body: rest.join('\n').trim(), relayed: true }
  const body = withoutT3Note(trimmed)
  return { body: body.trim(), relayed: body !== trimmed }
}

/**
 * The task a go prompt names, `<slug>` or `<slug>@<repo>`, and the start id of a start's first message; `relayed` when
 * another session's agent sent the prompt, not the operator.
 */
type GoPrompt = { name: string; start?: string; relayed: boolean }

/**
 * The go prompt whose first paragraph is exactly `go <name>`, as a /ledger:go or /ledger:next sends it after the clear,
 * or an agent sends another session, where a relay line comes first and the instructions follow; or the first message of
 * a start, `go <slug>@<key> #start:<id>`, whose start id is a word of its own (LLP 0004, "Arrival on the target").
 */
function goPrompt(text: string): GoPrompt | undefined {
  const { body, relayed } = relayBody(text)
  const [paragraph = ''] = body.split(/\r?\n[ \t]*\r?\n/)
  const [, name, start] = /^go\s+([^\s-]\S*)(?:\s+#start:(\S+))?$/.exec(paragraph.trim()) ?? []
  if (name === undefined) return undefined
  return start === undefined ? { name, relayed } : { name, start, relayed }
}

/**
 * A line for the model beside the prompt; `asks` when the turn asks the operator: another session holds the task, a
 * person must act first, or a start asks which task is meant.
 */
type ClaimLine = { text: string; asks: boolean }

const MOVE_LINE = new RegExp(`^move ([^@\\s]+)@(\\S+) #move:(${MOVE_ID})$`)

/**
 * The task and the move id of `text` when, after at most one T3 note, it is exactly the one line a move request delivers
 * (LLP 0004, "Moving an active task"), with a slug and a repo key as the store takes them.
 */
function moveLine(text: string): { name: string; id: string } | undefined {
  const [, slug, key, id] = MOVE_LINE.exec(withoutT3Note(text).trimEnd()) ?? []
  if (slug === undefined || key === undefined || id === undefined) return undefined
  return READABLE_SLUG.test(slug) && isRepoKeyShape(key) ? { name: `${slug}@${key}`, id } : undefined
}

/** The line a move line or a go prompt adds for the model; none for any other prompt. */
async function promptLine($: EngineInterface, text: string): Promise<ClaimLine | undefined> {
  const move = moveLine(text)
  if (move !== undefined) return moveAtPrompt($, move).catch((error): ClaimLine => ({ text: unknownMoveMessage(move.name, move.id, message(error)), asks: false }))
  const go = goPrompt(text)
  return go === undefined ? undefined : goAtPrompt($, go).catch((error): ClaimLine => ({ text: notStartedMessage(go.name, message(error)), asks: false }))
}

/**
 * Names the task a "Take over" pick may approve, and the `--from` its take-over keeps. A lost record only makes that pick
 * approve nothing.
 */
async function recordHeld($: EngineInterface, sessionId: string, slug: string, from?: string): Promise<void> {
  await $.state.set(heldTask, { sessionId, slug, ...(from === undefined ? {} : { from }) }).catch(() => undefined)
}

/**
 * The `--from` of this session's /ledger:go that found `slug` held, as go.md's "Take over" names the task alone. None
 * when the record is lost or unread, as the take-over can go on without it.
 */
async function heldFrom($: EngineInterface, slug: string): Promise<string | undefined> {
  const { value } = await $.state.get(heldTask).catch(() => ({ value: null }))
  return value?.slug === slug && value.sessionId === (await $.session.id()) ? value.from : undefined
}

/**
 * Carries a go prompt on in this session, with a line for the model that never stops the turn. The first message of a
 * start arrives with its start id. A `go <name>` resumes an active task this session holds, or the one a cleared
 * /ledger:go handed it, from the session that handed it over: the first go prompt after the clear ends that hand-over.
 * Only the operator's own go starts a task that is no resume, which goes on here or opens the task's work thread (LLP
 * 0004, "Where the work runs"); an agent's go or a hand-over's only resumes. A task another session holds live is the
 * operator's to take over.
 */
async function goAtPrompt($: EngineInterface, { name, start, relayed }: GoPrompt): Promise<ClaimLine> {
  const sessionId = await $.session.id()
  if (start !== undefined) return arrivalLine($, sessionId, name, await ledgerJson<Arrival>($, ['task', 'arrive', name, '--start', start, '--session', sessionId], LONG_TIMEOUT_MS))
  const { value: handedOver } = await $.state.get(handover).catch(() => ({ value: null }))
  if (handedOver) await $.state.set(handover, null).catch(() => undefined)
  const from = handedOver?.slug === slugOf(name) ? ['--from', handedOver.from] : []
  const resumed = await ledgerJson<Arrival>($, ['task', 'arrive', name, '--resume', ...from, '--session', sessionId])
  if (resumed.ok && resumed.status === 'arrived') return carriedOn($, sessionId, resumed)
  if (resumed.ok) return relayed || from.length > 0 ? { text: notResumedMessage(name, resumed.reason), asks: false } : startLine($, sessionId, name)
  if (resumed.needsOperator) return { text: claimNeedsOperatorMessage(name, resumed.error, ledgerBin($), sessionId, from), asks: true }
  if (resumed.held === undefined) return { text: claimFailedMessage(name, resumed.error), asks: false }
  await recordHeld($, sessionId, name)
  return { text: heldMessage(name, resumed.held, ledgerBin($), sessionId), asks: true }
}

const slugOf = (name: string): string => name.split('@', 1)[0] ?? name

/**
 * Runs the move a delivered move line asks for, in code, so the model never runs it. ledger task move --request checks
 * the request in the store and takes the destination from it, so the prompt's text alone moves nothing. It runs for
 * this session, whose own claim does not refuse it; the name goes after `--`, as a stored slug may begin with a dash.
 */
async function moveAtPrompt($: EngineInterface, { name, id }: { name: string; id: string }): Promise<ClaimLine> {
  const moved = await ledgerJson<MovedByRequest>($, ['task', 'move', '--request', id, '--session', await $.session.id(), '--', name], LONG_TIMEOUT_MS)
  if (moved.ok) return { text: movedMessage(name, id, moved), asks: false }
  return { text: moved.code === 'move-refused' ? notMovedMessage(name, id, moved.error) : unknownMoveMessage(name, id, moved.error), asks: false }
}

async function arrivalLine($: EngineInterface, sessionId: string, name: string, arrived: Answer<Arrival>): Promise<ClaimLine> {
  if (!arrived.ok) return startFailed(name, arrived)
  return arrived.status === 'arrived' ? carriedOn($, sessionId, arrived) : { text: notStartedMessage(name, arrived.reason), asks: false }
}

/** Starts `name` through `ledger task start`, which reserves it and goes on in this session or opens its work thread. */
async function startLine($: EngineInterface, sessionId: string, name: string): Promise<ClaimLine> {
  const started = await ledgerJson<TaskStart>($, ['task', 'start', name, '--session', sessionId], LONG_TIMEOUT_MS)
  if (!started.ok) return startFailed(name, started)
  switch (started.status) {
    case 'in-place':
      return carriedOn($, sessionId, started)
    case 'started':
    case 'starting':
      return { text: threadStartMessage(started), asks: false }
    case 'asks':
      return { text: startAsksMessage(name, started.question, started.options, ledgerBin($)), asks: true }
    case 'refused':
      return { text: notStartedMessage(name, started.reason), asks: false }
  }
}

const startFailed = (name: string, { error, needsOperator }: { error: string; needsOperator?: true }): ClaimLine =>
  needsOperator ? { text: startNeedsOperatorMessage(name, error), asks: true } : { text: notStartedMessage(name, error), asks: false }

/**
 * The line for a task this session carries on. A task it claimed forgets one found held before, so a later "Take over"
 * pick cannot approve taking that one over, and lets the turn ends mark the claims active again after a mark that needed
 * a person; a parent claims nothing.
 */
async function carriedOn($: EngineInterface, sessionId: string, carried: CarriedOn): Promise<ClaimLine> {
  if (carried.worktree !== undefined) {
    await $.state.set(heldTask, null).catch(() => undefined)
    await $.state.set(touchStopped, null).catch(() => undefined)
    await $.state.set(claimedTask, { sessionId, slug: carried.slug }).catch(() => undefined)
  }
  return { text: carriedOnMessage(carried), asks: false }
}

/** The task this session last claimed with a `go <slug>` prompt; undefined when it claimed none, or the read failed. */
async function claimedSlug($: EngineInterface): Promise<string | undefined> {
  try {
    const sessionId = await $.session.id()
    const { value } = await $.state.get(claimedTask)
    return value?.sessionId === sessionId ? value.slug : undefined
  } catch {
    return undefined
  }
}

/**
 * Marks every claim of this session active, so that none expires while the session works, whichever way it was taken.
 * Only a touch that succeeded counts, so a failure is tried again at the next turn end. A touch that needs a person is
 * not: the operator is told once, and this session touches again only after a `go <slug>` prompt claims a task.
 */
async function touchClaims($: EngineInterface): Promise<void> {
  try {
    const sessionId = await $.session.id()
    const now = await $.clock.now()
    const { value } = await $.state.get(touched)
    if (value?.sessionId === sessionId && now - value.at < TOUCH_EVERY_MS) return
    const { value: stopped } = await $.state.get(touchStopped)
    if (stopped?.sessionId === sessionId) return
    const touch = await ledgerJson<Touched>($, ['task', 'touch', '--all', '--session', sessionId])
    if (touch.ok) await $.state.set(touched, { sessionId, at: now })
    else if (touch.needsOperator) {
      // Written before the log line, so that a failed write repeats the touch, never the line.
      await $.state.set(touchStopped, { sessionId })
      await $.ui.log(touchStoppedMessage(touch.error))
    }
  } catch {}
}

/**
 * Adds this session to the meter of the task of its folder, which `ledger task meter` finds, so a report counts a session
 * that entered the worktree after it started elsewhere. Once a session for each folder: a call that added the event, or
 * found no task in the folder, is remembered; one that failed to write, start or finish in time is tried again at the
 * next turn end. A folder with no task stays remembered, so a task that takes that folder later in the same session
 * does not get the session from this hook. A session that works in two task folders is a session of both, and each task
 * counts its whole cost. Never throws, so the meter cannot change the turn end.
 */
async function meterSession($: EngineInterface): Promise<void> {
  try {
    const sessionId = await $.session.id()
    const folder = await $.session.cwd()
    const { value } = await $.state.get(meteredFolder)
    if (value?.sessionId === sessionId && value.folder === folder) return
    const at = new Date(await $.clock.now()).toISOString()
    const metered = await ledgerJson<Metered>($, ['task', 'meter', 'session', '--at', at, '--session', sessionId], METER_TIMEOUT_MS)
    if (metered.ok || metered.task === null) await $.state.set(meteredFolder, { sessionId, folder })
  } catch {}
}

/** Ends every claim of session `sessionId`, by default this one. A failure only leaves the claims to expire. */
async function releaseClaims($: EngineInterface, sessionId?: string): Promise<void> {
  try {
    await ledgerText($, ['task', 'release', '--all', '--session', sessionId ?? (await $.session.id())])
  } catch {}
}

/** The title of the claimed task `slug` from `session`'s ledgers; its bare slug when they do not list it. */
const claimedTitle = ({ ledgers }: Session, slug: string | undefined): string | undefined =>
  slug === undefined ? undefined : (ledgers.find(ledger => ledger.slug === slug)?.title ?? slug)

/**
 * The folder this session moved into on purpose: where it ended its first turn, or entered with EnterWorktree. A Bash cd
 * moves the session too, as when the model only runs a check in another task's worktree, and must not make the session
 * look as if it took that task over. The first turn end counts, so a session that starts in a worktree, after a clear or
 * in a new T3 thread, is still named after it. Undefined when the state cannot be read.
 */
async function enteredFolderOf($: EngineInterface): Promise<string | undefined> {
  try {
    const sessionId = await $.session.id()
    const { value } = await $.state.get(enteredFolder)
    if (value?.sessionId === sessionId) return value.folder
    const folder = await $.session.cwd()
    await $.state.set(enteredFolder, { sessionId, folder })
    return folder
  } catch {
    return undefined
  }
}

// A cd into a subfolder of the worktree the session entered still works on that worktree's task.
const isWithin = (folder: string, worktree: string): boolean => folder === worktree || folder.startsWith(`${worktree}/`)

/** At a turn end that does not clear: the model may have just finished or reopened the task, which auto-prune acts on once. */
async function finishTurn($: EngineInterface, clearPointTokens: number): Promise<void> {
  const session = await readSession($)
  if (!session.ok) return
  const own = ownTask(session)
  const entered = await enteredFolderOf($)
  const claimed = await claimedSlug($)
  const ownTitle = own !== undefined && ((entered !== undefined && isWithin(entered, own.worktree)) || own.slug === claimed) ? session.title : undefined
  // A worktree's own task replaces the claim as the task the session works on, so the claim must not name it again later.
  if (ownTitle !== undefined) await $.state.set(claimedTask, null).catch(() => undefined)
  const title = ownTitle ?? claimedTitle(session, claimed)
  if (title !== undefined) await titleSession($, title)
  if (own === undefined) return
  const pruned = await ledgerJson<AutoPruned>($, ['worktrees', 'auto-prune', own.worktree])
  if (pruned.ok && pruned.message) await $.ui.log(pruned.message)
  if (!(pruned.ok && pruned.finished)) await markClearPoint($, clearPointTokens)
}

/**
 * `given` without its `--label <label>` pairs, and those pairs as `ledger` takes them, which checks each label itself. A
 * last `--label` with no label stays one, so `ledger` says it lacks its value.
 */
function withoutLabels(given: string[]): { rest: string[]; labels: string[] } {
  const rest: string[] = []
  const labels: string[] = []
  for (let index = 0; index < given.length; index++) {
    if (given[index] !== '--label') rest.push(given[index])
    else {
      labels.push(...given.slice(index, index + 2))
      index++
    }
  }
  return { rest, labels }
}

function archiveArgs(given: string[]): string[] {
  const { rest, labels } = withoutLabels(given)
  const term = rest.filter(word => word !== '--all').join(' ')
  return ['task', 'archive', ...(term === '' ? [] : [term]), ...(rest.includes('--all') ? ['--all'] : []), ...labels]
}

/** /ledger:parent takes `<slug> [<action> <child>]`; `ledger tree` takes the action first, and `show` for none. */
function treeArgs(given: string[]): string[] {
  const { rest, labels } = withoutLabels(given)
  const options = rest.filter(word => word.startsWith('-'))
  const [slug = '', action = 'show', ...more] = rest.filter(word => !word.startsWith('-'))
  return ['tree', action, slug, ...more, ...options, ...labels]
}

// The hook sees the model's raw input: the name may be missing, or carry a leading slash the Skill tool strips later.
const skillName = (skill: string | undefined): string => (skill ?? '').trim().replace(/^\//, '')

const answered = (text: string): Promise<Answered> => Promise.resolve({ text, ok: true })

/**
 * The answer of a command answered by text alone, with no markdown turn after it; `undefined` for every other command.
 * Not async, so that the Skill hook passes a /ledger:go call on without a wait, and /ledger:go reserves its turn's switch
 * before an overlapping call can.
 */
function answerOf($: EngineInterface, command: string, args: string | undefined): Promise<Answered> | undefined {
  const given = words(args)
  switch (command) {
    case 'ledger:all': {
      const list = ledgerAnswer($, ['list', '--archived', ...withoutLabels(given).labels])
      return given.includes('--scan') ? list.then(({ text, ok }) => ({ text: `${SCAN_DROPPED}\n\n${text}`, ok })) : list
    }
    case 'ledger:archive':
      return ledgerAnswer($, archiveArgs(given))
    case 'ledger:parent':
      return withoutLabels(given).rest.every(word => word.startsWith('-')) ? answered(PARENT_USAGE) : ledgerAnswer($, treeArgs(given))
    case 'ledger:worktrees':
      return ledgerAnswer($, ['worktrees', ...given], LONG_TIMEOUT_MS)
    case 'ledger:retire':
      return ledgerAnswer($, ['task', 'retire', ...given], LONG_TIMEOUT_MS)
    case 'ledger:help':
      return answered(HELP)
    case 'ledger:root': {
      const args = rootArgs(given)
      return args === undefined ? answered(ROOT_USAGE) : ledgerAnswer($, args)
    }
  }
  return undefined
}

/** /ledger:root takes `[<minutes>|off|status]`; with no argument it is `ledger root on`. */
function rootArgs(given: string[]): string[] | undefined {
  if (given.length === 0) return ['root', 'on']
  if (given.length > 1) return undefined
  const [word] = given
  if (word === 'off' || word === 'status') return ['root', word]
  return /^\d+$/.test(word) ? ['root', 'on', '--minutes', word] : undefined
}

// /ledger:next is typed-only too, unless the operator just picked the clear-point option: its own Skill hook decides.
const TYPED_ONLY = new Set(['ledger:close', 'ledger:park', 'ledger:root'])

/** The operator's answers in a question box. An answer the box gave itself after the operator was away is not the operator's. */
function operatorAnswers(asked: ToolCallResult<'AskUserQuestion'>): string[] {
  if (asked.deny !== undefined || asked.isError === true || asked.result.afkTimeoutMs !== undefined) return []
  return Object.values<unknown>(asked.result.answers).filter(answer => typeof answer === 'string')
}

const labelsOf = (option: string): string[] => [option, `${option} (Recommended)`]

const offers = ({ questions }: { questions: readonly { options: readonly { label: string }[] }[] }, option: string): boolean =>
  questions.some(({ options }) => options.some(({ label }) => labelsOf(option).includes(label)))

/**
 * Whether the operator picked the clear-point option. A multi-select answer joins its labels with ", ", which the
 * option's label holds too, so a pick is matched as a whole label between separators rather than by splitting.
 */
const picksClearPoint = (asked: ToolCallResult<'AskUserQuestion'>): boolean =>
  operatorAnswers(asked).some(answer => labelsOf(CLEAR_POINT_OPTION).some(label => `, ${answer}, `.includes(`, ${label}, `)))

/**
 * Adds a question box of the main session to the meter of the session's task, which `ledger task meter` finds by the
 * session folder: a clear point when the box offers the clear-point option, as a report counts those apart from
 * questions, and a question otherwise. A denied or failed box was never put to the operator, so it adds nothing; one
 * that answered itself while the operator was away was, so it adds a question with no answer time. Never throws, so
 * the meter cannot change what the box hands back.
 */
async function addToMeter($: EngineInterface, box: Parameters<typeof offers>[0], asked: ToolCallResult<'AskUserQuestion'>, askedAt: number, returnedAt: number): Promise<void> {
  try {
    if (asked.deny !== undefined || asked.isError === true) return
    const kind = offers(box, CLEAR_POINT_OPTION) ? 'clear-point' : 'question'
    const answered = operatorAnswers(asked).length > 0 ? ['--answered', new Date(returnedAt).toISOString()] : []
    await ledgerText($, ['task', 'meter', kind, '--asked', new Date(askedAt).toISOString(), ...answered, '--session', await $.session.id()], METER_TIMEOUT_MS)
  } catch {}
}

/**
 * Runs `ledger task question <args>` for the session's task, which marks under ## Location that the session waits on the
 * operator. Never throws, and waits no longer than a meter call, so it cannot change what the box hands back.
 */
async function runQuestionCommand($: EngineInterface, args: string[]): Promise<void> {
  try {
    await ledgerText($, ['task', 'question', ...args, '--session', await $.session.id()], METER_TIMEOUT_MS)
  } catch {}
}

/**
 * Whether the operator's whole answer is "Take over": one that also names another option is no pick, as it ends a claim.
 * In a box with several questions the answer may belong to another one, so only a box with one answer counts.
 */
const picksTakeOver = (asked: ToolCallResult<'AskUserQuestion'>): boolean => {
  const answers = operatorAnswers(asked)
  return answers.length === 1 && labelsOf(TAKE_OVER_OPTION).includes(answers[0])
}

/** The held task a "Take over" pick approves the take-over of; none when this session found none held. */
async function heldSlug($: EngineInterface): Promise<string | null> {
  const { value } = await $.state.get(heldTask)
  return value?.sessionId === (await $.session.id()) ? value.slug : null
}

/** Whether only the operator may run `command` with `args`: it deletes, writes or clears the session. */
function isTypedOnly(command: string, args: string | undefined): boolean {
  const given = words(args)
  switch (command) {
    case 'ledger:parent': {
      // A label filter changes nothing, so it leaves the show to the model.
      const [, action] = withoutLabels(given).rest
      return action !== undefined && action !== 'next'
    }
    // --force discards uncommitted changes and unmerged work.
    case 'ledger:retire':
      return given.includes('--force')
    case 'ledger:worktrees':
      return (given[0] === 'prune' || given[0] === 'prune-orphans') && !given.includes('--dry-run')
  }
  return TYPED_ONLY.has(command)
}

export const register: Register = (on, options) => {
  const clearPointTokens = typeof options.clearPointTokens === 'number' ? options.clearPointTokens : 0

  on('session.start', async ($, e, next) => {
    // A failed write leaves the session counted as a person's, which is today's behaviour.
    try {
      await $.state.set(sessionStart, { sessionId: await $.session.id(), interactive: e.isInteractive })
    } catch {}
    await $.command.register({
      name: 'ledger',
      description: 'Show the goal, current step and next step of each task ledger this session works on. /ledger <name> shows those whose slug holds it.',
    })
    return next(e)
  })

  on('command.run', { command: 'ledger' }, async ($, e) => {
    const session = await readSession($)
    if (!session.ok) return { text: `Could not list the task ledgers of this session. ${session.error}` }
    const filter = (e.args ?? '').trim()
    const shown = session.ledgers.filter(({ slug }) => slug.toLowerCase().includes(filter.toLowerCase()))
    if (shown.length > 0) return { text: formatLedgers(shown) }
    return { text: filter ? `No ledger matches "${filter}".` : 'No task ledgers found for this session. /ledger:all lists every task on this machine.' }
  })

  // The markdown command writes to the ledger, so it runs only for the session's own ledger. The exception is
  // /ledger:close after the session folder was removed: told there is no ledger, it writes nothing, and its turn's end clears.
  // A lookup that needs the operator also runs the markdown, which writes nothing and asks; with nothing armed, nothing clears.
  on('command.run', { command: ['ledger:close', 'ledger:next'] }, async ($, e, next) => {
    if (e.command === 'ledger:next') {
      const nextArmed = await armNext($)
      if ('text' in nextArmed) return nextArmed
      return next('askArgs' in nextArmed ? { ...e, args: nextArmed.askArgs } : withNextArgs(e, nextArmed.arm))
    }
    const session = await readSession($)
    if (!session.ok) return session.needsOperator ? next({ ...e, args: await askOperator($, session.error) }) : { text: lookupFailedMessage(session.error) }
    if (session.removed) {
      await writeArm($, { mode: 'close', slug: basename(session.folder) })
      return next({ ...e, args: 'ledger: none' })
    }
    const own = ownTask(session)
    if (own === undefined) return { text: noLedgerMessage(session.folder) }
    await writeArm($, { mode: 'close', slug: own.slug, worktree: own.worktree })
    // Set here, so only this hook can tell close.md that there is no ledger.
    return next({ ...e, args: `ledger: ${ownName(own, session.main)}` })
  }).catch(async ($, e, next) => {
    await writeArm($, null)
    return next.called ? next(e) : { text: lookupFailedMessage(next.error.message ?? next.error.kind) }
  })

  // A command.run hook cannot clear the session, and an answer of { text } ends no turn, so go.md runs a
  // model turn even when there is no ledger to write: its turn.complete is what clears.
  on('command.run', { command: 'ledger:go' }, async ($, e, next) => {
    // Should an engine raise both command.run and tool.call for one command, the second one sees this hook's own args.
    if (isGoArgs(e.args ?? '')) return next(e)
    const started = await startGo($, e.args ?? '', 'operator')
    if ('text' in started) return started
    if ('askArgs' in started) return next({ ...e, args: started.askArgs })
    return disarmedOnFailure($, started.arm, next({ ...e, args: started.args }))
  }).catch(async ($, e, next) => (next.called ? next(e) : { text: lookupFailedMessage(next.error.message ?? next.error.kind) }))

  // The other commands raise no command.run through the Skill tool either. The hook answers without running the tool, so
  // the model gets this text instead of the command's markdown, which is only the fallback for a hook that did not answer.
  // A success comes back as a result with the text as context; only a failure is a deny, which the model reads as an error.
  // Registered before the /ledger:go hook, so that an error thrown in this hook reaches this .catch, not the /ledger:go hook's.
  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    const command = skillName(e.skill)
    if (isTypedOnly(command, e.args)) return { deny: typedOnlyMessage(command, e.args ?? '') }
    const answer = answerOf($, command, e.args)
    if (answer === undefined) return next(e)
    const { text, ok } = await answer
    return ok ? { result: { success: true, commandName: command, status: 'inline' as const }, context: [text] } : { deny: text }
  }).catch(async ($, e, next) => (next.called ? next(e) : { deny: skillFailedMessage(skillName(e.skill), next.error.message ?? next.error.kind) }))

  // The model starts /ledger:go through the Skill tool, which raises no command.run: the Skill tool expands go.md itself.
  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    if (skillName(e.skill) !== 'ledger:go') return next(e)
    // A subagent's turn end does not clear, so the main session would clear at its own turn's end, mid-task.
    if (e.agentId !== undefined) return { deny: GO_FROM_SUBAGENT }
    // No slug has a colon, so even one of the lines this hook writes means the model passed them instead of a slug.
    if (/^(task|ledger):/.test(e.args ?? '')) return { deny: slugExpectedMessage(e.args ?? '') }
    const started = await startGo($, e.args ?? '', 'model')
    if ('text' in started) return { deny: started.text }
    if ('askArgs' in started) return next({ ...e, args: started.askArgs })
    // The permission prompt runs inside next(), after `ledger go`. A started worktree stays: the next /ledger:go finds it.
    const ran = await disarmedOnFailure($, started.arm, next({ ...e, args: started.args }))
    // A person's No at the permission prompt comes back as an error result, not as a deny.
    if (ran.isError === true) {
      await disarm($, started.arm)
      const reason = ran.text ?? ''
      const text = goDeniedMessage(started.target, started.fields, reason)
      // The engine shows the model its own rejection text instead, so only the person can learn what was done.
      if (text !== reason) await $.ui.log(text)
      return { ...ran, text }
    }
    if (ran.deny === undefined) return ran
    await disarm($, started.arm)
    return { ...ran, deny: goDeniedMessage(started.target, started.fields, ran.deny) }
  }).catch(async ($, e, next) => (next.called ? next(e) : { deny: lookupFailedMessage(next.error.message ?? next.error.kind) }))

  // handOff never throws, so a hook that fails did so before the hand-off: no mod got the request, and the work goes on here.
  on('command.run', { command: 'ledger:quick' }, async ($, e, next) => {
    const answer = await startQuick($, e.args)
    if (answer === undefined) return next(e)
    return 'args' in answer ? next({ ...e, args: answer.args }) : { text: answer.text }
  }).catch(async ($, e, next) => next(e))

  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    if (skillName(e.skill) !== 'ledger:quick') return next(e)
    // A mod may start the work in a new session on the operator's behalf, which is the main session's to ask for.
    if (e.agentId !== undefined) return { deny: QUICK_FROM_SUBAGENT }
    const answer = await startQuick($, e.args)
    if (answer === undefined) return next(e)
    if ('args' in answer) return next({ ...e, args: answer.args })
    return answer.ok ? { result: { success: true, commandName: 'ledger:quick', status: 'inline' as const }, context: [answer.text] } : { deny: answer.text }
  }).catch(async ($, e, next) => next(e))

  // The model may start /ledger:next only right after the operator picked the clear-point option, and once per pick.
  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    if (skillName(e.skill) !== 'ledger:next') return next(e)
    // Before the pick is checked, so that a subagent cannot use up the main session's pick.
    if (e.agentId !== undefined) return { deny: NEXT_FROM_SUBAGENT }
    const started = await startNext($, e.args ?? '')
    if ('text' in started) return { deny: started.text }
    if ('askArgs' in started) return next({ ...e, args: started.askArgs })
    const ran = await disarmedOnFailure($, started.arm, next(withNextArgs(e, started.arm)))
    // A person's No at the permission prompt comes back as an error result, not as a deny.
    if (ran.isError === true || ran.deny !== undefined) await disarm($, started.arm)
    return ran
  }).catch(async ($, e, next) => (next.called ? next(e) : { deny: lookupFailedMessage(next.error.message ?? next.error.kind) }))

  // The session's own move into a worktree, which the turn end may name the session after; a subagent's is not the session's.
  on('tool.call', { tool: 'EnterWorktree' }, async ($, e, next) => {
    const entered = await next(e)
    if (e.agentId !== undefined || entered.deny !== undefined || entered.isError === true) return entered
    await $.state.set(enteredFolder, { sessionId: await $.session.id(), folder: await $.session.cwd() })
    return entered
  }).catch(async ($, e, next) => next(e))

  // Every answer replaces the last approval, so a later "Not yet" takes back an earlier pick. A subagent's question box
  // approves nothing: the clear-point and held questions are the main session's. Nor do answers the model wrote into the call itself.
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    // go.md offers "I fixed it" when the `ledger task new` or `ledger go` of a new task exits 6. The clear its /ledger:go
    // armed would start that task in a new session without the operator, so it is dropped before the box shows.
    if (e.agentId === undefined && offers(e, FIXED_IT_OPTION)) {
      const { value } = await $.state.get(armed)
      if (value?.mode === 'go' && 'isNew' in value) await writeArm($, null)
    }
    const byOperator = e.agentId === undefined && e.answers === undefined
    // A clock that fails leaves the box out of the meter, and must not take back the operator's pick.
    const meterTime = async (): Promise<number | undefined> => (byOperator ? $.clock.now().catch(() => undefined) : undefined)
    const askedAt = await meterTime()
    // The box does not wait for the open call; the close waits for it, so a slow open cannot land after the close.
    const opened = byOperator ? runQuestionCommand($, ['open', ...(askedAt === undefined ? [] : ['--at', new Date(askedAt).toISOString()])]) : undefined
    let returnedAt: number | undefined
    // The answer time is taken before the close, so Ledger's own time does not count as the operator's.
    const asked = await next(e).finally(async () => {
      returnedAt = await meterTime()
      if (opened !== undefined) await opened.then(() => runQuestionCommand($, ['close']))
    })
    await $.state.set(clearApproved, byOperator && picksClearPoint(asked))
    await $.state.set(takeOverApproved, byOperator && picksTakeOver(asked) ? await heldSlug($) : null)
    if (askedAt !== undefined && returnedAt !== undefined) await addToMeter($, e, asked, askedAt, returnedAt)
    return asked
  }).catch(async ($, e, next) => {
    // The operator's answer is handed back, never asked again; a pick that was not written approves nothing.
    const asked = await next(e)
    await $.state.set(clearApproved, false).catch(() => undefined)
    await $.state.set(takeOverApproved, null).catch(() => undefined)
    return asked
  })

  // Only a new task that go.md started in place continues in this session after the clear. A work thread runs it
  // elsewhere; after a refusal or a failure, the hand-over go <slug> could only resume, which finds nothing. An asks
  // waits for go.md to start it again with the repo picked, so the arm is set aside until then.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny !== undefined) return ran
    const slugs = startedSlugs(e.command)
    if (slugs.length === 0) return ran
    const outcome = ran.isError === true ? 'failed' : startOutcome(ran.result?.stdout ?? '')
    if (outcome === undefined) return ran
    const { value } = await $.state.get(armed).catch(() => ({ value: null }))
    if (outcome === 'in-place') {
      const set = setAsideArm
      setAsideArm = undefined
      if (value === null && set !== undefined && slugs.includes(set.slug) && set.sessionId === (await $.session.id())) await writeArm($, set).catch(() => undefined)
    } else if (value?.mode === 'go' && 'isNew' in value && slugs.includes(value.slug)) {
      setAsideArm = value
      await writeArm($, null).catch(() => undefined)
    }
    return ran
  })

  // Any tool may open a PR, so this hook has no filter. The mark is set before the call, as its result does not tell
  // whether a PR was made; the turn end asks gh. A subagent's call counts too: its PR is the session task's.
  // Mid-turn, a tool result is the only way to reach the model, so any main-session result may carry the clear-point advice.
  on('tool.call', async ($, e, next) => {
    if (opensPr(e.tool, 'command' in e ? e.command : undefined)) {
      try {
        await $.state.set(prOpened, { sessionId: await $.session.id() })
      } catch {}
    }
    const ran = await next(e)
    // A person's No at the permission prompt is an error result much like any other, so no error result carries the advice.
    if (e.agentId !== undefined || ran.deny !== undefined || ran.isError === true) return ran
    const advice = await checkClearPointInTurn($, clearPointTokens).catch(() => undefined)
    return advice === undefined ? ran : { ...ran, context: [...(ran.context ?? []), advice] }
  })

  // The first word names another task only when a live task of this repo has that slug; otherwise it is part of the reason. A slug of
  // another task with no reason is a mistake, not this task's reason.
  on('command.run', { command: 'ledger:park' }, async ($, e, next) => {
    const [first, ...rest] = words(e.args)
    if (first === undefined) return { text: PARK_USAGE }
    const session = await readSession($)
    if (!session.ok) return { text: lookupFailedMessage(session.error) }
    const own = ownTask(session)
    let reason = [first, ...rest].join(' ')
    if (own !== undefined && first === own.slug) reason = rest.join(' ')
    else if (session.main !== undefined) {
      const found = await hasTask($, first, session.main, { remoteRepo: session.repo })
      if (typeof found === 'object') return { text: lookupFailedMessage(found.error) }
      if (found) return { text: rest.length === 0 ? PARK_USAGE : await parkOther($, first, rest.join(' ')) }
    }
    if (reason === '') return { text: PARK_USAGE }
    if (session.removed) return { text: removedFolderMessage(session.folder) }
    if (own === undefined) return { text: noLedgerMessage(session.folder) }
    await writeArm($, { mode: 'park', slug: own.slug, reason })
    return next({ ...e, args: parkArgs(own.slug, ownName(own, session.main), reason) })
  }).catch(async ($, e, next) => {
    await writeArm($, null)
    return next.called ? next(e) : { text: lookupFailedMessage(next.error.message ?? next.error.kind) }
  })

  for (const command of ['ledger:all', 'ledger:archive', 'ledger:parent', 'ledger:worktrees', 'ledger:retire', 'ledger:help', 'ledger:root']) {
    // Typed as always a string, but `claude plugin test` leaves it undefined when the caller omits it.
    on('command.run', { command }, async ($, e) => ({ text: (await answerOf($, command, e.args))?.text ?? '' }))
  }

  // The claim line and the offer reach the model as context beside the prompt, which the operator does not see. A slash
  // command's turn has its own instructions, so the offer waits for the next plain prompt.
  // A mailbox send may be delivered twice (LLP 0004, "Sends"), so the receipt drops the second before this hook acts on it.
  // It reads only the last line, so T3's note line before the text needs no removal here.
  on('prompt.submit', async ($, e, next) => {
    const id = mailboxReceipt(e.text)
    if (id !== undefined && (await seenBefore($, id))) return { drop: secondDeliveryMessage(id) }
    if (e.command !== undefined) return next(e)
    const claim = await promptLine($, e.text)
    // The operator's question has the turn to itself, so the offer waits for a later prompt.
    const tokens = claim?.asks ? undefined : await takeClearPoint($).catch(() => undefined)
    const lines = [claim?.text, tokens === undefined ? undefined : clearPointReminder(tokens)].filter(line => line !== undefined)
    return next(lines.length === 0 ? e : { ...e, context: [...(e.context ?? []), ...lines] })
  }).catch(async ($, e, next) => next(e))

  // $.command.run and $.prompt.submit must not be awaited inside a command.run hook, so the clear waits for the turn's end.
  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    setAsideArm = undefined
    const quietTurn = clearPointQuiet
    clearPointQuiet = false
    // A pick answers the question of this turn only. Each reset is its own try, so neither failure leaves the other pick
    // standing or skips the turn's end; the take-over pick goes first, as it ends another session's claim.
    await $.state.set(takeOverApproved, null).catch(() => undefined)
    await $.state.set(clearApproved, false).catch(() => undefined)
    const { value: stopped } = await $.state.get(lookupStopped)
    await $.state.set(lookupStopped, false).catch(() => undefined)
    await meterSession($)
    await touchClaims($)
    await recordOpenedPr($, stopped === true)
    const value = await readArm($)
    // A typed switch ends at the turn end that completes its arm, even when the disarm after is refused, so a completed
    // typed arm left stored has ended: it is dropped, not acted on again.
    const ended = !!value && isTypedSwitch(value) && (value.phase === 'complete' || JSON.stringify(value) === endedTyped)
    if (ended) await writeArm($, null).catch(() => undefined)
    // An armed turn does not rename: the session is still in the old task, and the turn of `go <slug>` renames.
    // It prunes through cleanUp instead, so each turn prunes at most once.
    if (!value || ended) {
      // A tool call of a quiet turn has checked the clear point already, so its end offers none.
      if (e.reason === 'answer' && stopped !== true) await finishTurn($, quietTurn ? 0 : clearPointTokens)
      return next(e)
    }
    const typed = isTypedSwitch(value)
    if (typed) endedTyped = JSON.stringify(value)
    // The completed arm only tells other mods that the switch ends: their hooks act on it whether or not the write lands.
    await writeArm($, { ...value, phase: 'complete' }).catch(() => undefined)
    try {
      await writeArm($, null)
    } catch (error) {
      // A typed switch ends with this turn whatever the store keeps; any other arm left stored is acted on by a later turn
      // end, so this one must not act on it too.
      if (!typed) throw error
    }
    // A clear would lose a new session another mod queued for a typed switch. That session starts even after a turn cut
    // short, and it needs the claims released.
    if (e.reason !== 'answer' && !typed) return next(e)
    // go.md creates the task only when the conversation shows what it is; without a ledger, `go <slug>` would find nothing.
    if (value.mode === 'go' && 'isNew' in value) {
      const made = await hasTask($, value.slug, value.main)
      if (made !== true) {
        const why = made === false ? notCreatedMessage(value.slug) : notCheckedMessage(value.slug, made.error)
        await $.ui.log(typed ? `${why} If a new session starts by itself with "go ${value.slug}", stop it there.` : why)
        return next(e)
      }
    }
    // After the model's turn, so its own edits to the ledger cannot move or drop the marker.
    if (value.mode === 'park') {
      const parked = await ledgerJson<Parked>($, ['task', 'park', value.slug, '--reason', value.reason])
      if (!parked.ok) {
        await $.ui.log(parkFailedMessage(value.slug, parked.error))
        return next(e)
      }
    }
    // The new session has another id, so the claim of this one would hold the task against it.
    await releaseClaims($)
    // A release that failed leaves that claim live; the new session's go prompt takes it over. Each switch that queues
    // go <slug> hands the task over, as that go only resumes.
    if (value.mode === 'go' || value.mode === 'next') {
      const from = value.mode === 'go' ? value.sessionId : await $.session.id().catch(() => undefined)
      if (from !== undefined) await $.state.set(handover, { slug: value.slug, from }).catch(() => undefined)
    }
    if (typed) {
      const finished = await cleanUp($, leftWorktree(value))
      if (value.previous) await showRetireHint($, value.previous, value.mode === 'next', finished)
      try {
        await $.ui.log(notClearedMessage(value.mode, value.slug))
      } catch {}
      return next(e)
    }
    const go = `go ${value.slug}`
    const continues = value.mode === 'next' || value.mode === 'go'
    try {
      await $.command.run({ command: 'clear' })
    } catch (error) {
      await $.ui.log(`/ledger:${value.mode} could not clear the session: ${message(error)}. Run /clear${continues ? `, then say: ${go}` : ''}.`)
      return next(e)
    }
    const finished = value.mode === 'park' ? undefined : await cleanUp($, leftWorktree(value))
    if ((value.mode === 'next' || value.mode === 'go') && value.previous) await showRetireHint($, value.previous, value.mode === 'next', finished)
    if (value.mode === 'next' || value.mode === 'go') {
      try {
        await $.prompt.submit({ text: go })
      } catch (error) {
        await $.ui.log(`/ledger:${value.mode} cleared the session but could not send "${go}": ${message(error)}. Say: ${go}.`)
      }
    }
    return next(e)
  })

  // A /clear ends the session too, so the claims of an armed clear may already be gone; a second release changes nothing.
  // T3 Code ends the process at every run end and resumes the same session in the next run, so in a T3 thread the claims
  // stay until a /clear, a release, a park, an armed switch or their expiry.
  on('session.end', async ($, e, next) => {
    const thread = await $.env.get('T3CODE_THREAD_ID').catch(() => undefined)
    if (e.reason === 'clear' || thread === undefined || thread === '') await releaseClaims($, e.sessionId)
    return next(e)
  }).catch(async ($, e, next) => next(e))
}

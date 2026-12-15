import type { EngineInterface, PluginState, ToolCallResult } from 'claude-code'

import {
  launchTarget,
  ledgerJson,
  LONG_TIMEOUT_MS,
  message,
  relayedGo,
  type Answer,
  type ChildReservation,
  type DispatchAccount,
  type DispatchPick,
  type DispatchTask,
  type HereSite,
  type LocalPick,
  type Moved,
  type NoMachine,
  type Picked,
  type ProjectSetup,
  type QuickPicked,
  type TaskStart,
  type ThreadRecorded,
  type TreeRun,
  type UnderWay,
} from './cli'
import {
  accountNote,
  accountPickFailedNote,
  askHereMessage,
  childAskHereMessage,
  childLaunchNotedMessage,
  childNotPickedMessage,
  childPickFailedMessage,
  childStartFailedMessage,
  childPickLaterMessage,
  childPickMessage,
  childStartingMessage,
  childUnderWayMessage,
  dispatchUnpickedMessage,
  earlierThreadMessage,
  launchNotRecordedMessage,
  dispatchFailedMessage,
  dispatchLine,
  FIXED_IT_OPTION,
  goCheckFailedMessage,
  goUnderWayMessage,
  isQuickQuestion,
  isQuickWork,
  labelsOf,
  launchAskMessage,
  launchedMessage,
  launchFailedMessage,
  launchFoundMessage,
  launchMayStartMessage,
  launchPickedElsewhereMessage,
  launchPickedHereMessage,
  launchPickedMessage,
  launchUnansweredMessage,
  launchUnpickedMessage,
  lookFirstNote,
  machineCheckFailedMessage,
  marksUnreadMessage,
  movedElsewhereMessage,
  movedOnMessage,
  movedUnsyncedMessage,
  movePickFailedMessage,
  moveUnansweredMessage,
  newThreadLine,
  newThreadMixMessage,
  NO_MACHINE_HERE,
  noDispatchOfferMessage,
  noLocalProjectMessage,
  noMachineMessage,
  noNewThreadMessage,
  noProjectHere,
  nothingToStartMessage,
  notInBacklogMessage,
  notMovedMessage,
  notStartedHereMessage,
  offerChangedMessage,
  offerKeptMessage,
  offeredTaskChangedMessage,
  onByModelMessage,
  onExcludedMessage,
  onTakeOverMessage,
  onUnderWayMessage,
  onUnknownMessage,
  ON_USAGE,
  overrideNote,
  parentCheckFailedMessage,
  parentNewThreadMessage,
  parentRunFailedMessage,
  parentRunLines,
  pickWithoutTaskMessage,
  projectSetUpNote,
  projectSetupFailedMessage,
  quickNotStartedMessage,
  quickMachineLine,
  quickStartedMessage,
  quickTitle,
  quickUnansweredMessage,
  quickWorkMessage,
  REASON_FIELD,
  relayedHereMessage,
  requestedThereMessage,
  retryLooksNote,
  sentence,
  STALE_PICK,
  START_HERE_OPTION,
  startedCleanupFailedMessage,
  startedHereMessage,
  startKeptNote,
  startLineLaunchedMessage,
  startLineInDoubtMessage,
  startNeedsOperatorMessage,
  startNotDroppedNote,
  startOnOption,
  threadCheckFailedMessage,
  threadNotRecordedMessage,
} from './instructions'
import { readSession } from './session'
import { environmentLinks, findT3Thread, launchT3Thread, readLiveMachines, setupProject, type LaunchSite, type LiveMachines } from './t3'
import { threadAt, titleThreadLater } from './title'

type GoStart = NonNullable<PluginState['ledger']['goStart']>
type StartRun = Extract<GoStart, { phase: 'start' }>
type Stop = NonNullable<StartRun['stop']>
type Offer = NonNullable<PluginState['ledger-t3']['dispatchOffer']>
type Unconfirmed = NonNullable<PluginState['ledger-t3']['launchUnconfirmed']>[string]
type Approval = PluginState['ledger-t3']['dispatchApproved']
type QuickStart = NonNullable<PluginState['ledger']['quickStart']>
type QuickStop = NonNullable<QuickStart['stop']>
type QuickOffer = NonNullable<PluginState['ledger-t3']['quickOffer']>

const dispatchOffer = { plugin: 'ledger-t3', key: 'dispatchOffer' } as const
const dispatchApproved = { plugin: 'ledger-t3', key: 'dispatchApproved' } as const
const hereNeedsOperator = { plugin: 'ledger-t3', key: 'hereNeedsOperator' } as const
const selfLaunch = { plugin: 'ledger-t3', key: 'selfLaunch' } as const
const launchUnconfirmed = { plugin: 'ledger-t3', key: 'launchUnconfirmed' } as const
const quickOffer = { plugin: 'ledger-t3', key: 'quickOffer' } as const
const quickThread = { plugin: 'ledger-t3', key: 'quickThread' } as const

/**
 * The offer this module last wrote. Within one event, the engine gives a hook the first value it read of a state key
 * again, even after another hook wrote a new one. So a question box hook compares the offer it showed with the offer
 * written while the box was open here, not in state. After a reload it holds no offer, so an answer approves nothing.
 */
let latestOffer: Offer | null | undefined

async function writeOffer($: EngineInterface, offer: Offer | null): Promise<void> {
  await $.state.set(dispatchOffer, offer)
  latestOffer = offer
}

/** This session's offer as this module last wrote it; undefined before its first write. */
export const offerWritten = (): Offer | null | undefined => latestOffer

const DISPATCH = '--dispatch'
const HERE = '--here'
const ON = '--on'
const NEW_THREAD = '--new-thread'
type GoToken = typeof DISPATCH | typeof HERE
const GO_TOKENS: readonly GoToken[] = [DISPATCH, HERE]

/**
 * A /ledger:go whose token answers the question where to start its task, or with --on names the machine `host` for it
 * instead, from this mod's hook until the ledger mod returned. `environmentId` and `task` are the machine and the task the
 * operator's pick approved for a model's --dispatch. `from` is the parent's thread that launched the task, which the
 * ledger mod passes on to `ledger go`. `usesPick`: the operator's pick named the task of a model's run when takeGoToken
 * read it, so the run uses that pick up.
 */
export type GoRun = { target: string; by: 'operator' | 'model'; environmentId?: string; task?: DispatchTask; from?: string; usesPick?: true } & GoChoice

/**
 * What the token of a /ledger:go stands for: an answer to the question where to start its task, or `--on <host>`, with
 * `elsewhere` when T3 or the host records show `host` is another machine.
 */
type GoChoice = { token: GoToken } | { token: typeof ON; host: string; elsewhere: boolean }

/** The --on runs that turned out to name this machine, which go on as --here runs, their stop for a person included. */
const hereRuns = new WeakSet<GoRun>()

const goesHere = (run: GoRun | undefined): run is GoRun => run !== undefined && (run.token === HERE || hereRuns.has(run))

const withFrom = (target: string, from: string | undefined): string => (from === undefined ? target : `${target} --from ${from}`)

/** Whether the ledger mod's `goStart` target is this run's; a ledger mod that knows no --from names its whole arguments. */
const isRunOf = (run: GoRun, target: string): boolean => target === run.target || target === withFrom(run.target, run.from)

/** A pick of no machine for a task this machine fails a requirement of, as against no pick of a task not in the backlog. */
const isNoMachine = (picked: Picked): picked is NoMachine<{ task: DispatchTask }> => picked.pick === null && 'excluded' in picked

/** No pick of a backlog task, as a start under way or a launch its parent notes holds it. */
const isUnderWay = (picked: Picked): picked is UnderWay => picked.pick === null && 'underWay' in picked && 'task' in picked && isTask(picked.task)

/** Whether `task` is a task a pick resolved; state saved before a pick named its task holds none. */
function isTask(task: unknown): task is DispatchTask {
  return typeof task === 'object' && task !== null && 'slug' in task && 'main' in task && 'key' in task && [task.slug, task.main, task.key].every(field => typeof field === 'string')
}

const targetOf = (task: unknown): string | undefined => (isTask(task) ? launchTarget(task) : undefined)

function splitTarget(target: string): { slug: string; key?: string } {
  const at = target.indexOf('@')
  return at === -1 ? { slug: target } : { slug: target.slice(0, at), key: target.slice(at + 1) }
}

/** The store compares repo keys in any case. */
const sameKey = (a: string | undefined, b: string | undefined): boolean => a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase()

/** The key the store files the repo of this session's folder under; undefined when `ledger session` does not tell. */
async function sessionKey($: EngineInterface): Promise<string | undefined> {
  return (await readSession($, await $.session.cwd()))?.repo
}

/**
 * Whether `target` names the task of an offer or a pick: as the run it answers named it, or by the slug and repo key of the
 * task its pick resolved, with a bare slug standing for the task of that slug in this session's repo. A pick that names
 * no task, such as the --here a relay or "I fixed it" approves, approves only the command it names.
 */
async function namesPicked($: EngineInterface, { slug, task }: { slug: string; task?: unknown }, target: string): Promise<boolean> {
  if (target === slug) return true
  if (!isTask(task)) return false
  const named = splitTarget(target)
  return named.slug === task.slug && sameKey(named.key ?? (await sessionKey($)), task.key)
}

const FROM_LAST = /\s+--from\s+(\S+)$/
const ON_WORD = /(?:^|\s)--on(?:\s|$)/
const ON_LAST = /(?:^|\s+)--on\s+([^\s-]\S*)$/
const TAKE_OVER = '--take-over'

type GoWords = { target: string; choice?: { token: GoToken } | { token: typeof ON; host: string }; from?: string; misused?: true; mixed?: string }

/**
 * The task /ledger:go names, the token after it that answers the question where to start it or `--on <host>`, and after
 * that the `--from` of a child its parent's thread launched. An `--on` with no host after it, not last, or beside
 * another token is `misused`, with the first word as the task. A --new-thread leaves the machine to the pick, so a token
 * or --on beside it is `mixed`, with that word.
 */
function goToken(given: string): GoWords {
  const fromOption = FROM_LAST.exec(given)
  const rest = fromOption === null ? given : given.slice(0, fromOption.index)
  const from = fromOption?.[1] === undefined ? {} : { from: fromOption[1] }
  const words = rest.trim().split(/\s+/)
  if (words.includes(NEW_THREAD)) {
    const mixed = words.find(word => word === ON || GO_TOKENS.some(token => token === word))
    return mixed === undefined ? { target: words.filter(word => word !== NEW_THREAD).join(' '), ...from } : { target: words[0] ?? '', mixed }
  }
  if (ON_WORD.test(rest)) {
    const on = ON_LAST.exec(rest)
    const target = on === null ? '' : rest.slice(0, on.index).trim()
    const beside = target.split(/\s+/).some(word => GO_TOKENS.some(token => token === word))
    if (on?.[1] === undefined || beside) return { target: rest.trim().split(/\s+/)[0] ?? '', misused: true }
    return { target, choice: { token: ON, host: on[1] }, ...from }
  }
  const token = GO_TOKENS.find(each => rest === each || rest.endsWith(` ${each}`))
  if (token === undefined) return { target: given }
  return { target: rest.slice(0, -token.length).trim(), choice: { token }, ...from }
}

/**
 * A /ledger:go under way in this session, of the task with the slug `task`, with the arguments `given`; `run` is what its
 * token stands for, once takeGoToken read it.
 */
type GoClaim = { task: string; given: string; run?: GoRun }

/**
 * The /ledger:go under way of each task, by its slug; for a child, also the /ledger:go of its parent while it launches the
 * child. Two runs of one task at once could each read the pick and the offer before either used them up, and each
 * launch. One process holds this module for the session, so the claim lives here, checked and taken with no await
 * between: in state, taking it and ending it would each be a write that may fail. A task of the same slug in another repo
 * shares the claim, so its run stops while the other is under way: that costs a retry, where a claim by repo would need
 * the lookup that resolves the task, which comes after the claim.
 */
const goClaims = new Map<string, GoClaim>()

const FROM = '--from'
const OPTIONS_WITH_VALUE: readonly string[] = [FROM, ON]
const FLAG_OPTIONS: readonly string[] = [DISPATCH, HERE, NEW_THREAD, TAKE_OVER]

/**
 * The slug of the task that /ledger:go `given` names: its first word that is no option and no option's value, with the
 * repo after an @ cut off. The ledger mod takes --from anywhere, so options may stand before the task. The ledger matches
 * a slug as it is written, so its case stays.
 */
function slugOf(given: string): string {
  const words = given.trim().split(/\s+/)
  for (let at = 0; at < words.length; at++) {
    const word = words[at] ?? ''
    if (OPTIONS_WITH_VALUE.includes(word)) at++
    else if (!FLAG_OPTIONS.includes(word)) return word.split('@', 1)[0] ?? ''
  }
  return ''
}

/** Whether `slug`, as a pick saved it, names the task of `target` by its slug, as the claim of a run does. */
const sameSlug = (slug: string | undefined, target: string): boolean => slug !== undefined && slugOf(slug) === slugOf(target)

/**
 * The arguments the ledger mod's /ledger:go gets, less the token, and the claim of its task, with the run that token
 * stands for, until endGoRun. While a run of the task is under way, a run starts nothing and touches no state. The model
 * may run a token only right after the operator picked its option, for that task, once per pick, and --on never; else the
 * text says so. A parent run's offer that the orchestrator may start stands in for the operator's pick of --dispatch. The
 * pick and the offer are used up only at the start of the run, so a run the ledger mod stops before then keeps them.
 */
export async function takeGoToken($: EngineInterface, args: string, by: GoRun['by']): Promise<{ args: string; claim: GoClaim } | { text: string }> {
  const given = args.trim()
  const words = goToken(given)
  const claimed = claimTask(slugOf(given), given)
  if ('held' in claimed) return { text: goUnderWayMessage(claimed.held.given) }
  const { claim } = claimed
  const taken = await tokenRun($, args, words, by).catch((error: unknown) => {
    endGoRun(claim)
    throw error
  })
  if ('text' in taken) {
    endGoRun(claim)
    return taken
  }
  if (taken.run !== undefined) claim.run = taken.run
  return { args: taken.args, claim }
}

/** Claims the task with the slug `task` for a run of /ledger:go `given`, with no await; the claim of the run that holds it, if any. */
function claimTask(task: string, given: string): { claim: GoClaim } | { held: GoClaim } {
  const held = goClaims.get(task)
  if (held !== undefined) return { held }
  const claim: GoClaim = { task, given }
  goClaims.set(task, claim)
  return { claim }
}

/** Ends a claim takeGoToken or launchChild took, once its run launched, stopped or threw. */
export function endGoRun(claim: GoClaim): void {
  if (goClaims.get(claim.task) === claim) goClaims.delete(claim.task)
}

/** The run under way whose token stands for the ledger mod's `goStart` of `target`; none for a run with no token. */
export function goRunOf(target: string): GoRun | undefined {
  const run = goClaims.get(slugOf(target))?.run
  return run !== undefined && isRunOf(run, target) ? run : undefined
}

async function tokenRun($: EngineInterface, args: string, { target, choice, from, misused, mixed }: GoWords, by: GoRun['by']): Promise<{ args: string; run?: GoRun } | { text: string }> {
  // "I fixed it" answers the latest run only, so the stop of an earlier run approves nothing.
  await $.state.set(hereNeedsOperator, null)
  if (mixed !== undefined) return { text: newThreadMixMessage(target, mixed) }
  if (misused) return { text: by === 'model' ? onByModelMessage(target) : ON_USAGE }
  if (choice === undefined) return { args }
  if (choice.token === ON && by === 'model') return { text: onByModelMessage(target) }
  const resolved = choice.token === ON ? await onChoice($, target, choice.host) : choice
  if ('text' in resolved) return resolved
  const passed = { args: withFrom(target, from), run: { target, by, ...resolved, ...(from === undefined ? {} : { from }) } }
  if (by === 'operator') return passed
  const { value: approved } = await $.state.get(dispatchApproved)
  const named = !!approved && (await namesPicked($, approved, target))
  const modelPassed = named ? { ...passed, run: { ...passed.run, usesPick: true as const } } : passed
  if (!approved || !named || approved.token !== choice.token) {
    const offer = choice.token === DISPATCH ? await orchestratorOffer($, target) : undefined
    return offer === undefined ? { text: dispatchUnpickedMessage(target) } : { ...modelPassed, run: { ...modelPassed.run, environmentId: offer.pick.environmentId, task: offer.task } }
  }
  if (approved.token === HERE) return modelPassed
  // An approval saved before approvals named their setup is stale, as ownLaunchRefusal holds for the model's own launch.
  if (approved.setupOn === undefined) return { text: dispatchUnpickedMessage(target) }
  return isTask(approved.task) ? { ...modelPassed, run: { ...modelPassed.run, environmentId: approved.environmentId, task: approved.task } } : { text: dispatchUnpickedMessage(target) }
}

/**
 * This session's offer of `target` when a parent run marked it as one the orchestrator may start itself. State, not
 * latestOffer: this runs in an event of its own, after the event that wrote the offer, as launchOffered's read does.
 */
async function orchestratorOffer($: EngineInterface, target: string): Promise<Offer | undefined> {
  const { value: offer } = await $.state.get(dispatchOffer)
  if (offer?.orchestratorMayStart !== true || !(await namesPicked($, offer, target)) || !isTask(offer.task)) return undefined
  return offer.sessionId === (await $.session.id()) ? offer : undefined
}

/**
 * What an operator's --on `host` stands for: --here when `host` is this machine, so that the run is a --here run in every
 * way, its stop for a person and its retry too. A take-over starts the task here, so it is a --here run too unless `host`
 * is known to be another machine, which it refuses. takeGoStart settles an --on that is not known either way.
 */
async function onChoice($: EngineInterface, target: string, host: string): Promise<GoChoice | { text: string }> {
  const here = await isThisMachine($, host)
  const takeOver = target === TAKE_OVER || target.endsWith(` ${TAKE_OVER}`)
  if (here === true || (here === undefined && takeOver)) return { token: HERE }
  return takeOver ? { text: onTakeOverMessage(target.slice(0, -TAKE_OVER.length).trim(), host) } : { token: ON, host, elsewhere: here === false }
}

/**
 * Whether `host` is this machine, by the host record that names the T3 environment of this session; else false when a T3
 * link of another machine has that label; undefined when neither tells.
 */
async function isThisMachine($: EngineInterface, host: string): Promise<boolean | undefined> {
  const links = await environmentLinks($)
  if (links === undefined) return undefined
  const named = (name: unknown): boolean => typeof name === 'string' && name.toLowerCase() === host.toLowerCase()
  const hosts = await ledgerJson<{ hosts: { host: string; environment?: string }[] }>($, ['hosts'])
  const here = hosts.ok ? hosts.hosts.find(({ environment }) => environment === links.here)?.host : undefined
  if (here !== undefined) return named(here)
  const linked = links.linked.some(link => typeof link === 'object' && link !== null && 'label' in link && named(link.label))
  return linked ? false : undefined
}

/**
 * This mod's part of a /ledger:go, handed over in `ledger.goStart`. At the start, unless the task is the session's own or
 * a take-over, the live file is refreshed; then a --dispatch run starts the task on the machine this session offered, a
 * --here run uses that offer up and goes on here, and any other run asks `ledger dispatch pick` where to start it. In T3,
 * a --new-thread run always stops: its task starts in a new T3 thread, on this machine too, or not at all, and a parent's
 * not at all. Outside T3 it goes on here. Each start here but a take-over first looks for the thread of the task's
 * launch that T3 gave no answer to, as a launch does (startHereStop). When a --here run stops for a person, its retry
 * keeps --here, and the operator's "I fixed it" approves it.
 */
export async function takeGoStart($: EngineInterface, run: GoStart, goRun: GoRun | undefined): Promise<GoStart> {
  if (run.phase === 'handedOff') {
    await endLaunchMarks($, run.slug, run.repo)
    return run
  }
  if (run.phase === 'stopped') {
    if (!goesHere(goRun)) return run
    await $.state.set(hereNeedsOperator, { sessionId: run.sessionId, slug: goRun.target })
    return { ...run, retry: `/ledger:go ${goRun.target} ${HERE}${goRun.from === undefined ? '' : ` --from ${goRun.from}`}` }
  }
  const unused = goRun?.by === 'model' || goRun?.token === DISPATCH ? await usePick($, goRun) : undefined
  if (unused !== undefined) return { ...run, stop: { text: unused } }
  // The ledger mod would start the task here if this hook threw, which is not what the operator picked.
  if (goRun?.token === DISPATCH) {
    const text = await launchOffered($, run, goRun).catch(error => dispatchFailedMessage(run.target, message(error)))
    return text === undefined ? run : { ...run, stop: { text } }
  }
  if (goRun?.token === ON) {
    const { host } = goRun
    // The session's own task goes on here as --here unless `host` is known to be another machine, which it moves to.
    const here = run.ownTask && !goRun.elsewhere
    const stop = here ? undefined : await startOn($, run, host).catch((error: unknown) => ({ text: launchFailedMessage(run.target, host, message(error)) }))
    if (stop !== undefined) return { ...run, stop }
    const earlier = await startHereStop($, run)
    if (earlier !== undefined) return { ...run, stop: earlier }
    hereRuns.add(goRun)
    await takeOffer($, run.sessionId, run.target)
    return run
  }
  const runsParent = goRun === undefined && !run.ownTask && !run.takeOver
  const parentRun = runsParent ? await (run.newThread ? refuseParent($, run) : runParent($, run)) : undefined
  if (parentRun !== undefined) return { ...run, stop: parentRun }
  const live = run.ownTask || run.takeOver ? undefined : await readLiveMachines($)
  if (goRun?.token === HERE) {
    const earlier = await startHereStop($, run)
    if (earlier !== undefined) return { ...run, stop: earlier }
    await takeOffer($, run.sessionId, run.target)
    return run
  }
  if (live !== undefined && 'error' in live) return { ...run, stop: { text: machineCheckFailedMessage(run.target, live.error) } }
  const stop = run.newThread ? await offerNewThread($, run, live) : live === undefined ? await startHereStop($, run) : await offerMachine($, run, live)
  return stop === undefined ? run : { ...run, stop }
}

/**
 * The stop of a start of the task of `run` here while a launch of a task of its slug that T3 gave no answer to is marked:
 * the thread of that launch when T3 lists it now, which ends the mark, or why the lookup failed. Undefined, to go on, when
 * none is marked or T3 lists no thread of it. The slug picks the marks, as a target here may name no repo, so a mark of
 * the slug in another repo may stop the start too. A take-over looks for none: it is the operator's own choice to take
 * the task from whatever holds it, and the model's take-over needs the operator's pick of it. A --here or --on run looks
 * before it uses the offer up: a stop keeps the offer, and a read of the offer that throws, after which the ledger mod
 * starts the task here, comes after the lookup.
 */
async function startHereStop($: EngineInterface, { target, takeOver }: StartRun): Promise<Stop | undefined> {
  if (takeOver) return undefined
  const slug = slugOf(target)
  // A throw would skip the goStart hook, and the ledger mod would then start the task here with no lookup.
  const earlier = await earlierLaunch($, each => slugOf(each) === slug).catch((error: unknown) => ({ unread: message(error) }))
  if (earlier === undefined) return undefined
  if ('unread' in earlier) return { text: marksUnreadMessage(target, earlier.unread) }
  if ('error' in earlier) return { text: threadCheckFailedMessage(earlier.target, earlier.error, earlier.mark) }
  const unrecorded = await recordFoundThread($, earlier.target, earlier.threadId, earlier.mark.environmentId, await sessionFrom($))
  // The mark is the one record of that thread until the run's start, if any, and the parent ledger hold it, so it ends only then.
  if (unrecorded === undefined) await noteLaunch($, earlier.target, { launched: true })
  return { text: withNote(earlierThreadMessage(earlier.target, earlier.mark.host, earlier.thread), unrecorded) }
}

/**
 * This session's T3 thread and environment, `<thread>@<environment>`, as a parent run in it names itself (runParent);
 * undefined outside T3.
 */
async function sessionFrom($: EngineInterface): Promise<string | undefined> {
  const thread = await t3Thread($)
  if (thread === undefined) return undefined
  const links = await environmentLinks($)
  return links === undefined ? undefined : `${thread}@${links.here}`
}

/** The thread a launch note names when T3 gave no id of the thread: the note holds the child all the same. */
const UNKNOWN_THREAD = 'unknown'

/**
 * Records the thread a launch of `target` that T3 gave no answer to did start, as launchOn records a thread it launched:
 * with its id `threadId`, on the start of the task that the parent run `from` (`<thread>@<environment>`) holds, which its
 * launch left launching; and for a child, with or without that id, in its parent's ledger, which `ledger task reserve`
 * names, so that no later start or parent run launches the task again. With no parent run, as outside T3, or no start of
 * it, as after a launch that reserved none, there is nothing to record the thread on, so the parent's ledger alone holds
 * it. Why not, when the record was not written or the note failed; it never throws, as the stop it adds to must stand.
 */
async function recordFoundThread($: EngineInterface, target: string, threadId: string | undefined, environmentId: string, from: string | undefined): Promise<string | undefined> {
  try {
    const mode = threadId === undefined || from === undefined ? ['--parent'] : ['--thread', threadId, '--from', from]
    const recorded = await ledgerJson<ThreadRecorded>($, ['task', 'reserve', target, ...mode, '--session', await $.session.id()])
    if (!recorded.ok) return threadNotRecordedMessage(target, recorded.error)
    if (recorded.reason !== undefined) return threadNotRecordedMessage(target, recorded.reason)
    return recorded.parent === undefined ? undefined : await noteLaunched($, slugOf(target), recorded.parent, `${threadId ?? UNKNOWN_THREAD}@${environmentId}`)
  } catch (error) {
    return threadNotRecordedMessage(target, message(error))
  }
}

/** The T3 thread this session runs in; undefined outside T3, where no t3-code server answers. */
export async function t3Thread($: EngineInterface): Promise<string | undefined> {
  const thread = await $.env.get('T3CODE_THREAD_ID').catch(() => undefined)
  return thread === '' ? undefined : thread
}

/** A `ledger tree` failure for a task that is no parent, or for a slug no task has yet, which the go as before handles. */
const isNoParent = (code: string | undefined): boolean => code === 'not-a-parent' || code === 'no-such-task'

/**
 * The stop of a --new-thread run of a parent in a T3 thread. runParent would make this thread the one its children report
 * to, which the operator asked to keep free. Undefined outside T3, where the run goes on as a plain /ledger:go; for a task
 * with no children; and for a slug no task has, whose pick then says why nothing starts.
 */
async function refuseParent($: EngineInterface, { target }: StartRun): Promise<Stop | undefined> {
  if ((await t3Thread($)) === undefined) return undefined
  // `tree show` only reads, where `tree run` would record this thread on the parent.
  const tree = await ledgerJson<{ children: unknown[] }>($, ['tree', 'show', target])
  if (!tree.ok) return isNoParent(tree.code) ? undefined : { text: parentCheckFailedMessage(target, tree.error) }
  return tree.children.length === 0 ? undefined : { text: parentNewThreadMessage(target) }
}

/**
 * The stop of a --new-thread run, which in T3 goes on in this session only when `ledger task start` went on in place.
 * Outside T3 no mod can open a new session, so the run switches here as a plain /ledger:go does, after its lookup.
 */
async function offerNewThread($: EngineInterface, run: StartRun, live: LiveMachines | undefined): Promise<Stop | undefined> {
  if (live === undefined && (await t3Thread($)) === undefined) return startHereStop($, run)
  if (run.ownTask) return { text: noNewThreadMessage(run.target, `${run.target} is this session's own task, which runs here`) }
  if (run.takeOver) return { text: noNewThreadMessage(run.target, 'A take-over starts the task in this session') }
  if (live === undefined) return { text: noNewThreadMessage(run.target, NO_MACHINE_HERE) }
  // Undefined only once its start went on in this session, as /ledger:go then goes on here.
  return offerMachine($, run, live)
}

/**
 * Uses up the operator's pick of the task of `run` that a model's run answers, as takeGoToken found it, or that an
 * operator's --dispatch would leave standing, as a launch that fails keeps its offer for a new answer only. A pick of
 * another task stays, as the run answers none of it. Why not, when the read or the write fails, as the run may not go on
 * then.
 */
async function usePick($: EngineInterface, { by, target, usesPick }: GoRun): Promise<string | undefined> {
  try {
    const named = by === 'model' ? usesPick === true : sameSlug((await $.state.get(dispatchApproved)).value?.slug, target)
    if (named) await $.state.set(dispatchApproved, null)
    return undefined
  } catch (error) {
    return goCheckFailedMessage(message(error))
  }
}

/**
 * `inPlace`: `ledger task start` went on in this session, so /ledger:go goes on as a start here, with no stop of this mod.
 * `unconfirmed`: T3 gave no answer to the launch, which may have started its thread. `earlier`: the thread is one an
 * earlier launch that T3 gave no answer to started, on that launch's machine.
 */
type LaunchOutcome = { launched: boolean; threadId?: string; inPlace?: true; unconfirmed?: Unconfirmed; earlier?: Unconfirmed }

/**
 * Starts the pick's task on the picked machine, with nothing here claimed or armed, through `ledger task start`, which
 * reserves it (LLP 0004, "Each machine starts its own threads"). Some starts launch /ledger:go <slug>@<key> --here
 * instead (launchRelayedGo): a child, whose relayed --from is its only parent link until LLP 0004's parent-signal child
 * lands; a pick of this machine with a runtime mode; and a task `moved` there, which is active there already, so that
 * `ledger task start` refuses it and its thread there resumes it. Every launch path runs through here, so here the task's
 * launch that T3 gave no answer to is looked for before any later launch, as startHereStop does before a start here: a
 * thread found is the launch, and a lookup that fails starts nothing. A found thread of a child is noted in its parent's
 * ledger, as launchNoted notes a launched one. `pooled`: the pick named a Claude account, as for launchAccount.
 */
async function launchOn(
  $: EngineInterface,
  site: LaunchSite,
  task: DispatchTask,
  outcome: LaunchOutcome = { launched: false },
  { from, moved = false, pooled = false }: { from?: string; moved?: boolean; pooled?: boolean } = {},
): Promise<string> {
  const found = await earlierThread($, task, outcome, from)
  if (found !== undefined) return found
  // `t3 thread start` has no flag for a runtime mode, so a pick of this machine that sets one launches through T3's tool,
  // as before. On another machine, `ledger task start --runtime-mode` gives the start line for T3's tool to launch.
  if (from === undefined && !moved && (!site.here || site.runtimeMode === undefined)) {
    // A stale pick names no folder to launch a start line at there, so it reserves nothing there.
    if (!site.here && isStalePick(site)) return launchFailedMessage(task.slug, site.host, STALE_PICK)
    return startByLedger($, task, site, outcome, pooled)
  }
  return launchRelayedGo($, site, task, outcome, pooled, from)
}

/**
 * launchOn's lookup: the text of the thread that this session's launch of `task` that T3 gave no answer to did start, as
 * T3 lists it now, which `outcome` takes as the launch; or why nothing starts, when the lookup failed. Undefined when no
 * such launch is marked, or T3 lists no thread of it. `from` is the --from that launch relayed, for a mark that names no
 * launched text.
 */
async function earlierThread($: EngineInterface, task: DispatchTask, outcome: LaunchOutcome, from?: string): Promise<string | undefined> {
  const target = launchTarget(task)
  const earlier = await earlierLaunch($, each => each === target)
  if (earlier === undefined) return undefined
  if ('error' in earlier) return threadCheckFailedMessage(target, earlier.error, earlier.mark)
  await noteLaunch($, target, { launched: true })
  outcome.launched = true
  if (earlier.threadId !== undefined) outcome.threadId = earlier.threadId
  outcome.earlier = earlier.mark
  return withNote(launchFoundMessage(task, earlier.mark.host, earlier.thread, earlier.mark.text ?? relayedGo(task, from)), await noteChildLaunch($, task, outcome, earlier.mark.environmentId))
}

/**
 * Starts the task in a new T3 thread at `site` with /ledger:go <slug>@<key> --here, which claims it there. A bare
 * `go <slug>` would make the model there run /ledger:go, which picks a machine again and can send the task on; a slug
 * without its repo could start a task of the same slug in another repo there.
 */
async function launchRelayedGo($: EngineInterface, site: LaunchSite, task: DispatchTask, outcome: LaunchOutcome, pooled: boolean, from?: string): Promise<string> {
  const target = launchTarget(task)
  const { launched, marked, unrecorded, accountNoted } = await launchNoted($, site, task, { title: task.slug, text: relayedGo(task, from), pass: { target } }, outcome, pooled)
  if ('thread' in launched) return withNote(withNote(withNote(launchedMessage(task, site.host, launched.thread, from), accountNoted), launched.note), unrecorded)
  if ('notSetUp' in launched) return launchFailedMessage(task.slug, site.host, launched.notSetUp)
  if (!launched.unanswered) return launchFailedMessage(task.slug, site.host, launched.error)
  return withNote(launchUnansweredMessage(task.slug, site.host, launched.error), unansweredNote(target, site.host, marked, outcome))
}

/**
 * launchPassed for a launch of `task`'s thread, on the Claude account launchAccount picks, which `accountNoted` names;
 * it marks a launch that T3 gave no answer to, for the next launch to look for its thread, or ends the mark once a thread
 * runs; `marked` once the mark stands in state. A thread of a child is noted in its parent's ledger, as no claim of this
 * session outlives the launch; `unrecorded` says why the note failed. Both are done even when the cleanup after the
 * launch throws, as the thread runs all the same; that throw then carries why the note failed.
 */
async function launchNoted(
  $: EngineInterface,
  site: LaunchSite,
  task: DispatchTask,
  launch: { title: string; text: string; pass: SelfLaunchKey },
  outcome: LaunchOutcome,
  pooled: boolean,
): Promise<{ launched: Awaited<ReturnType<typeof launchPassed>>; marked: boolean; unrecorded?: string; accountNoted?: string }> {
  const { onAccount, note: accountNoted } = await launchAccount($, site, pooled)
  let marked = false
  let unrecorded: string | undefined
  const launched = await launchPassed($, onAccount, launch, outcome)
    .finally(async () => {
      marked = await noteLaunch($, launchTarget(task), outcome)
      if (outcome.launched) unrecorded = await noteChildLaunch($, task, outcome, site.environmentId)
    })
    .catch((error: unknown) => {
      throw unrecorded === undefined ? error : new Error(`${sentence(message(error))} ${unrecorded}`)
    })
  return { launched, marked, ...(unrecorded === undefined ? {} : { unrecorded }), ...(accountNoted === undefined ? {} : { accountNoted }) }
}

/** What a launch that T3 gave no answer to says of the next one: that it looks for this one's thread, when it is marked. */
const unansweredNote = (target: string, host: string, marked: boolean, { unconfirmed }: LaunchOutcome): string =>
  marked && unconfirmed !== undefined ? retryLooksNote(target, unconfirmed.title, host) : lookFirstNote(slugOf(target))

/** The launch of `target` that T3 gave no answer to, `mark`, with its thread that T3 lists now, or why T3 could not tell. */
type Earlier = { target: string; mark: Unconfirmed } & ({ thread: string; threadId?: string } | { error: string })

/**
 * The first marked launch that T3 gave no answer to, of a target that `matches`, whose thread T3 lists now or whose
 * lookup failed; the marks are those in state and those in memory. Undefined when T3 lists no thread of any, or none is
 * marked.
 */
async function earlierLaunch($: EngineInterface, matches: (target: string) => boolean): Promise<Earlier | undefined> {
  const { value: stored } = await $.state.get(launchUnconfirmed)
  // The mark in memory wins, as noteLaunch writes it first.
  const marks = new Map([...Object.entries(stored ?? {}), ...unconfirmedHere])
  for (const [target, mark] of marks) {
    if (!matches(target)) continue
    const found = await findT3Thread($, mark)
    if (found !== null) return { target, mark, ...found }
  }
  return undefined
}

/**
 * The mark of each launch of this session that T3 gave no answer to, by target, as noteLaunch last wrote it. A write of
 * the marks in state that throws or misses on each try still leaves the mark here, for earlierLaunch. A reload of this
 * module ends these, and leaves the marks in state.
 */
const unconfirmedHere = new Map<string, Unconfirmed>()

/**
 * Ends the mark of the launch of the task `<slug>@<repo>` that T3 gave no answer to, once `ledger go` claimed the task
 * for this session or started it in its own work thread, as the ledger mod's arm or hand-off of the go shows: from then
 * on the ledger's own claim on the task guards it, as it guards a start from another session. Repo keys compare in any
 * case. With no `repo`, as from a ledger mod whose arm names none, the mark of each task of `slug` ends, in any repo. A
 * mark that cannot be read or ended stays, and costs a later start one lookup.
 */
export async function endLaunchMarks($: EngineInterface, slug: string, repo?: string): Promise<void> {
  const stored = await $.state.get(launchUnconfirmed).then(({ value }) => Object.keys(value ?? {}), () => [])
  const ends = (target: string): boolean => {
    if (repo === undefined) return sameSlug(slug, target)
    const marked = splitTarget(target)
    return marked.slug === slugOf(slug) && sameKey(marked.key, repo)
  }
  for (const target of new Set([...stored, ...unconfirmedHere.keys()])) {
    if (ends(target)) await noteLaunch($, target, { launched: true })
  }
}

/** How many times a write of the marks that another write beat is tried again, on the marks as they stand then. */
const MARK_TRIES = 5

/**
 * Marks the launch of `target` that T3 gave no answer to, or ends its mark once a thread of it runs: in memory first,
 * with no await, then in state; whether the mark stands in state. Within one event, a read may give the marks as an
 * earlier read of that event found them, without the mark of a launch written since. So the write lands only while the
 * marks stand at the version read, and a miss, after which a read gives what stands, is tried again on a new read. A
 * write that fails is let go: the launch's text says what became of it, and a mark left over costs one lookup.
 */
async function noteLaunch($: EngineInterface, target: string, { launched, unconfirmed }: LaunchOutcome): Promise<boolean> {
  if (launched) unconfirmedHere.delete(target)
  else if (unconfirmed === undefined) return false
  else unconfirmedHere.set(target, unconfirmed)
  try {
    for (let tries = 0; tries < MARK_TRIES; tries++) {
      const { value: marks, version } = await $.state.get(launchUnconfirmed)
      if (launched && marks?.[target] === undefined) return false
      const { [target]: _ended, ...others } = marks ?? {}
      const next = launched || unconfirmed === undefined ? others : { ...others, [target]: unconfirmed }
      const written = await $.state.set(launchUnconfirmed, Object.keys(next).length === 0 ? null : next, { ifVersion: version })
      if (written.isSet) return !launched
    }
    return false
  } catch {
    return false
  }
}

const withNote = (text: string, note: string | undefined): string => (note === undefined ? text : `${text} ${note}`)

/** How long a launch waits for its account; past it, the launch goes on as without a pool. */
const ACCOUNT_TIMEOUT_MS = 5_000

/** Whether `ledger dispatch pick` named an account for its pick, so the dispatch settings have a pool of Claude accounts. */
const hasPool = (picked: object): boolean => 'account' in picked && picked.account !== undefined

/** The mark an offer keeps of a pick that showed a pool, for the launch an answer to it makes. */
const pooledMark = (picked: object): { pooled?: true } => (hasPool(picked) ? { pooled: true } : {})

/**
 * `site` on the Claude account `ledger dispatch account` picks for a launch there, with the note that names it for the
 * launch's text (LLP 0007, "Thread launch"); `site` as it is, with no note, without a pool. The account is asked for at
 * launch, as the machine launched on may not be the one the pick named. A launch through T3 on another machine has no
 * ledger there to pick for it, so it takes that machine's fallback, the first of its pool. A call that fails launches on
 * dispatch.provider all the same, as a launch without the pool would, and says so only when the pick showed a pool,
 * `pooled`.
 */
async function launchAccount($: EngineInterface, site: LaunchSite, pooled: boolean): Promise<{ onAccount: LaunchSite; note?: string }> {
  const picked = await ledgerJson<DispatchAccount>($, ['dispatch', 'account', site.host], ACCOUNT_TIMEOUT_MS)
  if (!picked.ok) return pooled ? { onAccount: site, note: accountPickFailedNote(site.provider, picked.error) } : { onAccount: site }
  const { account } = picked
  if (account === undefined) return { onAccount: site }
  if ('deferred' in account) return { onAccount: { ...site, provider: account.fallback.instanceId }, note: accountNote(account.fallback, site.provider) }
  return { onAccount: { ...site, provider: account.instanceId ?? site.provider }, note: accountNote(account, site.provider) }
}

/**
 * Starts `task` on the host of `site` with `ledger task start`, with the provider and model of `site` (LLP 0004, "Where
 * the work runs"). On this machine it opens the work thread itself, or goes on in this session. On another, it asks that
 * machine's mailbox to open the thread, or gives the start line, which this session launches there with the runtime
 * mode of `site` (launchStartLine); a start with a runtime mode always gets the start line, as no mailbox sets one.
 * `outcome.launched` turns true once the task is under way, in a thread or here. A start that went on ends the mark of an
 * earlier launch of the task that T3 gave no answer to; one that waits on another start under way leaves it. A start
 * that opens no thread of this session's own needs no note in a child's parent ledger, as `ledger task start` reserves
 * the child. The Claude account a thread runs on is picked on the machine that opens it (LLP 0007, "Thread launch"): here
 * by `ledger task start`, with the provider of `site` as its default for no pool or a pool it does not use, which names the
 * account only for a thread it opened, not one an earlier start opened; there by that machine's ledger serve for a
 * mailbox start, and by launchStartLine, which takes that machine's fallback, for a start line.
 */
async function startByLedger($: EngineInterface, task: DispatchTask, site: LaunchSite, outcome: LaunchOutcome, pooled: boolean): Promise<string> {
  const { host, here, provider, model, runtimeMode } = site
  const target = launchTarget(task)
  const on = here ? [] : ['--on', host, ...(runtimeMode === undefined ? [] : ['--runtime-mode', runtimeMode])]
  const started = await ledgerJson<TaskStart>($, ['task', 'start', target, ...on, '--session', await $.session.id(), '--default-provider', provider, '--model', model], LONG_TIMEOUT_MS)
  if (!started.ok) return (started.needsOperator ? startNeedsOperatorMessage : launchFailedMessage)(task.slug, host, started.error)
  switch (started.status) {
    case 'asks':
    case 'refused':
      return notStartedHereMessage(target, started)
    case 'relay':
      return launchStartLine($, site, task, started, outcome, pooled)
    case 'requested':
      outcome.launched = true
      await noteLaunch($, target, { launched: true })
      return requestedThereMessage(started)
    default:
      outcome.launched = true
      if (started.status === 'started') outcome.threadId = started.thread
      if (started.status === 'in-place') outcome.inPlace = true
      if (started.status !== 'starting') await noteLaunch($, target, { launched: true })
      if (started.status !== 'started' || started.account === undefined) return startedHereMessage(started)
      return withNote(startedHereMessage(started), accountNote(started.account, provider))
  }
}

type Relay = Extract<TaskStart, { status: 'relay' }>

/**
 * Launches `line`, the start line `ledger task start --on` gave, in a new T3 thread at the root or clone it gave, with the
 * environment, model and runtime mode of `site`; the launch guard lets it through once. Only a start whose launch never
 * reached T3, as its project could not be set up, surely opened no thread, so only then is its reservation dropped, for
 * the next start not to wait it out. Any error or answer of the launch itself may hide a thread, so the reservation stays
 * for that thread's arrival or its expiry. As a relayed /ledger:go is, the launch is marked or noted by launchNoted.
 */
async function launchStartLine($: EngineInterface, site: LaunchSite, task: DispatchTask, relay: Relay, outcome: LaunchOutcome, pooled: boolean): Promise<string> {
  const { start, expires, line } = relay
  const target = launchTarget(task)
  const { launched, marked, unrecorded, accountNoted } = await launchNoted($, { ...site, setup: placedSetup(site.setup, relay) }, task, { title: task.slug, text: line, pass: { message: line } }, outcome, pooled)
  if ('thread' in launched) return withNote(withNote(withNote(startLineLaunchedMessage(task, site.host, line, launched.thread), accountNoted), launched.note), unrecorded)
  if ('error' in launched) return withNote(startLineInDoubtMessage(task.slug, site.host, launched.error), launched.unanswered ? unansweredNote(target, site.host, marked, outcome) : undefined)
  const failed = launchFailedMessage(task.slug, site.host, launched.notSetUp)
  const dropped = await ledgerJson<{ dropped: boolean }>($, ['task', 'drop-start', target, '--start', start, '--session', await $.session.id()])
  if (!dropped.ok) return `${failed} ${startNotDroppedNote(task.slug, expires, dropped.error)}`
  return dropped.dropped ? failed : `${failed} ${startKeptNote(task.slug, expires)}`
}

/** `setup` at the folder `ledger task start` named for the relay, which decides where its thread opens: its root, or a clone. */
function placedSetup({ cloneUrl: _picked, ...setup }: ProjectSetup, relay: Relay): ProjectSetup {
  return 'root' in relay ? { ...setup, workspaceRoot: relay.root, clone: false } : { ...setup, workspaceRoot: relay.clone.folder, clone: true, cloneUrl: relay.clone.url }
}

type SelfLaunchKey = { target: string } | { message: string }

/**
 * The project of `site` to launch in: the one at its checkout of the repo, which T3 sets up there first when it has none,
 * with a note on that setup for the launch's text; why there is none, when the setup failed.
 */
async function siteProject($: EngineInterface, site: LaunchSite): Promise<{ projectId: string; note?: string } | { notSetUp: string }> {
  if (isStalePick(site)) return { notSetUp: STALE_PICK }
  const { environmentId, setup, host } = site
  const project = await setupProject($, environmentId, setup)
  if ('error' in project) return { notSetUp: projectSetupFailedMessage(setup.repoKey, host, project.error) }
  return { projectId: project.projectId, ...(project.setUp === undefined ? {} : { note: projectSetUpNote(setup, host, project.setUp) }) }
}

/** Whether `site` is from an offer an older version of this mod stored, whose pick named a project of the repo and no setup. */
const isStalePick = (site: LaunchSite): boolean => !('setup' in site)

/**
 * Starts `text` in a new T3 thread at `site`, after T3 set up the project there when the pick asks for one; `notSetUp`, with
 * nothing launched, when that failed. The pick and the offer are used up by now, so `pass` lets this launch, in this
 * project, by the t3_thread_launch hook, which the engine runs for it. `outcome.launched` turns true once T3 started the
 * thread, with the thread's id when T3 gave one, so that a caller knows a thread runs even when the cleanup after it throws.
 * `outcome.unconfirmed` names the thread to look for, the text it was launched with, and when the launch was tried, when
 * T3 gave no answer.
 */
async function launchPassed(
  $: EngineInterface,
  site: LaunchSite,
  { title, text, pass: key }: { title: string; text: string; pass: SelfLaunchKey },
  outcome: LaunchOutcome,
): Promise<{ thread: string; note?: string } | { error: string; unanswered?: true } | { notSetUp: string }> {
  const project = await siteProject($, site)
  if ('notSetUp' in project) return project
  const { projectId } = project
  const pass: Pass = { sessionId: await $.session.id(), environmentId: site.environmentId, projectId, title, ...key }
  openPasses.add(pass)
  try {
    await $.state.set(selfLaunch, pass)
    // A clock that does not answer stops no launch: its mark then has no time, and any thread of its title counts.
    const at = await $.clock.now().catch(() => undefined)
    const launched = await launchT3Thread($, { ...site, projectId }, title, text)
    outcome.launched = !('error' in launched)
    if ('error' in launched && launched.unanswered) outcome.unconfirmed = { host: site.host, environmentId: site.environmentId, projectId, title, text, ...(at === undefined ? {} : { at }) }
    if ('error' in launched) return launched
    if (launched.threadId !== undefined) outcome.threadId = launched.threadId
    return { thread: launched.thread, ...(project.note === undefined ? {} : { note: project.note }) }
  } finally {
    openPasses.delete(pass)
    // With no pass in memory, one left in state lets no launch by. Only a launch that went through throws on it, as its
    // callers then say the thread runs; any other keeps its own text, such as that its thread may have started.
    await $.state.set(selfLaunch, null).catch((error: unknown) => {
      if (outcome.launched) throw error
    })
  }
}

type Pass = NonNullable<PluginState['ledger-t3']['selfLaunch']>

/**
 * The pass of each launch launchPassed has under way. The engine runs this mod's t3_thread_launch hook inside that
 * launch's own call, so the hook cannot wait on the launcher, and two hooks at once could each read a pass in state
 * before either cleared it there. One process holds this module for the session, so a pass here is checked and used up
 * with no await between.
 */
const openPasses = new Set<Pass>()

/** The fields of a t3_thread_launch call that its pass must name: its machine, its project and its thread's title. */
type LaunchCall = { environmentId: unknown; projectId: unknown; title: unknown }

/** Whether `pass` lets by the launch `launch` of session `sessionId` made with the fields of `call`. */
const passes = (pass: Pass | null | undefined, launch: SelfLaunchKey, sessionId: string, { environmentId, projectId, title }: LaunchCall): boolean =>
  pass?.sessionId === sessionId &&
  pass.environmentId === environmentId &&
  pass.projectId === projectId &&
  pass.title === title &&
  ('target' in launch ? 'target' in pass && pass.target === launch.target : 'message' in pass && pass.message === launch.message)

/**
 * Uses up the pass launchPassed opened for this session's own launch, on the machine, into the project and with the
 * title that `call` names, of /ledger:go `target` --here, or of exactly `message`, quick work or a start line; false,
 * using up nothing, for any other launch. The pass as state holds it must name the launch too, as a hook on its write may
 * have changed it.
 */
export async function takeSelfLaunch($: EngineInterface, launch: SelfLaunchKey, call: LaunchCall): Promise<boolean> {
  const { value: stored } = await $.state.get(selfLaunch)
  const sessionId = await $.session.id()
  const open = [...openPasses].find(pass => passes(pass, launch, sessionId, call))
  if (open === undefined || !passes(stored, launch, sessionId, call)) return false
  openPasses.delete(open)
  return true
}

/** Uses up the machine this session offered for `target`; undefined when it offered none. */
async function takeOffer($: EngineInterface, sessionId: string, target: string): Promise<Offer | undefined> {
  const { value: offer } = await $.state.get(dispatchOffer)
  if (offer?.sessionId !== sessionId || !(await namesPicked($, offer, target))) return undefined
  await writeOffer($, null)
  return offer
}

/**
 * Starts the task on the machine this session offered for it; a model's run, only while that offer is the machine and the
 * task the operator picked, or a parent run let the orchestrator start. The child of an offer a parent run stored is
 * reserved for that run before its launch, as the run reserves a child it launches itself (launchReserved). A launch that
 * fails puts the offer back for the rest of the turn, but not the pick nor the mark that lets the orchestrator start it,
 * so that only the operator's new answer to the same question starts it again.
 */
async function launchOffered($: EngineInterface, { sessionId, target }: GoStart, goRun: GoRun): Promise<string | undefined> {
  const offer = await takeOffer($, sessionId, target)
  if (offer === undefined || !isTask(offer.task)) return noDispatchOfferMessage(target)
  if (goRun.by === 'model' && offer.pick.environmentId !== goRun.environmentId) return offerChangedMessage(target)
  if (goRun.by === 'model' && targetOf(goRun.task) !== launchTarget(offer.task)) return offeredTaskChangedMessage(target)
  const outcome: LaunchOutcome = { launched: false }
  const task = withParent(offer.task, offer.parent)
  const pooled = offer.pooled === true
  const launch = offer.from === undefined ? launchOn($, offer.pick, task, outcome, { pooled }) : launchReserved($, { sessionId, from: offer.from }, offer.pick, task, outcome, pooled)
  const text = await launch.catch((error: unknown) =>
    outcome.launched ? startedCleanupFailedMessage(target, offer.pick.host, message(error)) : dispatchFailedMessage(target, message(error)),
  )
  if (outcome.inPlace) return undefined
  if (outcome.launched) {
    const from = offer.from === undefined ? undefined : threadAt(offer.from)
    if (from !== undefined) titleThreadLater($, from)
    return withOverride(text, (outcome.earlier ?? offer.pick).host, offer.overridden)
  }
  const kept = !isStalePick(offer.pick) && (await writeOffer($, operatorsOffer(offer)).then(() => true, () => false))
  return kept ? offerKeptMessage(text, offer.pick.host) : text
}

/**
 * Asks `ledger dispatch pick` where to start the task, with the target as ledger go gets it, so that the pick resolves
 * `<slug>@<key>` by its key as go does. Undefined, for a start here, when the task is not in the backlog or the pick is this
 * machine with no reason to ask, unless startHereStop stops it. A pick of no machine is undefined too, for ledger go to
 * refuse, unless it left a machine out only for advice: then why nothing starts, and the --on that starts it there. Else
 * why nothing starts, when the pick of this machine has a reason to ask or the pick failed; the `dispatch:` line for
 * go.md's question; or with dispatch.auto the launch's text, or why nothing starts when the pick of another machine names
 * no task to start there. The last two drop this session's offer, and the launch the operator's pick too, so that no
 * earlier answer starts a thread for the task; a pick of this machine with a `problem` drops both, whichever way the run
 * goes on. A --new-thread run is undefined only when
 * its start went on in this session: its pick of this machine launches or offers a new thread here as for another
 * machine, with `new-thread:`, and a `reason:` when it asks for one, after the `dispatch:` line.
 */
async function offerMachine($: EngineInterface, run: StartRun, live: LiveMachines): Promise<Stop | undefined> {
  const { sessionId, target, newThread } = run
  const picked = await ledgerJson<Picked>($, ['dispatch', 'pick', target])
  if (!picked.ok) return { text: machineCheckFailedMessage(target, picked.error) }
  if (isNoMachine(picked) && picked.overridable.length > 0) {
    // As for a pick that asks here: no earlier offer or pick of the turn may outlive a go that stops for the operator.
    await $.state.set(dispatchApproved, null)
    await writeOffer($, null)
    return { text: noMachineMessage(target, picked.reason, picked.overridable, { typeOn: true }) }
  }
  if (picked.pick === null) return newThread ? { text: noNewThreadMessage(target, picked.reason ?? `${target} is not in the backlog`) } : startHereStop($, run)
  if (picked.pick.here && 'problem' in picked.pick) {
    // As for any newer pick, whichever way this run goes on: no earlier answer may start a thread for the task.
    await $.state.set(dispatchApproved, null)
    await writeOffer($, null)
  }
  if (picked.pick.here && !newThread) {
    if (!picked.ask || picked.askReason === undefined) return startHereStop($, run)
    // An earlier offer of the turn, which the model might start itself, must not outlive a go that stops for the operator.
    await writeOffer($, null)
    return { text: askHereMessage(target, picked.askReason) }
  }
  if (!isTask(picked.task)) {
    await writeOffer($, null)
    return { text: pickWithoutTaskMessage(target, picked.pick.host) }
  }
  const task = withParent(picked.task, picked.parent)
  const here = hereSite(live.here, picked)
  const pick = picked.pick.here ? here : picked.pick
  if ('problem' in pick) return { text: noNewThreadMessage(target, noProjectHere(picked.pick.host, task.key, pick.problem)) }
  if (picked.ask === false) {
    await $.state.set(dispatchApproved, null)
    await writeOffer($, null)
    const outcome: LaunchOutcome = { launched: false }
    // A throw would leave the ledger mod to start the task here, which the pick did not choose.
    const text = await launchOn($, pick, task, outcome, { pooled: hasPool(picked) }).catch((error: unknown) =>
      outcome.launched ? startedCleanupFailedMessage(target, pick.host, message(error)) : launchFailedMessage(target, pick.host, message(error)),
    )
    return outcome.inPlace ? undefined : { text }
  }
  await writeOffer($, { sessionId, slug: target, pick, task, alternatives: picked.alternatives, overridable: picked.overridable, ...(newThread ? { newThread: 'problem' in here ? {} : { here } } : {}), ...pooledMark(picked) })
  const local = picked.candidates.find(candidate => candidate.here)
  const remote = picked.candidates.find(candidate => candidate.host === pick.host)
  const line = dispatchLine(pick.host, remote, local)
  if (!newThread) return { lines: [line] }
  const newThreadHere = newThreadLine(local?.host ?? 'this machine', 'problem' in here ? { key: task.key, why: here.problem } : undefined)
  return { lines: [line, newThreadHere, ...(picked.askReason === undefined ? [] : [`${REASON_FIELD} ${picked.askReason}`])] }
}

/** This machine's pick among the machines `ledger dispatch pick` lists, as the site of a new thread in this session's T3 environment `here`; why not. */
function hereSite(here: string, { pick, alternatives = [] }: { pick: DispatchPick | LocalPick; alternatives?: (DispatchPick | LocalPick)[] }): HereSite | { problem: string } {
  const local = pick.here ? pick : alternatives.find((each): each is LocalPick => each.here)
  return local === undefined ? { problem: 'ledger dispatch pick lists no pick of this machine' } : siteHere(here, local)
}

/** This machine as `pick` names it, as the site of a launch in its T3 environment `environmentId`; why not, when the pick has no setup. */
function siteHere(environmentId: string, pick: LocalPick): HereSite | { problem: string } {
  if ('problem' in pick) return { problem: pick.problem }
  const { host, model, provider, runtimeMode, setup } = pick
  return { host, here: true, environmentId, model, provider, setup, ...(runtimeMode === undefined ? {} : { runtimeMode }) }
}

/**
 * The operator's /ledger:go --on `host`: undefined, to go on here, when the pick names `host` as this machine, which
 * onChoice could not tell; else the text of the launch there, with no question whatever dispatch.auto says, or why
 * nothing started. A machine `ledger dispatch pick` left out for a soft reason starts the task too, and the text names
 * that reason. A task active here, the session's own too, is moved to `host` with `ledger task move` first; one an
 * earlier --on moved there already is not moved again. When the pick finds no backlog task, or fails, as for a task
 * active on another machine, why the move pick picks none is why nothing starts. A move pick that fails after a pick
 * that found no backlog task says so, with its error. A pick of no machine, as this one fails a requirement, still
 * starts the task on a machine left out only for advice; else it says why no machine can. A task the pick finds under
 * way is neither moved nor launched (underWayStop).
 */
async function startOn($: EngineInterface, { target, ownTask }: GoStart, host: string): Promise<Stop | undefined> {
  // A refresh that fails leaves the live file to age out, and the pick then gives each other machine why it is left out.
  await readLiveMachines($)
  const backlog = await ledgerJson<Picked>($, ['dispatch', 'pick', target])
  if (backlog.ok && isUnderWay(backlog)) return underWayStop($, backlog, host)
  const found = (answer: Answer<Picked>): boolean => answer.ok && (answer.pick !== null || isNoMachine(answer))
  const moving = found(backlog) ? undefined : await ledgerJson<Picked>($, ['dispatch', 'pick', target, '--move'])
  if (moving?.ok === true && moving.pick === null && !isNoMachine(moving) && moving.reason !== undefined) return { text: notMovedMessage(target, moving.reason) }
  const picked = moving !== undefined && found(moving) ? moving : backlog
  if (!picked.ok) return { text: machineCheckFailedMessage(target, picked.error) }
  if (moving?.ok === false) return { text: movePickFailedMessage(target, host, moving.error) }
  if (picked.pick === null && !isNoMachine(picked)) return { text: notInBacklogMessage(target) }
  const known = namable(picked)
  const named = known.find(({ pick }) => pick.host.toLowerCase() === host.toLowerCase())
  if (named === undefined) {
    const excluded = picked.excluded?.find(machine => machine.host.toLowerCase() === host.toLowerCase())
    if (excluded !== undefined) return { text: onExcludedMessage(target, excluded.host, excluded.reason) }
    return { text: isNoMachine(picked) && known.length === 0 ? noMachineMessage(target, picked.reason, [], { typeOn: true }) : onUnknownMessage(target, host, known.map(({ pick }) => pick.host)) }
  }
  const { pick, reason } = named
  if (pick.here) return undefined
  if (!isTask(picked.task)) return { text: pickWithoutTaskMessage(target, pick.host) }
  await $.state.set(dispatchApproved, null)
  await writeOffer($, null)
  // After a move, nothing may throw before the text that says the task moved, as a throw here reads "Nothing was started".
  const move = picked === moving ? await moveTo($, target, picked.task.slug, pick.host, picked.movedTo) : undefined
  if (move !== undefined && 'text' in move) return move
  const unsynced = move?.moved?.unsynced
  if (move?.moved !== undefined && unsynced !== undefined) return { text: movedUnsyncedMessage(target, picked.task.slug, pick.host, { ...move.moved, unsynced }, ownTask) }
  const outcome: LaunchOutcome = { launched: false }
  // A moved task is active there already, which `ledger task start` refuses, so its thread there resumes it as before.
  const text = await launchOn($, pick, withParent(picked.task, picked.parent), outcome, { moved: move !== undefined, pooled: hasPool(picked) }).catch((error: unknown) =>
    outcome.launched ? startedCleanupFailedMessage(target, pick.host, message(error)) : launchFailedMessage(target, pick.host, message(error)),
  )
  const started = outcome.launched ? withOverride(text, pick.host, reason) : text
  return { text: move === undefined ? started : movedOnMessage(target, picked.task.slug, pick.host, { started, launched: outcome.launched, ownTask }, move.moved) }
}

/**
 * The operator's --on `host` of a task that a start under way, or a launch its parent notes, holds, as the pick of no
 * machine says: the thread of this session's launch of the task that T3 gave no answer to, when T3 lists it now, as
 * launchOn looks for it before a launch; else why nothing starts. The move pick would only refuse a task in the backlog,
 * and a launch could open a second thread.
 */
async function underWayStop($: EngineInterface, { task, parent, reason }: UnderWay, host: string): Promise<Stop> {
  const found = await earlierThread($, withParent(task, parent), { launched: false })
  return { text: found ?? onUnderWayMessage(host, reason) }
}

/**
 * Hands `target`, the task `slug`, to `host` with `ledger task move`, before a launch there; nothing to do when an
 * earlier --on moved it there, `movedTo`. Else why not, which a refusal of the move gives as it is. A move that gave no
 * answer may stand.
 */
async function moveTo($: EngineInterface, target: string, slug: string, host: string, movedTo: string | undefined): Promise<{ moved?: Moved } | { text: string }> {
  if (movedTo !== undefined) return movedTo.toLowerCase() === host.toLowerCase() ? {} : { text: movedElsewhereMessage(target, movedTo, host) }
  const moved = await ledgerJson<Moved>($, ['task', 'move', target, '--to', host], LONG_TIMEOUT_MS)
  if (moved.ok) return { moved }
  return { text: moved.unanswered ? moveUnansweredMessage(target, slug, host, moved.error) : moved.error }
}

const withOverride = (text: string, host: string, reason: string | undefined): string => (reason === undefined ? text : `${text} ${overrideNote(host, reason)}`)

/** A machine an operator may name for a task; `reason` is why `ledger dispatch pick` left it out, which naming it overrides. */
type Namable = { pick: DispatchPick | { host: string; here: true }; reason?: string }

/** The machines an operator may name: each eligible one, and each one `ledger dispatch pick` left out only for a soft reason. */
const namable = ({ alternatives = [], overridable = [] }: { alternatives?: Namable['pick'][]; overridable?: Required<Namable>[] }): Namable[] => [
  ...alternatives.map(pick => ({ pick })),
  ...overridable,
]

/**
 * /ledger:go of a parent in a T3 thread: starts each child `ledger tree run` names in a T3 thread of its own, which asks
 * this thread its questions, and keeps this session on the parent. A run with children to start or running hands go.md a
 * line for each, as a text alone runs no model turn, and the model must ask any pick of a machine and learn how to answer
 * the children. A run that fails, or has no child to start and none running, stops with a text. Undefined, for the go as
 * before, outside a T3 thread or when the target is no parent or no task yet, which the go makes; any other failure of
 * `ledger tree run` is the operator's to see.
 */
async function runParent($: EngineInterface, { sessionId, target }: GoStart): Promise<Stop | undefined> {
  const thread = await t3Thread($)
  if (thread === undefined) return undefined
  const tree = await ledgerJson<TreeRun>($, ['tree', 'run', target])
  if (!tree.ok) return isNoParent(tree.code) ? undefined : { text: parentRunFailedMessage(target, tree.error) }
  const { parent, running, start } = tree
  if (start.length === 0) return running.length === 0 ? { text: nothingToStartMessage(parent) } : { lines: parentRunLines(parent, [], running) }
  const live = await readLiveMachines($)
  if (live === undefined || 'error' in live) return { text: parentRunFailedMessage(parent, live?.error ?? 'T3 names no machine for this session.') }
  await $.state.set(dispatchApproved, null)
  await writeOffer($, null)
  const run = { sessionId, parent, from: `${thread}@${live.here}`, here: live.here, offered: false }
  const lines: string[] = []
  // One child's failure must not hide the threads already launched for the others, or the rules for their questions.
  for (const child of start) lines.push(await startChild($, run, child).catch((error: unknown) => childStartFailedMessage(launchTarget(child), message(error))))
  // `tree run` recorded this thread on the parent, so the children launched now are the ones it waits on.
  titleThreadLater($, { thread, environment: live.here })
  return { lines: parentRunLines(parent, lines, running) }
}

/** `here` is this session's T3 environment. */
type ParentRun = { sessionId: string; parent: string; from: string; here: string; offered: boolean }

/** The parent run a launch of its child is reserved for: its session, and its thread and environment, `from`. */
type ParentLaunch = Pick<ParentRun, 'sessionId' | 'from'>

/**
 * Starts a child of a parent run in a new T3 thread where `ledger dispatch pick` picks, here or on another machine; or,
 * when the pick asks, offers that machine. A pick that asks with no reason, only as dispatch.auto is off, is the
 * orchestrator's to start, so its offer says so; one with a reason is the operator's, by the question the line asks. An
 * offer stands for one task at a time, so a later child whose pick asks waits for the next run. The line says what
 * became of the child.
 */
async function startChild($: EngineInterface, run: ParentRun, child: DispatchTask): Promise<string> {
  const target = launchTarget(child)
  const picked = await ledgerJson<Picked>($, ['dispatch', 'pick', target])
  if (!picked.ok) return childPickFailedMessage(target, picked.error)
  if (isNoMachine(picked)) return noMachineMessage(target, picked.reason, picked.overridable, { typeOn: false })
  if (picked.pick === null) return picked.reason === undefined ? notInBacklogMessage(target) : childNotPickedMessage(target, picked.reason)
  const { pick, task } = picked
  if (!isTask(task)) return pickWithoutTaskMessage(target, pick.host)
  if (pick.here) {
    if (picked.ask && picked.askReason !== undefined) return childAskHereMessage(target, picked.askReason, run.parent, run.from)
    const site = siteHere(run.here, pick)
    return 'problem' in site ? noLocalProjectMessage(task, pick.host, site.problem) : await launchChild($, run, site, task, hasPool(picked))
  }
  if (!picked.ask) return await launchChild($, run, pick, task, hasPool(picked))
  if (run.offered) return childPickLaterMessage(task, pick.host, run.parent)
  const { askReason, alternatives, overridable } = picked
  const mayStart = askReason === undefined ? { orchestratorMayStart: true as const } : {}
  await writeOffer($, { sessionId: run.sessionId, slug: launchTarget(task), pick, task, from: run.from, parent: run.parent, alternatives, overridable, ...mayStart, ...pooledMark(picked) })
  run.offered = true
  const local = picked.candidates.find(candidate => candidate.here)
  const remote = picked.candidates.find(candidate => candidate.host === pick.host)
  return childPickMessage(task, pick.host, remote, local, run.parent, askReason)
}

/**
 * Launches a child, which launchOn notes in the parent ledger, where `ledger tree run` counts the child as running before
 * its thread claims it. A launch that throws ends only that child's start, so that the run still tells of the others. The
 * run claims the child while it launches it, as a /ledger:go of the child would, so that of the two at once only one
 * launches it; a /ledger:go of the child meanwhile is told that /ledger:go of the parent is under way. That claim is this
 * session's alone, so the run first reserves the child in the store (reserveChild), which every other start reads.
 */
async function launchChild($: EngineInterface, run: ParentRun, site: LaunchSite, task: DispatchTask, pooled: boolean): Promise<string> {
  // Claims go by the bare slug, so a child of another repo with the parent's slug is already under this run's own claim.
  const claimed = task.slug === run.parent && goClaims.has(run.parent) ? undefined : claimTask(task.slug, run.parent)
  if (claimed !== undefined && 'held' in claimed) return childUnderWayMessage(launchTarget(task), claimed.held.given)
  try {
    return await launchReserved($, run, site, withParent(task, run.parent), { launched: false }, pooled)
  } finally {
    if (claimed !== undefined) endGoRun(claimed.claim)
  }
}

/**
 * Launches the child `task` at `site` with the --from of the parent run `run`, which reserves it first (reserveChild),
 * and settles that start after the launch (settleReservation): the run's own launch of a child, and the launch of an
 * offer the run stored. `outcome` turns `launched` once the child is under way, in this launch or in another.
 */
async function launchReserved($: EngineInterface, run: ParentLaunch, site: LaunchSite, task: DispatchTask, outcome: LaunchOutcome, pooled: boolean): Promise<string> {
  const unreserved = await reserveChild($, run, site, task, outcome)
  if (unreserved !== undefined) return unreserved
  const text = await launchOn($, site, task, outcome, { from: run.from, pooled }).catch((error: unknown) =>
    outcome.launched ? startedCleanupFailedMessage(launchTarget(task), site.host, message(error)) : launchFailedMessage(task.slug, site.host, message(error)),
  )
  return withNote(text, await settleReservation($, launchTarget(task), outcome, run))
}

/**
 * Reserves the child `task` for this parent run on the machine of `site` before its launch, with `ledger task reserve`:
 * the start that `ledger tree run`, `ledger dispatch pick` and any other start read, in any session or on any machine, and
 * that the child's thread arrives on. Undefined to launch; else the child's line, as a start under way or a reservation
 * that failed launches nothing. A refusal first looks for the thread of this session's launch of the child that T3 gave
 * no answer to (foundLaunch): its start ran out by then, and a start by hand would open a second thread. `outcome` turns
 * `launched` when the child is under way all the same: by a start, by a launch its parent notes, or in that thread.
 */
async function reserveChild($: EngineInterface, run: ParentLaunch, site: LaunchSite, task: DispatchTask, outcome: LaunchOutcome): Promise<string | undefined> {
  const target = launchTarget(task)
  const reserved = await ledgerJson<ChildReservation>($, ['task', 'reserve', target, '--host', site.host, '--from', run.from, '--session', run.sessionId])
  if (!reserved.ok) return launchFailedMessage(task.slug, site.host, `Its start could not be reserved: ${reserved.error}`)
  if (reserved.status === 'reserved') return undefined
  if (reserved.status === 'starting') {
    outcome.launched = true
    return 'noted' in reserved ? childLaunchNotedMessage(target) : childStartingMessage(target, reserved.host, reserved.own === true)
  }
  const found = await foundLaunch($, run, task)
  if (found === undefined) return launchFailedMessage(task.slug, site.host, reserved.reason)
  outcome.launched = true
  return found
}

/**
 * The child's line when the launch of `task` that T3 gave no answer to, as this session marked it, did start a thread
 * that T3 lists by its title now, as launchOn finds it before a launch: recorded on the run's start and noted in the
 * parent, as startHereStop records it, which ends the mark once both hold. Undefined when none is marked, T3 lists none,
 * or the lookup failed, for the refusal to say where to look.
 */
async function foundLaunch($: EngineInterface, { from }: ParentLaunch, task: DispatchTask): Promise<string | undefined> {
  const target = launchTarget(task)
  const earlier = await earlierLaunch($, each => each === target).catch(() => undefined)
  if (earlier === undefined || 'error' in earlier) return undefined
  const unrecorded = await recordFoundThread($, target, earlier.threadId, earlier.mark.environmentId, from)
  if (unrecorded === undefined) await noteLaunch($, target, { launched: true })
  return withNote(launchFoundMessage(task, earlier.mark.host, earlier.thread, earlier.mark.text ?? relayedGo(task, from)), unrecorded)
}

/**
 * Records the thread a child's launch opened on the start reserveChild reserved, or drops that start when the launch
 * surely opened none; why that thread is on no start of this run, for the child's line. A start whose launch T3 gave no
 * answer to stays launching, and holds the child while its thread may run. A failed drop is let go: the start then runs
 * out in its 10 minutes, after which a parent run refuses the child until a person starts it.
 */
async function settleReservation($: EngineInterface, target: string, { launched, threadId, unconfirmed }: LaunchOutcome, { from, sessionId }: ParentLaunch): Promise<string | undefined> {
  if (threadId !== undefined) {
    const recorded = await ledgerJson<ThreadRecorded>($, ['task', 'reserve', target, '--thread', threadId, '--from', from, '--session', sessionId])
    if (!recorded.ok) return threadNotRecordedMessage(target, recorded.error)
    return recorded.recorded === true ? undefined : threadNotRecordedMessage(target, recorded.reason ?? `No start of this parent run holds ${target} now.`)
  }
  if (!launched && unconfirmed === undefined) await ledgerJson($, ['task', 'reserve', target, '--drop', '--from', from, '--session', sessionId])
  return undefined
}

/** `task` as the child of `parent`, when that is known; a parent run's own name for it wins over the one the pick gives. */
const withParent = (task: DispatchTask, parent: string | undefined): DispatchTask => (parent === undefined ? task : { ...task, parent })

/**
 * Notes the launch of `task`, when it is a child, in the ledger of its parent, where `ledger tree run` counts the child as
 * running before its thread claims it; why not, when the note failed. It never throws, as launchOn runs it after a launch,
 * where a throw would hide the launch's own outcome.
 */
async function noteChildLaunch($: EngineInterface, { slug, parent }: DispatchTask, { threadId }: LaunchOutcome, environmentId: string): Promise<string | undefined> {
  if (parent === undefined) return undefined
  return threadId === undefined ? launchNotRecordedMessage(slug, parent, 'T3 gave no id for the new thread') : noteLaunched($, slug, parent, `${threadId}@${environmentId}`)
}

/** Writes `launched <slug> in thread <threadAt> at <now>` in the ledger of `parent`; why not, when it failed. It never throws. */
async function noteLaunched($: EngineInterface, slug: string, parent: string, threadAt: string): Promise<string | undefined> {
  try {
    const noted = await ledgerJson($, ['notes', 'note', '--task', parent, `launched ${slug} in thread ${threadAt} at ${new Date(await $.clock.now()).toISOString()}`])
    return noted.ok ? undefined : launchNotRecordedMessage(slug, parent, noted.error)
  } catch (error) {
    return launchNotRecordedMessage(slug, parent, message(error))
  }
}

/**
 * Why a model's own T3 launch of /ledger:go `target` --here on the machine `environmentId` is refused, and what to run
 * instead, as only code sends a start command, even after the operator's pick. The advice names the slug as this session's
 * offer or the operator's pick stored it, as typed in the go that made the offer, since the go guard matches a model's
 * --dispatch or --here to that slug. A pick of a machine is only for /ledger:go --dispatch, which launches in the project of
 * that machine's checkout: the model's launch names a project of its own choosing. It uses nothing up, so the pick stays
 * for /ledger:go --dispatch.
 */
export async function ownLaunchRefusal($: EngineInterface, target: string, environmentId: unknown): Promise<string> {
  const { value: offer } = await $.state.get(dispatchOffer)
  if (offer?.sessionId !== (await $.session.id()) || targetOf(offer.task) !== target) return launchUnpickedMessage(target)
  const { value: approved } = await $.state.get(dispatchApproved)
  const { host } = offer.pick
  if (picksOffer(approved, offer)) {
    if (approved.token === HERE) return launchPickedHereMessage(approved.slug)
    if (approved.environmentId !== environmentId) return launchPickedElsewhereMessage(approved.slug, host)
    return launchPickedMessage(approved.slug, host)
  }
  // takeGoToken tries a stale --dispatch approval of the slug before the offer, and launchOffered then refuses it.
  const staleDispatch = approved?.slug === offer.slug && approved.token === DISPATCH
  if (offer.orchestratorMayStart && !staleDispatch) return launchMayStartMessage(offer.slug, host)
  return launchAskMessage(offer.slug, host, startHereToken(offer))
}

/**
 * Whether `approved` is the operator's pick of `offer` as it stands, which a model's /ledger:go of the offer's slug with its
 * token starts: a --dispatch pick only while the offer names the machine and the task it picked, as launchOffered checks,
 * and only with the setup that takeGoToken requires, as an approval stored before approvals named it counts as no pick.
 */
const picksOffer = (approved: Approval | undefined, offer: Offer): approved is NonNullable<Approval> =>
  approved?.slug === offer.slug &&
  (approved.token === HERE ||
    (approved.setupOn !== undefined && approved.environmentId === offer.pick.environmentId && targetOf(approved.task) === launchTarget(offer.task)))

/** The token the operator's "Start here" approves for `offer`, as pickedHere does; none when its go offered no "Start here". */
function startHereToken({ from, newThread, pick }: Offer): GoToken | undefined {
  if (from !== undefined) return undefined
  if (newThread === undefined) return HERE
  return newThread.here === undefined || newThread.here.environmentId === pick.environmentId ? undefined : DISPATCH
}

/** The first line T3 Code puts on a message another thread's agent sent, as t3_thread_launch and t3_thread_send do. */
const T3_RELAY = /^\[T3 Code: .* sent this message, not the user\.\]$/

/**
 * The message launchT3Thread sends: `/ledger:go <slug>@<key> --here`, then `--from <thread>@<environment>` for a child its
 * parent's thread launched. The slug follows READABLE_SLUG in tools/ledger/format.ts, less a leading hyphen, which would
 * read as an option; `<key>` is the key of its repo, which has a slash, as github.com/me/app or the path of a repo with no
 * remote does, and which `ledger go --repo` maps to this machine's checkout of that repo. The key is optional here only so
 * that a launch of a bare slug is caught, and refused.
 */
export const RELAYED_HERE = /^\/ledger:go ([A-Za-z0-9_][A-Za-z0-9._-]*(?:@[^\s/]*\/\S*)?) --here(?: --from (\S+))?$/

const STARTS_TASK = /^(?:go [A-Za-z0-9_][A-Za-z0-9._-]*(?:@\S+)?|\/ledger:go(?:\s.*)?)$/

const firstLine = (message: string): string => message.trimStart().split(/\r?\n/, 1)[0]?.trimEnd() ?? ''

/** Whether a message's first line starts a ledger task in the thread it launches: a `go <slug>` resume prompt, or any /ledger:go. */
export const startsTask = (message: string): boolean => STARTS_TASK.test(firstLine(message))

/** Whether a message holds a start id anywhere, as a word of its own: an agent could pass one on below other lines. */
export const holdsStartId = (message: string): boolean => /(?:^|\s)#start:/.test(message)

type RelayedHere = { target: string; from?: string }

/**
 * The target, and any `--from`, of a prompt that is a relay line and then exactly the message launchT3Thread sends to the
 * machine it picked; any more text, which the pick did not approve, or a bare slug, which names no repo, gives none. T3
 * delivers it as a plain prompt, so only the model can run the command.
 */
export function relayedHere(text: string): RelayedHere | undefined {
  const [first = '', ...rest] = text.trim().split(/\r?\n/)
  const [, target, from] = (T3_RELAY.test(first) ? RELAYED_HERE.exec(rest.join('\n').trim()) : null) ?? []
  return target?.includes('@') ? { target, ...(from === undefined ? {} : { from }) } : undefined
}

/** Marks this session as one launched for quick work when `text`, after any relay line, is the quick-work message. */
export async function noteQuickThread($: EngineInterface, text: string): Promise<void> {
  const [first = '', ...rest] = text.trim().split(/\r?\n/)
  const sent = (T3_RELAY.test(first) ? rest.join('\n') : text).trim()
  if (isQuickWork(sent)) await $.state.set(quickThread, { sessionId: await $.session.id() })
}

/** The relayed `--here` stands for the operator's pick on the other machine; a lost approval only leaves the run denied. */
export async function approveRelayedHere($: EngineInterface, { target, from }: RelayedHere): Promise<string | undefined> {
  try {
    await $.state.set(dispatchApproved, { slug: target, token: HERE })
    return relayedHereMessage(target, from)
  } catch {
    return undefined
  }
}

/**
 * The operator's one answer in a question box, with its question; none for no answer or several. An answer the box gave
 * itself after the operator was away is not the operator's.
 */
function operatorAnswer(asked: ToolCallResult<'AskUserQuestion'>): { question: string; answer: string } | undefined {
  if (!answeredByOperator(asked)) return undefined
  const answers = Object.entries<unknown>(asked.result.answers).flatMap(([question, answer]) => (typeof answer === 'string' ? [{ question, answer }] : []))
  return answers.length === 1 ? answers[0] : undefined
}

/** Every question the operator answered in a question box, however many the box asked. */
const answeredQuestions = (asked: ToolCallResult<'AskUserQuestion'>): string[] => (answeredByOperator(asked) ? Object.keys(asked.result.answers) : [])

const answeredByOperator = (asked: ToolCallResult<'AskUserQuestion'>): boolean =>
  asked.deny === undefined && asked.isError !== true && asked.result.afkTimeoutMs === undefined

/** Marks that may close a `<slug>@<repo>` in a sentence, such as a backtick or a question mark; they are no part of its repo. */
const CLOSING_MARKS = /[`'")\].,:;!?]+$/

/**
 * Whether `question` names the task of `offer` by its slug, with no slug character on either side: "Start <slug> on
 * <host>?". A `<slug>@<repo>` names the task of that repo, so each one must be the offer's target, as go.md's question
 * names it, or the task the offer starts.
 */
function namesTask(question: string, { slug: target, task }: Offer): boolean {
  const [slug = target] = target.split('@', 1)
  const mentions = [...question.matchAll(new RegExp(`(?<![A-Za-z0-9._-])${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9._-])(?:@(\\S*))?`, 'g'))]
  return mentions.length > 0 && mentions.every(([, repo]) => repo === undefined || [target, launchTarget(task)].includes(`${slug}@${repo.replace(CLOSING_MARKS, '')}`))
}

/**
 * The token the operator's whole answer to a question that names the task of `shown` picks for it: "Start on <host>", or
 * "Start here" when /ledger:go of the task itself offered it. None for any other answer, an answer to a question about
 * another task, or when a new offer replaced `shown` before the answer. Any answer about the task, in a box of several
 * questions too, makes the offer the operator's, so that after "Close" the orchestrator may not start it itself.
 */
async function dispatchPicked($: EngineInterface, asked: ToolCallResult<'AskUserQuestion'>, shown: Offer | null | undefined): Promise<Approval> {
  if (!shown || shown.sessionId !== (await $.session.id()) || !answeredQuestions(asked).some(question => namesTask(question, shown))) return null
  const offer = latestOffer
  const replaced =
    offer?.sessionId !== shown.sessionId ||
    offer.slug !== shown.slug ||
    offer.pick.environmentId !== shown.pick.environmentId ||
    launchTarget(offer.task) !== launchTarget(shown.task)
  if (replaced) return null
  if (shown.orchestratorMayStart) await writeOffer($, operatorsOffer(shown))
  const picked = operatorAnswer(asked)
  if (!picked || !namesTask(picked.question, shown)) return null
  if (labelsOf(startOnOption(shown.pick.host)).includes(picked.answer)) return dispatchApproval(shown, shown.pick)
  if (labelsOf(START_HERE_OPTION).includes(picked.answer)) return pickedHere($, shown)
  const named = namedMachine(picked.answer, shown)
  if (named === undefined) return null
  const { pick, reason } = named
  if (pick.here) return pickedHere($, shown)
  await writeOffer($, { ...operatorsOffer(shown), pick, overridden: reason })
  return dispatchApproval(shown, pick)
}

/** `offer` without the mark that lets the orchestrator start it, so that only an operator's answer starts it. */
function operatorsOffer(offer: Offer): Offer {
  const owned = { ...offer }
  delete owned.orchestratorMayStart
  return owned
}

/** The operator's pick of `pick` for the task of `shown`, as --dispatch approves it. */
const dispatchApproval = (shown: Offer, pick: DispatchPick | HereSite): Approval => ({
  slug: shown.slug,
  token: DISPATCH,
  environmentId: pick.environmentId,
  task: shown.task,
  setupOn: pick.host,
})

/**
 * What a pick of this machine approves: --here, or for a --new-thread run --dispatch to a new thread here, which the offer
 * now names. Nothing for a child, as this session stays on its parent, or for a --new-thread run when the pick gave this
 * machine no setup.
 */
async function pickedHere($: EngineInterface, shown: Offer): Promise<Approval> {
  if (shown.from !== undefined) return null
  if (shown.newThread === undefined) return { slug: shown.slug, token: HERE, ...(isTask(shown.task) ? { task: shown.task } : {}) }
  const { here } = shown.newThread
  if (here === undefined) return null
  await writeOffer($, { ...shown, pick: here })
  return dispatchApproval(shown, here)
}

/**
 * A question mark, or a word that turns a machine down, as "not lab" does, or picks "Close": an answer with one asks or
 * refuses, and names no machine.
 */
const NOT_A_PICK = /\?|\b(?:not|no|don['’]?t|never|avoid|except|without|isn['’]?t|instead of|close)\b/i

/** The words of an answer that may be host names: `.` and `-` may join their parts, but a `.` that ends a sentence is no part. */
const ANSWER_WORD = /\w(?:[\w.-]*\w)?/g

/**
 * The machine an answer such as "use lab please", "start in lab instead" or "lab" names: the one machine `shown` lets the
 * operator name whose host is a word of the answer, in any case. An answer that names two, asks, as "is lab free?" does,
 * or turns a machine down, as "lab, not mini" does, names none, as does one that names none.
 */
function namedMachine(answer: string, shown: Offer): Namable | undefined {
  if (NOT_A_PICK.test(answer)) return undefined
  const words = new Set(answer.toLowerCase().match(ANSWER_WORD))
  const named = namable(shown).filter(({ pick }) => words.has(pick.host.toLowerCase()))
  return named.length === 1 ? named[0] : undefined
}

/**
 * --here for the task whose /ledger:go --here this session stopped for the operator, when the operator's whole answer is
 * "I fixed it"; none for any other answer. The first question box the operator answers uses the stop up.
 */
async function fixedHere($: EngineInterface, asked: ToolCallResult<'AskUserQuestion'>): Promise<Approval> {
  const { value: stopped } = await $.state.get(hereNeedsOperator)
  if (!stopped) return null
  await $.state.set(hereNeedsOperator, null)
  const answer = operatorAnswer(asked)?.answer
  const fixed = answer !== undefined && labelsOf(FIXED_IT_OPTION).includes(answer)
  return fixed && stopped.sessionId === (await $.session.id()) ? { slug: stopped.slug, token: HERE } : null
}

/** Every answer replaces the last approval: a subagent's, or one the model wrote into the call, approves nothing. */
export async function approveAnswer($: EngineInterface, asked: ToolCallResult<'AskUserQuestion'>, shown: Offer | null | undefined, byOperator: boolean): Promise<void> {
  await $.state.set(dispatchApproved, byOperator ? ((await fixedHere($, asked)) ?? (await dispatchPicked($, asked, shown))) : null)
}

/** A pick that was not written approves nothing. */
export async function dropApproval($: EngineInterface): Promise<void> {
  await $.state.set(dispatchApproved, null).catch(() => undefined)
  // The operator answered, so the orchestrator may no longer start the offered task on its own.
  if (latestOffer?.orchestratorMayStart) await writeOffer($, operatorsOffer(latestOffer)).catch(() => writeOffer($, null)).catch(() => undefined)
}

/** A pick answers the question of its turn only. Each reset is its own try, so that no failure leaves another standing. */
export async function forgetPicks($: EngineInterface): Promise<void> {
  await $.state.set(dispatchApproved, null).catch(() => undefined)
  await writeOffer($, null).catch(() => undefined)
  await $.state.set(hereNeedsOperator, null).catch(() => undefined)
  await $.state.set(selfLaunch, null).catch(() => undefined)
  await $.state.set(quickOffer, null).catch(() => undefined)
}

/**
 * This mod's part of /ledger:quick, handed over in `ledger.quickStart`: its stop, or undefined for the work to go on here,
 * outside T3, outside a checkout, or in a session launched for quick work, which would else hand it on again. Else the
 * work starts only in a new T3 thread on the machine `ledger dispatch pick --quick` chooses, this one included. In a T3
 * thread, where T3 names no machine for this session, it stops, as offerNewThread does. When the pick asks, quick.md gets
 * the `quick-machine:` line, and a `reason:` when the pick has one, for the question QUICK_IN_T3 has the model ask; the
 * operator's answer launches the work, as answerQuickOffer says.
 */
export async function takeQuickStart($: EngineInterface, { sessionId, request, cwd }: QuickStart): Promise<QuickStop | undefined> {
  // A newer /ledger:quick ends the offer of an earlier one, whichever way it goes on, so an answer to the earlier
  // question launches nothing.
  await $.state.set(quickOffer, null)
  if ((await $.state.get(quickThread)).value?.sessionId === sessionId) return undefined
  const live = await readLiveMachines($)
  if (live === undefined) return (await t3Thread($)) === undefined ? undefined : { text: quickNotStartedMessage(NO_MACHINE_HERE) }
  if ('error' in live) return { text: quickNotStartedMessage(live.error) }
  const picked = await ledgerJson<QuickPicked>($, ['dispatch', 'pick', '--quick', '--repo', cwd])
  if (!picked.ok) return { text: quickNotStartedMessage(picked.error) }
  if (picked.pick === null) return undefined
  const site = picked.pick.here ? siteHere(live.here, picked.pick) : picked.pick
  if ('problem' in site) return { text: quickNotStartedMessage(noProjectHere(picked.pick.host, picked.quick.key, site.problem)) }
  if (!picked.ask) return { text: await launchQuick($, site, request, hasPool(picked)) }
  await $.state.set(quickOffer, { sessionId, request, site, ...pooledMark(picked) })
  const local = picked.candidates.find(candidate => candidate.here)
  const there = picked.candidates.find(candidate => candidate.host === site.host)
  return { lines: [quickMachineLine(site.host, there, local), ...(picked.askReason === undefined ? [] : [`${REASON_FIELD} ${picked.askReason}`])] }
}

/** This session's quick-work offer, read before the question box shows, so that an answer launches the machine the operator saw. */
export async function quickOfferShown($: EngineInterface): Promise<QuickOffer | null | undefined> {
  return (await $.state.get(quickOffer)).value
}

/**
 * Acts on the operator's answer to the question about this session's quick-work offer `shown`, one of the `questions` the
 * box showed: "Start on <host>" launches the work there. Any answer uses the offer up. The text of the launch; undefined
 * for any other answer or question.
 */
export async function answerQuickOffer(
  $: EngineInterface,
  asked: ToolCallResult<'AskUserQuestion'>,
  questions: readonly { question: string; options: readonly { label: string }[] }[],
  shown: QuickOffer | null | undefined,
): Promise<string | undefined> {
  const picked = operatorAnswer(asked)
  const question = questions.find(each => each.question === picked?.question)
  if (!shown || picked === undefined || question === undefined || !isQuickQuestion(question, shown.site.host) || shown.sessionId !== (await $.session.id())) return undefined
  await $.state.set(quickOffer, null)
  return labelsOf(startOnOption(shown.site.host)).includes(picked.answer) ? launchQuick($, shown.site, shown.request, shown.pooled === true) : undefined
}

async function launchQuick($: EngineInterface, site: LaunchSite, request: string, pooled: boolean): Promise<string> {
  const text = quickWorkMessage(request)
  const outcome: LaunchOutcome = { launched: false }
  try {
    const { onAccount, note: accountNoted } = await launchAccount($, site, pooled)
    const launched = await launchPassed($, onAccount, { title: quickTitle(request), text, pass: { message: text } }, outcome)
    if ('thread' in launched) return withNote(withNote(quickStartedMessage(site.host, launched.thread), accountNoted), launched.note)
    if ('notSetUp' in launched) return quickNotStartedMessage(launched.notSetUp)
    return launched.unanswered ? quickUnansweredMessage(site.host, launched.error) : quickNotStartedMessage(`On ${site.host}, T3 answered: ${launched.error}`)
  } catch (error) {
    return outcome.launched ? quickStartedMessage(site.host, outcome.threadId ?? 'a new thread') : quickNotStartedMessage(message(error))
  }
}

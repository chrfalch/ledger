import type { EngineInterface, PluginState, ToolCallResult } from 'claude-code'

import { launchTarget, ledgerJson, message, type DispatchPick, type DispatchTask, type LocalPick, type Picked, type TreeRun } from './cli'
import {
  askHereMessage,
  childAskHereMessage,
  childPickFailedMessage,
  childStartFailedMessage,
  childPickLaterMessage,
  childPickMessage,
  DISPATCH_UNPICKED,
  launchNotRecordedMessage,
  dispatchFailedMessage,
  dispatchLine,
  FIXED_IT_OPTION,
  goCheckFailedMessage,
  labelsOf,
  launchedMessage,
  launchFailedMessage,
  machineCheckFailedMessage,
  noDispatchOfferMessage,
  noLocalProjectMessage,
  nothingToStartMessage,
  notInBacklogMessage,
  offerChangedMessage,
  offerKeptMessage,
  offeredTaskChangedMessage,
  onByModelMessage,
  onExcludedMessage,
  onOwnTaskMessage,
  onTakeOverMessage,
  onUnknownMessage,
  ON_USAGE,
  overrideNote,
  parentRunFailedMessage,
  parentRunLines,
  pickWithoutTaskMessage,
  relayedHereMessage,
  START_HERE_OPTION,
  startedCleanupFailedMessage,
  startOnOption,
} from './instructions'
import { environmentLinks, launchT3Thread, readLiveMachines, type LaunchSite, type LiveMachines } from './t3'

type GoStart = NonNullable<PluginState['ledger']['goStart']>
type Stop = NonNullable<Extract<GoStart, { phase: 'start' }>['stop']>
type Offer = NonNullable<PluginState['ledger-t3']['dispatchOffer']>
type Approval = PluginState['ledger-t3']['dispatchApproved']

const dispatchOffer = { plugin: 'ledger-t3', key: 'dispatchOffer' } as const
const dispatchApproved = { plugin: 'ledger-t3', key: 'dispatchApproved' } as const
const hereNeedsOperator = { plugin: 'ledger-t3', key: 'hereNeedsOperator' } as const
const selfLaunch = { plugin: 'ledger-t3', key: 'selfLaunch' } as const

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
type GoToken = typeof DISPATCH | typeof HERE
const GO_TOKENS: readonly GoToken[] = [DISPATCH, HERE]

/**
 * A /ledger:go whose token answers the question where to start its task, or with --on names the machine `host` for it
 * instead, from this mod's hook until the ledger mod returned. `environmentId` and `task` are the machine and the task the
 * operator's pick approved for a model's --dispatch. `from` is the parent's thread that launched the task, which the
 * ledger mod passes on to `ledger go`.
 */
export type GoRun = { target: string; by: 'operator' | 'model'; environmentId?: string; task?: DispatchTask; from?: string } & GoChoice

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
export const isRunOf = (run: GoRun, target: string): boolean => target === run.target || target === withFrom(run.target, run.from)

/** Whether `task` is a task a pick resolved; state saved before a pick named its task holds none. */
function isTask(task: unknown): task is DispatchTask {
  return typeof task === 'object' && task !== null && 'slug' in task && 'main' in task && 'key' in task && [task.slug, task.main, task.key].every(field => typeof field === 'string')
}

const targetOf = (task: unknown): string | undefined => (isTask(task) ? launchTarget(task) : undefined)

const FROM_LAST = /\s+--from\s+(\S+)$/
const ON_WORD = /(?:^|\s)--on(?:\s|$)/
const ON_LAST = /(?:^|\s+)--on\s+([^\s-]\S*)$/
const TAKE_OVER = '--take-over'

/**
 * The task /ledger:go names, the token after it that answers the question where to start it or `--on <host>`, and after
 * that the `--from` of a child its parent's thread launched. An `--on` with no host after it, not last, or beside
 * another token is `misused`, with the first word as the task.
 */
function goToken(given: string): { target: string; choice?: { token: GoToken } | { token: typeof ON; host: string }; from?: string; misused?: true } {
  const fromOption = FROM_LAST.exec(given)
  const rest = fromOption === null ? given : given.slice(0, fromOption.index)
  const from = fromOption?.[1] === undefined ? {} : { from: fromOption[1] }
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
 * The arguments the ledger mod's /ledger:go gets, less the token, and the run that token stands for. The model may run a
 * token only right after the operator picked its option, for that task, once per pick, and --on never; else the text
 * says so. The pick is used up only at the start of the run, so a run the ledger mod stops before then keeps it.
 */
export async function takeGoToken($: EngineInterface, args: string, by: GoRun['by']): Promise<{ args: string; run?: GoRun } | { text: string }> {
  // "I fixed it" answers the latest run only, so the stop of an earlier run approves nothing.
  await $.state.set(hereNeedsOperator, null)
  const { target, choice, from, misused } = goToken(args.trim())
  if (misused) return { text: by === 'model' ? onByModelMessage(target) : ON_USAGE }
  if (choice === undefined) return { args }
  if (choice.token === ON && by === 'model') return { text: onByModelMessage(target) }
  const resolved = choice.token === ON ? await onChoice($, target, choice.host) : choice
  if ('text' in resolved) return resolved
  const passed = { args: withFrom(target, from), run: { target, by, ...resolved, ...(from === undefined ? {} : { from }) } }
  if (by === 'operator') return passed
  const { value: approved } = await $.state.get(dispatchApproved)
  if (approved?.slug !== target || approved.token !== choice.token) return { text: DISPATCH_UNPICKED }
  if (approved.token === HERE) return passed
  return isTask(approved.task) ? { ...passed, run: { ...passed.run, environmentId: approved.environmentId, task: approved.task } } : { text: DISPATCH_UNPICKED }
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
 * --here run uses that offer up and goes on here, and any other run asks `ledger dispatch pick` where to start it. When a
 * --here run stops for a person, its retry keeps --here, and the operator's "I fixed it" approves it.
 */
export async function takeGoStart($: EngineInterface, run: GoStart, goRun: GoRun | undefined): Promise<GoStart> {
  if (run.phase === 'stopped') {
    if (!goesHere(goRun)) return run
    await $.state.set(hereNeedsOperator, { sessionId: run.sessionId, slug: goRun.target })
    return { ...run, retry: `/ledger:go ${goRun.target} ${HERE}${goRun.from === undefined ? '' : ` --from ${goRun.from}`}` }
  }
  const unused = goRun?.by === 'model' ? await usePick($) : undefined
  if (unused !== undefined) return { ...run, stop: { text: unused } }
  // The ledger mod would start the task here if this hook threw, which is not what the operator picked.
  if (goRun?.token === DISPATCH) return { ...run, stop: { text: await launchOffered($, run, goRun).catch(error => dispatchFailedMessage(run.target, message(error))) } }
  if (goRun?.token === ON) {
    const { host } = goRun
    // The session's own task runs here, so only a machine known to be another one keeps it from going on as --here.
    const ownStop = goRun.elsewhere ? { text: onOwnTaskMessage(run.target, host) } : undefined
    const stop = run.ownTask ? ownStop : await startOn($, run, host).catch((error: unknown) => ({ text: launchFailedMessage(run.target, host, message(error)) }))
    if (stop !== undefined) return { ...run, stop }
    hereRuns.add(goRun)
    await takeOffer($, run.sessionId, run.target)
    return run
  }
  const parentRun = goRun === undefined && !run.ownTask && !run.takeOver ? await runParent($, run) : undefined
  if (parentRun !== undefined) return { ...run, stop: parentRun }
  const live = run.ownTask || run.takeOver ? undefined : await readLiveMachines($)
  if (goRun?.token === HERE) {
    await takeOffer($, run.sessionId, run.target)
    return run
  }
  if (live !== undefined && 'error' in live) return { ...run, stop: { text: machineCheckFailedMessage(run.target, live.error) } }
  const stop = live === undefined ? undefined : await offerMachine($, run)
  return stop === undefined ? run : { ...run, stop }
}

/** Uses up the operator's pick that a model's run answers; why not, when the write fails, as the run may not go on then. */
async function usePick($: EngineInterface): Promise<string | undefined> {
  try {
    await $.state.set(dispatchApproved, null)
    return undefined
  } catch (error) {
    return goCheckFailedMessage(message(error))
  }
}

type LaunchOutcome = { launched: boolean; threadId?: string }

/**
 * Starts the pick's task in a new T3 thread on the picked machine, which claims it there; nothing here is claimed or armed.
 * The pick and the offer are used up by now, so a pass lets this launch by the t3_thread_launch hook, which the engine runs
 * for it. `outcome.launched` turns true once T3 started the thread, with the thread's id when T3 gave one, so that a caller
 * knows a thread runs even when the cleanup after it throws.
 */
async function launchOn($: EngineInterface, site: LaunchSite, task: DispatchTask, outcome: LaunchOutcome = { launched: false }, from?: string): Promise<string> {
  await $.state.set(selfLaunch, { sessionId: await $.session.id(), target: launchTarget(task), environmentId: site.environmentId })
  try {
    const launched = await launchT3Thread($, site, task, from)
    outcome.launched = !('error' in launched)
    if (!('error' in launched) && launched.threadId !== undefined) outcome.threadId = launched.threadId
    return 'error' in launched ? launchFailedMessage(task.slug, site.host, launched.error) : launchedMessage(task, site.host, launched.thread, from)
  } finally {
    await $.state.set(selfLaunch, null)
  }
}

/** Uses up the pass launchOn wrote for this session's own launch of /ledger:go `target` --here on `environmentId`; false, using up nothing, for any other launch. */
export async function takeSelfLaunch($: EngineInterface, target: string, environmentId: unknown): Promise<boolean> {
  const { value: pass } = await $.state.get(selfLaunch)
  if (pass?.sessionId !== (await $.session.id()) || pass.target !== target || pass.environmentId !== environmentId) return false
  await $.state.set(selfLaunch, null)
  return true
}

/** Uses up the machine this session offered for `target`; undefined when it offered none. */
async function takeOffer($: EngineInterface, sessionId: string, target: string): Promise<Offer | undefined> {
  const { value: offer } = await $.state.get(dispatchOffer)
  if (offer?.sessionId !== sessionId || offer.slug !== target) return undefined
  await writeOffer($, null)
  return offer
}

/**
 * Starts the task on the machine this session offered for it; a model's run, only while that offer is the machine and the
 * task the operator picked. A launch that fails puts the same offer back for the rest of the turn, but not the pick, so
 * that only the operator's new answer to the same question starts it again.
 */
async function launchOffered($: EngineInterface, { sessionId, target }: GoStart, goRun: GoRun): Promise<string> {
  const offer = await takeOffer($, sessionId, target)
  if (offer === undefined || !isTask(offer.task)) return noDispatchOfferMessage(target)
  if (goRun.by === 'model' && offer.pick.environmentId !== goRun.environmentId) return offerChangedMessage(target)
  if (goRun.by === 'model' && targetOf(goRun.task) !== launchTarget(offer.task)) return offeredTaskChangedMessage(target)
  const outcome: LaunchOutcome = { launched: false }
  const text = await launchOn($, offer.pick, offer.task, outcome, offer.from).catch((error: unknown) =>
    outcome.launched ? startedCleanupFailedMessage(target, offer.pick.host, message(error)) : dispatchFailedMessage(target, message(error)),
  )
  if (outcome.launched) {
    const started = withOverride(text, offer.pick.host, offer.overridden)
    return offer.parent === undefined ? started : withLaunchNote($, started, offer.parent, offer.task, outcome, offer.pick.environmentId)
  }
  const kept = await writeOffer($, offer).then(() => true, () => false)
  return kept ? offerKeptMessage(text, offer.pick.host) : text
}

/**
 * Asks `ledger dispatch pick` where to start the task, with the target as ledger go gets it, so that the pick resolves
 * `<slug>@<key>` by its key as go does. Undefined, for a start here, when the task is not in the backlog or the pick is this
 * machine with no reason to ask. Else why nothing starts, when the pick of this machine has a reason to ask or the pick
 * failed; the `dispatch:` line for go.md's question; or with dispatch.auto the launch's text, or why nothing starts when the pick of another machine names no task to start there. The last two drop this session's offer, and the
 * launch the operator's pick too, so that no earlier answer starts a thread for the task.
 */
async function offerMachine($: EngineInterface, { sessionId, target }: GoStart): Promise<Stop | undefined> {
  const picked = await ledgerJson<Picked>($, ['dispatch', 'pick', target])
  if (!picked.ok) return { text: machineCheckFailedMessage(target, picked.error) }
  if (picked.pick === null) return undefined
  if (picked.pick.here) return picked.ask && picked.askReason !== undefined ? { text: askHereMessage(target, picked.askReason) } : undefined
  const { pick, task } = picked
  if (!isTask(task)) {
    await writeOffer($, null)
    return { text: pickWithoutTaskMessage(target, pick.host) }
  }
  if (picked.ask === false) {
    await $.state.set(dispatchApproved, null)
    await writeOffer($, null)
    return { text: await launchOn($, pick, task) }
  }
  await writeOffer($, { sessionId, slug: target, pick, task, alternatives: picked.alternatives, overridable: picked.overridable })
  const local = picked.candidates.find(candidate => candidate.here)
  const remote = picked.candidates.find(candidate => candidate.host === pick.host)
  return { lines: [dispatchLine(pick.host, remote, local)] }
}

/**
 * The operator's /ledger:go --on `host`: undefined, to go on here, when the pick names `host` as this machine, which
 * onChoice could not tell; else the text of the launch there, with no question whatever dispatch.auto says, or why
 * nothing started. A machine `ledger dispatch pick` left out for a soft reason starts the task too, and the text names
 * that reason.
 */
async function startOn($: EngineInterface, { target }: GoStart, host: string): Promise<Stop | undefined> {
  // A refresh that fails leaves the live file to age out, and the pick then gives each other machine why it is left out.
  await readLiveMachines($)
  const picked = await ledgerJson<Picked>($, ['dispatch', 'pick', target])
  if (!picked.ok) return { text: machineCheckFailedMessage(target, picked.error) }
  if (picked.pick === null) return { text: notInBacklogMessage(target) }
  const known = namable(picked)
  const named = known.find(({ pick }) => pick.host.toLowerCase() === host.toLowerCase())
  if (named === undefined) {
    const excluded = picked.excluded?.find(machine => machine.host.toLowerCase() === host.toLowerCase())
    return { text: excluded === undefined ? onUnknownMessage(target, host, known.map(({ pick }) => pick.host)) : onExcludedMessage(target, excluded.host, excluded.reason) }
  }
  const { pick, reason } = named
  if (pick.here) return undefined
  if (!isTask(picked.task)) return { text: pickWithoutTaskMessage(target, pick.host) }
  await $.state.set(dispatchApproved, null)
  await writeOffer($, null)
  const outcome: LaunchOutcome = { launched: false }
  const text = await launchOn($, pick, picked.task, outcome).catch((error: unknown) =>
    outcome.launched ? startedCleanupFailedMessage(target, pick.host, message(error)) : launchFailedMessage(target, pick.host, message(error)),
  )
  return { text: outcome.launched ? withOverride(text, pick.host, reason) : text }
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
  const thread = await $.env.get('T3CODE_THREAD_ID').catch(() => undefined)
  if (thread === undefined || thread === '') return undefined
  const tree = await ledgerJson<TreeRun>($, ['tree', 'run', target])
  if (!tree.ok) return tree.code === 'not-a-parent' || tree.code === 'no-such-task' ? undefined : { text: parentRunFailedMessage(target, tree.error) }
  const { parent, running, start } = tree
  if (start.length === 0) return running.length === 0 ? { text: nothingToStartMessage(parent) } : { lines: parentRunLines(parent, [], running) }
  const live = await readLiveMachines($)
  if (live === undefined || 'error' in live) return { text: parentRunFailedMessage(parent, live?.error ?? 'T3 names no machine for this session.') }
  await $.state.set(dispatchApproved, null)
  await writeOffer($, null)
  const run = { sessionId, parent, from: `${thread}@${live.here}`, live, offered: false }
  const lines: string[] = []
  // One child's failure must not hide the threads already launched for the others, or the rules for their questions.
  for (const child of start) lines.push(await startChild($, run, child).catch((error: unknown) => childStartFailedMessage(launchTarget(child), message(error))))
  return { lines: parentRunLines(parent, lines, running) }
}

type ParentRun = { sessionId: string; parent: string; from: string; live: LiveMachines; offered: boolean }

/**
 * Starts a child of a parent run in a new T3 thread where `ledger dispatch pick` picks, here or on another machine; or,
 * when the pick needs the operator, offers that machine for the question the line asks. An offer stands for one task at a
 * time, so a later child that needs the operator waits for the next run. The line says what became of the child.
 */
async function startChild($: EngineInterface, run: ParentRun, child: DispatchTask): Promise<string> {
  const target = launchTarget(child)
  const picked = await ledgerJson<Picked>($, ['dispatch', 'pick', target])
  if (!picked.ok) return childPickFailedMessage(target, picked.error)
  if (picked.pick === null) return notInBacklogMessage(target)
  const { pick, task } = picked
  if (!isTask(task)) return pickWithoutTaskMessage(target, pick.host)
  if (pick.here) {
    if (picked.ask && picked.askReason !== undefined) return childAskHereMessage(target, picked.askReason, run.parent, run.from)
    const site = localSite(run.live, pick, task)
    return site === undefined ? noLocalProjectMessage(task, pick.host) : await launchChild($, run, site, task)
  }
  if (!picked.ask) return await launchChild($, run, pick, task)
  if (run.offered) return childPickLaterMessage(task, pick.host, run.parent)
  await writeOffer($, { sessionId: run.sessionId, slug: launchTarget(task), pick, task, from: run.from, parent: run.parent })
  run.offered = true
  const local = picked.candidates.find(candidate => candidate.here)
  const remote = picked.candidates.find(candidate => candidate.host === pick.host)
  return childPickMessage(task, pick.host, remote, local, run.parent)
}

/**
 * Launches a child and notes the launch in the parent ledger, where `ledger tree run` counts the child as running before
 * its thread claims it. A launch that throws ends only that child's start, so that the run still tells of the others.
 */
async function launchChild($: EngineInterface, run: ParentRun, site: LaunchSite, task: DispatchTask): Promise<string> {
  const outcome: LaunchOutcome = { launched: false }
  const text = await launchOn($, site, task, outcome, run.from).catch((error: unknown) =>
    outcome.launched ? startedCleanupFailedMessage(launchTarget(task), site.host, message(error)) : launchFailedMessage(task.slug, site.host, message(error)),
  )
  return outcome.launched ? withLaunchNote($, text, run.parent, task, outcome, site.environmentId) : text
}

/** `text`, after the launch of child `task` is noted in the ledger of `parent`; with why not, when the note failed. */
async function withLaunchNote($: EngineInterface, text: string, parent: string, task: DispatchTask, { threadId }: LaunchOutcome, environmentId: string): Promise<string> {
  const noted =
    threadId === undefined
      ? { ok: false as const, error: 'T3 gave no id for the new thread' }
      : await ledgerJson($, ['notes', 'note', '--task', parent, `launched ${task.slug} in thread ${threadId}@${environmentId} at ${new Date(await $.clock.now()).toISOString()}`])
  return noted.ok ? text : `${text} ${launchNotRecordedMessage(task.slug, parent, noted.error)}`
}

const stripTrailingSlash = (folder: string): string => (folder.length > 1 ? folder.replace(/\/+$/, '') || '/' : folder)

/** This machine as the launch site of `task`: its T3 project of the task's repo, or none when T3 lists none. */
function localSite(live: LiveMachines, { host, model, provider, runtimeMode }: LocalPick, task: DispatchTask): LaunchSite | undefined {
  const key = task.key.toLowerCase()
  const taskPath = stripTrailingSlash(task.key)
  const project = live.environments[live.here]?.projects.find(({ repoKey, workspaceRoot }) =>
    repoKey !== null ? repoKey === key : workspaceRoot !== undefined && stripTrailingSlash(workspaceRoot) === taskPath,
  )
  if (project === undefined) return undefined
  return { host, environmentId: live.here, projectId: project.id, model, provider, ...(runtimeMode === undefined ? {} : { runtimeMode }) }
}

/**
 * Uses up the approval of a model's T3 launch of /ledger:go `target` --here on the machine `environmentId`: the operator's
 * "Start on <host>" pick of that machine, for the task the pick resolved. It holds only while this session's latest offer
 * is of that task, as a newer pick of another task, or of none, ends the pick. False, using up nothing, when there is none.
 */
export async function takeDispatch($: EngineInterface, target: string, environmentId: unknown): Promise<boolean> {
  const sessionId = await $.session.id()
  const { value: approved } = await $.state.get(dispatchApproved)
  const { value: offer } = await $.state.get(dispatchOffer)
  const offered = offer?.sessionId === sessionId && targetOf(offer.task) === target
  const picked = offered && approved?.token === DISPATCH && targetOf(approved.task) === target && approved.environmentId === environmentId
  if (!picked) return false
  await $.state.set(dispatchApproved, null)
  await writeOffer($, null)
  return true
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

/** Whether a message's first line starts a ledger task in the thread it launches: a `go <slug>` resume prompt, or any /ledger:go. */
export const startsTask = (message: string): boolean => STARTS_TASK.test(message.trimStart().split(/\r?\n/, 1)[0]?.trimEnd() ?? '')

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
  if (asked.deny !== undefined || asked.isError === true || asked.result.afkTimeoutMs !== undefined) return undefined
  const answers = Object.entries<unknown>(asked.result.answers).flatMap(([question, answer]) => (typeof answer === 'string' ? [{ question, answer }] : []))
  return answers.length === 1 ? answers[0] : undefined
}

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
 * another task, or when a new offer replaced `shown` before the answer.
 */
async function dispatchPicked($: EngineInterface, asked: ToolCallResult<'AskUserQuestion'>, shown: Offer | null | undefined): Promise<Approval> {
  const picked = operatorAnswer(asked)
  if (!picked || !shown || shown.sessionId !== (await $.session.id()) || !namesTask(picked.question, shown)) return null
  const offer = latestOffer
  const replaced =
    offer?.sessionId !== shown.sessionId ||
    offer.slug !== shown.slug ||
    offer.pick.environmentId !== shown.pick.environmentId ||
    launchTarget(offer.task) !== launchTarget(shown.task)
  if (replaced) return null
  if (labelsOf(startOnOption(shown.pick.host)).includes(picked.answer)) return { slug: shown.slug, token: DISPATCH, environmentId: shown.pick.environmentId, task: shown.task }
  if (labelsOf(START_HERE_OPTION).includes(picked.answer)) return shown.from === undefined ? { slug: shown.slug, token: HERE } : null
  const named = namedMachine(picked.answer, shown)
  if (named === undefined) return null
  const { pick, reason } = named
  if (pick.here) return shown.from === undefined ? { slug: shown.slug, token: HERE } : null
  await writeOffer($, { ...shown, pick, overridden: reason })
  return { slug: shown.slug, token: DISPATCH, environmentId: pick.environmentId, task: shown.task }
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
}

/** A pick answers the question of its turn only. Each reset is its own try, so that no failure leaves another standing. */
export async function forgetPicks($: EngineInterface): Promise<void> {
  await $.state.set(dispatchApproved, null).catch(() => undefined)
  await writeOffer($, null).catch(() => undefined)
  await $.state.set(hereNeedsOperator, null).catch(() => undefined)
  await $.state.set(selfLaunch, null).catch(() => undefined)
}

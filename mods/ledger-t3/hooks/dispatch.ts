import type { EngineInterface, PluginState, ToolCallResult } from 'claude-code'

import { launchTarget, ledgerJson, message, type Answer, type DispatchPick, type DispatchTask, type Picked } from './cli'
import {
  askHereMessage,
  DISPATCH_UNPICKED,
  dispatchFailedMessage,
  dispatchLine,
  FIXED_IT_OPTION,
  goCheckFailedMessage,
  launchedMessage,
  launchFailedMessage,
  machineCheckFailedMessage,
  noDispatchOfferMessage,
  offerChangedMessage,
  offerKeptMessage,
  offeredTaskChangedMessage,
  pickWithoutTaskMessage,
  relayedHereMessage,
  START_HERE_OPTION,
  startedCleanupFailedMessage,
  startOnOption,
} from './instructions'
import { launchT3Thread, readLiveMachines } from './t3'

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
type GoToken = typeof DISPATCH | typeof HERE
const GO_TOKENS: readonly GoToken[] = [DISPATCH, HERE]

/**
 * A /ledger:go whose token answers the question where to start its task, from this mod's hook until the ledger mod
 * returned. `environmentId` and `task` are the machine and the task the operator's pick approved for a model's --dispatch.
 */
export type GoRun = { target: string; token: GoToken; by: 'operator' | 'model'; environmentId?: string; task?: DispatchTask }

/** Whether `task` is a task a pick resolved; state saved before a pick named its task holds none. */
function isTask(task: unknown): task is DispatchTask {
  return typeof task === 'object' && task !== null && 'slug' in task && 'main' in task && 'key' in task && [task.slug, task.main, task.key].every(field => typeof field === 'string')
}

const targetOf = (task: unknown): string | undefined => (isTask(task) ? launchTarget(task) : undefined)

/** The task /ledger:go names, and the token after it that answers the question where to start it. */
function goToken(given: string): { target: string; token?: GoToken } {
  const token = GO_TOKENS.find(each => given === each || given.endsWith(` ${each}`))
  return token === undefined ? { target: given } : { target: given.slice(0, -token.length).trim(), token }
}

/**
 * The arguments the ledger mod's /ledger:go gets, less the token, and the run that token stands for. The model may run a
 * token only right after the operator picked its option, for that task, once per pick; else the text says so. The pick is
 * used up only at the start of the run, so a run the ledger mod stops before then keeps it.
 */
export async function takeGoToken($: EngineInterface, args: string, by: GoRun['by']): Promise<{ args: string; run?: GoRun } | { text: string }> {
  // "I fixed it" answers the latest run only, so the stop of an earlier run approves nothing.
  await $.state.set(hereNeedsOperator, null)
  const { target, token } = goToken(args.trim())
  if (token === undefined) return { args }
  if (by === 'operator') return { args: target, run: { target, token, by } }
  const { value: approved } = await $.state.get(dispatchApproved)
  if (approved?.slug !== target || approved.token !== token) return { text: DISPATCH_UNPICKED }
  if (approved.token === HERE) return { args: target, run: { target, token, by } }
  return isTask(approved.task) ? { args: target, run: { target, token, by, environmentId: approved.environmentId, task: approved.task } } : { text: DISPATCH_UNPICKED }
}

/**
 * This mod's part of a /ledger:go, handed over in `ledger.goStart`. At the start, unless the task is the session's own or
 * a take-over, the live file is refreshed; then a --dispatch run starts the task on the machine this session offered, a
 * --here run uses that offer up and goes on here, and any other run asks `ledger dispatch pick` where to start it. When a
 * --here run stops for a person, its retry keeps --here, and the operator's "I fixed it" approves it.
 */
export async function takeGoStart($: EngineInterface, run: GoStart, goRun: GoRun | undefined): Promise<GoStart> {
  if (run.phase === 'stopped') {
    if (goRun?.token !== HERE) return run
    await $.state.set(hereNeedsOperator, { sessionId: run.sessionId, slug: run.target })
    return { ...run, retry: `/ledger:go ${run.target} ${HERE}` }
  }
  const unused = goRun?.by === 'model' ? await usePick($) : undefined
  if (unused !== undefined) return { ...run, stop: { text: unused } }
  // The ledger mod would start the task here if this hook threw, which is not what the operator picked.
  if (goRun?.token === DISPATCH) return { ...run, stop: { text: await launchOffered($, run, goRun).catch(error => dispatchFailedMessage(run.target, message(error))) } }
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

/**
 * Starts the pick's task in a new T3 thread on the picked machine, which claims it there; nothing here is claimed or armed.
 * The pick and the offer are used up by now, so a pass lets this launch by the t3_thread_launch hook, which the engine runs
 * for it. `outcome.launched` turns true once T3 started the thread, so that a caller knows a thread runs even when the
 * cleanup after it throws.
 */
async function launchOn($: EngineInterface, pick: DispatchPick, task: DispatchTask, outcome = { launched: false }): Promise<string> {
  await $.state.set(selfLaunch, { sessionId: await $.session.id(), target: launchTarget(task), environmentId: pick.environmentId })
  try {
    const launched = await launchT3Thread($, pick, task)
    outcome.launched = !('error' in launched)
    return 'error' in launched ? launchFailedMessage(task.slug, pick.host, launched.error) : launchedMessage(task, pick.host, launched.thread)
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
  const outcome = { launched: false }
  const text = await launchOn($, offer.pick, offer.task, outcome).catch((error: unknown) =>
    outcome.launched ? startedCleanupFailedMessage(target, offer.pick.host, message(error)) : dispatchFailedMessage(target, message(error)),
  )
  if (outcome.launched) return text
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
  await writeOffer($, { sessionId, slug: target, pick, task })
  const local = picked.candidates.find(candidate => candidate.here)
  const remote = picked.candidates.find(candidate => candidate.host === pick.host)
  return { lines: [dispatchLine(pick.host, remote, local)] }
}

/**
 * The one JSON object a command in Bash printed, from a line that starts with { after any indent to a line that ends with
 * }, as bin/ledger prints one, among lines of stderr that 2>&1 mixed in; none when it printed none or several, as a
 * stderr line may be an object too.
 */
function printedObject(stdout: string): unknown {
  const lines = stdout.split('\n')
  const objects: unknown[] = []
  for (let start = 0; start < lines.length; start++) {
    if (!(lines[start] ?? '').trimStart().startsWith('{')) continue
    for (let end = start; end < lines.length; end++) {
      if (!(lines[end] ?? '').trimEnd().endsWith('}')) continue
      try {
        objects.push(JSON.parse(lines.slice(start, end + 1).join('\n')))
        start = end
        break
      } catch {}
    }
  }
  return objects.length === 1 ? objects[0] : undefined
}

/** The offer a `ledger dispatch pick --json` run in Bash printed: its pick of another machine and the task to start there, or none for any other output. */
function pickedOffer(sessionId: string, slug: string, stdout: string): Offer | null {
  const picked = printedObject(stdout) as Answer<Picked> | undefined
  if (!picked?.ok || !picked.pick || picked.pick.here || !isTask(picked.task)) return null
  return { sessionId, slug, pick: picked.pick, task: picked.task, fleet: true, ...(picked.ask === false ? { auto: true as const } : {}) }
}

/** Makes what a fleet's `ledger dispatch pick` of `slug` printed this session's offer, as the pick of /ledger:go does. */
export async function offerFleetPick($: EngineInterface, slug: string, stdout: string): Promise<void> {
  await writeOffer($, pickedOffer(await $.session.id(), slug, stdout))
}

/**
 * Uses up the approval of a model's T3 launch of /ledger:go `target` --here on the machine `environmentId`: the operator's
 * "Start on <host>" pick of that machine, or with dispatch.auto this session's offer of it, for the task the pick resolved.
 * Either holds only while this session's latest offer is of that task, as a newer pick of another task, or of none, ends
 * the pick. False, using up nothing, when there is neither.
 */
export async function takeDispatch($: EngineInterface, target: string, environmentId: unknown): Promise<boolean> {
  const sessionId = await $.session.id()
  const { value: approved } = await $.state.get(dispatchApproved)
  const { value: offer } = await $.state.get(dispatchOffer)
  const offered = offer?.sessionId === sessionId && targetOf(offer.task) === target
  const picked = offered && approved?.token === DISPATCH && targetOf(approved.task) === target && approved.environmentId === environmentId
  const auto = offered && offer.auto === true && offer.pick.environmentId === environmentId
  if (!picked && !auto) return false
  await $.state.set(dispatchApproved, null)
  await writeOffer($, null)
  return true
}

/** The first line T3 Code puts on a message another thread's agent sent, as t3_thread_launch and t3_thread_send do. */
const T3_RELAY = /^\[T3 Code: .* sent this message, not the user\.\]$/

/**
 * The message launchT3Thread sends: `/ledger:go <slug>@<key> --here`. The slug follows READABLE_SLUG in
 * tools/ledger/format.ts, less a leading hyphen, which would read as an option; `<key>` is the key of its repo, which has a
 * slash, as github.com/me/app or the path of a repo with no remote does, and which `ledger go --repo` maps to this
 * machine's checkout of that repo. The key is optional here only so that a launch of a bare slug is caught, and refused.
 */
export const RELAYED_HERE = /^\/ledger:go ([A-Za-z0-9_][A-Za-z0-9._-]*(?:@[^\s/]*\/\S*)?) --here$/

/**
 * The target of a prompt that is a relay line and then exactly `/ledger:go <slug>@<key> --here`, as launchT3Thread sends
 * it to the machine it picked; any more text, which the pick did not approve, or a bare slug, which names no repo, gives
 * none. T3 delivers it as a plain prompt, so only the model can run the command.
 */
export function relayedHereTarget(text: string): string | undefined {
  const [first = '', ...rest] = text.trim().split(/\r?\n/)
  const target = T3_RELAY.test(first) ? RELAYED_HERE.exec(rest.join('\n').trim())?.[1] : undefined
  return target?.includes('@') ? target : undefined
}

/** The relayed `--here` stands for the operator's pick on the other machine; a lost approval only leaves the run denied. */
export async function approveRelayedHere($: EngineInterface, target: string): Promise<string | undefined> {
  try {
    await $.state.set(dispatchApproved, { slug: target, token: HERE })
    return relayedHereMessage(target)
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

const labelsOf = (option: string): string[] => [option, `${option} (Recommended)`]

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
 * "Start here" when /ledger:go offered it. None for any other answer, an answer to a question about another task, as a
 * fleet's question about the child it picked before, or when a new offer replaced `shown` before the answer.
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
  return !shown.fleet && labelsOf(START_HERE_OPTION).includes(picked.answer) ? { slug: shown.slug, token: HERE } : null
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

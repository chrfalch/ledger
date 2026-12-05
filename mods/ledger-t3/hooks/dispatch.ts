import type { EngineInterface, PluginState, ToolCallResult } from 'claude-code'

import { ledgerJson, message, type Answer, type DispatchPick, type Picked } from './cli'
import {
  DISPATCH_UNPICKED,
  dispatchFailedMessage,
  dispatchLine,
  FIXED_IT_OPTION,
  goCheckFailedMessage,
  launchedMessage,
  launchFailedMessage,
  noDispatchOfferMessage,
  offerChangedMessage,
  relayedHereMessage,
  START_HERE_OPTION,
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
 * returned. `environmentId` is the machine the operator's pick approved for a model's --dispatch.
 */
export type GoRun = { target: string; token: GoToken; by: 'operator' | 'model'; environmentId?: string }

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
  return { args: target, run: { target, token, by, ...(approved.token === DISPATCH ? { environmentId: approved.environmentId } : {}) } }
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

/** A /ledger:go target as `ledger dispatch pick` takes it: the slug, then `--repo <path>` for `<slug>@<path>`. */
function taskWords(target: string): string[] {
  const at = target.indexOf('@')
  return at === -1 ? [target] : [target.slice(0, at), '--repo', target.slice(at + 1)]
}

/** Starts the task in a new T3 thread on the picked machine, which claims it there; nothing here is claimed or armed. */
async function launchOn($: EngineInterface, pick: DispatchPick, target: string): Promise<string> {
  const [slug = target] = taskWords(target)
  const launched = await launchT3Thread($, pick, slug)
  return 'error' in launched ? launchFailedMessage(slug, pick.host, launched.error) : launchedMessage(slug, pick.host, launched.thread)
}

/** Uses up the machine this session offered for `target`; undefined when it offered none. */
async function takeOffer($: EngineInterface, sessionId: string, target: string): Promise<Offer | undefined> {
  const { value: offer } = await $.state.get(dispatchOffer)
  if (offer?.sessionId !== sessionId || offer.slug !== target) return undefined
  await writeOffer($, null)
  return offer
}

/** Starts the task on the machine this session offered for it; a model's run, only while that is the machine the operator picked. */
async function launchOffered($: EngineInterface, { sessionId, target }: GoStart, goRun: GoRun): Promise<string> {
  const offer = await takeOffer($, sessionId, target)
  if (offer === undefined) return noDispatchOfferMessage(target)
  if (goRun.by === 'model' && offer.pick.environmentId !== goRun.environmentId) return offerChangedMessage(target)
  return launchOn($, offer.pick, target)
}

/**
 * Asks `ledger dispatch pick` where to start the task. Undefined, for a start here, when the task is not in the backlog,
 * the pick is this machine, or the pick failed; else the `dispatch:` line for go.md's question, or with dispatch.auto the
 * launch's text.
 */
async function offerMachine($: EngineInterface, { sessionId, target }: GoStart): Promise<Stop | undefined> {
  const picked = await ledgerJson<Picked>($, ['dispatch', 'pick', ...taskWords(target)])
  if (!picked.ok || picked.pick === null || picked.pick.here) return undefined
  const pick = picked.pick
  if (picked.ask === false) return { text: await launchOn($, pick, target) }
  await writeOffer($, { sessionId, slug: target, pick })
  const local = picked.candidates.find(candidate => candidate.here)
  const remote = picked.candidates.find(candidate => candidate.host === pick.host)
  return { lines: [dispatchLine(pick.host, remote?.busy ?? null, local?.busy)] }
}

/** The offer a `ledger dispatch pick --json` run in Bash printed: its pick of another machine, or none for any other output. */
function pickedOffer(sessionId: string, slug: string, stdout: string): Offer | null {
  try {
    const picked = JSON.parse(stdout) as Answer<Picked>
    if (!picked.ok || picked.pick === null || picked.pick.here) return null
    return { sessionId, slug, pick: picked.pick, fleet: true, ...(picked.ask === false ? { auto: true as const } : {}) }
  } catch {
    return null
  }
}

/** Makes what a fleet's `ledger dispatch pick` of `slug` printed this session's offer, as the pick of /ledger:go does. */
export async function offerFleetPick($: EngineInterface, slug: string, stdout: string): Promise<void> {
  await writeOffer($, pickedOffer(await $.session.id(), slug, stdout))
}

/**
 * Uses up the approval of a model's T3 launch of `slug` on the machine `environmentId`: the operator's "Start on <host>"
 * pick of that machine, or with dispatch.auto this session's offer of it. False, using up nothing, when there is neither.
 */
export async function takeDispatch($: EngineInterface, slug: string, environmentId: unknown): Promise<boolean> {
  const sessionId = await $.session.id()
  const { value: approved } = await $.state.get(dispatchApproved)
  const { value: offer } = await $.state.get(dispatchOffer)
  const picked = approved?.token === DISPATCH && approved.slug === slug && approved.environmentId === environmentId
  const auto = offer?.auto === true && offer.sessionId === sessionId && offer.slug === slug && offer.pick.environmentId === environmentId
  if (!picked && !auto) return false
  await $.state.set(dispatchApproved, null)
  await takeOffer($, sessionId, slug)
  return true
}

/** The first line T3 Code puts on a message another thread's agent sent, as t3_thread_launch and t3_thread_send do. */
const T3_RELAY = /^\[T3 Code: .* sent this message, not the user\.\]$/

/**
 * The message launchT3Thread sends. The slug follows READABLE_SLUG in tools/ledger/format.ts, less a leading hyphen,
 * which would read as an option; with no `@`, it names no other repo.
 */
export const RELAYED_HERE = /^\/ledger:go ([A-Za-z0-9_][A-Za-z0-9._-]*) --here$/

/**
 * The slug of a prompt that is a relay line and then exactly `/ledger:go <slug> --here`, as launchT3Thread sends it to the
 * machine it picked; any more text, which the pick did not approve, gives none. T3 delivers it as a plain prompt, so only
 * the model can run the command.
 */
export function relayedHereSlug(text: string): string | undefined {
  const [first = '', ...rest] = text.trim().split(/\r?\n/)
  return T3_RELAY.test(first) ? RELAYED_HERE.exec(rest.join('\n').trim())?.[1] : undefined
}

/** The relayed `--here` stands for the operator's pick on the other machine; a lost approval only leaves the run denied. */
export async function approveRelayedHere($: EngineInterface, slug: string): Promise<string | undefined> {
  try {
    await $.state.set(dispatchApproved, { slug, token: HERE })
    return relayedHereMessage(slug)
  } catch {
    return undefined
  }
}

/** The operator's answers in a question box. An answer the box gave itself after the operator was away is not the operator's. */
function operatorAnswers(asked: ToolCallResult<'AskUserQuestion'>): string[] {
  if (asked.deny !== undefined || asked.isError === true || asked.result.afkTimeoutMs !== undefined) return []
  return Object.values<unknown>(asked.result.answers).filter(answer => typeof answer === 'string')
}

const labelsOf = (option: string): string[] => [option, `${option} (Recommended)`]

/**
 * The token the operator's whole answer picks for `shown`: "Start on <host>", or "Start here" when /ledger:go offered it.
 * None for any other answer, or when a new offer replaced it before the answer.
 */
async function dispatchPicked($: EngineInterface, asked: ToolCallResult<'AskUserQuestion'>, shown: Offer | null | undefined): Promise<Approval> {
  const answers = operatorAnswers(asked)
  if (answers.length !== 1 || !shown || shown.sessionId !== (await $.session.id())) return null
  const offer = latestOffer
  if (offer?.sessionId !== shown.sessionId || offer.slug !== shown.slug || offer.pick.environmentId !== shown.pick.environmentId) return null
  if (labelsOf(startOnOption(shown.pick.host)).includes(answers[0])) return { slug: shown.slug, token: DISPATCH, environmentId: shown.pick.environmentId }
  return !shown.fleet && labelsOf(START_HERE_OPTION).includes(answers[0]) ? { slug: shown.slug, token: HERE } : null
}

/**
 * --here for the task whose /ledger:go --here this session stopped for the operator, when the operator's whole answer is
 * "I fixed it"; none for any other answer. The first question box the operator answers uses the stop up.
 */
async function fixedHere($: EngineInterface, asked: ToolCallResult<'AskUserQuestion'>): Promise<Approval> {
  const { value: stopped } = await $.state.get(hereNeedsOperator)
  if (!stopped) return null
  await $.state.set(hereNeedsOperator, null)
  const answers = operatorAnswers(asked)
  const fixed = answers.length === 1 && labelsOf(FIXED_IT_OPTION).includes(answers[0])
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
}

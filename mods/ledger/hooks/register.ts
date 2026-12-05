import type { EngineInterface, PluginState, Register, ToolCallResult } from 'claude-code'

import { ledgerBin, ledgerJson, ledgerOutput, ledgerText, LONG_TIMEOUT_MS, message, ownTask, readSession, type Answer, type AutoPruned, type Claimed, type Cleaned, type DispatchPick, type NextChild, type OwnTask, type Parked, type Picked, type RetirePlan, type Session, type Shown, type Started, type Touched } from './cli'
import {
  claimFailedMessage,
  claimNeedsOperatorMessage,
  CLEAR_POINT_OPTION,
  clearPointReminder,
  continueTypedArgs,
  descriptionMessage,
  DISPATCH_UNPICKED,
  dispatchLine,
  FIXED_IT_OPTION,
  formatLedgers,
  GO_FROM_SUBAGENT,
  GO_USAGE,
  goArgs,
  goCommand,
  goDeniedMessage,
  heldMessage,
  HELP,
  installFailedMessage,
  launchedMessage,
  launchFailedMessage,
  launchUnpickedMessage,
  LAUNCH_FROM_SUBAGENT,
  isDescription,
  isGoArgs,
  isNewSlug,
  lookupFailedMessage,
  needsOperatorLine,
  NEXT_FROM_SUBAGENT,
  nextAfterSwitchMessage,
  nextChildHint,
  noDispatchOfferMessage,
  noLedgerMessage,
  notCheckedMessage,
  notCreatedMessage,
  notQueuedMessage,
  offerChangedMessage,
  oneSwitchPerTurnMessage,
  PARENT_USAGE,
  PARK_USAGE,
  parkArgs,
  parkFailedMessage,
  relayedHereMessage,
  removedFolderMessage,
  retireHint,
  ROOT_USAGE,
  SCAN_DROPPED,
  skillFailedMessage,
  slugExpectedMessage,
  startedElsewhereMessage,
  START_HERE_OPTION,
  startFailedMessage,
  startOnOption,
  TAKE_OVER_OPTION,
  TAKE_OVER_UNPICKED,
  taskName,
  touchStoppedMessage,
  typedOnlyMessage,
  type BranchFacts,
  type Switch,
  type GoFields,
} from './ledger'
import { launchT3Thread, liveFileFresh, readLiveMachines, renameT3Thread, settleT3Thread, unsettleT3Thread } from './t3'

type Armed = NonNullable<PluginState['ledger']['armed']>
type GoArm = Extract<Armed, { mode: 'go' }>
type NextArm = Extract<Armed, { mode: 'next' }>
type PreviousTask = NonNullable<GoArm['previous']>
type Offer = NonNullable<PluginState['ledger']['dispatchOffer']>

const armed = { plugin: 'ledger', key: 'armed' } as const
const titled = { plugin: 'ledger', key: 'titled' } as const
const threadTitled = { plugin: 'ledger', key: 'threadTitled' } as const
const claimedTask = { plugin: 'ledger', key: 'claimedTask' } as const
const clearApproved = { plugin: 'ledger', key: 'clearApproved' } as const
const takeOverApproved = { plugin: 'ledger', key: 'takeOverApproved' } as const
const clearPoint = { plugin: 'ledger', key: 'clearPoint' } as const
const touched = { plugin: 'ledger', key: 'touched' } as const
const touchStopped = { plugin: 'ledger', key: 'touchStopped' } as const
const heldTask = { plugin: 'ledger', key: 'heldTask' } as const
const handover = { plugin: 'ledger', key: 'handover' } as const
const sessionStart = { plugin: 'ledger', key: 'sessionStart' } as const
const prOpened = { plugin: 'ledger', key: 'prOpened' } as const
const lookupStopped = { plugin: 'ledger', key: 'lookupStopped' } as const
const dispatchOffer = { plugin: 'ledger', key: 'dispatchOffer' } as const
const dispatchApproved = { plugin: 'ledger', key: 'dispatchApproved' } as const
const hereNeedsOperator = { plugin: 'ledger', key: 'hereNeedsOperator' } as const

/** `ledger go` exits 2 when no task has the slug. */
const NO_SUCH_TASK = 2

/** `ledger go` exits 5 when the task started but its package install failed; the worktree and ledger stay. */
const INSTALL_FAILED = 5

const TAKE_OVER = '--take-over'
const DISPATCH = '--dispatch'
const HERE = '--here'
type GoToken = typeof TAKE_OVER | typeof DISPATCH | typeof HERE
const GO_TOKENS: readonly GoToken[] = [TAKE_OVER, DISPATCH, HERE]

/** The task /ledger:go names, and the token after it that answers a question go.md asked. */
function goToken(given: string): { target: string; token?: GoToken } {
  const token = GO_TOKENS.find(each => given === each || given.endsWith(` ${each}`))
  return token === undefined ? { target: given } : { target: given.slice(0, -token.length).trim(), token }
}

/** bin/ledger writes a claim's activity at most this often, so a touch sooner would change nothing. */
const TOUCH_EVERY_MS = 15 * 60_000

/**
 * The switch a /ledger:go or model-started /ledger:next call is starting, from its armed check until it armed the switch or
 * gave up. It is set before the first await, so a second call that overlaps the first cannot also pass the check.
 * It assumes the hooks module is loaded once per session; a second instance would hold its own reservation.
 */
let switchStarting: Switch | undefined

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
  await $.state.set(armed, null)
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
 * The model may take over only the held task the operator picked "Take over" for, once per pick. Before `ledger go`, the
 * live file is refreshed from T3, and a backlog task may be picked for another machine: then go.md asks the operator
 * where to start it, or with dispatch.auto it starts there at once. The model may answer that question only with the
 * token of the option the operator picked, once per pick.
 */
async function startGo(
  $: EngineInterface,
  input: string,
  by: 'operator' | 'model',
): Promise<{ target: string; fields: GoFields; args: string; arm: GoArm } | { askArgs: string } | { text: string }> {
  const { target, token } = goToken(input.trim())
  const takeOver = token === TAKE_OVER
  // "I fixed it" answers the latest run only, so the stop of an earlier run approves nothing.
  await $.state.set(hereNeedsOperator, null)
  if (target === '') return { text: GO_USAGE }
  if (isDescription(target)) return { text: descriptionMessage(target) }
  if (switchStarting !== undefined) return { text: oneSwitchPerTurnMessage(switchStarting, target) }
  switchStarting = { mode: 'go', slug: target }
  try {
    if (takeOver && by === 'model') {
      const { value: approved } = await $.state.get(takeOverApproved)
      if (approved !== target) return { text: TAKE_OVER_UNPICKED }
      await $.state.set(takeOverApproved, null)
      await $.state.set(heldTask, null)
    }
    let approvedEnvironment: string | undefined
    if ((token === DISPATCH || token === HERE) && by === 'model') {
      const { value: approved } = await $.state.get(dispatchApproved)
      if (approved?.slug !== target || approved.token !== token) return { text: DISPATCH_UNPICKED }
      await $.state.set(dispatchApproved, null)
      if (approved.token === DISPATCH) approvedEnvironment = approved.environmentId
    }
    const { value: alreadyArmed } = await $.state.get(armed)
    if (alreadyArmed) return { text: oneSwitchPerTurnMessage(alreadyArmed, target) }
    const sessionId = await $.session.id()
    if (token === DISPATCH) {
      const offer = await takeOffer($, sessionId, target)
      if (offer === undefined) return { text: noDispatchOfferMessage(target) }
      if (by === 'model' && offer.pick.environmentId !== approvedEnvironment) return { text: offerChangedMessage(target) }
      return { text: await launchOn($, offer.pick, target) }
    }
    const session = await readSession($)
    if (!session.ok) return session.needsOperator ? await needsOperatorArgs($, sessionId, target, token, undefined, session.error) : { text: lookupFailedMessage(session.error) }
    const own = ownTask(session)
    const here = session.main
    const live = takeOver || (own !== undefined && ownName(own, here) === target) ? undefined : await readLiveMachines($)
    if (token === HERE) await takeOffer($, sessionId, target)
    else if (token === undefined && live !== undefined) {
      const dispatched = await dispatchGo($, sessionId, target, own && ownName(own, here))
      if (dispatched !== undefined) return dispatched
    }
    const typed = await typing($)
    const started = await ledgerJson<Started>($, [...goCommand(target), '--session', sessionId, ...(takeOver ? [TAKE_OVER] : [])], LONG_TIMEOUT_MS)
    let arm: GoArm
    let fields: GoFields
    if (started.ok) {
      if (started.main !== here) return { text: startedElsewhereMessage(started) }
      await unsettleT3Thread($)
      const same = own !== undefined && own.slug === started.slug && own.main === started.main
      arm = { mode: 'go', slug: started.slug, sessionId, ...typed, ...(own === undefined ? {} : same ? { worktree: own.worktree } : { previous: previousOf(own) }) }
      fields = { ...goFields(started, here), ...typed }
    } else if (started.held !== undefined) {
      await recordHeld($, sessionId, target)
      return { askArgs: goArgs(target, own && ownName(own, here), { held: started.held }) }
    } else if (started.needsOperator) {
      return await needsOperatorArgs($, sessionId, target, token, own && ownName(own, here), started.error)
    } else if (started.exitCode === NO_SUCH_TASK && isNewSlug(target) && here !== undefined) {
      arm = { mode: 'go', slug: target, sessionId, ...typed, isNew: true, main: here, ...(own === undefined ? {} : { previous: previousOf(own) }) }
      fields = { isNew: true, ...typed }
    } else if (started.exitCode === INSTALL_FAILED) {
      return { text: installFailedMessage(target, started.error) }
    } else {
      return { text: startFailedMessage(target, started.error) }
    }
    await $.state.set(armed, arm)
    return { target: arm.slug, fields, args: goArgs(arm.slug, own && ownName(own, here), fields), arm }
  } finally {
    switchStarting = undefined
  }
}

/** go.md's question for a cause only a person can clear. After a --here run, its "I fixed it" lets the model run it again. */
async function needsOperatorArgs(
  $: EngineInterface,
  sessionId: string,
  target: string,
  token: GoToken | undefined,
  ledger: string | undefined,
  error: string,
): Promise<{ askArgs: string }> {
  if (token !== HERE) return { askArgs: goArgs(target, ledger, { needsOperator: error }) }
  await $.state.set(hereNeedsOperator, { sessionId, slug: target })
  return { askArgs: goArgs(target, ledger, { needsOperator: error, retry: `/ledger:go ${target} ${HERE}` }) }
}

/** The bare slug of a /ledger:go target, which is all that travels to another machine. */
const slugOf = (target: string): string => goCommand(target)[1]

/** Starts the task in a new T3 thread on the picked machine, which claims it there; nothing here is claimed or armed. */
async function launchOn($: EngineInterface, pick: DispatchPick, target: string): Promise<string> {
  const slug = slugOf(target)
  const launched = await launchT3Thread($, pick, slug)
  return 'error' in launched ? launchFailedMessage(slug, pick.host, launched.error) : launchedMessage(slug, pick.host, launched.thread)
}

/** Uses up the machine this session offered for `target`; undefined when it offered none. */
async function takeOffer($: EngineInterface, sessionId: string, target: string): Promise<{ pick: DispatchPick } | undefined> {
  const { value: offer } = await $.state.get(dispatchOffer)
  if (offer?.sessionId !== sessionId || offer.slug !== target) return undefined
  await $.state.set(dispatchOffer, null)
  return offer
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

/**
 * Uses up the approval of a model's T3 launch of `slug` on the machine `environmentId`: the operator's "Start on <host>"
 * pick of that machine, or with dispatch.auto this session's offer of it. False, using up nothing, when there is neither.
 */
async function takeDispatch($: EngineInterface, slug: string, environmentId: unknown): Promise<boolean> {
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

/**
 * Asks `ledger dispatch pick` where to start `target`. Undefined, for today's start here, when the task is not in the
 * backlog, the pick is this machine, or the pick failed; else go.md's question, or with no question the launch's text.
 */
async function dispatchGo($: EngineInterface, sessionId: string, target: string, ledger: string | undefined): Promise<{ askArgs: string } | { text: string } | undefined> {
  const [, slug, ...repo] = goCommand(target)
  const picked = await ledgerJson<Picked>($, ['dispatch', 'pick', slug, ...repo])
  if (!picked.ok || picked.pick === null || picked.pick.here) return undefined
  const pick = picked.pick
  if (picked.ask === false) return { text: await launchOn($, pick, target) }
  await $.state.set(dispatchOffer, { sessionId, slug: target, pick })
  const local = picked.candidates.find(candidate => candidate.here)
  const remote = picked.candidates.find(candidate => candidate.host === pick.host)
  return { askArgs: goArgs(target, ledger, { dispatch: dispatchLine(pick.host, remote?.busy ?? null, local?.busy) }) }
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
  await $.state.set(armed, arm)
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
  if (value?.mode === arm.mode && value.slug === arm.slug) await $.state.set(armed, null)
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
 * Shown after the clear, because the model may have just finished the last step. The lines are only advice, so a failed
 * lookup skips them. `namesNextChild` is false after /ledger:go: it has already marked its target started, so the
 * parent's next child would be the one after it. `finished` is what cleanUp found of the task, which also pruned its
 * build folders; unknown shows nothing. The retire dry run asks git and gh whether the branch is merged, which can take
 * seconds.
 */
async function showRetireHint($: EngineInterface, previous: PreviousTask, namesNextChild: boolean, finished: boolean | undefined): Promise<void> {
  if (!finished) return
  await $.ui.log(retireHint(previous.slug, await branchFacts($, previous.slug)))
  const { parent, main: here } = previous
  if (!namesNextChild || parent === undefined) return
  const ref = { slug: parent.slug, main: parent.main ?? here ?? '' }
  const next = await ledgerJson<NextChild>($, ['tree', 'next', `${ref.slug}@${ref.main}`])
  const child = next.ok ? next.chain.at(-1) : undefined
  if (next.ok) await $.ui.log(nextChildHint(taskName(ref, here), child && taskName(child, here)))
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
 * backquote or a newline outside quotes. A comment, the body of a here-document, and the values of an array assignment
 * name=( … ) belong to no command. Text in double quotes stays one word, with any command substitution in it.
 */
function shellCommands(script: string): string[][] {
  const commands: string[][] = [[]]
  const bodies: { end: string; tabs: boolean }[] = []
  let word: string | undefined
  let delimiter: { tabs: boolean } | undefined
  let inArray = false
  const endWord = (): void => {
    if (word === undefined) return
    if (delimiter !== undefined) bodies.push({ end: word, tabs: delimiter.tabs })
    else if (!inArray) commands[commands.length - 1].push(word)
    word = undefined
    delimiter = undefined
  }
  const endCommand = (): void => {
    endWord()
    delimiter = undefined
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
    } else if (' \t<>'.includes(char)) {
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

/** Whether a simple command runs `ledger task retire` or `ledger task abandon`, by any path to bin/ledger. */
function isLedgerRetire(words: string[]): boolean {
  const [program = '', group, verb] = programWords(words)
  return basename(program) === 'ledger' && group === 'task' && (verb === 'retire' || verb === 'abandon')
}

/**
 * Whether a script is one real `ledger task retire` or `abandon`, after any `cd`. Anything else on the line could print
 * a settle-thread line of its own, or hide the retire's exit status, so it settles nothing.
 */
function runsLedgerRetire(command: string): boolean {
  const commands = shellCommands(command).filter(words => words.length > 0 && words[0] !== 'cd')
  return commands.length === 1 && isLedgerRetire(commands[0]) && !commands[0].includes('--dry-run')
}

/** Whether a simple command runs `ledger dispatch pick`, by any path to bin/ledger. */
function isDispatchPick(words: string[]): boolean {
  const [program = '', group, verb] = programWords(words)
  return basename(program) === 'ledger' && group === 'dispatch' && verb === 'pick'
}

/** The task of a script that is one `ledger dispatch pick` after any `cd`, as fleet.md runs it; undefined for any other script. */
function dispatchPickSlug(command: string): string | undefined {
  const commands = shellCommands(command).filter(words => words[0] !== 'cd')
  if (commands.length !== 1 || !isDispatchPick(commands[0])) return undefined
  const [, , , ...rest] = programWords(commands[0])
  return rest.find((word, index) => !word.startsWith('-') && rest[index - 1] !== '--repo')
}

const SETTLE_THREAD = /^settle-thread (\S+)$/

/** The lines a retire or abandon printed: its stdout, or with --json the `done` list of its result. */
function retireLines(stdout: string): string[] {
  try {
    const { done } = JSON.parse(stdout) as { done?: unknown }
    if (Array.isArray(done)) return done.filter(line => typeof line === 'string')
  } catch {}
  return stdout.split('\n')
}

/** Settles each T3 Code thread a retire or abandon named in its `stdout`, one `settle-thread <id>` line each. */
async function settleRetiredThreads($: EngineInterface, stdout: string): Promise<void> {
  for (const line of retireLines(stdout)) {
    const thread = SETTLE_THREAD.exec(line)?.[1]
    if (thread !== undefined) await settleT3Thread($, thread)
  }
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
 * Names the session after its task with /rename, because a hook's sessionTitle does not reach Remote Control in VS Code,
 * and renames its T3 Code thread. Only a new title runs /rename: a new task, which replaces a title the operator gave too.
 * A failed /rename or thread rename is tried again next turn; neither is worth a line in the transcript.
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
    await titleThread($, title)
  } catch {}
}

/**
 * Renames the session's T3 Code thread, once per session and title; a rename that fails, or a session outside T3 Code,
 * leaves it to the next call. Unlike /rename, it may run while a turn waits on a hook, so it can follow the task as soon
 * as the session takes one.
 */
async function titleThread($: EngineInterface, title: string): Promise<void> {
  try {
    const sessionId = await $.session.id()
    const { value: last } = await $.state.get(threadTitled)
    if (last?.sessionId === sessionId && last.title === title) return
    if (await renameT3Thread($, title)) await $.state.set(threadTitled, { sessionId, title })
  } catch {}
}

/**
 * A linked worktree's session lists only its own task, so a task claimed from there is looked up in the main checkout.
 * The thread gets the bare slug when neither lists it.
 */
async function titleClaimedThread($: EngineInterface, slug: string): Promise<void> {
  const listed = (session: Session) => session.ledgers.find(ledger => ledger.slug === slug)?.title
  const here = await readSession($).catch(() => undefined)
  let title = here?.ok ? listed(here) : undefined
  if (title === undefined && here?.ok && here.main !== undefined && here.main !== here.folder) {
    const main = await ledgerJson<Session>($, ['session', here.main]).catch(() => undefined)
    title = main?.ok ? listed(main) : undefined
  }
  await titleThread($, title ?? slug)
}

/**
 * Marks a clear-point offer once the context reaches this session's threshold, unless an agent runs: a clear would cut it
 * off. The offer is only advice, so a failure skips it, as a failed rename does.
 */
async function markClearPoint($: EngineInterface, every: number): Promise<void> {
  if (every <= 0) return
  try {
    const { tokens } = (await $.session.usage()).context
    if (tokens === undefined) return
    const sessionId = await $.session.id()
    const { value } = await $.state.get(clearPoint)
    if (tokens < (value?.sessionId === sessionId ? value.threshold : every)) return
    if ((await $.agent.list()).some(({ status }) => status === 'running')) return
    await $.state.set(clearPoint, { sessionId, threshold: tokens + every, pending: tokens })
  } catch {}
}

/** The context size of this session's marked offer, which the prompt now carries; `undefined` when there is none. */
async function takeClearPoint($: EngineInterface): Promise<number | undefined> {
  const { value } = await $.state.get(clearPoint)
  if (value === undefined || value.pending === null || value.sessionId !== (await $.session.id())) return undefined
  await $.state.set(clearPoint, { ...value, pending: null })
  return value.pending
}

/** The first line T3 Code puts on a message another thread's agent sent, as t3_thread_launch and t3_thread_send do. */
const T3_RELAY = /^\[T3 Code: .* sent this message, not the user\.\]$/

/** A prompt's text after the relay line, and whether another T3 thread's agent sent it. */
function relayBody(text: string): { body: string; relayed: boolean } {
  const [first = '', ...rest] = text.trim().split(/\r?\n/)
  const relayed = T3_RELAY.test(first)
  return { body: (relayed ? rest.join('\n') : text).trim(), relayed }
}

/**
 * The slug of a prompt whose first paragraph is exactly `go <slug>`, as a /ledger:go or /ledger:next sends it after the
 * clear, or an agent sends another T3 thread, where a relay line comes first and the instructions follow.
 */
function goSlug(text: string): string | undefined {
  const [paragraph = ''] = relayBody(text).body.split(/\r?\n[ \t]*\r?\n/)
  return /^go\s+([^\s-]\S*)$/.exec(paragraph.trim())?.[1]
}

/**
 * The message launchT3Thread sends. The slug follows READABLE_SLUG in tools/ledger/format.ts, less a leading hyphen,
 * which would read as an option; with no `@`, it names no other repo.
 */
const RELAYED_HERE = /^\/ledger:go ([A-Za-z0-9_][A-Za-z0-9._-]*) --here$/

/**
 * The slug of a prompt that is a relay line and then exactly `/ledger:go <slug> --here`, as launchT3Thread sends it to the
 * machine it picked; any more text, which the pick did not approve, gives none. T3 delivers it as a plain prompt, so only
 * the model can run the command.
 */
function relayedHereSlug(text: string): string | undefined {
  const { body, relayed } = relayBody(text)
  return relayed ? RELAYED_HERE.exec(body)?.[1] : undefined
}

/** The relayed `--here` stands for the operator's pick on the other machine; a lost approval only leaves the run denied. */
async function approveRelayedHere($: EngineInterface, slug: string): Promise<string | undefined> {
  try {
    await $.state.set(dispatchApproved, { slug, token: HERE })
    return relayedHereMessage(slug)
  } catch {
    return undefined
  }
}

/**
 * A line for the model beside the prompt; `asks` when the turn asks the operator: another session holds the task, or a
 * person must act first.
 */
type ClaimLine = { text: string; asks: boolean }

/** Names the task a "Take over" pick may approve. A lost record only makes that pick approve nothing. */
async function recordHeld($: EngineInterface, sessionId: string, slug: string): Promise<void> {
  await $.state.set(heldTask, { sessionId, slug }).catch(() => undefined)
}

/**
 * Claims the task for this session and names the T3 Code thread after it; a line for the model when it could not, which
 * never stops the turn. A claim forgets a task found held before, so a later "Take over" pick cannot approve taking that
 * one over, and lets the turn ends mark the claims active again after a mark that needed a person. The first go prompt
 * after an armed /ledger:go cleared ends the hand-over; for that task, it takes the claim over from the session that
 * cleared.
 */
async function claimAtGo($: EngineInterface, slug: string): Promise<ClaimLine | undefined> {
  const sessionId = await $.session.id()
  const { value: handedOver } = await $.state.get(handover).catch(() => ({ value: null }))
  if (handedOver) await $.state.set(handover, null).catch(() => undefined)
  const from = handedOver?.slug === slug ? ['--from', handedOver.from] : []
  const answer = await ledgerJson<Claimed>($, ['task', 'claim', slug, '--session', sessionId, ...from])
  if (answer.ok) {
    await $.state.set(heldTask, null).catch(() => undefined)
    await $.state.set(touchStopped, null).catch(() => undefined)
    await $.state.set(claimedTask, { sessionId, slug: answer.slug }).catch(() => undefined)
    await unsettleT3Thread($)
    await titleClaimedThread($, answer.slug)
    return undefined
  }
  if (answer.needsOperator) return { text: claimNeedsOperatorMessage(slug, answer.error, ledgerBin($), sessionId, from), asks: true }
  if (answer.held === undefined) return { text: claimFailedMessage(slug, answer.error), asks: false }
  await recordHeld($, sessionId, slug)
  return { text: heldMessage(slug, answer.held, ledgerBin($), sessionId), asks: true }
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

/** Ends every claim of session `sessionId`, by default this one. A failure only leaves the claims to expire. */
async function releaseClaims($: EngineInterface, sessionId?: string): Promise<void> {
  try {
    await ledgerText($, ['task', 'release', '--all', '--session', sessionId ?? (await $.session.id())])
  } catch {}
}

/** The title of the claimed task `slug` from `session`'s ledgers; its bare slug when they do not list it. */
const claimedTitle = ({ ledgers }: Session, slug: string | undefined): string | undefined =>
  slug === undefined ? undefined : (ledgers.find(ledger => ledger.slug === slug)?.title ?? slug)

/** At a turn end that does not clear: the model may have just finished or reopened the task, which auto-prune acts on once. */
async function finishTurn($: EngineInterface, clearPointTokens: number): Promise<void> {
  const session = await readSession($)
  if (!session.ok) return
  // A worktree's own task replaces the claim as the task the session works on, so the claim must not name it again later.
  if (session.title !== undefined) await $.state.set(claimedTask, null).catch(() => undefined)
  const title = session.title ?? claimedTitle(session, await claimedSlug($))
  if (title !== undefined) await titleSession($, title)
  const own = ownTask(session)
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

/**
 * The text of a command answered by text alone, with no markdown turn after it; `undefined` for every other command.
 * Not async, so that the Skill hook passes a /ledger:go call on without a wait, and /ledger:go reserves its turn's switch
 * before an overlapping call can.
 */
function answerOf($: EngineInterface, command: string, args: string | undefined): Promise<string> | undefined {
  const given = words(args)
  switch (command) {
    case 'ledger:all': {
      const list = ledgerText($, ['list', '--archived', ...withoutLabels(given).labels])
      return given.includes('--scan') ? list.then(text => `${SCAN_DROPPED}\n\n${text}`) : list
    }
    case 'ledger:archive':
      return ledgerText($, archiveArgs(given))
    case 'ledger:parent':
      return withoutLabels(given).rest.every(word => word.startsWith('-')) ? Promise.resolve(PARENT_USAGE) : ledgerText($, treeArgs(given))
    case 'ledger:worktrees':
      return ledgerText($, ['worktrees', ...given], LONG_TIMEOUT_MS)
    case 'ledger:retire':
      return ledgerOutput($, ['task', 'retire', ...given], LONG_TIMEOUT_MS).then(async ({ text, stdout }) => {
        if (stdout !== undefined && !given.includes('--dry-run')) await settleRetiredThreads($, stdout)
        return text
      })
    case 'ledger:help':
      return Promise.resolve(HELP)
    case 'ledger:root': {
      const args = rootArgs(given)
      return args === undefined ? Promise.resolve(ROOT_USAGE) : ledgerText($, args)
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
 * Whether the operator's whole answer is "Take over": one that also names another option is no pick, as it ends a claim.
 * In a box with several questions the answer may belong to another one, so only a box with one answer counts.
 */
const picksTakeOver = (asked: ToolCallResult<'AskUserQuestion'>): boolean => {
  const answers = operatorAnswers(asked)
  return answers.length === 1 && labelsOf(TAKE_OVER_OPTION).includes(answers[0])
}

/**
 * The token the operator's whole answer picks for `shown`, the machine this session offered when the question box was
 * called: "Start on <host>", or "Start here" when /ledger:go offered it. None for any other answer, or when a new offer
 * replaced it before the answer.
 */
async function dispatchPicked(
  $: EngineInterface,
  asked: ToolCallResult<'AskUserQuestion'>,
  shown: Offer | null | undefined,
): Promise<PluginState['ledger']['dispatchApproved']> {
  const answers = operatorAnswers(asked)
  if (answers.length !== 1 || !shown || shown.sessionId !== (await $.session.id())) return null
  const { value: offer } = await $.state.get(dispatchOffer)
  if (offer?.sessionId !== shown.sessionId || offer.slug !== shown.slug || offer.pick.environmentId !== shown.pick.environmentId) return null
  if (labelsOf(startOnOption(shown.pick.host)).includes(answers[0])) return { slug: shown.slug, token: DISPATCH, environmentId: shown.pick.environmentId }
  return !shown.fleet && labelsOf(START_HERE_OPTION).includes(answers[0]) ? { slug: shown.slug, token: HERE } : null
}

/**
 * --here for the task whose /ledger:go --here this session stopped for the operator, when the operator's whole answer is
 * "I fixed it"; none for any other answer. The first question box the operator answers uses the stop up.
 */
async function fixedHere($: EngineInterface, asked: ToolCallResult<'AskUserQuestion'>): Promise<PluginState['ledger']['dispatchApproved']> {
  const { value: stopped } = await $.state.get(hereNeedsOperator)
  if (!stopped) return null
  await $.state.set(hereNeedsOperator, null)
  const answers = operatorAnswers(asked)
  const fixed = answers.length === 1 && labelsOf(FIXED_IT_OPTION).includes(answers[0])
  return fixed && stopped.sessionId === (await $.session.id()) ? { slug: stopped.slug, token: HERE } : null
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
      await $.state.set(armed, { mode: 'close', slug: basename(session.folder) })
      return next({ ...e, args: 'ledger: none' })
    }
    const own = ownTask(session)
    if (own === undefined) return { text: noLedgerMessage(session.folder) }
    await $.state.set(armed, { mode: 'close', slug: own.slug, worktree: own.worktree })
    // Set here, so only this hook can tell close.md that there is no ledger.
    return next({ ...e, args: `ledger: ${ownName(own, session.main)}` })
  }).catch(async ($, e, next) => {
    await $.state.set(armed, null)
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

  // The other commands raise no command.run through the Skill tool either. A deny answers without running the tool, so the
  // model gets this text instead of the command's markdown, which is only the fallback for a hook that did not answer.
  // Registered before the /ledger:go hook, so that an error thrown in this hook reaches this .catch, not the /ledger:go hook's.
  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    const command = skillName(e.skill)
    if (isTypedOnly(command, e.args)) return { deny: typedOnlyMessage(command, e.args ?? '') }
    const answer = answerOf($, command, e.args)
    return answer === undefined ? next(e) : { deny: await answer }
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

  // fleet.md picks a machine for each child with `ledger dispatch pick`, which reads the live file these refresh.
  on('command.run', { command: 'ledger:fleet' }, async ($, e, next) => {
    await readLiveMachines($)
    return next(e)
  }).catch(async ($, e, next) => next(e))

  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    if (skillName(e.skill) === 'ledger:fleet') await readLiveMachines($)
    return next(e)
  }).catch(async ($, e, next) => next(e))

  // A fleet run picks again in later rounds, by then often more than five minutes after its start wrote the live file.
  // Its pick replaces this session's offer, as the pick of /ledger:go does, so that an answer approves that machine only.
  // A subagent's pick offers nothing: the operator answers the main session's question about the main session's pick.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (shellCommands(e.command).some(isDispatchPick) && !(await liveFileFresh($))) await readLiveMachines($)
    const ran = await next(e)
    const slug = e.agentId === undefined ? dispatchPickSlug(e.command) : undefined
    if (slug !== undefined) await $.state.set(dispatchOffer, pickedOffer(await $.session.id(), slug, ran.result?.stdout ?? ''))
    return ran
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

  // Every answer replaces the last approval, so a later "Not yet" takes back an earlier pick. A subagent's question box
  // approves nothing: the clear-point and held questions are the main session's. Nor do answers the model wrote into the call itself.
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    // go.md offers "I fixed it" when the `ledger task new` or `ledger go` of a new task exits 6. The clear its /ledger:go
    // armed would start that task in a new session without the operator, so it is dropped before the box shows.
    if (e.agentId === undefined && offers(e, FIXED_IT_OPTION)) {
      const { value } = await $.state.get(armed)
      if (value?.mode === 'go' && 'isNew' in value) await $.state.set(armed, null)
    }
    const { value: shown } = await $.state.get(dispatchOffer)
    const asked = await next(e)
    const byOperator = e.agentId === undefined && e.answers === undefined
    await $.state.set(clearApproved, byOperator && picksClearPoint(asked))
    await $.state.set(takeOverApproved, byOperator && picksTakeOver(asked) ? await heldSlug($) : null)
    await $.state.set(dispatchApproved, byOperator ? ((await fixedHere($, asked)) ?? (await dispatchPicked($, asked, shown))) : null)
    return asked
  }).catch(async ($, e, next) => {
    // The operator's answer is handed back, never asked again; a pick that was not written approves nothing.
    const asked = await next(e)
    await $.state.set(clearApproved, false).catch(() => undefined)
    await $.state.set(takeOverApproved, null).catch(() => undefined)
    await $.state.set(dispatchApproved, null).catch(() => undefined)
    return asked
  })

  // T3 starts a message queued with fresh context as a new run of the thread once this turn ends; that run is the cleared
  // session. A send T3 refused queues nothing, so the turn end clears as before and the operator types `go <slug>`.
  on('tool.call', { tool: 'mcp__t3-code__t3_thread_send' }, async ($, e, next) => {
    const sent = await next(e)
    if (e.agentId !== undefined || sent.deny !== undefined || sent.isError === true) return sent
    const { value } = await $.state.get(armed)
    const continues = value?.mode === 'next' || value?.mode === 'go'
    if (continues && value.typed && e.mode === 'queue' && e.freshContext === true && typeof e.message === 'string' && e.message.trim() === `go ${value.slug}`) {
      await $.state.set(armed, { ...value, queued: true })
    }
    return sent
  }).catch(async ($, e, next) => next(e))

  // fleet.md launches a child on another machine itself. The receiving machine runs that message's /ledger:go --here with
  // no pick of its own, so the launch may go only to the machine the operator picked, or with dispatch.auto the one picked.
  on('tool.call', { tool: 'mcp__t3-code__t3_thread_launch' }, async ($, e, next) => {
    const slug = typeof e.message === 'string' ? RELAYED_HERE.exec(e.message.trim())?.[1] : undefined
    if (slug === undefined) return next(e)
    // Before the approval is checked, so that a subagent cannot use up the main session's pick.
    if (e.agentId !== undefined) return { deny: LAUNCH_FROM_SUBAGENT }
    return (await takeDispatch($, slug, e.environmentId)) ? next(e) : { deny: launchUnpickedMessage(slug) }
  }).catch(async ($, e, next) => (next.called ? next(e) : { deny: lookupFailedMessage(next.error.message ?? next.error.kind) }))

  // /rename must wait for the turn end, but the T3 thread can take the new worktree's task as soon as the session enters it.
  on('tool.call', { tool: 'EnterWorktree' }, async ($, e, next) => {
    const entered = await next(e)
    if (e.agentId !== undefined || entered.deny !== undefined || entered.isError === true) return entered
    const session = await readSession($)
    if (session.ok && session.title !== undefined) await titleThread($, session.title)
    return entered
  }).catch(async ($, e, next) => next(e))

  // Any tool may open a PR, so this hook has no filter. The mark is set before the call, as its result does not tell
  // whether a PR was made; the turn end asks gh. A subagent's call counts too: its PR is the session task's.
  on('tool.call', async ($, e, next) => {
    if (opensPr(e.tool, 'command' in e ? e.command : undefined)) {
      try {
        await $.state.set(prOpened, { sessionId: await $.session.id() })
      } catch {}
    }
    return next(e)
  })

  // At once, as the settle-thread lines are in this call's output; T3 itself holds a settle of the calling thread until its turn ends.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny === undefined && ran.isError !== true && runsLedgerRetire(e.command)) await settleRetiredThreads($, ran.result?.stdout ?? '')
    return ran
  }).catch(async ($, e, next) => next(e))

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
    await $.state.set(armed, { mode: 'park', slug: own.slug, reason })
    return next({ ...e, args: parkArgs(own.slug, ownName(own, session.main), reason) })
  }).catch(async ($, e, next) => {
    await $.state.set(armed, null)
    return next.called ? next(e) : { text: lookupFailedMessage(next.error.message ?? next.error.kind) }
  })

  for (const command of ['ledger:all', 'ledger:archive', 'ledger:parent', 'ledger:worktrees', 'ledger:retire', 'ledger:help', 'ledger:root']) {
    // Typed as always a string, but `claude plugin test` leaves it undefined when the caller omits it.
    on('command.run', { command }, async ($, e) => ({ text: (await answerOf($, command, e.args)) ?? '' }))
  }

  // The claim line and the offer reach the model as context beside the prompt, which the operator does not see. A slash
  // command's turn has its own instructions, so the offer waits for the next plain prompt.
  on('prompt.submit', async ($, e, next) => {
    if (e.command !== undefined) return next(e)
    const relayedSlug = relayedHereSlug(e.text)
    const relayedLine = relayedSlug === undefined ? undefined : await approveRelayedHere($, relayedSlug)
    const slug = goSlug(e.text)
    const claim = slug === undefined ? undefined : await claimAtGo($, slug).catch((error): ClaimLine => ({ text: claimFailedMessage(slug, message(error)), asks: false }))
    // The operator's question has the turn to itself, so the offer waits for a later prompt.
    const tokens = claim?.asks ? undefined : await takeClearPoint($).catch(() => undefined)
    const lines = [relayedLine, claim?.text, tokens === undefined ? undefined : clearPointReminder(tokens)].filter(line => line !== undefined)
    return next(lines.length === 0 ? e : { ...e, context: [...(e.context ?? []), ...lines] })
  }).catch(async ($, e, next) => next(e))

  // $.command.run and $.prompt.submit must not be awaited inside a command.run hook, so the clear waits for the turn's end.
  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    // A pick answers the question of this turn only. Each reset is its own try, so neither failure leaves the other pick
    // standing or skips the turn's end; the take-over pick goes first, as it ends another session's claim.
    await $.state.set(takeOverApproved, null).catch(() => undefined)
    await $.state.set(dispatchApproved, null).catch(() => undefined)
    await $.state.set(dispatchOffer, null).catch(() => undefined)
    await $.state.set(hereNeedsOperator, null).catch(() => undefined)
    await $.state.set(clearApproved, false).catch(() => undefined)
    const { value: stopped } = await $.state.get(lookupStopped)
    await $.state.set(lookupStopped, false).catch(() => undefined)
    await touchClaims($)
    await recordOpenedPr($, stopped === true)
    const { value } = await $.state.get(armed)
    // A turn that clears does not rename: the session is still in the old task, and the turn of `go <slug>` renames.
    // It prunes through cleanUp instead, so each turn prunes at most once.
    if (!value) {
      if (e.reason === 'answer' && stopped !== true) await finishTurn($, clearPointTokens)
      return next(e)
    }
    await $.state.set(armed, null)
    // T3 starts a queued run even after a turn cut short, and that run needs the claims released.
    const queued = (value.mode === 'next' || value.mode === 'go') && value.queued === true
    if (e.reason !== 'answer' && !queued) return next(e)
    // go.md creates the task only when the conversation shows what it is; without a ledger, `go <slug>` would find nothing.
    if (value.mode === 'go' && 'isNew' in value) {
      const made = await hasTask($, value.slug, value.main)
      if (made !== true) {
        const why = made === false ? notCreatedMessage(value.slug) : notCheckedMessage(value.slug, made.error)
        await $.ui.log(queued ? `${why} The queued "go ${value.slug}" still runs; stop it in T3.` : why)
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
    // A release that failed leaves that claim live; the new session's go prompt takes it over.
    if (value.mode === 'go') await $.state.set(handover, { slug: value.slug, from: value.sessionId }).catch(() => undefined)
    if ((value.mode === 'next' || value.mode === 'go') && value.queued) {
      const finished = await cleanUp($, leftWorktree(value))
      if (value.previous) await showRetireHint($, value.previous, value.mode === 'next', finished)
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
      if (value.typed) {
        try {
          await $.ui.log(notQueuedMessage(value.mode, value.slug))
        } catch {}
        return next(e)
      }
      try {
        await $.prompt.submit({ text: go })
      } catch (error) {
        await $.ui.log(`/ledger:${value.mode} cleared the session but could not send "${go}": ${message(error)}. Say: ${go}.`)
      }
    }
    return next(e)
  })

  // A /clear ends the session too, so the claims of an armed clear may already be gone; a second release changes nothing.
  on('session.end', async ($, e, next) => {
    await releaseClaims($, e.sessionId)
    return next(e)
  }).catch(async ($, e, next) => next(e))
}

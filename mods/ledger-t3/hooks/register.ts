import type { EngineInterface, PluginState, Register } from 'claude-code'

import {
  approveAnswer,
  approveRelayedHere,
  dropApproval,
  forgetPicks,
  offerFleetPick,
  offerWritten,
  RELAYED_HERE,
  relayedHereTarget,
  takeDispatch,
  takeGoStart,
  takeGoToken,
  takeSelfLaunch,
  type GoRun,
} from './dispatch'
import { CONTINUE_TYPED, DEPLOY_IN_T3, DISPATCH_FIELD, DISPATCH_IN_T3, goCheckFailedMessage, HELP_IN_T3, LAUNCH_FROM_SUBAGENT, launchUnpickedMessage, prWatchInstruction, queueInstruction, statusFailedMessage } from './instructions'
import { readSession, type Session } from './session'
import { dispatchPickSlug, isLedgerRetire, runsDispatchPick, runsLedgerRetire, runsLedgerTaskPr } from './shell'
import { statusText } from './status'
import { callT3, currentT3ThreadId, environmentLinks, liveFileFresh, queueInFreshT3Run, readLiveMachines, renameT3Thread, settleT3Thread, unsettleT3Thread } from './t3'

const threadTitle = { plugin: 'ledger-t3', key: 'threadTitle' } as const
const queued = { plugin: 'ledger-t3', key: 'queued' } as const

// The ledger mod's state, which this mod reads and may not write. The ledger mod's types describe it as the add-on contract.
const ledgerArmed = { plugin: 'ledger', key: 'armed' } as const
const ledgerTitled = { plugin: 'ledger', key: 'titled' } as const

type Arm = PluginState['ledger']['armed']

/** A typed /ledger:next or /ledger:go: nothing starts its new session, so T3 may queue `go <slug>` for it. */
const typedSwitch = (arm: Arm | undefined): arm is Extract<Arm, { mode: 'next' | 'go' }> => (arm?.mode === 'next' || arm?.mode === 'go') && arm.typed === true

async function armed($: EngineInterface): Promise<Arm | undefined> {
  return (await $.state.get(ledgerArmed)).value
}

/** Queues `go <slug>` in a fresh run of the calling T3 Code thread, as the model is told to; false outside a thread or on a failure. */
async function queueGo($: EngineInterface, slug: string): Promise<boolean> {
  const thread = await currentT3ThreadId($)
  return thread !== undefined && (await queueInFreshT3Run($, thread, `go ${slug}`))
}

/**
 * Gives the session's T3 Code thread `title`, once per session and title. A rename that fails, or a session outside T3
 * Code, leaves the title to a later turn end. Unlike /rename, it may run while a turn waits on a hook, so the thread can
 * follow the task as soon as the session takes one.
 */
async function titleThread($: EngineInterface, title: string): Promise<void> {
  try {
    const sessionId = await $.session.id()
    const { value: last } = await $.state.get(threadTitle)
    if (last?.sessionId === sessionId && last.title === title && last.renamed) return
    await $.state.set(threadTitle, { sessionId, title, renamed: await renameT3Thread($, title) })
  } catch {}
}

/**
 * Gives the thread the title the ledger mod last gave this session. The mod writes a title only when it changes, but the
 * thread may have taken another since, from a `go <slug>` prompt or EnterWorktree, or its rename may have failed.
 */
async function followSessionTitle($: EngineInterface): Promise<void> {
  try {
    const { value } = await $.state.get(ledgerTitled)
    if (value && value.sessionId === (await $.session.id())) await titleThread($, value.title)
  } catch {}
}

/**
 * A linked worktree's session lists only its own task, so a task claimed from there is looked up in the main checkout.
 * The thread gets the bare slug when neither lists it.
 */
async function titleClaimedThread($: EngineInterface, slug: string): Promise<void> {
  const listed = (session: Session | undefined) => session?.ledgers.find(ledger => ledger.slug === slug)?.title
  const here = await readSession($, await $.session.cwd())
  let title = listed(here)
  if (title === undefined && here?.main !== undefined && here.main !== here.folder) title = listed(await readSession($, here.main))
  await titleThread($, title ?? slug)
}

/**
 * Queues a message to the T3 thread of the parent of the session's own task, so that the parent learns its child waits
 * on the operator; retire wakes it only once the child is done. A wake that fails is dropped.
 */
async function wakeParentOnQuestion($: EngineInterface): Promise<void> {
  try {
    const thisThread = await $.env.get('T3CODE_THREAD_ID')
    if (thisThread === undefined || thisThread === '') return
    const session = await readSession($, await $.session.cwd())
    const task = session?.own === true && session.ledgers.length === 1 ? session.ledgers[0] : undefined
    const parent = task?.parent
    if (task === undefined || parent?.thread === undefined || parent.thread.thread === thisThread) return
    const { thread, environment } = parent.thread
    // Unknown links leave the environment in: a send to this machine by its id beats one to the wrong machine.
    const elsewhere = environment !== undefined && environment !== (await environmentLinks($))?.here
    await callT3($, 't3_thread_send', {
      threadId: thread,
      ...(elsewhere ? { environmentId: environment } : {}),
      mode: 'queue',
      message: `Child ${task.slug} of ${parent.slug} asks a question.`,
    })
  } catch {}
}

/** The longest a question waits on its parent wake; a wake still running then goes on without it. */
const PARENT_WAKE_LIMIT_MS = 3000

async function wakeParentWithin($: EngineInterface): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([wakeParentOnQuestion($), new Promise<void>(resolve => (timer = setTimeout(resolve, PARENT_WAKE_LIMIT_MS)))])
  } finally {
    clearTimeout(timer)
  }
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

/**
 * Settles each T3 Code thread a retire or abandon named in its `stdout`, one `settle-thread <id>` line each, at once. T3
 * itself holds a settle of the calling thread until its turn ends.
 */
async function settleRetiredThreads($: EngineInterface, stdout: string): Promise<void> {
  for (const line of retireLines(stdout)) {
    const thread = SETTLE_THREAD.exec(line)?.[1]
    if (thread !== undefined) await settleT3Thread($, thread)
  }
}

const RECORDED_PR = /^Recorded PR (\S+) on (\S+); the task is waiting\.$/m

/** The PR and task that `ledger task pr` recorded, from the line it prints. */
function recordedPr(stdout: string): { url: string; slug: string } | undefined {
  const [, url, slug] = RECORDED_PR.exec(stdout) ?? []
  return url === undefined || slug === undefined ? undefined : { url, slug }
}

async function isOwnChildTask($: EngineInterface, slug: string): Promise<boolean> {
  const session = await readSession($, await $.session.cwd())
  const own = session?.own === true ? session.ledgers[0] : undefined
  return own?.slug === slug && own.parent !== undefined
}

const withT3Help = (help: string): string => `${help}\n${HELP_IN_T3}`

// The hook sees the model's raw input: the name may be missing, or carry a leading slash the Skill tool strips later.
const skillName = (skill: string | undefined): string => (skill ?? '').trim().replace(/^\//, '')

/** The `task:` and `ledger:` lines the ledger mod writes for go.md, which it passes on or refuses as they are. */
const isGoFields = (args: string | undefined): boolean => /^(task|ledger):/.test(args ?? '')

/**
 * The /ledger:go whose token this mod took off, while the ledger mod runs it. It assumes the hooks module is loaded once
 * per session, as the ledger mod's own reservation of a switch does.
 */
let goRun: GoRun | undefined

export const register: Register = on => {
  // A claim at a `go <slug>` prompt, before the prompt goes on: a thread settled by a retire becomes active again, and
  // takes the claimed task's title.
  on('state.set', { plugin: 'ledger', key: 'claimedTask' }, async ($, e, next) => {
    const written = await next(e)
    if (e.value) {
      await unsettleT3Thread($)
      await titleClaimedThread($, e.value.slug)
    }
    return written
  })

  // A queued go counts for the arm it was sent under only. When the turn end completes that arm, the task continues in
  // the run T3 starts, so the ledger mod must not clear the session or send `go <slug>` itself.
  // A typed /ledger:go of an existing task whose model queued nothing has the go queued here. A new task is left out, as
  // go.md may not make it. The ledger mod reads the completed arm back before it decides to clear, so this send lands first.
  // A queued record that cannot be read or cleared marks nothing, as a record left behind would mark a later arm of the
  // same task. The session then clears, though T3 may still start the queued run.
  on('state.set', { plugin: 'ledger', key: 'armed' }, async ($, e, next) => {
    const arm = e.value
    const forgetQueued = () => $.state.set(queued, null).then(() => true, () => false)
    if (arm?.phase === 'complete') {
      const recorded = await $.state.get(queued).then(({ value }) => value ?? null, () => undefined)
      const continued =
        recorded === arm.slug || (recorded === null && typedSwitch(arm) && arm.mode === 'go' && !('isNew' in arm) && (await queueGo($, arm.slug)))
      const forgotten = await forgetQueued()
      return next(forgotten && continued ? { ...e, value: { ...arm, continuedElsewhere: true } } : e)
    }
    const written = await next(e)
    await forgetQueued()
    // ledger go claimed the task for this session; go.md has yet to make a new one.
    if (arm?.mode === 'go' && !('isNew' in arm)) await unsettleT3Thread($)
    return written
  })

  // T3 starts a message queued with fresh context as a new run of the thread once this turn ends; that run is the cleared
  // session. Only a send to this thread counts, matched against the arm it was sent under: the arm may change while T3
  // answers. A send T3 refused queues nothing, so the turn end clears as before and the operator types `go <slug>`.
  on('tool.call', { tool: 'mcp__t3-code__t3_thread_send' }, async ($, e, next) => {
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
      e.threadId === (await currentT3ThreadId($))
    ) {
      await $.state.set(queued, arm.slug)
    }
    return sent
  }).catch(async ($, e, next) => next(e))

  // /rename must wait for the turn end, but the thread can take the new worktree's task as soon as the session enters it.
  on('tool.call', { tool: 'EnterWorktree' }, async ($, e, next) => {
    const entered = await next(e)
    if (e.agentId !== undefined || entered.deny !== undefined || entered.isError === true) return entered
    const session = await readSession($, await $.session.cwd())
    if (session?.title !== undefined) await titleThread($, session.title)
    return entered
  }).catch(async ($, e, next) => next(e))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny === undefined && ran.isError !== true && runsLedgerRetire(e.command)) await settleRetiredThreads($, ran.result?.stdout ?? '')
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

  // /ledger:retire, typed or through the Skill tool, runs bin/ledger itself; only a retire that exited 0 settles.
  on('process.run', async ($, e, next) => {
    const ran = await next(e)
    const result = 'value' in ran ? ran.value : undefined
    if (result?.exitCode === 0 && isLedgerRetire(e.argv)) await settleRetiredThreads($, result.stdout)
    return ran
  })

  // The ledger mod names the session at a turn end that does not clear, and the thread takes the same title then. The
  // main session's picks of a machine end with every turn, also one that this hook leaves to the ledger mod.
  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) await forgetPicks($)
    if (e.agentId !== undefined || e.reason !== 'answer' || (await armed($))) return next(e)
    const completed = await next(e)
    await followSessionTitle($)
    return completed
  }).catch(async ($, e, next) => next(e))

  on('skill.prompt', async ($, e, next) => {
    const prompt = await next(e)
    if (e.skill === 'ledger:deploy') return { ...prompt, text: `${DEPLOY_IN_T3}\n\n${prompt.text}` }
    if (e.skill !== 'ledger:go' && e.skill !== 'ledger:next') return prompt
    const lines = prompt.text.split('\n')
    if (e.skill === 'ledger:go' && lines.some(line => line.startsWith(`${DISPATCH_FIELD} `))) return { ...prompt, text: `${DISPATCH_IN_T3}\n\n${prompt.text}` }
    const marker = lines.indexOf(CONTINUE_TYPED)
    const arm = marker === -1 ? undefined : await armed($)
    if (!typedSwitch(arm)) return prompt
    lines.splice(marker + 1, 0, queueInstruction(arm.slug))
    return { ...prompt, text: lines.join('\n') }
  })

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

  // The ledger mod's /ledger:go knows no --dispatch or --here: this hook takes the token off and holds its run while the
  // mod runs, so that the mod's `ledger.goStart` reaches takeGoStart with it.
  on('command.run', { command: 'ledger:go' }, async ($, e, next) => {
    if (isGoFields(e.args)) return next(e)
    const taken = await takeGoToken($, e.args ?? '', 'operator')
    if ('text' in taken) return taken
    goRun = taken.run
    try {
      return await next({ ...e, args: taken.args })
    } finally {
      goRun = undefined
    }
  }).catch(async ($, e, next) => (next.called ? next(e) : { text: goCheckFailedMessage(next.error.message ?? next.error.kind) }))

  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    // The ledger mod refuses a subagent's /ledger:go only after this hook, so a subagent's call goes on before any pick is
    // used up: the operator's pick belongs to the main session.
    if (skillName(e.skill) !== 'ledger:go' || e.agentId !== undefined || isGoFields(e.args)) return next(e)
    const taken = await takeGoToken($, e.args ?? '', 'model')
    if ('text' in taken) return { deny: taken.text }
    goRun = taken.run
    try {
      return await next({ ...e, args: taken.args })
    } finally {
      goRun = undefined
    }
  }).catch(async ($, e, next) => (next.called ? next(e) : { deny: goCheckFailedMessage(next.error.message ?? next.error.kind) }))

  // A hook that throws here is skipped and the write lands as the ledger mod made it, which starts the task here.
  on('state.set', { plugin: 'ledger', key: 'goStart' }, async ($, e, next) => {
    if (!e.value) return next(e)
    const run = goRun?.target === e.value.target ? goRun : undefined
    return next({ ...e, value: await takeGoStart($, e.value, run) })
  })

  // The hook answers /ledger-t3:status itself, so that code, not the model, builds the list; status.md is its fallback.
  on('command.run', { command: 'ledger-t3:status' }, async $ => ({ text: await statusText($) })).catch(async ($, e, next) => ({
    text: statusFailedMessage(next.error.message ?? next.error.kind),
  }))

  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    if (skillName(e.skill) !== 'ledger-t3:status') return next(e)
    return { result: { success: true, commandName: 'ledger-t3:status', status: 'inline' as const }, context: [await statusText($)] }
  }).catch(async ($, e, next) => (next.called ? next(e) : { deny: statusFailedMessage(next.error.message ?? next.error.kind) }))

  // fleet.md picks a machine for each child with `ledger dispatch pick`, which reads the live file these refresh.
  on('command.run', { command: 'ledger-t3:fleet' }, async ($, e, next) => {
    await readLiveMachines($)
    return next(e)
  }).catch(async ($, e, next) => next(e))

  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    if (skillName(e.skill) === 'ledger-t3:fleet') await readLiveMachines($)
    return next(e)
  }).catch(async ($, e, next) => next(e))

  // A fleet run picks again in later rounds, by then often more than five minutes after its start wrote the live file.
  // Its pick replaces this session's offer, as the pick of /ledger:go does, so that an answer approves that machine only.
  // A subagent's pick offers nothing: the operator answers the main session's question about the main session's pick.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (runsDispatchPick(e.command) && !(await liveFileFresh($))) await readLiveMachines($)
    const ran = await next(e)
    const slug = e.agentId === undefined ? dispatchPickSlug(e.command) : undefined
    if (slug !== undefined) await offerFleetPick($, slug, ran.result?.stdout ?? '')
    return ran
  }).catch(async ($, e, next) => next(e))

  // fleet.md launches a child on another machine itself. The receiving machine runs that message's /ledger:go --here with
  // no pick of its own, so the launch may go only to the machine the operator picked, or with dispatch.auto the one picked.
  on('tool.call', { tool: 'mcp__t3-code__t3_thread_launch' }, async ($, e, next) => {
    const target = typeof e.message === 'string' ? RELAYED_HERE.exec(e.message.trim())?.[1] : undefined
    if (target === undefined) return next(e)
    // Before the approval is checked, so that a subagent cannot use up the main session's pick.
    if (e.agentId !== undefined) return { deny: LAUNCH_FROM_SUBAGENT }
    if (await takeSelfLaunch($, target, e.environmentId)) return next(e)
    return (await takeDispatch($, target, e.environmentId)) ? next(e) : { deny: launchUnpickedMessage(target) }
  }).catch(async ($, e, next) => (next.called ? next(e) : { deny: goCheckFailedMessage(next.error.message ?? next.error.kind) }))

  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    if (e.agentId === undefined) await wakeParentWithin($)
    return next(e)
  }).catch(async ($, e, next) => next(e))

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

  // T3 delivers a launch on another machine as a plain prompt after its relay line, which only the model can act on.
  on('prompt.submit', async ($, e, next) => {
    if (e.command !== undefined) return next(e)
    const target = relayedHereTarget(e.text)
    const line = target === undefined ? undefined : await approveRelayedHere($, target)
    return next(line === undefined ? e : { ...e, context: [...(e.context ?? []), line] })
  }).catch(async ($, e, next) => next(e))
}

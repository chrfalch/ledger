import type { EngineInterface, PluginState, Register } from 'claude-code'

import { CONTINUE_TYPED, DEPLOY_IN_T3, HELP_IN_T3, queueInstruction } from './instructions'
import { readSession, type Session } from './session'
import { isLedgerRetire, runsLedgerRetire } from './shell'
import { currentT3ThreadId, renameT3Thread, settleT3Thread, unsettleT3Thread } from './t3'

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

const withT3Help = (help: string): string => `${help}\n${HELP_IN_T3}`

// The hook sees the model's raw input: the name may be missing, or carry a leading slash the Skill tool strips later.
const skillName = (skill: string | undefined): string => (skill ?? '').trim().replace(/^\//, '')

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
  // A queued record that cannot be read or cleared marks nothing, as a record left behind would mark a later arm of the
  // same task. The session then clears, though T3 may still start the queued run.
  on('state.set', { plugin: 'ledger', key: 'armed' }, async ($, e, next) => {
    const arm = e.value
    const forgetQueued = () => $.state.set(queued, null).then(() => true, () => false)
    if (arm?.phase === 'complete') {
      const slug = await $.state.get(queued).then(({ value }) => value, () => undefined)
      const forgotten = await forgetQueued()
      return next(forgotten && slug === arm.slug ? { ...e, value: { ...arm, continuedElsewhere: true } } : e)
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

  // /ledger:retire, typed or through the Skill tool, runs bin/ledger itself; only a retire that exited 0 settles.
  on('process.run', async ($, e, next) => {
    const ran = await next(e)
    const result = 'value' in ran ? ran.value : undefined
    if (result?.exitCode === 0 && isLedgerRetire(e.argv)) await settleRetiredThreads($, result.stdout)
    return ran
  })

  // The ledger mod names the session at a turn end that does not clear, and the thread takes the same title then.
  on('turn.complete', async ($, e, next) => {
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

  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    const answer = await next(e)
    return skillName(e.skill) === 'ledger:help' && answer.deny !== undefined ? { ...answer, deny: withT3Help(answer.deny) } : answer
  })
}

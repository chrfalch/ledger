import type { On, PluginState, Register } from 'claude-code'

import type { ProjectSetup } from './cli'

/** Test kit: a fake `bin/ledger`, a fake T3 Code server, and a stub of the ledger mod that ledger-t3 builds on. */

type Ran = { exitCode: number; stdout: string; stderr: string; isStdoutTruncated: false; isStderrTruncated: false }
/** A bin/ledger answer; `queues` are the settle entries the run appends to the settle queue, as a retire or abandon does. */
export type Reply = { value: Ran; queues?: SettleEntry[] } | { deny: string }

export const ran = (exitCode: number, stdout: string, stderr = ''): Reply => ({
  value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false },
})

// A copy of the queue's layout in tools/ledger/settle-queue.ts, which is the source of truth.
/** One entry of the settle queue: a T3 Code thread a retire or abandon left to settle, on the machine `environment` when given. */
export type SettleEntry = { thread: string; environment?: string; nonce: string }

/** The settle queue folder under the home folder `home`, to which bin/ledger adds one file an entry and which ledger-t3 drains. */
export const settleQueue = (home: string): string => `${home}/.claude/ledger-t3-settle`

/** The file of `entry` in the settle queue under `home`. */
export const settleEntryFile = (home: string, entry: SettleEntry): string => `${settleQueue(home)}/${entry.nonce}.json`

/** `reply`, which also appends `entries` to the settle queue while bin/ledger runs. */
export const queuing = (reply: Reply, ...entries: SettleEntry[]): Reply => ({ ...reply, queues: entries })

export const done = (fields: object): Reply => ran(0, JSON.stringify({ ok: true, ...fields }, null, 2))

export const refused = (error: string, exitCode = 1): Reply => ran(exitCode, JSON.stringify({ ok: false, error }, null, 2))

/**
 * What `ledger task reserve` answers when a test gives no reply of its own: a fresh start of the host `--host` names, a
 * thread recorded on it, or the start dropped. A parent run makes these calls around each launch of a child.
 */
function reserveReply(args: string[]): Reply | undefined {
  if (args[0] !== 'task' || args[1] !== 'reserve') return undefined
  if (args.includes('--thread')) return done({ recorded: true })
  if (args.includes('--drop')) return done({ dropped: true })
  if (args.includes('--parent')) return done({})
  return done({ status: 'reserved', start: 'start-1', host: args[args.indexOf('--host') + 1] })
}

export const MAIN = '/repo'

/** The start id each default `ledger task start --on` reply reserves. */
export const REMOTE_START = 'S-1'

/** When the reservation of each default `ledger task start --on` reply expires. */
const REMOTE_START_EXPIRES = '2026-12-15T10:10:00.000Z'

/** The start line a default `ledger task start --on` reply gives for `target`, `<slug>@<key>`. */
export const startLineOf = (target: string): string => `go ${target} #start:${REMOTE_START}`

/**
 * The default reply to `ledger task start <target> --on <host> ... --json`, a start on another machine: `relay`, its start
 * line for the hook to launch there, at the folder of the setup `setups` holds for that host, as both that start and the
 * dispatch pick read it from the host's record; and to `ledger task drop-start`, which drops it. Undefined for any other
 * call.
 */
function remoteStartReply([command, action, target = '', ...rest]: string[], setups: ReadonlyMap<string, ProjectSetup>): Reply | undefined {
  if (command !== 'task' || rest.at(-1) !== '--json') return undefined
  const [slug = target, repo = ''] = target.split(/@(.*)/)
  if (action === 'start' && rest.includes('--on')) {
    const host = rest[rest.indexOf('--on') + 1] ?? ''
    const setup = setups.get(host)
    if (setup === undefined) return { deny: `no dispatch pick of ${host} was answered, so the fake ledger knows no folder there` }
    const place = setup.clone ? { clone: { url: setup.cloneUrl, folder: setup.workspaceRoot } } : { root: setup.workspaceRoot }
    return done({ status: 'relay', slug, repo, host, start: REMOTE_START, expires: REMOTE_START_EXPIRES, line: startLineOf(target), ...place })
  }
  if (action === 'drop-start') return done({ slug, repo, start: REMOTE_START, dropped: true })
  return undefined
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The setup of each machine a `ledger dispatch pick` reply names, by host: its pick, alternatives and overridable picks. */
function pickedSetups(reply: Reply): [string, ProjectSetup][] {
  if (!('value' in reply)) return []
  let answer: unknown
  try {
    answer = JSON.parse(reply.value.stdout)
  } catch {
    return []
  }
  if (!isObject(answer)) return []
  const overridable = Array.isArray(answer.overridable) ? answer.overridable.map(each => (isObject(each) ? each.pick : undefined)) : []
  const sites: unknown[] = [answer.pick, ...(Array.isArray(answer.alternatives) ? answer.alternatives : []), ...overridable]
  return sites.flatMap(site => (isObject(site) && typeof site.host === 'string' && isObject(site.setup) ? [[site.host, site.setup as ProjectSetup] as [string, ProjectSetup]] : []))
}
export const worktreeOf = (slug: string, main = MAIN): string => `${main}/.claude/worktrees/${slug}`

export const task = (slug: string, title = slug) => ({ slug, title, main: MAIN, status: 'active', worktree: worktreeOf(slug), goal: '', next: '', current: null, finished: false })

/** `ledger session <folder> --json` for a session in the worktree of `own`, or in `folder` with no own ledger. */
export function session(folder: string, own?: ReturnType<typeof task>, others: ReturnType<typeof task>[] = []): Reply {
  return done({ folder, removed: false, main: MAIN, repo: 'github.com/me/repo', own: own !== undefined, ...(own === undefined ? {} : { title: own.title }), ledgers: own === undefined ? others : [own] })
}

export const sessionAt = (folder: string): string => `session ${folder} --json`

/** The `ledger task title` that ledger-t3 runs for the T3 thread `thread` on `environment`. */
export const titleAt = (thread: string, environment: string): string => `task title --thread ${thread} --environment ${environment} --json`

/**
 * Its answer for the one live task `slug` whose ledger records the thread, in the shape tests/ledger-waiting-surfaces.test.ts
 * pins on the real command: the title the thread shows, and the tasks it waits on.
 */
export const titled = (slug: string, title: string, waits: object[] = []): Reply => done({ slug, title, waits })

/** Its answer for a thread that no task, or more than one, records. */
export const UNTITLED: Reply = done({ slug: null })

/** `ledger task arrive|start … --json` that carried `slug` on in this session, in its worktree. */
export const arrived = (slug: string, status: 'arrived' | 'in-place' = 'arrived'): Reply => done({ status, slug, repo: 'repo', worktree: worktreeOf(slug) })

/** `ledger task arrive … --resume --json` that found nothing to resume, so a typed go starts the task. */
export const notResumed = (slug: string): Reply => done({ status: 'refused', reason: `${slug} is no active task, so there is nothing to resume.` })

export const started = (slug: string, main = MAIN): Reply => done({ slug, main, worktree: worktreeOf(slug, main), promoted: false, chain: [], warnings: [] })

export const turnEnd = { answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as const

export const sdkStart = { cwd: worktreeOf('epic'), surface: null, isInteractive: false } as const

export const terminalStart = { cwd: worktreeOf('epic'), surface: 'terminal', isInteractive: true } as const

/** The T3 Code thread the session runs in, as t3_thread_list names it. */
export const THREAD = 'thread-1'

/**
 * Stands for the ledger mod as ledger-t3 sees it: the state it writes, the commands it answers and the bin/ledger calls it
 * makes, each as the ledger mod makes them. A `go <slug>` prompt resumes the task, or starts it when there is nothing to
 * resume, and `go <slug>@<key> #start:<id>` arrives at its start; either claims the task when it goes on in its worktree. /ledger:go and /ledger:next arm the clear, typed when
 * no person was at the prompt; the turn end names the session after its task, or completes the arm, as the add-on contract
 * in the ledger mod's types says, and clears after an answer unless the arm is typed. /ledger:go, typed or through the
 * Skill tool, looks the session up, where a lookup that fails names no task of its own, and hands `ledger.goStart` to the
 * hooks before `ledger go` and at a stop for a person, as that contract says, with `newThread` for --new-thread.
 * /ledger:quick, typed or through the Skill tool, hands `ledger.quickStart` to the hooks, and ends with the text a hook's
 * stop set, or runs quick.md with the request and the lines it set; a subagent's Skill call is refused. Each question box writes
 * `ledger.clearApproved`, true only when the operator picked the clear point; /ledger:next through the Skill tool runs only
 * while it reads true, and uses it up; the turn end drops it. The kit compiles `register` again from its source, so it
 * names nothing outside its own body.
 */
export const LEDGER: { name: string; tier: 'user'; register: Register } = {
  name: 'ledger',
  tier: 'user',
  register: on => {
    // The kit takes $ only as written at each call, so every engine call is spelled out in its hook.
    const BIN = '/repo/bin/ledger'
    const CORE_HELP = '- `/ledger` — Show the task ledgers.'
    const folderName = (folder: string): string => folder.slice(folder.lastIndexOf('/') + 1)
    const words = (args: string | undefined): string[] => (args ?? '').split(/\s+/).filter(word => word !== '')
    const shown = ({ stdout, stderr }: { stdout: string; stderr: string }): string =>
      [stdout, stderr].map(text => text.trimEnd()).filter(text => text !== '').join('\n\n')
    const NOT_RUN = { exitCode: 1, stdout: '', stderr: 'bin/ledger did not run' }
    const continueTyped = (slug: string): string[] => ['continue: typed', `Nothing starts the new session by itself, so your last line tells the operator to run /clear, then type: go ${slug}`]

    on('session.start', async ($, e, next) => {
      await $.state.set({ plugin: 'ledger', key: 'sessionStart' }, { sessionId: await $.session.id(), interactive: e.isInteractive })
      return next(e)
    })
    type Carried = { status?: string; slug?: string; worktree?: string }
    const carried = (run: { exitCode: number; stdout: string }): Carried => (run.exitCode === 0 ? JSON.parse(run.stdout) : {})
    on('prompt.submit', async ($, e, next) => {
      const [, name, start] = (e.command === undefined ? /^go\s+(\S+)(?:\s+#start:(\S+))?$/.exec(e.text.trim()) : null) ?? []
      if (name !== undefined) {
        const sessionId = await $.session.id()
        const how = start === undefined ? ['--resume'] : ['--start', start]
        let went = carried(await $.process.run([BIN, 'task', 'arrive', name, ...how, '--session', sessionId, '--json'], {}).catch(() => NOT_RUN))
        if (start === undefined && went.status === 'refused') went = carried(await $.process.run([BIN, 'task', 'start', name, '--session', sessionId, '--json'], {}).catch(() => NOT_RUN))
        if ((went.status === 'arrived' || went.status === 'in-place') && went.worktree !== undefined && went.slug !== undefined) {
          await $.state.set({ plugin: 'ledger', key: 'claimedTask' }, { sessionId, slug: went.slug })
        }
      }
      return next(e)
    })
    // A hook may pass $ to no function of its own body, so both /ledger:go hooks spell out their engine calls.
    type GoStart = NonNullable<PluginState['ledger']['goStart']>
    type Ran = { exitCode: number; stdout: string }
    const TAKE_OVER = '--take-over'
    const NEW_THREAD = '--new-thread'
    const goTarget = (args: string | undefined): { target: string; takeOver: boolean; newThread?: true } => {
      const words = (args ?? '').trim().split(/\s+/)
      const given = words.filter(word => word !== NEW_THREAD).join(' ')
      const takeOver = given.endsWith(` ${TAKE_OVER}`)
      return { target: takeOver ? given.slice(0, -TAKE_OVER.length).trim() : given, takeOver, ...(words.includes(NEW_THREAD) ? { newThread: true as const } : {}) }
    }
    const goArgs = (target: string, ledger: string | undefined, lines: string[]): string => [`task: ${target}`, `ledger: ${ledger ?? 'none'}`, ...lines].join('\n')
    const ownSlug = (lookup: Ran): string | undefined => {
      const listed: { own?: boolean; ledgers?: { slug: string }[] } = lookup.exitCode === 0 ? JSON.parse(lookup.stdout) : {}
      return listed.own === true ? listed.ledgers?.[0]?.slug : undefined
    }
    const stopArgs = (stop: NonNullable<Extract<GoStart, { phase: 'start' }>['stop']>, target: string, ledger: string | undefined) =>
      'text' in stop ? stop : { args: goArgs(target, ledger, stop.lines) }
    const stoppedArgs = (run: GoStart, target: string, ledger: string | undefined, stopped: Ran) => {
      const retry = run.phase === 'stopped' && run.retry !== undefined ? [`retry: ${run.retry}`] : []
      return { args: goArgs(target, ledger, [`needs-operator: ${JSON.parse(stopped.stdout).error}`, ...retry]) }
    }
    const goArgv = (target: string, sessionId: string, takeOver: boolean): string[] => [BIN, 'go', target, '--session', sessionId, ...(takeOver ? [TAKE_OVER] : []), '--json']
    const isStarted = (go: Ran): boolean => go.exitCode === 0 && JSON.parse(go.stdout).main === '/repo'
    const repoOf = (lookup: Ran): { repo?: string } => {
      const { repo }: { repo?: string } = lookup.exitCode === 0 ? JSON.parse(lookup.stdout) : {}
      return repo === undefined ? {} : { repo }
    }
    const handedOff = (go: Ran): { slug: string; repo: string } | undefined => {
      const answer: { status?: string; slug?: string; repo?: string } = go.exitCode === 0 ? JSON.parse(go.stdout) : {}
      return answer.status === 'started' && answer.slug !== undefined && answer.repo !== undefined ? { slug: answer.slug, repo: answer.repo } : undefined
    }
    /** What the ledger mod says of a go that found another start of the task under way (threadStartMessage). */
    const underWay = (go: Ran): string | undefined => {
      const answer: { status?: string; slug?: string; repo?: string; host?: string } = go.exitCode === 0 ? JSON.parse(go.stdout) : {}
      return answer.status === 'starting' ? `Another start of ${answer.slug}@${answer.repo} is under way on ${answer.host}, so nothing new started. This session stays as it is and claimed nothing.` : undefined
    }

    on('command.run', { command: 'ledger:go' }, async ($, e, next) => {
      const { target, takeOver, newThread } = goTarget(e.args)
      const sessionId = await $.session.id()
      const lookup = await $.process.run([BIN, 'session', await $.session.cwd(), '--json'], {}).catch(() => NOT_RUN)
      const ledger = ownSlug(lookup)
      if (lookup.exitCode === 6) {
        await $.state.set({ plugin: 'ledger', key: 'goStart' }, { phase: 'stopped', sessionId, target })
        const { value: run } = await $.state.get({ plugin: 'ledger', key: 'goStart' })
        return next({ ...e, args: stoppedArgs(run ?? { phase: 'stopped', sessionId, target }, target, undefined, lookup).args })
      }
      await $.state.set({ plugin: 'ledger', key: 'goStart' }, { phase: 'start', sessionId, target, ownTask: ledger === target, takeOver, ...(newThread ? { newThread } : {}) })
      const { value: start } = await $.state.get({ plugin: 'ledger', key: 'goStart' })
      if (start?.phase === 'start' && start.stop !== undefined) {
        const stopped = stopArgs(start.stop, target, ledger)
        return 'text' in stopped ? stopped : next({ ...e, args: stopped.args })
      }
      const { value: begun } = await $.state.get({ plugin: 'ledger', key: 'sessionStart' })
      const typed = begun?.interactive === false ? { typed: true as const } : {}
      const go = await $.process.run(goArgv(target, sessionId, takeOver), {}).catch(() => NOT_RUN)
      if (go.exitCode === 6) {
        await $.state.set({ plugin: 'ledger', key: 'goStart' }, { phase: 'stopped', sessionId, target })
        const { value: run } = await $.state.get({ plugin: 'ledger', key: 'goStart' })
        return next({ ...e, args: stoppedArgs(run ?? { phase: 'stopped', sessionId, target }, target, ledger, go).args })
      }
      const handed = handedOff(go)
      if (handed !== undefined) {
        await $.state.set({ plugin: 'ledger', key: 'goStart' }, { phase: 'handedOff', sessionId, target, ...handed })
        return { text: `Started ${handed.slug}@${handed.repo} in a new T3 thread.` }
      }
      const starting = underWay(go)
      if (starting !== undefined) return { text: starting }
      if (isStarted(go)) await $.state.set({ plugin: 'ledger', key: 'armed' }, { mode: 'go', slug: target, sessionId, ...typed, ...repoOf(lookup) })
      else if (go.exitCode === 2) await $.state.set({ plugin: 'ledger', key: 'armed' }, { mode: 'go', slug: target, sessionId, ...typed, isNew: true, main: '/repo' })
      else return { text: `Could not start task ${target}.` }
      return next({ ...e, args: goArgs(target, ledger, 'typed' in typed ? continueTyped(target) : []) })
    })
    on('command.run', { command: 'ledger:quick' }, async ($, e, next) => {
      const run = { sessionId: await $.session.id(), request: (e.args ?? '').trim(), cwd: await $.session.cwd() }
      await $.state.set({ plugin: 'ledger', key: 'quickStart' }, run)
      const { value } = await $.state.get({ plugin: 'ledger', key: 'quickStart' })
      const stop = value?.stop
      if (stop === undefined) return next(e)
      return 'text' in stop ? { text: stop.text } : next({ ...e, args: [`request: ${run.request}`, ...stop.lines].join('\n') })
    })
    on('command.run', { command: 'ledger:next' }, async ($, e, next) => {
      const worktree = await $.session.cwd()
      const slug = folderName(worktree)
      const { value: start } = await $.state.get({ plugin: 'ledger', key: 'sessionStart' })
      const typed = start?.interactive === false ? { typed: true as const } : {}
      await $.state.set({ plugin: 'ledger', key: 'armed' }, { mode: 'next', slug, previous: { slug, worktree }, ...typed })
      return next({ ...e, args: 'typed' in typed ? continueTyped(slug).join('\n') : '' })
    })
    on('command.run', { command: 'ledger:retire' }, async ($, e) => ({
      text: shown(await $.process.run([BIN, 'task', 'retire', ...words(e.args)], {}).catch(() => NOT_RUN)),
    }))
    on('command.run', { command: 'ledger:help' }, async () => ({ text: CORE_HELP }))
    on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
      const asked = await next(e)
      const byOperator = e.agentId === undefined && e.answers === undefined
      const answers = asked.deny !== undefined || asked.isError === true || asked.result.afkTimeoutMs !== undefined ? [] : Object.values<unknown>(asked.result.answers)
      const labels = ['Save, clear and continue', 'Save, clear and continue (Recommended)']
      const picked = answers.some(answer => typeof answer === 'string' && labels.some(label => `, ${answer}, `.includes(`, ${label}, `)))
      await $.state.set({ plugin: 'ledger', key: 'clearApproved' }, byOperator && picked)
      return asked
    })
    on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
      // As the ledger mod answers a command it answers by text alone: a result, with the text as context.
      if (e.skill === 'ledger:help') return { result: { success: true, commandName: 'ledger:help', status: 'inline' as const }, context: [CORE_HELP] }
      if (e.skill === 'ledger:retire') return { deny: shown(await $.process.run([BIN, 'task', 'retire', ...words(e.args)], {}).catch(() => NOT_RUN)) }
      if (e.skill === 'ledger:next') {
        const { value: approved } = await $.state.get({ plugin: 'ledger', key: 'clearApproved' })
        if (approved !== true) return { deny: '/ledger:next runs only when the operator types it, or right after the operator picks "Save, clear and continue".' }
        await $.state.set({ plugin: 'ledger', key: 'clearApproved' }, false)
        return next(e)
      }
      if (e.skill === 'ledger:quick') {
        if (e.agentId !== undefined) return { deny: 'Only the main session can start quick work with /ledger:quick.' }
        const run = { sessionId: await $.session.id(), request: (e.args ?? '').trim(), cwd: await $.session.cwd() }
        await $.state.set({ plugin: 'ledger', key: 'quickStart' }, run)
        const { value } = await $.state.get({ plugin: 'ledger', key: 'quickStart' })
        const stop = value?.stop
        if (stop === undefined) return next(e)
        if ('lines' in stop) return next({ ...e, args: [`request: ${run.request}`, ...stop.lines].join('\n') })
        return { result: { success: true, commandName: 'ledger:quick', status: 'inline' as const }, context: [stop.text] }
      }
      if (e.skill !== 'ledger:go') return next(e)
      if (e.agentId !== undefined) return { deny: 'Only the main session can switch tasks with /ledger:go.' }
      if (/^(task|ledger):/.test(e.args ?? '')) return { deny: '/ledger:go takes a task slug.' }
      const { target, takeOver, newThread } = goTarget(e.args)
      const sessionId = await $.session.id()
      const lookup = await $.process.run([BIN, 'session', await $.session.cwd(), '--json'], {}).catch(() => NOT_RUN)
      const ledger = ownSlug(lookup)
      if (lookup.exitCode === 6) {
        await $.state.set({ plugin: 'ledger', key: 'goStart' }, { phase: 'stopped', sessionId, target })
        const { value: run } = await $.state.get({ plugin: 'ledger', key: 'goStart' })
        return next({ ...e, args: stoppedArgs(run ?? { phase: 'stopped', sessionId, target }, target, undefined, lookup).args })
      }
      await $.state.set({ plugin: 'ledger', key: 'goStart' }, { phase: 'start', sessionId, target, ownTask: ledger === target, takeOver, ...(newThread ? { newThread } : {}) })
      const { value: start } = await $.state.get({ plugin: 'ledger', key: 'goStart' })
      if (start?.phase === 'start' && start.stop !== undefined) {
        const stopped = stopArgs(start.stop, target, ledger)
        return 'text' in stopped ? { deny: stopped.text } : next({ ...e, args: stopped.args })
      }
      const go = await $.process.run(goArgv(target, sessionId, takeOver), {}).catch(() => NOT_RUN)
      if (go.exitCode === 6) {
        await $.state.set({ plugin: 'ledger', key: 'goStart' }, { phase: 'stopped', sessionId, target })
        const { value: run } = await $.state.get({ plugin: 'ledger', key: 'goStart' })
        return next({ ...e, args: stoppedArgs(run ?? { phase: 'stopped', sessionId, target }, target, ledger, go).args })
      }
      const handed = handedOff(go)
      if (handed !== undefined) {
        await $.state.set({ plugin: 'ledger', key: 'goStart' }, { phase: 'handedOff', sessionId, target, ...handed })
        return { deny: `Started ${handed.slug}@${handed.repo} in a new T3 thread.` }
      }
      if (!isStarted(go)) return { deny: `Could not start task ${target}.` }
      await $.state.set({ plugin: 'ledger', key: 'armed' }, { mode: 'go', slug: target, sessionId, ...repoOf(lookup) })
      return next({ ...e, args: goArgs(target, ledger, []) })
    }).catch(async ($, e, next) => (next.called ? next(e) : { deny: `The ledger check failed: ${next.error.message ?? next.error.kind}` }))
    on('turn.complete', async ($, e, next) => {
      if (e.agentId !== undefined) return next(e)
      await $.state.set({ plugin: 'ledger', key: 'clearApproved' }, false).catch(() => undefined)
      const { value } = await $.state.get({ plugin: 'ledger', key: 'armed' })
      if (!value) {
        if (e.reason !== 'answer') return next(e)
        const sessionId = await $.session.id()
        const cwd = await $.session.cwd()
        const { value: claim } = await $.state.get({ plugin: 'ledger', key: 'claimedTask' })
        const title = cwd.includes('/.claude/worktrees/') ? folderName(cwd) : claim?.sessionId === sessionId ? claim.slug : undefined
        const { value: last } = await $.state.get({ plugin: 'ledger', key: 'titled' })
        if (title !== undefined && (last?.sessionId !== sessionId || last.title !== title)) {
          await $.command.run({ command: 'rename', args: title })
          await $.state.set({ plugin: 'ledger', key: 'titled' }, { sessionId, title })
        }
        return next(e)
      }
      await $.state.set({ plugin: 'ledger', key: 'armed' }, { ...value, phase: 'complete' }).catch(() => undefined)
      await $.state.set({ plugin: 'ledger', key: 'armed' }, null).catch(() => undefined)
      const typed = (value.mode === 'next' || value.mode === 'go') && value.typed === true
      if (typed || e.reason !== 'answer') return next(e)
      await $.command.run({ command: 'clear' })
      return next(e)
    })
  },
}

/**
 * Stands for the engine's part in a mod's own `$.mcp.call(server, tool, args)`: it first runs the `tool.call` hooks of
 * `mcp__<server>__<tool>`, with the call's args and no agentId, as the model's call of that tool would. A deny there is
 * the call's deny, which the engine throws at the caller as a HooksError; else the call goes on to the server.
 */
export const MCP_TOOL_HOOKS: { name: string; tier: 'user'; register: Register } = {
  name: 'mcp-tool-hooks',
  tier: 'user',
  register: on => {
    // While a call is routed, the innermost tool.call answer stands for the server's, which the mcp.call then asks.
    let routing = 0
    on('mcp.call', async ($, e, next) => {
      routing++
      const hooked = await $.tool.call({ tool: `mcp__${e.server}__${e.tool}`, ...e.args }).finally(() => routing--)
      return hooked.deny === undefined ? next(e) : { deny: hooked.deny }
    })
    on('tool.call', async ($, e, next) => (routing > 0 && e.tool.startsWith('mcp__') ? { result: {} } : next(e)))
  },
}

/**
 * The engine around the two mods. `replies` are keyed by the arguments after bin/ledger, joined by spaces; any other call
 * is refused, but `dispatch account <host>`, which answers as with no pool of Claude accounts. `events` records, in
 * order, each /clear, /rename, prompt submit and ui.log line, and each T3 thread rename as
 * `t3: <title>` for the calling thread, or as `t3 <threadId>: <title>`, with `@<environmentId>` when the rename names one,
 * for a thread it names. `titles` holds the title T3 shows for each thread, which t3_thread_read answers and each rename
 * that works changes: by its id, `<id>@<environmentId>` for a thread named with its environment, and the calling thread
 * under `thread`; a thread it holds no title for is one T3 does not know. `organized` records each T3 settle or unsettle, as
 * `settle <threadId>`, or the bare action for the calling thread, followed by ` on <environmentId>` when the call names
 * one. `armed` records each arm the ledger mod writes, and `completed` each arm it completes at a turn end, as ledger-t3
 * hands it on; `clearApprovals` each value the ledger mod writes to `clearApproved`. With no `t3`, the session runs outside
 * T3 Code: there is no t3-code server to call. In T3, t3_thread_list names `thread`, THREAD unless given, as the calling
 * thread, and answers with an error where `t3` fails; with `here` and no `machines`, t3_environment_links names `here` as
 * this machine's environment, with no links. A mod's own
 * t3_thread_send is refused unless `send` says T3 queues it or answers it with an error. `machines` gives
 * the linked T3 environments the t3-code server answers with; `t3Calls` records those calls, `mcpCalls` every MCP call, to
 * any server, answered or denied, `launches` each launch, and `sends` each t3_thread_send, which never answers with
 * `sendHangs`.
 * `files` are the files fs.read finds, by path, which fs.stat calls files, fs.write writes, fs.rename moves, fs.remove
 * deletes and fs.list lists, by folder; fs.exists finds each of them and each folder that holds one. The settle queue
 * under `home` is a folder of them. With `renameFails`,
 * each fs.rename is refused with that error. `missing` are folders
 * fs.stat does not find, where no process starts and no file is written. `folderKind` is the kind fs.stat answers for any
 * other path; 'directory' unless given. With `home`, env.get answers it for HOME, and with `threadEnv` for T3CODE_THREAD_ID,
 * which T3 sets for a session that runs in a thread. With `cwdRefused`, session.cwd is refused with that error; with
 * `cwdHangs` it never answers.
 * `failState` names the ledger-t3 state keys whose write of a value, not of null, is refused.
 */
export function world(
  on: On,
  replies: Record<string, Reply>,
  {
    cwd: startCwd,
    t3,
    thread = THREAD,
    listedAs,
    send,
    machines,
    files = {},
    missing = [],
    folderKind = 'directory',
    sendHangs = false,
    failState = [],
    home,
    threadEnv,
    renameFails,
    cwdRefused,
    cwdHangs,
    here,
    titles = {},
  }: {
    cwd: string
    t3?: 'renames' | 'fails'
    thread?: string | null
    listedAs?: 'text'
    send?: 'queues' | 'errors' | { error: string; structuredContent?: Record<string, unknown> }
    machines?: FakeMachines
    files?: Record<string, string>
    missing?: string[]
    folderKind?: string
    sendHangs?: boolean
    failState?: string[]
    home?: string
    threadEnv?: string
    renameFails?: string
    cwdRefused?: string
    cwdHangs?: boolean
    here?: string
    titles?: Record<string, string>
  },
) {
  let cwd = startCwd
  let sessionId = 'session-1'
  const calls: string[][] = []
  const timeouts: Record<string, number | undefined> = {}
  const runs: string[][] = []
  const events: string[] = []
  const organized: string[] = []
  const armed: unknown[] = []
  const completed: unknown[] = []
  const clearApprovals: boolean[] = []
  const t3Calls: { tool: string; args: Record<string, unknown> }[] = []
  const mcpCalls: { server: string; tool: string; args: Record<string, unknown> }[] = []
  const launches: Record<string, unknown>[] = []
  const sends: Record<string, unknown>[] = []
  const skills: { skill: string; args?: string }[] = []
  const reminders: string[] = []
  const holds = new Map<string, Promise<void>>()
  const setups = new Map<string, ProjectSetup>()
  let markdown: { command: string; args?: string } | undefined
  let worktreeAnswer: { deny?: string; isError?: true } = {}
  let questionAnswer: { answers: Record<string, string> } = { answers: {} }
  let beforeAnswer: (() => Promise<void>) | undefined
  let whileSettling: ((threadId: string) => Promise<void>) | undefined

  const queueSettle = (...entries: SettleEntry[]): void => {
    if (home === undefined) throw new Error('the settle queue needs a home folder')
    for (const entry of entries) files[settleEntryFile(home, entry)] = JSON.stringify(entry)
  }

  const titleKey = ({ threadId, environmentId }: Record<string, unknown>): string =>
    typeof threadId !== 'string' ? String(thread) : typeof environmentId === 'string' ? `${threadId}@${environmentId}` : threadId

  on('session.cwd', async () => {
    if (cwdHangs === true) await new Promise<never>(() => {})
    return cwdRefused === undefined ? { value: cwd } : { deny: cwdRefused }
  })
  on('session.id', async () => ({ value: sessionId }))
  on('session.start', async (_, e) => ({ cwd: e.cwd }))
  on('process.run', async (_, e) => {
    const [program = '', ...args] = e.argv
    runs.push(e.argv)
    if (!program.endsWith('/bin/ledger')) return { deny: `not bin/ledger: ${JSON.stringify(e.argv)}` }
    const folder = e.init?.cwd
    if (folder !== undefined && missing.includes(folder)) return { deny: `ENOENT: no such file or directory, posix_spawn '${folder}'` }
    calls.push(args)
    timeouts[args.join(' ')] = e.init?.timeoutMs
    const liveFallback = args.length === 4 && args[0] === 'dispatch' && args[1] === 'live' && args[3] === '--json' ? replies['dispatch live *'] : undefined
    const noPool = args.length === 4 && args[0] === 'dispatch' && args[1] === 'account' && args[3] === '--json' ? done({ host: args[2] }) : undefined
    const reply = replies[args.join(' ')] ?? liveFallback ?? remoteStartReply(args, setups) ?? reserveReply(args) ?? noPool ?? { deny: `no reply for: ledger ${args.join(' ')}` }
    if (args[0] === 'dispatch' && args[1] === 'pick') for (const [host, setup] of pickedSetups(reply)) setups.set(host, setup)
    const held = holds.get(args.join(' '))
    holds.delete(args.join(' '))
    await held
    if ('deny' in reply) return reply
    if (reply.queues !== undefined) queueSettle(...reply.queues)
    return { value: reply.value }
  })
  on('state.set', async (_, e, next) => {
    if (e.plugin === 'ledger-t3' && failState.includes(e.key) && e.value !== null) return { deny: `state ${e.key} is down` }
    if (e.plugin === 'ledger' && e.key === 'armed' && e.value !== null) ('phase' in e.value ? completed : armed).push(e.value)
    if (e.plugin === 'ledger' && e.key === 'clearApproved') clearApprovals.push(e.value)
    return next(e)
  })
  // Each file call is counted, for settled: a drain's file steps make no process run or MCP call.
  let fsCalls = 0
  on('fs.stat', async (_, e) => {
    fsCalls += 1
    return missing.includes(e.path)
      ? { deny: `ENOENT: no such file or directory, stat '${e.path}'` }
      : { value: { kind: e.path in files ? 'file' : folderKind, size: 0, mtimeMs: 0, isLink: false } }
  })
  on('fs.read', async (_, e) => {
    fsCalls += 1
    const text = files[e.path]
    return text === undefined ? { deny: `ENOENT: no such file or directory, open '${e.path}'` } : { value: text }
  })
  on('fs.exists', async (_, e) => {
    fsCalls += 1
    return { value: e.path in files || Object.keys(files).some(file => file.startsWith(`${e.path}/`)) }
  })
  on('fs.write', async (_, e) => {
    fsCalls += 1
    if (missing.includes(e.path.slice(0, e.path.lastIndexOf('/')))) return { deny: `ENOENT: no such file or directory, open '${e.path}'` }
    files[e.path] = e.text
    return { value: undefined }
  })
  on('fs.rename', async (_, e) => {
    fsCalls += 1
    if (renameFails !== undefined) return { deny: renameFails }
    const text = files[e.from]
    if (text === undefined) return { deny: `ENOENT: no such file or directory, rename '${e.from}' -> '${e.to}'` }
    delete files[e.from]
    files[e.to] = text
    return { value: undefined }
  })
  on('fs.list', async (_, e) => {
    fsCalls += 1
    const inside = Object.keys(files).filter(file => file.startsWith(`${e.path}/`) && !file.slice(e.path.length + 1).includes('/'))
    if (inside.length === 0) return { deny: `ENOENT: no such file or directory, scandir '${e.path}'` }
    return { value: inside.map(file => ({ name: file.slice(e.path.length + 1), kind: 'file' as const, size: files[file]?.length ?? 0, isLink: false })) }
  })
  on('fs.remove', async (_, e) => {
    fsCalls += 1
    delete files[e.path]
    return { value: undefined }
  })
  if (home !== undefined || threadEnv !== undefined) {
    on('env.get', async (_, e) => ({ value: e.name === 'HOME' ? home : e.name === 'T3CODE_THREAD_ID' ? threadEnv : undefined }))
  }
  for (const command of ['ledger:go', 'ledger:next', 'ledger:quick']) {
    on('command.run', { command }, async (_, e) => {
      markdown = { command, args: e.args }
      return { text: '' }
    })
  }
  on('tool.call', { tool: 'EnterWorktree' }, async (_, e) => {
    if (worktreeAnswer.deny !== undefined) return { deny: worktreeAnswer.deny }
    if (worktreeAnswer.isError) return { isError: true, result: {} }
    if (e.path !== undefined) cwd = e.path
    return { result: { worktreePath: cwd } }
  })
  // Stands for the Skill tool, which expands the command's markdown.
  on('tool.call', { tool: 'Skill' }, async (_, e) => {
    skills.push({ skill: e.skill, args: e.args })
    return { result: {} }
  })
  on('tool.call', { tool: 'AskUserQuestion' }, async (_, e) => {
    const act = beforeAnswer
    beforeAnswer = undefined
    await act?.()
    return { result: { questions: e.questions, ...questionAnswer } }
  })
  on('command.run', { command: 'clear' }, async () => {
    events.push('clear')
    return { text: '' }
  })
  on('command.run', { command: 'rename' }, async (_, e) => {
    events.push(`rename: ${e.args}`)
    return { text: '' }
  })
  on('prompt.submit', async (_, e) => {
    events.push(`submit: ${e.text}`)
    reminders.push(...(e.context ?? []))
    return { text: '' }
  })
  on('skill.prompt', async (_, e) => ({ text: e.text }))
  on('mcp.call', async (_, e) => {
    mcpCalls.push({ server: e.server, tool: e.tool, args: e.args })
    if ((t3 === undefined && machines === undefined) || e.server !== 't3-code') return { deny: `no MCP server ${e.server}` }
    if (e.tool === 't3_thread_send') {
      sends.push(e.args)
      if (sendHangs) return new Promise<never>(() => {})
    }
    if (e.tool === 't3_environment_links' && machines === undefined && here !== undefined) {
      const links = { environmentId: here, links: [] }
      return { value: { content: [{ type: 'text', text: JSON.stringify(links) }], structuredContent: links, isError: false } }
    }
    if (e.tool === 't3_thread_read') {
      const title = titles[titleKey(e.args)]
      if (title === undefined) return { value: { content: [{ type: 'text', text: JSON.stringify({ code: 'not_found', message: 'no such thread' }) }], isError: true } }
      const read = { thread: { threadId: e.args.threadId, title }, recentRuns: [], items: [], nextPosition: null, hasMore: false }
      return { value: { content: [{ type: 'text', text: JSON.stringify(read) }], structuredContent: read, isError: false } }
    }
    if (machines !== undefined && MACHINE_TOOLS.has(e.tool)) {
      t3Calls.push({ tool: e.tool, args: e.args })
      if (e.tool === 't3_thread_launch') launches.push(e.args)
      const unanswered = e.tool === 't3_thread_launch' ? machines.unansweredLaunch : undefined
      if (unanswered !== undefined) {
        const times = (unanswered.times ?? 1) - 1
        if (times === 0) delete machines.unansweredLaunch
        else machines.unansweredLaunch = { ...unanswered, times }
        if (unanswered.started) startTitled(machines, e.args)
        return { deny: unanswered.error }
      }
      if (e.tool === 't3_thread_launch' && machines.launch !== undefined && 'unanswered' in machines.launch) return { deny: machines.launch.unanswered }
      if (e.tool === 't3_thread_launch' && machines.launch !== undefined && 'malformed' in machines.launch) return { value: { content: [{ type: 'text', text: machines.launch.malformed }], isError: false } }
      return { value: machineAnswer(machines, e.tool, e.args) }
    }
    if (e.tool === 't3_thread_organize' && (e.args.action === 'settle' || e.args.action === 'unsettle')) {
      const target = e.args.threadId === undefined ? e.args.action : `${e.args.action} ${e.args.threadId}`
      organized.push('environmentId' in e.args ? `${target} on ${String(e.args.environmentId)}` : target)
      if (e.args.action === 'settle' && typeof e.args.threadId === 'string') await whileSettling?.(e.args.threadId)
      return { value: { content: [], isError: t3 === 'fails' } }
    }
    if (e.tool === 't3_thread_list') {
      const listed = { projectId: 'project-1', currentThreadId: thread, threads: [], nextCursor: null, total: 0 }
      const content = [{ type: 'text', text: JSON.stringify(listed) }]
      return { value: listedAs === 'text' ? { content, isError: t3 === 'fails' } : { content, structuredContent: listed, isError: t3 === 'fails' } }
    }
    if (e.tool === 't3_thread_send' && send !== undefined) {
      const content = typeof send === 'object' ? [{ type: 'text', text: send.error }] : []
      const structured = typeof send === 'object' && send.structuredContent !== undefined ? { structuredContent: send.structuredContent } : {}
      return { value: { content, ...structured, isError: send !== 'queues' } }
    }
    if (e.tool !== 't3_thread_update' || e.args.action !== 'rename') return { deny: `unexpected T3 call: ${e.tool} ${JSON.stringify(e.args)}` }
    const { threadId, environmentId } = e.args
    const other = typeof threadId === 'string' ? ` ${threadId}${typeof environmentId === 'string' ? `@${environmentId}` : ''}` : ''
    events.push(`t3${other}: ${e.args.title}`)
    if (t3 !== 'fails') titles[titleKey(e.args)] = String(e.args.title)
    return { value: { content: [], isError: t3 === 'fails' } }
  })
  on('ui.log', async (_, e) => {
    events.push(`log: ${e.text}`)
    return { value: undefined }
  })
  on('turn.complete', async () => ({ text: '' }))

  return {
    /** Each bin/ledger call, as the argument list after bin/ledger. */
    calls,
    /** The timeout of the last bin/ledger call of each argument list, joined by spaces; undefined for the default one. */
    timeouts,
    /** Each process the hook asked to run, bin/ledger or not, as its full argv. */
    runs,
    events,
    organized,
    armed,
    completed,
    clearApprovals,
    t3Calls,
    mcpCalls,
    launches,
    sends,
    skills,
    /** Each context block a prompt submit carried for the model. */
    reminders,
    titles,
    /**
     * Waits for the work the hooks go on with after they return, as the thread titles and the settle drain: until no
     * process, MCP call or file call has come for a few turns of the event loop. The fakes answer at once, so a turn holds
     * many calls.
     */
    settled: async () => {
      for (let quiet = 0, seen = -1; quiet < 3; ) {
        await new Promise(resolve => setTimeout(resolve, 0))
        const now = runs.length + mcpCalls.length + fsCalls
        quiet = now === seen ? quiet + 1 : 0
        seen = now
      }
    },
    markdown: () => markdown,
    answerEnterWorktree: (answer: typeof worktreeAnswer) => {
      worktreeAnswer = answer
    },
    answerQuestion: (answer: typeof questionAnswer) => {
      questionAnswer = answer
    },
    /** Runs `act` while the next question box is open, before the operator answers it. */
    beforeAnswer: (act: () => Promise<void>) => {
      beforeAnswer = act
    },
    /** Makes `$.session.cwd()` answer `folder`, as EnterWorktree moves the session. */
    enterWorktree: (folder: string) => {
      cwd = folder
    },
    /** Makes `$.session.id()` answer `id`, as a /clear does. */
    newSession: (id: string) => {
      sessionId = id
    },
    reply: (args: string, reply: Reply) => {
      replies[args] = reply
    },
    /** Adds `entries` to the settle queue under `home`, as a retire or abandon does once it deleted the active ledger. */
    queueSettle,
    /** Runs `act` during each settle T3 answers, before it answers, with the thread it settles. */
    whileSettling: (act: (threadId: string) => Promise<void>) => {
      whileSettling = act
    },
    /** Holds the next `bin/ledger <args>`, answered as the store was when it ran, until the returned function lets it go. */
    hold: (args: string): (() => void) => {
      let release = () => {}
      holds.set(args, new Promise<void>(resolve => (release = resolve)))
      return () => release()
    },
  }
}

export type FakeProject = {
  id: string
  repositoryIdentity: { canonicalKey: string } | null
  workspaceRoot?: string
  title?: string | null
  projectIcon?: Record<string, unknown> | null
  faviconPath?: string | null
}
export type FakeProjectPage = { projects: FakeProject[]; nextCursor: unknown } | { error: string }

const REPO = 'github.com/me/repo'

/** The setup `ledger dispatch pick` gives for the checkout `workspaceRoot` of the repo `key`: no clone, titled after the repo. */
export const setupAt = (workspaceRoot: string, key = REPO) => ({ repoKey: key, repoKeys: [key], workspaceRoot, clone: false, title: 'repo' })

/** A project T3 lists of the repo `key` whose root is `workspaceRoot`. */
export const projectAt = (id: string, workspaceRoot: string, key = REPO): FakeProject => ({ id, repositoryIdentity: { canonicalKey: key }, workspaceRoot })
export type FakeThread = { threadId: string; title?: string; status: string; updatedAt: string; blockedOnThreadWait?: boolean; relationshipToParent?: string }

export const threadLink = (environment: string, { threadId, title = threadId }: FakeThread): string => `[${title}](t3-thread://v2/${environment}/${threadId})`

/**
 * What the t3-code server knows of the machines: this one's environment `here`, the `links` to the others, and per
 * environment id the threads running there and its projects. `projectPages` lists an environment's projects in pages
 * instead, keyed by the integer cursor that asks for each, as real T3 takes it; the first page, asked with no cursor, is
 * under 0. `launch` is what a thread launch answers; an error by default, with `unanswered`, no answer at all, as when the
 * call times out, and with `malformed`, that text and no JSON object. `linksError` makes t3_environment_links fail.
 * `threads` are the threads a full, unsettled list of an environment pages through, at most `threadPageSize` a page, with
 * `currentThread` as the calling thread. `threadListFails` makes an environment's list fail from the page that starts at
 * `atCursor`, 0 being the first. `pending` is, by environment id, then thread id, what t3_pending_request `list` answers
 * and what `read` answers by request id, or the error `list` fails with; a thread with none lists `{requestIds: []}`.
 * `clone`, `create` and `update` are what t3_project_clone, t3_project_create and t3_project_update answer in place of their
 * default. `folders` are the folders that exist, by environment id, then path, each with the repo key of its checkout, or
 * null for a folder that holds no repo. By default a clone works and adds its folder, create makes the project `p-created`
 * of a folder that exists and fails for any other, and update and t3_project_delete work. As real T3 does, create answers
 * with no repositoryIdentity, the new project joins the list, and t3_project_read answers a listed project with its
 * identity; the first `identityLag` reads answer it with none, as T3 fills it in a moment later, and `read` makes each
 * read fail. `unansweredLaunch` makes the next thread launch, or the next `times` of them, get no answer, as when its
 * call times out: the call fails with `error`, and with `started` T3 starts the thread all the same, created now.
 * `titled` are, by environment id, the threads a list by title searches, which such a started launch joins, at most
 * `titledPageSize` a page; `titledError` makes each list by title fail, and `titledWithoutCursor` answers it with no next
 * cursor at all.
 */
export type FakeMachines = {
  here: string
  links: { environmentId: string; label: string; status: string }[]
  busy: Record<string, number>
  projects: Record<string, FakeProject[]>
  projectPages?: Record<string, Record<number, FakeProjectPage>>
  launch?: { threadId: string; link: string } | { error: string } | { unanswered: string } | { malformed: string }
  linksError?: string
  threads?: Record<string, FakeThread[]>
  threadPageSize?: number
  threadListFails?: Record<string, { atCursor: number; message: string }>
  currentThread?: string
  pending?: Record<string, Record<string, { list: object; read?: Record<string, object> } | { listError: string }>>
  clone?: { error: string }
  create?: Record<string, unknown> | { error: string }
  update?: { error: string }
  folders?: Record<string, Record<string, string | null>>
  identityLag?: number
  read?: { error: string }
  unansweredLaunch?: { error: string; started: boolean; times?: number }
  titled?: Record<string, FakeTitledThread[]>
  titledPageSize?: number
  titledError?: string
  titledWithoutCursor?: true
}

/** A thread a list by title finds; T3 names its id, link and creation time, which a test may leave out as a broken answer would. */
export type FakeTitledThread = { threadId?: string; title: string; projectId: string; link?: string; createdAt?: string }

/** Adds the thread a launch with `args` started to the threads a list by title searches. */
function startTitled(machines: FakeMachines, args: Record<string, unknown>): void {
  const environment = String(args.environmentId)
  const thread = { threadId: `thread-${Object.values(machines.titled ?? {}).flat().length + 1}`, title: String(args.title), projectId: String(args.projectId) }
  const started = { ...thread, link: `t3://${environment}/${thread.threadId}`, createdAt: new Date().toISOString() }
  machines.titled = { ...machines.titled, [environment]: [...(machines.titled?.[environment] ?? []), started] }
}

const MACHINE_TOOLS = new Set([
  't3_environment_links',
  't3_thread_list',
  't3_project_list',
  't3_thread_launch',
  't3_pending_request',
  't3_project_clone',
  't3_project_create',
  't3_project_update',
  't3_project_delete',
  't3_project_read',
])
const BUSY_STATUSES = ['running', 'starting', 'preparing', 'queued']

function machineAnswer(machines: FakeMachines, tool: string, args: Record<string, unknown>): { content: { type: 'text'; text: string }[]; isError: boolean } {
  const answer = (value: object, isError = false) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }], isError })
  const environment = typeof args.environmentId === 'string' ? args.environmentId : machines.here
  switch (tool) {
    case 't3_environment_links':
      if (machines.linksError !== undefined) return answer({ code: 'unavailable', message: machines.linksError }, true)
      return answer({ environmentId: machines.here, links: machines.links, notListed: 'Link it in T3 settings.' })
    case 't3_thread_list': {
      if (typeof args.titleContains === 'string') {
        if (machines.titledError !== undefined) return answer({ code: 'internal_error', message: machines.titledError }, true)
        const { titleContains } = args
        const found = (machines.titled?.[environment] ?? []).filter(({ title, projectId }) => title.includes(titleContains) && projectId === args.projectId)
        const start = typeof args.cursor === 'number' ? args.cursor : 0
        const end = start + (machines.titledPageSize ?? Infinity)
        const page = { projectId: args.projectId, currentThreadId: null, threads: found.slice(start, end), total: found.length }
        return answer(machines.titledWithoutCursor ? page : { ...page, nextCursor: end < found.length ? end : null })
      }
      const threads = machines.threads?.[environment]
      const fullQuery = args.allProjects === true && args.includeSubagents === false && args.settled === false && args.statuses === undefined
      const start = typeof args.cursor === 'number' ? args.cursor : 0
      const fails = machines.threadListFails?.[environment]
      if (fails !== undefined && fullQuery && start >= fails.atCursor) return answer({ code: 'internal_error', message: fails.message }, true)
      if (threads !== undefined && fullQuery) {
        const end = start + Math.min(Number(args.limit), machines.threadPageSize ?? Infinity)
        const page = threads.slice(start, end).map(thread => ({
          projectId: 'p',
          title: thread.title ?? thread.threadId,
          link: threadLink(environment, thread),
          createdAt: thread.updatedAt,
          settled: false,
          snoozed: false,
          parentThreadId: thread.relationshipToParent === undefined ? null : 'parent',
          pullRequests: [],
          linkedPullRequest: null,
          blockedOnThreadWait: false,
          relationshipToParent: null,
          ...thread,
        }))
        return answer({ projectId: null, currentThreadId: machines.currentThread ?? null, threads: page, nextCursor: end < threads.length ? end : null, total: threads.length })
      }
      const busyQuery = args.allProjects === true && args.limit === 1 && JSON.stringify(args.statuses) === JSON.stringify(BUSY_STATUSES)
      if (!busyQuery || !(environment in machines.busy)) return answer({ code: 'invalid_request', message: `unexpected thread list: ${JSON.stringify(args)}` }, true)
      return answer({ projectId: null, currentThreadId: null, threads: [], nextCursor: null, total: machines.busy[environment] })
    }
    case 't3_pending_request': {
      const pending = typeof args.threadId === 'string' ? machines.pending?.[environment]?.[args.threadId] : undefined
      if (pending !== undefined && 'listError' in pending) return answer({ code: 'internal_error', message: pending.listError }, true)
      if (args.action === 'list') return answer(pending?.list ?? { requestIds: [] })
      const read = args.action === 'read' && typeof args.requestId === 'string' ? pending?.read?.[args.requestId] : undefined
      return read === undefined ? answer({ code: 'invalid_request', message: `unexpected pending request: ${JSON.stringify(args)}` }, true) : answer(read)
    }
    case 't3_project_list': {
      const pages = machines.projectPages?.[environment]
      if (pages === undefined) return answer({ projects: machines.projects[environment] ?? [], nextCursor: null })
      const cursor = args.cursor ?? 0
      const page = (typeof cursor === 'number' ? pages[cursor] : undefined) ?? { error: `no page for ${JSON.stringify(args)}` }
      return 'error' in page ? answer({ code: 'internal_error', message: page.error }, true) : answer(page)
    }
    case 't3_project_clone': {
      if (machines.clone !== undefined) return answer({ code: 'orchestration_error', message: machines.clone.error }, true)
      const key = String(args.remoteUrl).replace(/^https:\/\//, '').replace(/\.git$/, '')
      machines.folders = { ...machines.folders, [environment]: { ...machines.folders?.[environment], [String(args.destinationPath)]: key } }
      return answer({ destinationPath: args.destinationPath })
    }
    case 't3_project_create': {
      if (machines.create !== undefined) return 'error' in machines.create ? answer({ code: 'orchestration_error', message: machines.create.error }, true) : answer(machines.create)
      const folders = machines.folders?.[environment] ?? {}
      const root = String(args.workspaceRoot)
      if (!(root in folders)) return answer({ code: 'invalid_request', message: `workspace root does not exist: ${root}` }, true)
      const key = folders[root]
      const made = { id: 'p-created', title: String(args.title), workspaceRoot: root, repositoryIdentity: key === null || key === undefined ? null : { canonicalKey: key } }
      machines.projects = { ...machines.projects, [environment]: [...(machines.projects[environment] ?? []), made] }
      return answer({ ...made, repositoryIdentity: null })
    }
    case 't3_project_read': {
      if (machines.read !== undefined) return answer({ code: 'internal_error', message: machines.read.error }, true)
      const project = machines.projects[environment]?.find(({ id }) => id === args.projectId)
      if (project === undefined) return answer({ code: 'not_found', message: `no project ${String(args.projectId)}` }, true)
      if ((machines.identityLag ?? 0) === 0) return answer(project)
      machines.identityLag = (machines.identityLag ?? 0) - 1
      return answer({ ...project, repositoryIdentity: null })
    }
    case 't3_project_update':
      return machines.update === undefined ? answer({ id: args.projectId }) : answer({ code: 'invalid_request', message: machines.update.error }, true)
    case 't3_project_delete':
      machines.projects = { ...machines.projects, [environment]: (machines.projects[environment] ?? []).filter(({ id }) => id !== args.projectId) }
      return answer({ deleted: args.projectId })
    default: {
      const launch = machines.launch ?? { error: 'no launch in this test' }
      if ('unanswered' in launch) throw new Error(launch.unanswered)
      if ('malformed' in launch) throw new Error('a malformed launch answer is given before machineAnswer')
      return 'error' in launch ? answer({ code: 'orchestration_error', message: launch.error }, true) : answer({ ...launch, projectId: args.projectId, runId: null, status: null })
    }
  }
}

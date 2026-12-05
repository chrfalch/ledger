import type { On, Register } from 'claude-code'

/** Test kit: a fake `bin/ledger`, a fake T3 Code server, and a stub of the ledger mod that ledger-t3 builds on. */

type Ran = { exitCode: number; stdout: string; stderr: string; isStdoutTruncated: false; isStderrTruncated: false }
export type Reply = { value: Ran } | { deny: string }

export const ran = (exitCode: number, stdout: string, stderr = ''): Reply => ({
  value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false },
})

export const done = (fields: object): Reply => ran(0, JSON.stringify({ ok: true, ...fields }, null, 2))

export const refused = (error: string, exitCode = 1): Reply => ran(exitCode, JSON.stringify({ ok: false, error }, null, 2))

export const MAIN = '/repo'
export const worktreeOf = (slug: string, main = MAIN): string => `${main}/.claude/worktrees/${slug}`

export const task = (slug: string, title = slug) => ({ slug, title, main: MAIN, status: 'active', worktree: worktreeOf(slug), goal: '', next: '', current: null, finished: false })

/** `ledger session <folder> --json` for a session in the worktree of `own`, or in `folder` with no own ledger. */
export function session(folder: string, own?: ReturnType<typeof task>, others: ReturnType<typeof task>[] = []): Reply {
  return done({ folder, removed: false, main: MAIN, repo: 'repo', own: own !== undefined, ...(own === undefined ? {} : { title: own.title }), ledgers: own === undefined ? others : [own] })
}

export const sessionAt = (folder: string): string => `session ${folder} --json`

export const claimed = (slug: string, id = 'session-1'): Reply =>
  done({ slug, claim: { session: id, since: '2026-11-20T10:00:00Z', active: '2026-11-20T10:00:00Z' } })

export const started = (slug: string, main = MAIN): Reply => done({ slug, main, worktree: worktreeOf(slug, main), promoted: false, chain: [], warnings: [] })

export const turnEnd = { answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as const

export const sdkStart = { cwd: worktreeOf('epic'), surface: null, isInteractive: false } as const

export const terminalStart = { cwd: worktreeOf('epic'), surface: 'terminal', isInteractive: true } as const

/** The T3 Code thread the session runs in, as t3_thread_list names it. */
export const THREAD = 'thread-1'

/**
 * Stands for the ledger mod as ledger-t3 sees it: the state it writes, the commands it answers and the bin/ledger calls it
 * makes, each as the ledger mod makes them. `go <slug>` prompts claim; /ledger:go and /ledger:next arm the clear, typed when
 * no person was at the prompt; the turn end names the session after its task, or completes the arm, as the add-on contract
 * in the ledger mod's types says, and clears unless the completed arm continues elsewhere. The kit compiles `register`
 * again from its source, so it names nothing outside its own body.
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

    on('session.start', async ($, e, next) => {
      await $.state.set({ plugin: 'ledger', key: 'sessionStart' }, { sessionId: await $.session.id(), interactive: e.isInteractive })
      return next(e)
    })
    on('prompt.submit', async ($, e, next) => {
      const slug = e.command === undefined ? /^go\s+(\S+)$/.exec(e.text.trim())?.[1] : undefined
      if (slug !== undefined) {
        const sessionId = await $.session.id()
        const claim = await $.process.run([BIN, 'task', 'claim', slug, '--session', sessionId, '--json'], {}).catch(() => NOT_RUN)
        if (claim.exitCode === 0) await $.state.set({ plugin: 'ledger', key: 'claimedTask' }, { sessionId, slug })
      }
      return next(e)
    })
    on('command.run', { command: 'ledger:go' }, async ($, e, next) => {
      const slug = (e.args ?? '').trim()
      const sessionId = await $.session.id()
      const { value: start } = await $.state.get({ plugin: 'ledger', key: 'sessionStart' })
      const typed = start?.interactive === false ? { typed: true as const } : {}
      const go = await $.process.run([BIN, 'go', slug, '--session', sessionId, '--json'], {}).catch(() => NOT_RUN)
      if (go.exitCode === 0 && JSON.parse(go.stdout).main === '/repo') await $.state.set({ plugin: 'ledger', key: 'armed' }, { mode: 'go', slug, sessionId, ...typed })
      else if (go.exitCode === 2) await $.state.set({ plugin: 'ledger', key: 'armed' }, { mode: 'go', slug, sessionId, ...typed, isNew: true, main: '/repo' })
      else return { text: `Could not start task ${slug}.` }
      return next({ ...e, args: `task: ${slug}\nledger: none${'typed' in typed ? '\ncontinue: typed' : ''}` })
    })
    on('command.run', { command: 'ledger:next' }, async ($, e, next) => {
      const worktree = await $.session.cwd()
      const slug = folderName(worktree)
      const { value: start } = await $.state.get({ plugin: 'ledger', key: 'sessionStart' })
      const typed = start?.interactive === false ? { typed: true as const } : {}
      await $.state.set({ plugin: 'ledger', key: 'armed' }, { mode: 'next', slug, previous: { slug, worktree }, ...typed })
      return next({ ...e, args: 'typed' in typed ? 'continue: typed' : '' })
    })
    on('command.run', { command: 'ledger:retire' }, async ($, e) => ({
      text: shown(await $.process.run([BIN, 'task', 'retire', ...words(e.args)], {}).catch(() => NOT_RUN)),
    }))
    on('command.run', { command: 'ledger:help' }, async () => ({ text: CORE_HELP }))
    on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
      if (e.skill === 'ledger:help') return { deny: CORE_HELP }
      if (e.skill === 'ledger:retire') return { deny: shown(await $.process.run([BIN, 'task', 'retire', ...words(e.args)], {}).catch(() => NOT_RUN)) }
      return next(e)
    })
    on('turn.complete', async ($, e, next) => {
      if (e.agentId !== undefined) return next(e)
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
      await $.state.set({ plugin: 'ledger', key: 'armed' }, { ...value, phase: 'complete' })
      const { value: completed } = await $.state.get({ plugin: 'ledger', key: 'armed' })
      await $.state.set({ plugin: 'ledger', key: 'armed' }, null)
      const continuedElsewhere = completed !== null && completed !== undefined && 'continuedElsewhere' in completed && completed.continuedElsewhere === true
      if (continuedElsewhere || e.reason !== 'answer') return next(e)
      await $.command.run({ command: 'clear' })
      return next(e)
    })
  },
}

/**
 * The engine around the two mods. `replies` are keyed by the arguments after bin/ledger, joined by spaces; any other call
 * is refused. `events` records, in order, each /clear, /rename, prompt submit and ui.log line, and each T3 thread rename as
 * `t3: <title>`. `organized` records each T3 settle or unsettle, as `settle <threadId>`, or the bare action for the calling
 * thread. `armed` records each arm the ledger mod writes, and `completed` each arm it completes at a turn end, as ledger-t3
 * hands it on. With no `t3`, the session runs outside T3 Code: there is no t3-code server to call. In T3, t3_thread_list
 * names `thread`, THREAD unless given, as the calling thread, and answers with an error where `t3` fails.
 */
export function world(
  on: On,
  replies: Record<string, Reply>,
  { cwd: startCwd, t3, thread = THREAD, listedAs }: { cwd: string; t3?: 'renames' | 'fails'; thread?: string | null; listedAs?: 'text' },
) {
  let cwd = startCwd
  let sessionId = 'session-1'
  const calls: string[][] = []
  const events: string[] = []
  const organized: string[] = []
  const armed: unknown[] = []
  const completed: unknown[] = []
  let markdown: { command: string; args?: string } | undefined
  let worktreeAnswer: { deny?: string; isError?: true } = {}

  on('session.cwd', async () => ({ value: cwd }))
  on('session.id', async () => ({ value: sessionId }))
  on('session.start', async (_, e) => ({ cwd: e.cwd }))
  on('process.run', async (_, e) => {
    const [program = '', ...args] = e.argv
    if (!program.endsWith('/bin/ledger')) return { deny: `not bin/ledger: ${JSON.stringify(e.argv)}` }
    calls.push(args)
    return replies[args.join(' ')] ?? { deny: `no reply for: ledger ${args.join(' ')}` }
  })
  on('state.set', async (_, e, next) => {
    if (e.plugin === 'ledger' && e.key === 'armed' && e.value !== null) ('phase' in e.value ? completed : armed).push(e.value)
    return next(e)
  })
  for (const command of ['ledger:go', 'ledger:next']) {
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
  on('tool.call', { tool: 'Skill' }, async () => ({ result: {} }))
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
    return { text: '' }
  })
  on('skill.prompt', async (_, e) => ({ text: e.text }))
  on('mcp.call', async (_, e) => {
    if (t3 === undefined || e.server !== 't3-code') return { deny: `no MCP server ${e.server}` }
    if (e.tool === 't3_thread_organize' && (e.args.action === 'settle' || e.args.action === 'unsettle')) {
      organized.push(e.args.threadId === undefined ? e.args.action : `${e.args.action} ${e.args.threadId}`)
      return { value: { content: [], isError: t3 === 'fails' } }
    }
    if (e.tool === 't3_thread_list') {
      const listed = { projectId: 'project-1', currentThreadId: thread, threads: [], nextCursor: null, total: 0 }
      const content = [{ type: 'text', text: JSON.stringify(listed) }]
      return { value: listedAs === 'text' ? { content, isError: t3 === 'fails' } : { content, structuredContent: listed, isError: t3 === 'fails' } }
    }
    if (e.tool !== 't3_thread_update' || e.args.action !== 'rename' || 'threadId' in e.args) return { deny: `unexpected T3 call: ${e.tool} ${JSON.stringify(e.args)}` }
    events.push(`t3: ${e.args.title}`)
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
    events,
    organized,
    armed,
    completed,
    markdown: () => markdown,
    answerEnterWorktree: (answer: typeof worktreeAnswer) => {
      worktreeAnswer = answer
    },
    /** Makes `$.session.cwd()` answer `folder`, as EnterWorktree moves the session. */
    enterWorktree: (folder: string) => {
      cwd = folder
    },
    /** Makes `$.session.id()` answer `id`, as a /clear does. */
    newSession: (id: string) => {
      sessionId = id
    },
  }
}

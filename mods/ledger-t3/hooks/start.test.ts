import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { done, LEDGER, MAIN, MCP_TOOL_HOOKS, ran, refused, session, started, task, world, worktreeOf, type FakeMachines } from './fake-ledger.test-helper'
import { DISPATCH_NEW_THREAD_IN_T3 } from './instructions'

// LLP 0004: a start's first message, `go <slug>@<key> #start:<id>`, is sent only by `ledger task start`, from code; and a
// start on this machine goes through `ledger task start`, which opens the work thread itself, with no relayed /ledger:go.

const CWD = worktreeOf('epic')
const SESSION = `session ${CWD} --json`
const REPO_KEY = 'github.com/me/repo'
const KID = `kid@${REPO_KEY}`
const plugins = { plugins: [LEDGER, MCP_TOOL_HOOKS] }
const T3_LAUNCH = 'mcp__t3-code__t3_thread_launch'
const T3_SEND = 'mcp__t3-code__t3_thread_send'
const START_REFUSED = /Nothing was launched/

const machines = (fields: Partial<FakeMachines> = {}): FakeMachines => ({
  here: 'env-desk',
  links: [{ environmentId: 'env-mini', label: 'mini', status: 'reachable' }],
  busy: { 'env-desk': 2, 'env-mini': 0 },
  projects: {
    'env-desk': [{ id: 'p-desk', repositoryIdentity: { canonicalKey: REPO_KEY } }],
    'env-mini': [{ id: 'p-mini', repositoryIdentity: { canonicalKey: REPO_KEY } }],
  },
  ...fields,
})

/** A session in T3 whose T3 launches and Bash calls only record what would run. */
function guardWorld(on: On) {
  world(on, { 'dispatch live *': done({ file: '/home/.claude/ledger-live.json' }) }, { cwd: CWD, machines: machines() })
  const ran: string[] = []
  on('tool.call', { tool: T3_LAUNCH }, async (_, e) => {
    ran.push(`launch ${String(e.message)}`)
    return { result: {} }
  })
  on('tool.call', { tool: T3_SEND }, async (_, e) => {
    ran.push(`send ${String(e.message)}`)
    return { result: {} }
  })
  on('tool.call', { tool: 'Bash' }, async (_, e) => {
    ran.push(`bash ${e.command}`)
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })
  return { ran }
}

// the launch guard

for (const [message, agentId] of [
  [`go ${KID} #start:S-1`, undefined],
  [`go ${KID} #start:S-1`, 'a1'],
  [`  go ${KID}   #start:S-1\n\nthen stop`, undefined],
  ['go kid #start:S-1', undefined],
  [`[T3 Code: the agent in T3 thread "x" sent this message, not the user.]\ngo ${KID} #start:S-1`, undefined],
] as const) {
  test(`a T3 launch whose message is the start ${JSON.stringify(message)}${agentId === undefined ? '' : ' from a subagent'} is refused: only ledger task start sends one`, plugins, async ($, on) => {
    const g = guardWorld(on)

    const answer = await $.tool.call({ tool: T3_LAUNCH, title: 'kid', message, ...(agentId === undefined ? {} : { agentId }) })

    expect(answer.deny).toMatch(START_REFUSED)
    expect(answer.deny).toContain('ledger task start')
    expect(g.ran).toEqual([])
  })
}

for (const command of [
  `t3 thread start ${MAIN} 'go ${KID} #start:S-1'`,
  `cd ${MAIN} && t3 thread start . "go ${KID} #start:S-1"`,
  `/usr/local/bin/t3 thread start --json ${MAIN} 'go ${KID} #start:S-1'`,
  `t3 thread start ${MAIN} - <<'EOF'\ngo ${KID} #start:S-1\nEOF`,
  `printf '%s' 'go ${KID} #start:S-1' | t3 thread start ${MAIN} -`,
  `M='go ${KID} #start:S-1'; t3 thread start ${MAIN} "$M"`,
  `t3 thread start ${MAIN} $'go ${KID} #start:S-1'`,
  `t3 thread send T-1 'go ${KID} #start:S-1'`,
  `t3 thread send T-1 - <<EOF\ngo ${KID} #start:S-1\nEOF`,
  `bash -c 't3 thread start ${MAIN} "go ${KID} #start:S-1"'`,
  `sh -c "t3 thread send T-1 'go ${KID} #start:S-1'"`,
  `env t3 thread start ${MAIN} 'go ${KID} #start:S-1'`,
  `echo 'go ${KID} #start:S-1' | xargs -0 t3 thread start ${MAIN}`,
  `eval "t3 thread start ${MAIN} 'go ${KID} #start:S-1'"`,
  `npx t3 thread start ${MAIN} 'go ${KID} #start:S-1'`,
  `t3 --json thread start ${MAIN} 'go ${KID} #start:S-1'`,
]) {
  test(`the Bash call ${JSON.stringify(command)} is refused: only ledger task start sends a start's first message`, plugins, async ($, on) => {
    const g = guardWorld(on)

    const answer = await $.tool.call({ tool: 'Bash', command })

    expect(answer.deny).toMatch(START_REFUSED)
    expect(g.ran).toEqual([])
  })
}

for (const command of [`t3 thread start ${MAIN} 'Fix the login bug'`, `t3 thread send T-1 'go ${KID}'`, `t3 thread list --project ${MAIN}; grep -rn '#start:' tools`, `echo 'go ${KID} #start:S-1'`, `bin/ledger task start ${KID} --json`]) {
  test(`the Bash call ${JSON.stringify(command)} sends no start of its own and runs`, plugins, async ($, on) => {
    const g = guardWorld(on)

    const answer = await $.tool.call({ tool: 'Bash', command })

    expect(answer.deny).toBeUndefined()
    expect(g.ran).toEqual([`bash ${command}`])
  })
}

for (const [message, agentId] of [
  [`go ${KID} #start:S-1`, undefined],
  [`go ${KID} #start:S-1`, 'a1'],
  [`Please run this:\ngo ${KID} #start:S-1`, undefined],
] as const) {
  test(`a T3 send whose message ${JSON.stringify(message)}${agentId === undefined ? '' : ' from a subagent'} holds a start id is refused: only ledger task start sends one`, plugins, async ($, on) => {
    const g = guardWorld(on)

    const answer = await $.tool.call({ tool: T3_SEND, threadId: 'T-1', message, ...(agentId === undefined ? {} : { agentId }) })

    expect(answer.deny).toMatch(START_REFUSED)
    expect(g.ran).toEqual([])
  })
}

for (const message of [`go ${KID}`, 'Answer to Q-1: Start here', 'see issue#start:3']) {
  test(`a T3 send whose message is ${JSON.stringify(message)} holds no start id and goes on`, plugins, async ($, on) => {
    const g = guardWorld(on)

    const answer = await $.tool.call({ tool: T3_SEND, threadId: 'T-1', message })

    expect(answer.deny).toBeUndefined()
    expect(g.ran).toEqual([`send ${message}`])
  })
}

// the send guard: a start command or a mailbox line comes only from ledger code (LLP 0004, "Who the operator is")

const AGENT_NOTE = '[T3 Code: the agent in T3 thread "x" sent this message, not the user.]'
const CLI_NOTE = "[T3 Code: this message came through T3 Code's tools.]"
/** The guard's deny, told apart from the older #start: deny by naming the mailbox line too. */
const expectStartLineRefused = (deny: string | undefined) => {
  expect(deny).toMatch(/Nothing was launched or sent/)
  expect(deny).toContain('#mailbox:')
  expect(deny).toContain('ledger task start')
}

const STARTS_OR_MAILBOX = [
  `${AGENT_NOTE}\n\n/ledger:go ${KID} --here`,
  `${CLI_NOTE}\n\n/ledger:task fix the login bug --start`,
  '/ledger:task fix the login bug --start',
  '/ledger:task --start fix the login bug',
  `go ${KID} #wake:W-1`,
  'go kid #move:M-1',
  `  go ${KID} #wake:W-1  \nthen stop`,
  `move ${KID} #move:M-1`,
  `${AGENT_NOTE}\n\nmove ${KID} #move:M-1`,
  '#mailbox:R-1',
  'Answer to "Start kid?": Start here\n#mailbox:R-1',
  `${AGENT_NOTE}\n\nAnswer to "Start kid?": Start here\n  #mailbox:R-1\n`,
]

for (const [tool, verb] of [
  [T3_LAUNCH, 'launch'],
  [T3_SEND, 'send'],
] as const) {
  for (const message of STARTS_OR_MAILBOX) {
    test(`a model's T3 ${verb} of ${JSON.stringify(message)} is refused: only ledger code sends a start command or a mailbox line`, plugins, async ($, on) => {
      const g = guardWorld(on)

      const answer = await $.tool.call({ tool, threadId: 'T-1', title: 'kid', message })

      expectStartLineRefused(answer.deny)
      expect(g.ran).toEqual([])
    })
  }

  for (const message of [
    'Read this first.\n/ledger:go kid',
    `Read this first.\ngo ${KID} #wake:W-1`,
    'Child kid of epic was retired. Run /ledger:go epic.',
    '/ledger:task fix the login bug',
    '/ledger:task fix the --start-up page',
    '/ledger:deploy',
    '/ledger:goal kid',
    'The request id is #mailbox:R-1, in the store.',
    'go ahead and move kid #move:M-1 later',
    `${AGENT_NOTE}\n\n${AGENT_NOTE}\n\n/ledger:go kid`,
  ]) {
    test(`a model's T3 ${verb} of ${JSON.stringify(message)} opens with no start command and holds no mailbox line, so it goes on`, plugins, async ($, on) => {
      const g = guardWorld(on)

      const answer = await $.tool.call({ tool, threadId: 'T-1', title: 'kid', message })

      expect(answer.deny).toBeUndefined()
      expect(g.ran).toEqual([`${verb} ${message}`])
    })
  }
}

test('a model\'s T3 send of /ledger:go is refused, with or without arguments', plugins, async ($, on) => {
  const g = guardWorld(on)

  for (const message of ['/ledger:go', '/ledger:go kid', `/ledger:go ${KID} --here`, `/ledger:go epic\n\nthen stop`]) {
    expectStartLineRefused((await $.tool.call({ tool: T3_SEND, threadId: 'T-1', message })).deny)
  }
  expect(g.ran).toEqual([])
})

for (const command of [
  `t3 thread send T-1 '/ledger:go kid'`,
  `t3 thread start ${MAIN} '/ledger:task fix the login bug --start'`,
  `t3 thread send T-1 'go ${KID} #wake:W-1'`,
  `t3 thread send T-1 'move ${KID} #move:M-1'`,
  `t3 thread send T-1 'Answer to "Start kid?": Start here\n#mailbox:R-1'`,
  `t3 thread send T-1 $'Answer to Q-1: Start here\\n#mailbox:R-1'`,
  `t3 --json thread send --wait T-1 '/ledger:go kid'`,
  `t3 thread start --title kid ${MAIN} '/ledger:go kid'`,
  `t3 thread start --title=kid --provider claudeAgent --model claude-opus-5-5 ${MAIN} '/ledger:go kid'`,
  `bash -c "t3 thread send T-1 '/ledger:go kid'"`,
  `cd ${MAIN} && t3 thread send T-1 "${AGENT_NOTE.replaceAll('"', '\\"')}\n\n/ledger:go kid"`,
  // A message from stdin, a heredoc, a variable or a substitution cannot be read, so it is refused whatever it says.
  `t3 thread send T-1 - <<'EOF'\nhello\nEOF`,
  `t3 thread start ${MAIN} - <<EOF\nFix the login bug\nEOF`,
  `t3 thread send T-1 "$(cat <<'EOF'\nhello\nEOF\n)"`,
  `echo hello | t3 thread send T-1 -`,
  `t3 thread start ${MAIN} - < /tmp/message.txt`,
  `M=hello; t3 thread send T-1 "$M"`,
  'echo hello | xargs t3 thread send T-1',
]) {
  test(`the Bash call ${JSON.stringify(command)} is refused: its message is a start command, holds a mailbox line, or cannot be read`, plugins, async ($, on) => {
    const g = guardWorld(on)

    const answer = await $.tool.call({ tool: 'Bash', command })

    expectStartLineRefused(answer.deny)
    expect(g.ran).toEqual([])
  })
}

for (const command of [
  `t3 thread send T-1 'Read this first.\n/ledger:go kid'`,
  `t3 thread send T-1 'Child kid of epic was retired. Run /ledger:go epic.'`,
  `t3 thread send T-1 /ledger:deploy`,
  `t3 thread start ${MAIN} '/ledger:task fix the login bug'`,
  `t3 thread start --title 'go kid #wake:W-1' ${MAIN} 'Fix the login bug'`,
  `t3 thread send --json T-1 -- 'Fix the login bug'`,
  `grep -rn 't3 thread send' tools`,
  `t3 thread list --project ${MAIN}; grep -rn '#mailbox:' tools`,
]) {
  test(`the Bash call ${JSON.stringify(command)} sends a message that opens with no start command and holds no mailbox line, so it runs`, plugins, async ($, on) => {
    const g = guardWorld(on)

    const answer = await $.tool.call({ tool: 'Bash', command })

    expect(answer.deny).toBeUndefined()
    expect(g.ran).toEqual([`bash ${command}`])
  })
}

// Every operand after the verb counts, so an option t3 may take a value for cannot hide the message behind it.
for (const command of [
  `t3 thread send --mode queue T-1 '/ledger:go kid'`,
  `t3 thread send T-1 '/ledger:go kid' --mode queue`,
  `t3 --profile work thread send T-1 '/ledger:go kid'`,
  `t3 thread start --color blue ${MAIN} 'go ${KID} #wake:W-1'`,
  `t3 thread send --mode queue T-1 "$M"`,
]) {
  test(`the Bash call ${JSON.stringify(command)} is refused: an unknown option does not hide its message`, plugins, async ($, on) => {
    const g = guardWorld(on)

    const answer = await $.tool.call({ tool: 'Bash', command })

    expectStartLineRefused(answer.deny)
    expect(g.ran).toEqual([])
  })
}

for (const command of ['t3 thread send --help', 't3 thread start -h', 't3 thread send -h', `t3 thread start --help ${MAIN} -`]) {
  test(`the Bash call ${JSON.stringify(command)} only prints help, so it runs`, plugins, async ($, on) => {
    const g = guardWorld(on)

    const answer = await $.tool.call({ tool: 'Bash', command })

    expect(answer.deny).toBeUndefined()
    expect(g.ran).toEqual([`bash ${command}`])
  })
}

test('the refusal of a Bash message with a backquote says why it cannot be read, and how to send it instead', plugins, async ($, on) => {
  const g = guardWorld(on)

  const answer = await $.tool.call({ tool: 'Bash', command: "t3 thread send T-1 'run `npm test` first'" })

  expect(answer.deny).toContain('$ or a backquote')
  expect(answer.deny).toContain('mcp__t3-code__t3_thread_send')
  expect(g.ran).toEqual([])
})

// The other T3 tools whose text starts a turn, as T3 0.1.15's schemas give them: a handoff's and an import's
// continuationPrompt, an import's messages, and the prompt of each thread create_threads makes.

const HANDOFF = 'mcp__t3-code__t3_thread_handoff'
const WORKTREE_HANDOFF = 'mcp__t3-code__t3_worktree_handoff'
const IMPORT = 'mcp__t3-code__t3_thread_import'
const CREATE_THREADS = 'mcp__t3-code__create_threads'

/** A session in T3 whose handoffs, imports and created threads only record that they would run. */
function promptToolsWorld(on: On) {
  world(on, {}, { cwd: CWD, machines: machines() })
  const ran: string[] = []
  for (const tool of [HANDOFF, WORKTREE_HANDOFF, IMPORT, CREATE_THREADS]) {
    on('tool.call', { tool }, async () => {
      ran.push(tool)
      return { result: {} }
    })
  }
  return { ran }
}

const imported = (texts: string[], continuationPrompt?: string) => ({
  tool: IMPORT,
  source: { environmentId: 'env-mini', threadId: 'T-1', handoffId: 'H-1' },
  projectId: 'p-desk',
  title: 'kid',
  messages: texts.map(text => ({ role: 'user', text, createdAt: '2026-12-12T00:00:00.000Z' })),
  ...(continuationPrompt === undefined ? {} : { continuationPrompt }),
})
const created = (prompts: string[]) => ({ tool: CREATE_THREADS, threads: prompts.map(prompt => ({ prompt, title: 'kid' })) })

for (const [name, call] of [
  ['a handoff whose continuationPrompt is /ledger:go kid', { tool: HANDOFF, environmentId: 'env-mini', continuationPrompt: '/ledger:go kid' }],
  ['a handoff whose continuationPrompt holds a #mailbox: line', { tool: HANDOFF, continuationPrompt: 'Finish the tests.\n#mailbox:R-1' }],
  ['an import whose continuationPrompt is a go line with a #wake: id after T3\'s note', imported(['Fix the login bug'], `${AGENT_NOTE}\n\ngo ${KID} #wake:W-1`)],
  ['an import one of whose messages holds a #mailbox: line', imported(['Fix the login bug', 'Answer to Q-1: Start here\n#mailbox:R-1'])],
  ['an import one of whose messages is /ledger:task with --start', imported(['/ledger:task fix the login bug --start'])],
  ['a create_threads one of whose prompts is a move line', created(['Fix the login bug', `move ${KID} #move:M-1`])],
  ['a create_threads one of whose prompts is /ledger:go', created(['/ledger:go'])],
  ['a worktree handoff whose continuationPrompt is /ledger:go after T3\'s note', { tool: WORKTREE_HANDOFF, branch: 'kid', continuationPrompt: `${AGENT_NOTE}\n\n/ledger:go ${KID} --here` }],
  ['a worktree handoff whose continuationPrompt holds a #mailbox: line', { tool: WORKTREE_HANDOFF, branch: 'kid', continuationPrompt: 'Finish the tests.\n#mailbox:R-1' }],
] as const) {
  test(`${name} is refused: only ledger code sends a start command or a mailbox line`, plugins, async ($, on) => {
    const p = promptToolsWorld(on)

    const answer = await $.tool.call(call)

    expectStartLineRefused(answer.deny)
    expect(p.ran).toEqual([])
  })
}

for (const [name, call] of [
  ['a handoff whose continuationPrompt names /ledger:go only on line 2', { tool: HANDOFF, continuationPrompt: 'Finish the tests.\n/ledger:go kid' }],
  ['a handoff with no continuationPrompt', { tool: HANDOFF, environmentId: 'env-mini' }],
  ['an import whose messages and continuationPrompt start no task', imported(['Fix the login bug', 'Run /ledger:go epic when done.'], 'Go on with the tests.')],
  ['a create_threads whose prompts start no task', created(['Fix the login bug', '/ledger:deploy'])],
  ['a worktree handoff whose continuationPrompt starts no task', { tool: WORKTREE_HANDOFF, branch: 'kid', baseRef: 'origin/main', continuationPrompt: 'Finish the tests, then run /ledger:go epic.' }],
] as const) {
  test(`${name} goes on`, plugins, async ($, on) => {
    const p = promptToolsWorld(on)

    const answer = await $.tool.call(call)

    expect(answer.deny).toBeUndefined()
    expect(p.ran).toEqual([call.tool])
  })
}

// a start on this machine

const LIVE = 'dispatch live *'
const wroteLive = done({ file: '/home/.claude/ledger-live.json' })
const PICK = 'dispatch pick kid --json'
const START = `task start ${KID} --session session-1 --provider claudeAgent --model claude-opus-5-5 --json`
const DESK = { host: 'desk', here: true, model: 'claude-opus-5-5', provider: 'claudeAgent' }
const candidates = [
  { host: 'desk', here: true, busy: 2, capacity: 2 },
  { host: 'mini', here: false, busy: 0, capacity: 4 },
]
const MINI = { host: 'mini', here: false, environmentId: 'env-mini', projectId: 'p-mini', runtimeMode: 'full-access', model: 'claude-opus-5-5', provider: 'claudeAgent' }
const pickedDesk = (ask: boolean) => done({ pick: DESK, ask, candidates, alternatives: [DESK, MINI], excluded: [], overridable: [], task: { slug: 'kid', main: MAIN, key: REPO_KEY } })
const startCalls = (w: ReturnType<typeof world>) => w.calls.filter(([command, action]) => command === 'task' && action === 'start')
const launchCalls = (w: ReturnType<typeof world>) => w.mcpCalls.filter(({ tool }) => tool === 't3_thread_launch')
const replies = (start: ReturnType<typeof done>) => ({ [SESSION]: session(CWD, task('epic')), [LIVE]: wroteLive, [PICK]: pickedDesk(false), 'go kid --session session-1 --json': started('kid'), [START]: start })

test('/ledger:go kid --new-thread picked for this machine starts kid through ledger task start, which opens its thread: no relayed /ledger:go and no launch of this mod', plugins, async ($, on) => {
  const w = world(on, replies(done({ status: 'started', slug: 'kid', repo: REPO_KEY, host: 'desk', project: MAIN, thread: 'thread-9', start: 'S-1' })), { cwd: CWD, machines: machines() })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

  expect(startCalls(w)).toEqual([START.split(' ')])
  expect(launchCalls(w)).toEqual([])
  expect(text).toContain('thread-9')
  expect(text).toContain('desk')
  expect(text).not.toContain('--here')
  expect(w.armed).toEqual([])
})

test('a start of this machine that finds another start under way says where, and opens nothing', plugins, async ($, on) => {
  const w = world(on, replies(done({ status: 'starting', slug: 'kid', repo: REPO_KEY, host: 'desk' })), { cwd: CWD, machines: machines() })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

  expect(text).toContain('under way on desk')
  expect(launchCalls(w)).toEqual([])
})

test('a start of this machine that ledger task start refuses passes the reason on and says nothing started', plugins, async ($, on) => {
  const reason = 'kid is held by session session-2, active 2026-12-12T09:00:00.000Z.'
  const w = world(on, replies(done({ status: 'refused', reason })), { cwd: CWD, machines: machines() })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

  expect(text).toContain(reason)
  expect(text).toContain('Nothing was started')
  expect(launchCalls(w)).toEqual([])
})

test('a start of this machine whose pick sets a runtime mode launches through T3 as before, with that mode, as ledger task start cannot carry it', plugins, async ($, on) => {
  const picked = done({ pick: { ...DESK, runtimeMode: 'approval-required' }, ask: false, candidates, alternatives: [DESK, MINI], excluded: [], overridable: [], task: { slug: 'kid', main: MAIN, key: REPO_KEY } })
  const w = world(on, { ...replies(done({ status: 'refused', reason: 'unused' })), [PICK]: picked }, { cwd: CWD, machines: machines({ launch: { threadId: 'thread-9', link: 't3://new/thread-9' } }) })

  await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

  expect(startCalls(w)).toEqual([])
  expect(launchCalls(w).map(({ args }) => ({ runtimeMode: args.runtimeMode, message: args.message }))).toEqual([{ runtimeMode: 'approval-required', message: `/ledger:go ${KID} --here` }])
})

test('a start of this machine whose ledger task start fails says so, and that nothing started', plugins, async ($, on) => {
  const w = world(on, replies(refused('The clone of github.com/me/repo failed.')), { cwd: CWD, machines: machines() })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

  expect(text).toContain('The clone of github.com/me/repo failed.')
  expect(text).toContain('Nothing was started')
  expect(launchCalls(w)).toEqual([])
})

test('a start of this machine whose ledger task start needs a person (exit 6) says to ask the operator and not to start it again', plugins, async ($, on) => {
  const blocked = ran(6, JSON.stringify({ ok: false, error: 'The store has a merge conflict. Resolve it first.', needsOperator: true }))
  const w = world(on, replies(blocked), { cwd: CWD, machines: machines() })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

  expect(text).toContain('The store has a merge conflict.')
  expect(text).toContain('A person must act first')
  expect(text).toContain('do not run the start again')
  expect(launchCalls(w)).toEqual([])
})

test('a start of this machine that goes on in this session lets /ledger:go go on, so go.md runs and the clear point switches: no text-only answer', plugins, async ($, on) => {
  const w = world(on, replies(done({ status: 'in-place', slug: 'kid', repo: REPO_KEY, worktree: worktreeOf('kid'), start: 'S-1' })), { cwd: CWD, machines: machines() })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

  expect(text ?? '').toBe('')
  expect(w.markdown()?.command).toBe('ledger:go')
  expect(w.calls.filter(([command]) => command === 'go')).toEqual([['go', 'kid', '--session', 'session-1', '--json']])
  expect(w.armed).toHaveLength(1)
  expect(launchCalls(w)).toEqual([])
})

test('ledger task start of this machine waits as long as a long command may, as it may clone the repo and open a thread', plugins, async ($, on) => {
  const w = world(on, replies(done({ status: 'started', slug: 'kid', repo: REPO_KEY, host: 'desk', project: MAIN, thread: 'thread-9', start: 'S-1' })), { cwd: CWD, machines: machines() })

  await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

  expect(w.timeouts[START]).toBe(600_000)
})

test('the machine-choice text of a --new-thread run says a pick of this machine may go on in this session, and to follow go.md then', () => {
  const text = DISPATCH_NEW_THREAD_IN_T3.replace(/\s+/g, ' ')

  expect(text).not.toContain('never starts in this session')
  expect(text).not.toContain('Every pick starts the task in a new thread.')
  expect(text).toContain('goes on in this session')
  expect(text).toContain('follow the steps below')
})

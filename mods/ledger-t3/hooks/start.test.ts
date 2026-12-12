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

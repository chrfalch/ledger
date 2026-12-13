import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { arrived, done, LEDGER, MAIN, notResumed, queuing, ran, session, sessionAt, settleEntryFile, settleQueue, started, task, turnEnd, world, worktreeOf, type FakeMachines } from './fake-ledger.test-helper'

const CWD = worktreeOf('epic')
const HOME = '/home/operator'
const LOG_FILE = `${HOME}/.claude/ledger-t3.log`
const NOW = Date.parse('2026-12-12T10:00:00.000Z')
const RETIRED = `archived /home/x.json\nremoved  ${CWD}\nsettle-thread T-1\n`
const T1 = { thread: 'T-1', nonce: 'n-1' }
const T2 = { thread: 'T-2', nonce: 'n-2' }
const inT3 = { cwd: CWD, t3: 'renames', home: HOME, threadEnv: 'T-here' } as const
const bashRan = (stdout: string) => ({ result: { stdout, stderr: '', interrupted: false } })
const plugins = { plugins: [LEDGER] }

/** The lines of ~/.claude/ledger-t3.log in `files`. */
const logLines = (files: Record<string, string>): string[] => (files[LOG_FILE] ?? '').split('\n').filter(Boolean)

/** The lines of ~/.claude/ledger-t3.log in `files`, each without the time before its tab. */
const logTexts = (files: Record<string, string>): string[] => logLines(files).map(line => line.slice(line.indexOf('\t') + 1))

// Settle after a retire: bin/ledger queues each thread to settle, and the hooks drain the queue

test('/ledger:retire settles each T3 thread its retire queued, and shows its output as it was', plugins, async ($, on) => {
  const w = world(on, { 'task retire epic': queuing(ran(0, `${RETIRED}settle-thread T-2\n`), T1, T2) }, inT3)

  const { text } = await $.command.run({ command: 'ledger:retire', args: 'epic' })
  await w.settled()

  expect(w.organized).toEqual(['settle T-1', 'settle T-2'])
  expect(text).toBe(`${RETIRED}settle-thread T-2`)
  expect(w.events).toEqual([])
})

test('/ledger:retire through the Skill tool settles the T3 thread its retire queued too', plugins, async ($, on) => {
  const w = world(on, { 'task retire epic': queuing(ran(0, RETIRED), T1) }, inT3)

  await $.tool.call({ tool: 'Skill', skill: 'ledger:retire', args: 'epic' })
  await w.settled()

  expect(w.organized).toEqual(['settle T-1'])
})

test('/ledger:retire whose retire queued no thread settles none', plugins, async ($, on) => {
  const w = world(on, { 'task retire epic --dry-run': ran(0, 'Retire epic · dry run, nothing changed\n\nSteps:\n1. settle the T3 thread T-1\n') }, inT3)

  await $.command.run({ command: 'ledger:retire', args: 'epic --dry-run' })
  await w.settled()

  expect(w.organized).toEqual([])
})

for (const [name, t3] of [['outside T3 Code', undefined], ['when T3 refuses the settle', 'fails']] as const) {
  test(`/ledger:retire ${name} answers as before and adds nothing to the transcript`, plugins, async ($, on) => {
    const w = world(on, { 'task retire epic': queuing(ran(0, RETIRED), T1) }, t3 === undefined ? { cwd: CWD, home: HOME } : { ...inT3, t3 })

    const { text } = await $.command.run({ command: 'ledger:retire', args: 'epic' })
    await w.settled()

    expect(text).toBe(RETIRED.trimEnd())
    expect(w.events).toEqual([])
  })
}

for (const command of [
  'ledger task retire epic',
  '"$HOME/.claude/bin/ledger" task retire',
  'cd /repo && /repo/bin/ledger task abandon epic --reason "not needed"',
  'ledger task retire epic 2>&1',
  'ledger task retire epic 2>&1 | tail -5',
  'ledger task retire epic; echo exit=$?',
  'cd /repo && ledger task retire epic && git status',
  'ledger task retire epic; cat old-retire.log',
  'ledger task retire epic || true',
  'ledger task retire epic | tee retire.log',
]) {
  test(`a Bash call that runs ${command} settles the thread the retire queued, at once`, plugins, async ($, on) => {
    const w = world(on, {}, inT3)
    on('tool.call', { tool: 'Bash' }, async () => {
      w.queueSettle(T1)
      return bashRan(RETIRED)
    })

    await $.tool.call({ tool: 'Bash', command })
    await w.settled()

    expect(w.organized).toEqual(['settle T-1'])
    expect(w.events).toEqual([])
  })
}

test('a Bash call that runs two retires settles the thread each queued', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  on('tool.call', { tool: 'Bash' }, async () => {
    w.queueSettle(T1, T2)
    return bashRan(`${RETIRED}settle-thread T-2\n`)
  })

  await $.tool.call({ tool: 'Bash', command: 'ledger task retire epic && ledger task retire kid' })
  await w.settled()

  expect(w.organized).toEqual(['settle T-1', 'settle T-2'])
})

test('a Bash call that runs no retire still settles a thread a retire elsewhere queued', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  on('tool.call', { tool: 'Bash' }, async () => {
    w.queueSettle(T1)
    return bashRan('')
  })

  await $.tool.call({ tool: 'Bash', command: 'git status' })
  await w.settled()

  expect(w.organized).toEqual(['settle T-1'])
})

test('a Bash retire that errors still settles the thread it queued before it failed', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  on('tool.call', { tool: 'Bash' }, async () => {
    w.queueSettle(T1)
    return { isError: true, result: { stdout: RETIRED, stderr: 'Not retired.', interrupted: false }, text: 'Exit code 1' }
  })

  await $.tool.call({ tool: 'Bash', command: 'ledger task retire epic' })
  await w.settled()

  expect(w.organized).toEqual(['settle T-1'])
})

test('a Bash retire that is denied, so ran and queued nothing, settles nothing', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  on('tool.call', { tool: 'Bash' }, async () => ({ deny: 'not allowed' }))

  await $.tool.call({ tool: 'Bash', command: 'ledger task retire epic' })
  await w.settled()

  expect(w.organized).toEqual([])
})

const RETIRED_JSON = JSON.stringify({ ok: true, verb: 'retire', slug: 'epic', dryRun: false, done: [`archived /home/x.json`, `removed  ${CWD}`, 'settle-thread T-1'], warnings: [] }, null, 2)

test('a Bash retire with --json settles the thread it queued', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  on('tool.call', { tool: 'Bash' }, async () => {
    w.queueSettle(T1)
    return bashRan(`${RETIRED_JSON}\n`)
  })

  await $.tool.call({ tool: 'Bash', command: 'ledger task retire epic --json' })
  await w.settled()

  expect(w.organized).toEqual(['settle T-1'])
})

test('/ledger:retire with --json settles the thread it queued', plugins, async ($, on) => {
  const w = world(on, { 'task retire epic --json': queuing(ran(0, `${RETIRED_JSON}\n`), T1) }, inT3)

  await $.command.run({ command: 'ledger:retire', args: 'epic --json' })
  await w.settled()

  expect(w.organized).toEqual(['settle T-1'])
})

test('/ledger:retire --dry-run, which queues nothing, settles nothing, though its output holds a settle-thread line', plugins, async ($, on) => {
  const w = world(on, { 'task retire epic --dry-run': ran(0, RETIRED) }, inT3)

  await $.command.run({ command: 'ledger:retire', args: 'epic --dry-run' })
  await w.settled()

  expect(w.organized).toEqual([])
})

test('/ledger:retire that exits 1 after it queued its thread still settles it', plugins, async ($, on) => {
  const w = world(on, { 'task retire epic': queuing(ran(1, RETIRED, 'Could not print the hint.\n'), T1) }, inT3)

  await $.command.run({ command: 'ledger:retire', args: 'epic' })
  await w.settled()

  expect(w.organized).toEqual(['settle T-1'])
})

test('/ledger:retire settles no thread its output names but its retire did not queue', plugins, async ($, on) => {
  const w = world(on, { 'task retire epic': ran(0, 'archived /home/x.json\nsettle-thread T-9\n', 'warning: settle-thread T-9\n') }, inT3)

  await $.command.run({ command: 'ledger:retire', args: 'epic' })
  await w.settled()

  expect(w.organized).toEqual([])
})

test('a Bash retire outside T3 Code gives its result back as it was', plugins, async ($, on) => {
  const w = world(on, {}, { cwd: CWD, home: HOME })
  on('tool.call', { tool: 'Bash' }, async () => {
    w.queueSettle(T1)
    return bashRan(RETIRED)
  })

  const answer = await $.tool.call({ tool: 'Bash', command: 'ledger task retire epic' })
  await w.settled()

  expect(answer.result).toEqual({ stdout: RETIRED, stderr: '', interrupted: false })
  expect(w.events).toEqual([])
})

test('a queued thread on another machine settles there, through its environment', plugins, async ($, on) => {
  const w = world(on, { 'task retire epic --force': queuing(ran(0, 'settle-thread T-far\n'), { thread: 'T-far', environment: 'E-far', nonce: 'n-far' }) }, inT3)

  await $.command.run({ command: 'ledger:retire', args: 'epic --force' })
  await w.settled()

  expect(w.organized).toEqual(['settle T-far on E-far'])
})

/** What t3_environment_links answers: this machine is E-here. */
const HERE: FakeMachines = { here: 'E-here', links: [], busy: {}, projects: {} }
const LOCAL = { thread: 'T-1', environment: 'E-here', nonce: 'n-1' }
const FAR = { thread: 'T-far', environment: 'E-far', nonce: 'n-far' }
const environmentLookups = (w: ReturnType<typeof world>): number => w.mcpCalls.filter(({ tool }) => tool === 't3_environment_links').length

test('a thread a retire on this machine queued, with this machine as its environment, settles with no environment, exactly as a local settle went to T3 before', plugins, async ($, on) => {
  const w = world(on, {}, { ...inT3, machines: HERE })
  on('tool.call', { tool: 'Bash' }, async () => {
    w.queueSettle(LOCAL, FAR)
    return bashRan('')
  })

  await $.tool.call({ tool: 'Bash', command: 'ledger task retire epic && ledger task retire far --force' })
  await w.settled()

  expect(w.organized).toEqual(['settle T-1', 'settle T-far on E-far'])
})

test('when T3 cannot say which machine this is, each thread settles with the environment its entry records', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  w.queueSettle(LOCAL)

  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.organized).toEqual(['settle T-1 on E-here'])
})

test('a drain asks T3 which machine this is once, and only when the queue holds entries', plugins, async ($, on) => {
  const w = world(on, {}, { ...inT3, machines: HERE })
  on('tool.call', { tool: 'Bash' }, async () => bashRan(''))

  await $.tool.call({ tool: 'Bash', command: 'git status' })
  await w.settled()
  expect(environmentLookups(w)).toBe(0)

  w.queueSettle(LOCAL, FAR)
  await $.tool.call({ tool: 'Bash', command: 'git status' })
  await w.settled()
  expect(environmentLookups(w)).toBe(1)
})

test('the turn end settles a thread queued since the last drain', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  w.queueSettle(T1)

  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.organized).toEqual(['settle T-1'])
})

test('a queued thread settles once: a Bash call drains it, and the turn end after it finds nothing left', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  on('tool.call', { tool: 'Bash' }, async () => {
    w.queueSettle(T1)
    return bashRan(RETIRED)
  })

  await $.tool.call({ tool: 'Bash', command: 'ledger task retire epic 2>&1 | tail -5' })
  await w.settled()
  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.organized).toEqual(['settle T-1'])
})

test('a drain leaves no file but the log behind that holds a settled entry', plugins, async ($, on) => {
  const files: Record<string, string> = {}
  const w = world(on, {}, { ...inT3, files })
  w.queueSettle(T1)

  await $.turn.complete(turnEnd)
  await w.settled()

  expect(Object.keys(files).filter(file => file !== LOG_FILE && files[file]?.includes(T1.nonce))).toEqual([])
})

test('a drain that starts while another settles takes none of its entries, so each settles once', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  on('tool.call', { tool: 'Bash' }, async () => bashRan(''))
  w.queueSettle(T1)
  let nested = false
  w.whileSettling(async () => {
    if (nested) return
    nested = true
    await $.tool.call({ tool: 'Bash', command: 'git status' })
  })

  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.organized).toEqual(['settle T-1'])
})

test('a thread queued while a drain settles is kept for the next drain, not lost', plugins, async ($, on) => {
  const w = world(on, {}, inT3)
  on('tool.call', { tool: 'Bash' }, async () => bashRan(''))
  w.queueSettle(T1)
  w.whileSettling(async thread => {
    if (thread === 'T-1') w.queueSettle(T2)
  })

  await $.turn.complete(turnEnd)
  await w.settled()
  await $.tool.call({ tool: 'Bash', command: 'git status' })
  await w.settled()

  expect(w.organized).toEqual(['settle T-1', 'settle T-2'])
})

// The log file

test('a settle that works writes a line naming its thread to ~/.claude/ledger-t3.log before the call to T3, and one after it', plugins, async ($, on) => {
  const files: Record<string, string> = {}
  const w = world(on, {}, { ...inT3, files })
  w.queueSettle(T1)
  mock.clock(on, { now: NOW })

  await $.turn.complete(turnEnd)
  await w.settled()

  expect(logTexts(files)).toEqual(['Settling the T3 thread T-1 (queue entry n-1).', 'Settled the T3 thread T-1 (queue entry n-1).'])
})

test('a settle T3 refuses writes a line naming its thread before the call, and one with the failure after it, to ~/.claude/ledger-t3.log', plugins, async ($, on) => {
  const files: Record<string, string> = {}
  const w = world(on, {}, { ...inT3, t3: 'fails', files })
  w.queueSettle(T1)
  mock.clock(on, { now: NOW })

  await $.turn.complete(turnEnd)
  await w.settled()

  const lines = logLines(files).filter(line => line.includes('T-1'))
  expect(lines).toHaveLength(2)
  expect(lines[1]).toMatch(/fail/i)
})

// A t3-code server that never answers

/** The longest a drain waits on one T3 call. */
const T3_LIMIT_MS = 5_000

/** Makes T3 never answer a call of `tool` whose args `when` takes, as a stalled t3-code server; registered before the world, which answers every call it is given. */
const stall = (on: On, tool: string, when: (args: Record<string, unknown>) => boolean = () => true): void => {
  on('mcp.call', { tool }, async (_, e, next) => (when(e.args) ? new Promise<never>(() => {}) : next(e)))
}

/** Whether `call` has answered within 200 ms of real time, by which a call that waits only on the fake clock has. */
const answers = (call: Promise<unknown>): Promise<boolean> => Promise.race([call.then(() => true), new Promise<boolean>(resolve => setTimeout(resolve, 200, false))])

test('a settle T3 never answers holds up no Bash call: once 5 s pass, the log names the timeout and the next thread settles', plugins, async ($, on) => {
  stall(on, 't3_thread_organize', args => args.threadId === 'T-1')
  const files: Record<string, string> = {}
  const w = world(on, {}, { ...inT3, files })
  const clock = mock.clock(on, { now: NOW })
  on('tool.call', { tool: 'Bash' }, async () => {
    w.queueSettle(T1, T2)
    return bashRan(RETIRED)
  })

  expect(await answers($.tool.call({ tool: 'Bash', command: 'ledger task retire epic' }))).toBe(true)
  await w.settled()
  expect(logTexts(files)).toEqual(['Settling the T3 thread T-1 (queue entry n-1).'])

  await clock.advance(T3_LIMIT_MS)
  await w.settled()
  expect(w.organized).toEqual(['settle T-2'])
  expect(logTexts(files)).toEqual([
    'Settling the T3 thread T-1 (queue entry n-1).',
    'Settling the T3 thread T-1 (queue entry n-1) got no answer in 5000 ms; T3 may still settle it.',
    'Settling the T3 thread T-2 (queue entry n-2).',
    'Settled the T3 thread T-2 (queue entry n-2).',
  ])
})

test('a settle that T3 answers in 4 s still settles, with no timeout in the log', plugins, async ($, on) => {
  const files: Record<string, string> = {}
  const clock = mock.clock(on, { now: NOW })
  on('mcp.call', { tool: 't3_thread_organize' }, async (_, e, next) => {
    await clock.sleep(4_000)
    return next(e)
  })
  const w = world(on, {}, { ...inT3, files })
  w.queueSettle(T1)

  await $.turn.complete(turnEnd)
  await w.settled()
  await clock.advance(4_000)
  await w.settled()

  expect(w.organized).toEqual(['settle T-1'])
  expect(logTexts(files)).toEqual(['Settling the T3 thread T-1 (queue entry n-1).', 'Settled the T3 thread T-1 (queue entry n-1).'])
})

test('when T3 does not say in 5 s which machine this is, each thread settles with the environment its entry records, and the log says why', plugins, async ($, on) => {
  stall(on, 't3_environment_links')
  const files: Record<string, string> = {}
  const w = world(on, {}, { ...inT3, machines: HERE, files })
  const clock = mock.clock(on, { now: NOW })
  on('tool.call', { tool: 'Bash' }, async () => {
    w.queueSettle(LOCAL, FAR)
    return bashRan('')
  })

  expect(await answers($.tool.call({ tool: 'Bash', command: 'ledger task retire epic && ledger task retire far --force' }))).toBe(true)
  await w.settled()
  await clock.advance(T3_LIMIT_MS)
  await w.settled()

  expect(w.organized).toEqual(['settle T-1 on E-here', 'settle T-far on E-far'])
  expect(logTexts(files)).toContain('T3 did not say in 5000 ms which machine this is, so each settle names the environment its entry records.')
})

test('a queue entry that names no thread is skipped with a line in ~/.claude/ledger-t3.log, and the other entries still settle', plugins, async ($, on) => {
  const files: Record<string, string> = { [`${settleQueue(HOME)}/a.json`]: 'not json', [`${settleQueue(HOME)}/b.json`]: '{"nonce":"n-0"}', [settleEntryFile(HOME, T1)]: JSON.stringify(T1) }
  const w = world(on, {}, { ...inT3, files })
  mock.clock(on, { now: NOW })

  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.organized).toEqual(['settle T-1'])
  expect(logLines(files)).toHaveLength(4)
})

test('a queue entry whose thread, or whose environment when it has one, is no non-empty string is skipped, removed and logged, and the other entries still settle', plugins, async ($, on) => {
  const malformed = [
    { thread: 'T-1', environment: 42, nonce: 'n-a' },
    { thread: 'T-1', environment: '', nonce: 'n-b' },
    { thread: 'T-1', environment: null, nonce: 'n-c' },
    { thread: 42, nonce: 'n-d' },
    { thread: '', environment: 'E-far', nonce: 'n-e' },
  ]
  const files: Record<string, string> = Object.fromEntries(malformed.map(entry => [`${settleQueue(HOME)}/${entry.nonce}.json`, JSON.stringify(entry)]))
  const w = world(on, {}, { ...inT3, files })
  mock.clock(on, { now: NOW })
  w.queueSettle(FAR)

  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.organized).toEqual(['settle T-far on E-far'])
  expect(Object.keys(files).filter(file => file.startsWith(settleQueue(HOME)))).toEqual([])
  expect(logTexts(files).filter(line => line.startsWith('Skipped'))).toEqual(malformed.map(entry => `Skipped the malformed settle queue entry ${entry.nonce}.json: ${JSON.stringify(entry)}`))
})

test('a session outside a T3 thread, which has no t3-code server, leaves the queue for a session in T3 to settle', plugins, async ($, on) => {
  const files: Record<string, string> = {}
  const w = world(on, { 'task retire epic': queuing(ran(0, RETIRED), T1) }, { cwd: CWD, home: HOME, files })
  mock.clock(on, { now: NOW })
  on('tool.call', { tool: 'Bash' }, async () => bashRan(''))

  await $.command.run({ command: 'ledger:retire', args: 'epic' })
  await w.settled()
  await $.tool.call({ tool: 'Bash', command: 'git status' })
  await w.settled()
  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.mcpCalls.filter(({ tool }) => tool === 't3_thread_organize')).toEqual([])
  expect(files[settleEntryFile(HOME, T1)]).toBe(JSON.stringify(T1))
  expect(files[LOG_FILE]).toBeUndefined()
})

for (const [name, error, logged] of [
  ['a refused', 'EACCES: permission denied', 1],
  ['a missing', "ENOENT: no such file or directory, rename (another session took it)", 0],
] as const) {
  test(`${name} queue entry at its take settles nothing, and ${logged === 1 ? 'writes the error' : 'writes nothing'} to ~/.claude/ledger-t3.log`, plugins, async ($, on) => {
    const files: Record<string, string> = {}
    const w = world(on, {}, { ...inT3, files, renameFails: error })
    mock.clock(on, { now: NOW })
    w.queueSettle(T1)

    await $.turn.complete(turnEnd)
    await w.settled()

    expect(w.organized).toEqual([])
    expect(logLines(files).filter(line => line.includes(error.slice(0, 6)))).toHaveLength(logged)
  })
}

test('a drain passes over a file bin/ledger still writes and an entry another session took, and leaves both where they are', plugins, async ($, on) => {
  const writing = `${settleQueue(HOME)}/.1-n-w.json.tmp`
  const takenElsewhere = `${settleQueue(HOME)}/.1-n-t.json.session-2`
  const files: Record<string, string> = { [writing]: JSON.stringify({ thread: 'T-w', nonce: 'n-w' }), [takenElsewhere]: JSON.stringify({ thread: 'T-t', nonce: 'n-t' }) }
  const w = world(on, {}, { ...inT3, files })

  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.organized).toEqual([])
  expect(Object.keys(files).filter(file => file.startsWith(settleQueue(HOME))).sort()).toEqual([takenElsewhere, writing].sort())
})

test('an empty queue settles nothing and writes nothing to ~/.claude/ledger-t3.log', plugins, async ($, on) => {
  const files: Record<string, string> = {}
  const w = world(on, {}, { ...inT3, files })
  mock.clock(on, { now: NOW })
  on('tool.call', { tool: 'Bash' }, async () => bashRan(RETIRED))

  await $.tool.call({ tool: 'Bash', command: 'ledger task retire epic' })
  await w.settled()
  await $.turn.complete(turnEnd)
  await w.settled()

  expect(w.organized).toEqual([])
  expect(files[LOG_FILE]).toBeUndefined()
})

// Unsettle at a claim

const resumeBeta = 'task arrive beta --resume --session session-1 --json'
const inMain = { [sessionAt(MAIN)]: session(MAIN, undefined, [task('beta')]) }

test('a go <slug> prompt that claims the task unsettles the calling T3 thread, so a thread settled by a retire stays active', plugins, async ($, on) => {
  const w = world(on, { ...inMain, [resumeBeta]: arrived('beta') }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })

  expect(w.organized).toEqual(['unsettle'])
})

const QUEUED_HERE = { thread: 'T-here', nonce: 'n-here' }
const GO_KID = 'go kid --session session-1 --json'

test('a go <slug> prompt that claims the task drops a settle queued for the calling thread, so no later drain settles the thread it now works in', plugins, async ($, on) => {
  const files: Record<string, string> = {}
  const w = world(on, { ...inMain, [resumeBeta]: arrived('beta') }, { ...inT3, cwd: MAIN, files })
  mock.clock(on, { now: NOW })
  on('tool.call', { tool: 'Bash' }, async () => bashRan(''))
  w.queueSettle(QUEUED_HERE, T1)

  await $.prompt.submit({ text: 'go beta' })
  await w.settled()
  await $.tool.call({ tool: 'Bash', command: 'git status' })
  await w.settled()

  expect(w.organized).toEqual(['unsettle', 'settle T-1'])
  expect(logLines(files).filter(line => line.includes('T-here'))).toHaveLength(1)
})

test("a go <slug> prompt waits for this session's drain that is settling the calling thread, so the settle lands before the unsettle", plugins, async ($, on) => {
  let release = () => {}
  const released = new Promise<void>(resolve => (release = resolve))
  on('mcp.call', { tool: 't3_thread_organize' }, async (_, e, next) => {
    if (e.args.threadId === QUEUED_HERE.thread) await released
    return next(e)
  })
  const w = world(on, { ...inMain, [resumeBeta]: arrived('beta') }, { ...inT3, cwd: MAIN })
  mock.clock(on, { now: NOW })
  on('tool.call', { tool: 'Bash' }, async () => {
    w.queueSettle(QUEUED_HERE)
    return bashRan('')
  })

  await $.tool.call({ tool: 'Bash', command: 'ledger task retire alpha' })
  await w.settled()
  const claiming = $.prompt.submit({ text: 'go beta' })
  await w.settled()
  expect(w.organized).toEqual([])

  release()
  await claiming
  await w.settled()
  expect(w.organized).toEqual(['settle T-here', 'unsettle'])
})

test("/ledger:go, whose ledger go claims the task, waits for this session's drain that is settling the calling thread too", plugins, async ($, on) => {
  let release = () => {}
  const released = new Promise<void>(resolve => (release = resolve))
  on('mcp.call', { tool: 't3_thread_organize' }, async (_, e, next) => {
    if (e.args.threadId === QUEUED_HERE.thread) await released
    return next(e)
  })
  const notParent = ran(1, JSON.stringify({ ok: false, error: 'kid has no child tasks.', code: 'not-a-parent' }))
  const w = world(on, { [GO_KID]: started('kid'), 'tree run kid --json': notParent }, inT3)
  mock.clock(on, { now: NOW })
  on('tool.call', { tool: 'Bash' }, async () => {
    w.queueSettle(QUEUED_HERE)
    return bashRan('')
  })

  await $.tool.call({ tool: 'Bash', command: 'ledger task retire alpha' })
  await w.settled()
  const going = $.command.run({ command: 'ledger:go', args: 'kid' })
  await w.settled()
  expect(w.organized).toEqual([])

  release()
  await going
  await w.settled()
  expect(w.organized).toEqual(['settle T-here', 'unsettle'])
})

test('a go <slug> prompt waits at most 5 s for a drain that hangs, then claims and unsettles', plugins, async ($, on) => {
  on('fs.read', { path: `${settleQueue(HOME)}/.${QUEUED_HERE.nonce}.json.session-1` }, async () => new Promise<never>(() => {}))
  const w = world(on, { ...inMain, [resumeBeta]: arrived('beta') }, { ...inT3, cwd: MAIN })
  const clock = mock.clock(on, { now: NOW })
  on('tool.call', { tool: 'Bash' }, async () => {
    w.queueSettle(QUEUED_HERE)
    return bashRan('')
  })

  await $.tool.call({ tool: 'Bash', command: 'ledger task retire alpha' })
  await w.settled()
  const claiming = $.prompt.submit({ text: 'go beta' })
  await w.settled()
  expect(w.organized).toEqual([])

  await clock.advance(T3_LIMIT_MS)
  expect(await answers(claiming)).toBe(true)
  await w.settled()
  expect(w.organized).toEqual(['unsettle'])
})

for (const [name, error, count] of [
  ['a refused', 'EACCES: permission denied', 1],
  ['a missing', "ENOENT: no such file or directory, open (another session's drain took it)", 0],
] as const) {
  test(`a go <slug> prompt that claims the task keeps a queued settle at ${name} read, and ${count === 1 ? 'writes the error' : 'writes nothing'} to ~/.claude/ledger-t3.log`, plugins, async ($, on) => {
    const entry = settleEntryFile(HOME, QUEUED_HERE)
    on('fs.read', { path: entry }, async () => ({ deny: error }))
    const files: Record<string, string> = {}
    const w = world(on, { ...inMain, [resumeBeta]: arrived('beta') }, { ...inT3, cwd: MAIN, files })
    mock.clock(on, { now: NOW })
    w.queueSettle(QUEUED_HERE)

    await $.prompt.submit({ text: 'go beta' })
    await w.settled()

    expect(w.organized).toEqual(['unsettle'])
    expect(files[entry]).toBe(JSON.stringify(QUEUED_HERE))
    expect(logLines(files).filter(line => line.includes(error.slice(0, 6)))).toHaveLength(count)
  })
}

test('/ledger:go, whose ledger go claims the task, drops a settle queued for the calling thread too', plugins, async ($, on) => {
  const notParent = ran(1, JSON.stringify({ ok: false, error: 'kid has no child tasks.', code: 'not-a-parent' }))
  const w = world(on, { [GO_KID]: started('kid'), 'tree run kid --json': notParent }, inT3)
  on('tool.call', { tool: 'Bash' }, async () => bashRan(''))
  w.queueSettle(QUEUED_HERE)

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await w.settled()
  await $.tool.call({ tool: 'Bash', command: 'git status' })
  await w.settled()

  expect(w.organized).toEqual(['unsettle'])
})

test('a go <slug> prompt whose claim fails unsettles nothing', plugins, async ($, on) => {
  const w = world(on, { ...inMain, [resumeBeta]: ran(1, JSON.stringify({ ok: false, error: 'no task beta' })) }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })

  expect(w.organized).toEqual([])
})

const startBeta = 'task start beta --session session-1 --json'

test('a go <slug> prompt with nothing to resume, whose start goes on in place, unsettles the calling T3 thread', plugins, async ($, on) => {
  const w = world(on, { ...inMain, [resumeBeta]: notResumed('beta'), [startBeta]: arrived('beta', 'in-place') }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })

  expect(w.organized).toEqual(['unsettle'])
})

test('a go <slug> prompt with nothing to resume, whose start is refused, unsettles nothing', plugins, async ($, on) => {
  const w = world(on, { ...inMain, [resumeBeta]: notResumed('beta'), [startBeta]: done({ status: 'refused', reason: 'beta is done.' }) }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta' })

  expect(w.organized).toEqual([])
})

test("a start's first message that arrives unsettles the calling T3 thread", plugins, async ($, on) => {
  const w = world(on, { ...inMain, 'task arrive beta@repo --start S-1 --session session-1 --json': arrived('beta') }, { cwd: MAIN, t3: 'renames' })

  await $.prompt.submit({ text: 'go beta@repo #start:S-1' })

  expect(w.organized).toEqual(['unsettle'])
})

for (const [name, t3] of [['outside T3 Code', undefined], ['when T3 refuses the unsettle', 'fails']] as const) {
  test(`a go <slug> prompt ${name} still submits the prompt and logs nothing`, plugins, async ($, on) => {
    const w = world(on, { ...inMain, [resumeBeta]: arrived('beta') }, { cwd: MAIN, t3 })

    await $.prompt.submit({ text: 'go beta' })

    expect(w.events).toContain('submit: go beta')
    expect(w.events.filter(event => event.startsWith('log:'))).toEqual([])
  })
}

test('/ledger:go, whose ledger go claims the task, unsettles the calling T3 thread', plugins, async ($, on) => {
  const w = world(on, { [GO_KID]: started('kid') }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.organized).toEqual(['unsettle'])
})

test('/ledger:go that arms nothing, as its ledger go failed, unsettles nothing', plugins, async ($, on) => {
  const w = world(on, { [GO_KID]: ran(5, JSON.stringify({ ok: false, error: 'npm install failed' })) }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.organized).toEqual([])
})

test('/ledger:go of a task in another repo, which ledger go does not claim, unsettles nothing', plugins, async ($, on) => {
  const w = world(on, { [GO_KID]: started('kid', '/lib') }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.organized).toEqual([])
})

test('/ledger:go of a new task, which go.md has yet to make, unsettles nothing', plugins, async ($, on) => {
  const w = world(on, { [GO_KID]: ran(2, JSON.stringify({ ok: false, error: 'no task kid' })) }, { cwd: CWD, t3: 'renames' })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.armed).toEqual([{ mode: 'go', slug: 'kid', sessionId: 'session-1', isNew: true, main: MAIN }])
  expect(w.organized).toEqual([])
})

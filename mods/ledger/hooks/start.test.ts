import { expect, test } from 'claude-code/testing'

import { done, ledgerOf, MAIN, ran, refused, session, task, turnEnd, world, worktreeOf } from './fake-ledger.test-helper'

// LLP 0004: a `go <slug>@<key> #start:<id>` prompt arrives through `ledger task arrive --start`; a typed `go <slug>` resumes
// through `ledger task arrive --resume`, else starts through `ledger task start`; and /ledger:go tells of a thread it opened.

const CWD = worktreeOf('epic')
const SESSION = `session ${CWD} --json`
const KEY = 'github.com/me/repo'
const KID = `kid@${KEY}`
const WORKTREE = worktreeOf('kid')

const arrive = (id: string, sessionId = 'session-1') => `task arrive ${KID} --start ${id} --session ${sessionId} --json`
const resume = (name: string, from: string[] = [], sessionId = 'session-1') => ['task', 'arrive', name, '--resume', ...from, '--session', sessionId, '--json'].join(' ')
const start = (name: string, sessionId = 'session-1') => `task start ${name} --session ${sessionId} --json`
const arrived = (fields: object = {}) => done({ status: 'arrived', slug: 'kid', repo: KEY, worktree: WORKTREE, ...fields })
const notResumed = done({ status: 'refused', reason: `kid@${KEY} is no active task, so there is nothing to resume.` })
const claimedBy = (session: string) => ({ session, since: '2026-11-20T08:00:00Z', active: '2026-11-20T09:30:00Z' })
const heldBy = (session: string) => ran(3, JSON.stringify({ ok: false, error: `held: session ${session}`, held: claimedBy(session) }))
const RELAY = '[T3 Code: the agent in T3 thread "06773baa-d50f-4e22-abdb-97401ce007b6" sent this message, not the user.]'
/** The note T3 puts before a message that `t3 thread send` or another T3 tool sent, as a start's first message came on 2026-12-14. */
const CLI_NOTE = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]"
const reminder = (w: ReturnType<typeof world>): string => w.reminders.join('\n')

// arrival

for (const text of [`go ${KID} #start:S-1`, `${RELAY}\n\ngo ${KID} #start:S-1`, `${CLI_NOTE}\n\ngo ${KID} #start:S-1`, `go ${KID}   #start:S-1\n`]) {
  test(`the prompt ${JSON.stringify(text)} arrives with its start id in code, and tells the model to enter the worktree it gives`, async ($, on) => {
    const w = world(on, { [arrive('S-1')]: arrived() }, { cwd: MAIN })

    await $.prompt.submit({ text })

    expect(w.argvs()).toEqual([arrive('S-1').split(' ')])
    expect(reminder(w)).toContain(WORKTREE)
    expect(reminder(w)).toContain('EnterWorktree')
    expect(reminder(w)).toContain('ledger')
  })
}

test('an arrival waits as long as a long command may, as it pulls for its start and may install packages', async ($, on) => {
  const w = world(on, { [arrive('S-1')]: arrived() }, { cwd: MAIN })

  await $.prompt.submit({ text: `go ${KID} #start:S-1` })

  expect(w.calls[0]?.timeoutMs).toBe(600_000)
})

test('a refused arrival adds its reason, tells the model to start no work, and claims nothing', async ($, on) => {
  const reason = `kid@${KEY} holds no start S-1, after 30 s of pulls. Start it again.`
  const w = world(on, { [arrive('S-1')]: done({ status: 'refused', reason }) }, { cwd: MAIN })

  await $.prompt.submit({ text: `go ${KID} #start:S-1` })

  expect(w.argvs()).toEqual([arrive('S-1').split(' ')])
  expect(reminder(w)).toContain(reason)
  expect(reminder(w)).not.toContain('EnterWorktree')
})

test('an arrival taken over while it arrived passes its warning on, with the worktree', async ($, on) => {
  const warning = 'The start S-1 of kid was taken over by the start S-2 while it arrived; this session holds kid now.'
  const w = world(on, { [arrive('S-1')]: arrived({ warning }) }, { cwd: MAIN })

  await $.prompt.submit({ text: `go ${KID} #start:S-1` })

  expect(reminder(w)).toContain(warning)
  expect(reminder(w)).toContain(WORKTREE)
})

test('the arrival of a parent says this thread is its thread now and names the run of its tree', async ($, on) => {
  const w = world(on, { [arrive('S-1')]: done({ status: 'arrived', slug: 'kid', repo: KEY, parent: true }) }, { cwd: MAIN })

  await $.prompt.submit({ text: `go ${KID} #start:S-1` })

  expect(reminder(w)).toContain('/ledger:go kid')
  expect(reminder(w)).not.toContain('EnterWorktree')
})

test('an arrival that fails passes the prompt on with a line that says why', async ($, on) => {
  const w = world(on, { [arrive('S-1')]: refused('The store is locked.') }, { cwd: MAIN })

  await $.prompt.submit({ text: `go ${KID} #start:S-1` })

  expect(w.events).toEqual([`submit: go ${KID} #start:S-1`])
  expect(reminder(w)).toContain('The store is locked.')
})

for (const text of [`go ${KID} #start:`, `go ${KID} #start:S-1 now`, `go ${KID} start:S-1`, `go ${KID}#start:S-1`]) {
  test(`the prompt ${JSON.stringify(text)} is no arrival`, async ($, on) => {
    const w = world(on, {}, { cwd: MAIN })

    await $.prompt.submit({ text })

    expect(w.argvs().filter(argv => argv.includes('--start'))).toEqual([])
  })
}

// a typed go <slug>

test('a typed go <slug> of a task this session holds resumes it with arrive --resume, and starts nothing', async ($, on) => {
  const w = world(on, { [resume('kid')]: arrived() }, { cwd: CWD })

  await $.prompt.submit({ text: 'go kid' })

  expect(w.argvs()).toEqual([resume('kid').split(' ')])
  expect(reminder(w)).toContain(WORKTREE)
  expect(reminder(w)).toContain('EnterWorktree')
})

test('a typed go <slug> that is no resume starts the task with ledger task start, and tells the model the work thread opened and this session stays', async ($, on) => {
  const opened = done({ status: 'started', slug: 'kid', repo: KEY, host: 'desk', project: MAIN, thread: 'thread-9', start: 'S-1' })
  const w = world(on, { [resume('kid')]: notResumed, [start('kid')]: opened }, { cwd: CWD })

  await $.prompt.submit({ text: 'go kid' })

  expect(w.argvs()).toEqual([resume('kid').split(' '), start('kid').split(' ')])
  expect(w.calls[1]?.timeoutMs).toBe(600_000)
  for (const part of ['desk', 'thread-9', 'stays']) expect(reminder(w)).toContain(part)
  expect(reminder(w)).not.toContain('EnterWorktree')
})

test('a typed go <slug>@<key> hands the key on to the resume and the start as it was typed', async ($, on) => {
  const opened = done({ status: 'started', slug: 'kid', repo: KEY, host: 'desk', project: MAIN, thread: 'thread-9', start: 'S-1' })
  const w = world(on, { [resume(KID)]: notResumed, [start(KID)]: opened }, { cwd: '/home' })

  await $.prompt.submit({ text: `go ${KID}` })

  expect(w.argvs()).toEqual([resume(KID).split(' '), start(KID).split(' ')])
})

test('a typed go <slug> that starts in place tells the model to enter the worktree', async ($, on) => {
  const w = world(on, { [resume('kid')]: notResumed, [start('kid')]: done({ status: 'in-place', slug: 'kid', repo: KEY, worktree: WORKTREE, start: 'S-1' }) }, { cwd: MAIN })

  await $.prompt.submit({ text: 'go kid' })

  expect(reminder(w)).toContain(WORKTREE)
  expect(reminder(w)).toContain('EnterWorktree')
})

test('a typed go <slug> whose start is under way elsewhere says so, and starts no work here', async ($, on) => {
  const w = world(on, { [resume('kid')]: notResumed, [start('kid')]: done({ status: 'starting', slug: 'kid', repo: KEY, host: 'mini' }) }, { cwd: MAIN })

  await $.prompt.submit({ text: 'go kid' })

  expect(reminder(w)).toContain('mini')
  expect(reminder(w)).not.toContain('EnterWorktree')
})

test('a typed go <slug> whose start is refused passes the reason on word for word', async ($, on) => {
  const reason = 'No T3 runs on this machine to open a thread for kid. Open a session in /repo and run go kid@github.com/me/repo there.'
  const w = world(on, { [resume('kid')]: notResumed, [start('kid')]: done({ status: 'refused', reason }) }, { cwd: MAIN })

  await $.prompt.submit({ text: 'go kid' })

  expect(reminder(w)).toContain(reason)
})

test('a typed go <slug> whose start asks hands the model the question and its options word for word, which leaves the clear-point offer for later', { options: { clearPointTokens: 100 } }, async ($, on) => {
  const question = 'kid is a task of 2 repos: github.com/me/repo and github.com/me/other. Which one is meant?'
  const options = [`kid@${KEY}`, 'kid@github.com/me/other']
  const w = world(
    on,
    {
      [SESSION]: session(CWD, task('epic')),
      [`worktrees auto-prune ${CWD} --json`]: done({ ledger: ledgerOf('epic'), worktree: CWD, marker: '', finished: false, outcome: 'unchanged' }),
      [resume('kid')]: notResumed,
      [start('kid')]: done({ status: 'asks', question, options }),
    },
    { cwd: CWD },
  )

  w.useContext(120)
  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: 'go kid' })

  expect(w.reminders.length).toBe(1)
  expect(reminder(w)).toContain(question)
  for (const option of options) expect(reminder(w)).toContain(`"${option}"`)
  expect(reminder(w)).toContain('AskUserQuestion')
})

test('a typed go <slug> of a task another session holds live asks the operator, as the held claim did, and starts nothing', async ($, on) => {
  const w = world(on, { [resume('kid')]: heldBy('session-2') }, { cwd: CWD })

  await $.prompt.submit({ text: 'go kid' })

  expect(w.argvs()).toEqual([resume('kid').split(' ')])
  expect(reminder(w)).toContain('Task kid is held by session session-2')
  expect(reminder(w)).toContain('"Take over"')
})

test('the go <slug> a cleared /ledger:go queued resumes the task from the session that handed it over, not as a start', async ($, on) => {
  const started = done({ slug: 'kid', main: MAIN, ledger: ledgerOf('kid'), worktree: WORKTREE, branch: 'me/kid', promoted: false, chain: [], warnings: [] })
  const autoPrune = { [`worktrees auto-prune ${CWD} --json`]: done({ ledger: ledgerOf('epic'), worktree: CWD, marker: '', finished: false, outcome: 'unchanged' }) }
  const w = world(
    on,
    { [SESSION]: session(CWD, task('epic')), 'go kid --session session-1 --json': started, ...autoPrune, 'task release --all --session session-1': ran(0, ''), [resume('kid', ['--from', 'session-1'], 'session-2')]: arrived() },
    { cwd: CWD },
  )
  w.clearsTo('session-2')

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(w.events.slice(0, 2)).toEqual(['clear', 'submit: go kid'])
  expect(w.argvs().filter(argv => argv[1] === 'arrive' || argv[1] === 'start' || argv[1] === 'claim')).toEqual([resume('kid', ['--from', 'session-1'], 'session-2').split(' ')])
  expect(reminder(w)).toContain(WORKTREE)
})

test('a typed go <slug> claims nothing with ledger task claim any more', async ($, on) => {
  const w = world(on, { [resume('kid')]: arrived() }, { cwd: CWD })

  await $.prompt.submit({ text: 'go kid' })

  expect(w.argvs().filter(argv => argv[1] === 'claim')).toEqual([])
})

// a go <slug> another session's agent sent

test("an agent's go <slug> resumes a task this session holds", async ($, on) => {
  const w = world(on, { [resume('kid')]: arrived() }, { cwd: CWD })

  await $.prompt.submit({ text: `${RELAY}\n\ngo kid` })

  expect(w.argvs()).toEqual([resume('kid').split(' ')])
  expect(reminder(w)).toContain(WORKTREE)
})

test('a go <slug> after the note of a T3 tool resumes a task this session holds', async ($, on) => {
  const w = world(on, { [resume('kid')]: arrived() }, { cwd: CWD })

  await $.prompt.submit({ text: `${CLI_NOTE}\n\ngo kid` })

  expect(w.argvs()).toEqual([resume('kid').split(' ')])
  expect(reminder(w)).toContain(WORKTREE)
})

test('a go <slug> after the note of a T3 tool is not typed: when it is no resume, it starts nothing', async ($, on) => {
  const w = world(on, { [resume('kid')]: notResumed, [start('kid')]: done({ status: 'in-place', slug: 'kid', repo: KEY, worktree: WORKTREE, start: 'S-1' }) }, { cwd: CWD })

  await $.prompt.submit({ text: `${CLI_NOTE}\n\ngo kid` })

  expect(w.argvs()).toEqual([resume('kid').split(' ')])
  expect(reminder(w)).toContain('is no active task, so there is nothing to resume')
})

for (const text of [`${CLI_NOTE}\n\n${CLI_NOTE}\n\ngo ${KID} #start:S-1`, `please\n\n${CLI_NOTE}\n\ngo ${KID} #start:S-1`]) {
  test(`the prompt ${JSON.stringify(text)} arrives nowhere: only one leading T3 note may come before the go line`, async ($, on) => {
    const w = world(on, { [arrive('S-1')]: arrived() }, { cwd: MAIN })

    await $.prompt.submit({ text })

    expect(w.argvs()).toEqual([])
  })
}

test("an agent's go <slug> that is no resume starts nothing: it adds the reason, and only the operator starts the task", async ($, on) => {
  const w = world(on, { [resume('kid')]: notResumed, [start('kid')]: done({ status: 'in-place', slug: 'kid', repo: KEY, worktree: WORKTREE, start: 'S-1' }) }, { cwd: CWD })

  await $.prompt.submit({ text: `${RELAY}\n\ngo kid` })

  expect(w.argvs()).toEqual([resume('kid').split(' ')])
  expect(reminder(w)).toContain('is no active task, so there is nothing to resume')
  expect(reminder(w)).toContain('operator')
  expect(reminder(w)).not.toContain('EnterWorktree')
})

test("the clear-point go <slug> queued in a fresh T3 run, which T3 relays from the agent, resumes from the session that handed it over and starts nothing", async ($, on) => {
  const started = done({ slug: 'kid', main: MAIN, ledger: ledgerOf('kid'), worktree: WORKTREE, branch: 'me/kid', promoted: false, chain: [], warnings: [] })
  const handed = resume('kid', ['--from', 'session-1'], 'session-2')
  const w = world(
    on,
    { [SESSION]: session(CWD, task('epic')), 'go kid --session session-1 --json': started, 'task release --all --session session-1': ran(0, ''), [handed]: notResumed, [start('kid', 'session-2')]: done({ status: 'in-place', slug: 'kid', repo: KEY, worktree: WORKTREE, start: 'S-1' }) },
    { cwd: CWD },
  )
  w.breakCall('clear', 1)

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)
  w.newSession('session-2')
  await $.prompt.submit({ text: `${RELAY}\n\ngo kid` })

  expect(w.argvs().filter(argv => argv[1] === 'arrive' || argv[1] === 'start')).toEqual([handed.split(' ')])
  expect(reminder(w)).toContain('nothing to resume')
})

test('a typed go <slug> that ends a clear-point hand-over only resumes it: it starts nothing', async ($, on) => {
  const started = done({ slug: 'kid', main: MAIN, ledger: ledgerOf('kid'), worktree: WORKTREE, branch: 'me/kid', promoted: false, chain: [], warnings: [] })
  const handed = resume('kid', ['--from', 'session-1'], 'session-2')
  const w = world(
    on,
    { [SESSION]: session(CWD, task('epic')), 'go kid --session session-1 --json': started, 'task release --all --session session-1': ran(0, ''), [handed]: notResumed, [start('kid', 'session-2')]: done({ status: 'in-place', slug: 'kid', repo: KEY, worktree: WORKTREE, start: 'S-1' }) },
    { cwd: CWD },
  )
  w.breakCall('clear', 1)

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)
  w.newSession('session-2')
  await $.prompt.submit({ text: 'go kid' })

  expect(w.argvs().filter(argv => argv[1] === 'arrive' || argv[1] === 'start')).toEqual([handed.split(' ')])
  expect(reminder(w)).toContain('only resumes')
})

// /ledger:go of a task that opens a work thread

const threadStarted = (status: 'started' | 'starting') =>
  done({ status, slug: 'kid', repo: KEY, host: 'desk', ...(status === 'started' ? { project: MAIN, thread: 'thread-9', start: 'S-1' } : {}) })

for (const status of ['started', 'starting'] as const) {
  for (const from of [[], ['--from', 'T-parent@E-1']]) {
    test(`/ledger:go kid${from.length === 0 ? '' : ' --from'} whose ledger go answers ${status} says where the work goes on, arms no clear and leaves this session as it is`, async ($, on) => {
      const go = ['go', 'kid', ...from, '--session', 'session-1', '--json'].join(' ')
      const w = world(on, { [SESSION]: session(CWD, task('epic')), [go]: threadStarted(status) }, { cwd: CWD })

      const { text } = await $.command.run({ command: 'ledger:go', args: ['kid', ...from].join(' ') })
      await $.turn.complete(turnEnd)

      expect(text).toContain('desk')
      if (status === 'started') expect(text).toContain('thread-9')
      expect(text).toContain('stays')
      expect(text).not.toContain('undefined')
      expect(w.armed).toEqual([])
      expect(w.events).not.toContain('clear')
      expect(w.markdown()).toBeUndefined()
    })
  }
}

/** Records each value /ledger:go writes to ledger.goStart. */
function goStarts(on: Parameters<typeof world>[0]): unknown[] {
  const written: unknown[] = []
  on('state.set', { plugin: 'ledger', key: 'goStart' }, async (_, e, next) => {
    written.push(e.value)
    return next(e)
  })
  return written
}

test('/ledger:go kid whose ledger go opened a work thread hands kid off in ledger.goStart, with its slug and repo key, after its start', async ($, on) => {
  world(on, { [SESSION]: session(CWD, task('epic')), 'go kid --session session-1 --json': threadStarted('started') }, { cwd: CWD })
  const written = goStarts(on)

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(written).toEqual([
    { phase: 'start', sessionId: 'session-1', target: 'kid', ownTask: false, takeOver: false },
    { phase: 'handedOff', sessionId: 'session-1', target: 'kid', slug: 'kid', repo: KEY },
  ])
})

test('/ledger:go kid whose ledger go found another start of kid under way hands nothing off, as nothing new started', async ($, on) => {
  world(on, { [SESSION]: session(CWD, task('epic')), 'go kid --session session-1 --json': threadStarted('starting') }, { cwd: CWD })
  const written = goStarts(on)

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(written).toEqual([{ phase: 'start', sessionId: 'session-1', target: 'kid', ownTask: false, takeOver: false }])
})

test('/ledger:go kid whose hand-off write is refused still says where the work goes on', async ($, on) => {
  world(on, { [SESSION]: session(CWD, task('epic')), 'go kid --session session-1 --json': threadStarted('started') }, { cwd: CWD })
  on('state.set', { plugin: 'ledger', key: 'goStart' }, async (_, e, next) => (e.value?.phase === 'handedOff' ? { deny: 'state goStart is down' } : next(e)))

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(text).toContain('thread-9')
})

test('/ledger:go through the Skill tool whose ledger go opened a work thread answers with where the work goes on, and arms no clear', async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), 'go kid --session session-1 --json': threadStarted('started') }, { cwd: CWD })

  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' })

  expect(answer.deny).toContain('thread-9')
  expect(answer.deny).not.toContain('undefined')
  expect(w.armed).toEqual([])
  expect(w.skills).toEqual([])
})

// /ledger:go of a new task, which go.md writes and starts with `ledger task start --new`

const NEW_API = {
  [SESSION]: session(CWD, task('epic')),
  'go new-api --session session-1 --json': refused('No backlog task new-api for the repo at /repo.', 2),
  'list --json': done({ tasks: [task('epic'), task('new-api', { status: 'active' })] }),
  'task release --all --session session-1': ran(0, ''),
}
const GO_MD_START = `f=~/.claude/rules/10-operating-model.md\n"$(cd -P "$(dirname "$f")/.." && pwd)/bin/ledger" task start --new --slug new-api --goal 'Serve the API.' --kind code`
const startPrinted = {
  started: `started  new-api@${KEY} on desk\nthread   thread-9\nproject  ${MAIN}`,
  starting: `starting new-api@${KEY}: another start of it is under way on desk`,
  'in-place': `in place new-api@${KEY}\nworktree ${worktreeOf('new-api')}`,
}

for (const [status, command] of [
  ['started', GO_MD_START],
  ['starting', GO_MD_START],
  ['started', `${MAIN}/bin/ledger task start --new --slug new-api --goal 'Serve the API.' --repo repo`],
] as const) {
  test(`/ledger:go <new slug> whose ledger task start answers ${status} in ${JSON.stringify(command.slice(-40))} leaves this session as it is: no clear and no go <slug>`, async ($, on) => {
    const w = world(on, NEW_API, { cwd: CWD })
    on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout: startPrinted[status], stderr: '', interrupted: false } }))

    await $.command.run({ command: 'ledger:go', args: 'new-api' })
    await $.tool.call({ tool: 'Bash', command })
    await $.turn.complete(turnEnd)

    expect(w.events.filter(event => event === 'clear' || event.startsWith('submit: '))).toEqual([])
    expect(w.argvs().filter(([command, action]) => command === 'task' && action === 'release')).toEqual([])
  })
}

test('/ledger:go <new slug> whose ledger task start goes on in place clears and continues in the task, as before', async ($, on) => {
  const w = world(on, NEW_API, { cwd: CWD })
  on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout: startPrinted['in-place'], stderr: '', interrupted: false } }))

  await $.command.run({ command: 'ledger:go', args: 'new-api' })
  await $.tool.call({ tool: 'Bash', command: GO_MD_START })
  await $.turn.complete(turnEnd)

  expect(w.events.filter(event => event === 'clear' || event.startsWith('submit: '))).toEqual(['clear', 'submit: go new-api'])
})

test('/ledger:go <new slug> keeps its clear when a started line comes from no ledger task start', async ($, on) => {
  const w = world(on, NEW_API, { cwd: CWD })
  on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout: startPrinted.started, stderr: '', interrupted: false } }))

  await $.command.run({ command: 'ledger:go', args: 'new-api' })
  await $.tool.call({ tool: 'Bash', command: 'cat notes.txt' })
  await $.turn.complete(turnEnd)

  expect(w.events.filter(event => event === 'clear' || event.startsWith('submit: '))).toEqual(['clear', 'submit: go new-api'])
})

const ASKS_REPO = `Which repo is the new task new-api for?\n- ${KEY}\n- github.com/other/app`
type BashAnswer = { result: { stdout: string; stderr: string; interrupted: false }; isError?: true; text?: string }
const printed = (stdout: string): BashAnswer => ({ result: { stdout, stderr: '', interrupted: false } })
const clearsOrSends = (w: ReturnType<typeof world>) => w.events.filter(event => event === 'clear' || event.startsWith('submit: '))

for (const [name, answer] of [
  ['is refused', printed('refused  No T3 runs on this machine to open a thread for new-api. Open a session in /repo and run go new-api@github.com/me/repo there.')],
  ['fails', { ...printed(''), isError: true, text: 'Exit code 1\nA backlog task new-api already exists.' }],
  ['asks which repo', printed(ASKS_REPO)],
  ['answers in JSON that it is refused', printed(JSON.stringify({ ok: true, status: 'refused', reason: 'No T3 here.' }))],
] as const) {
  test(`/ledger:go <new slug> whose ledger task start ${name} neither clears nor hands the task over`, async ($, on) => {
    const w = world(on, NEW_API, { cwd: CWD })
    on('tool.call', { tool: 'Bash' }, async () => answer)

    await $.command.run({ command: 'ledger:go', args: 'new-api' })
    await $.tool.call({ tool: 'Bash', command: GO_MD_START })
    await $.turn.complete(turnEnd)

    expect(clearsOrSends(w)).toEqual([])
    expect(w.argvs().filter(([command, action]) => command === 'task' && action === 'release')).toEqual([])
  })
}

test('/ledger:go <new slug> whose ledger task start asks, then goes on in place for the repo picked, clears and continues in the task', async ($, on) => {
  const w = world(on, NEW_API, { cwd: CWD })
  const answers = [printed(ASKS_REPO), printed(startPrinted['in-place'])]
  on('tool.call', { tool: 'Bash' }, async () => answers.shift() ?? printed(''))

  await $.command.run({ command: 'ledger:go', args: 'new-api' })
  await $.tool.call({ tool: 'Bash', command: GO_MD_START })
  await $.tool.call({ tool: 'Bash', command: `${GO_MD_START} --repo ${KEY}` })
  await $.turn.complete(turnEnd)

  expect(clearsOrSends(w)).toEqual(['clear', 'submit: go new-api'])
})

test('a ledger task start of another slug leaves the arm of the new task alone', async ($, on) => {
  const w = world(on, NEW_API, { cwd: CWD })
  on('tool.call', { tool: 'Bash' }, async () => printed('refused  other is done.'))

  await $.command.run({ command: 'ledger:go', args: 'new-api' })
  await $.tool.call({ tool: 'Bash', command: `${MAIN}/bin/ledger task start other` })
  await $.turn.complete(turnEnd)

  expect(clearsOrSends(w)).toEqual(['clear', 'submit: go new-api'])
})

test('a ledger task start --new --slug=<slug> counts for the new task as --slug <slug> does', async ($, on) => {
  const w = world(on, NEW_API, { cwd: CWD })
  on('tool.call', { tool: 'Bash' }, async () => printed('refused  No T3 here.'))

  await $.command.run({ command: 'ledger:go', args: 'new-api' })
  await $.tool.call({ tool: 'Bash', command: `${MAIN}/bin/ledger task start --new --slug=new-api --goal 'Serve the API.' --kind code` })
  await $.turn.complete(turnEnd)

  expect(clearsOrSends(w)).toEqual([])
})

test('a typed go <slug> in a session that holds another task, which ledger task start switches in place with no T3 here, enters the new worktree', async ($, on) => {
  const w = world(on, { [SESSION]: session(CWD, task('epic')), [resume('kid')]: notResumed, [start('kid')]: done({ status: 'in-place', slug: 'kid', repo: KEY, worktree: WORKTREE, start: 'S-1' }) }, { cwd: CWD })

  await $.prompt.submit({ text: 'go kid' })

  expect(w.argvs().filter(argv => argv[1] === 'arrive' || argv[1] === 'start')).toEqual([resume('kid').split(' '), start('kid').split(' ')])
  expect(reminder(w)).toContain(WORKTREE)
  expect(reminder(w)).toContain('EnterWorktree')
})

test('the go <slug> a cleared /ledger:next queued resumes the task from the session that handed it over', async ($, on) => {
  const autoPrune = { [`worktrees auto-prune ${CWD} --json`]: done({ ledger: ledgerOf('epic'), worktree: CWD, marker: '', finished: false, outcome: 'unchanged' }) }
  const handed = resume('epic', ['--from', 'session-1'], 'session-2')
  const w = world(on, { [SESSION]: session(CWD, task('epic')), ...autoPrune, 'task release --all --session session-1': ran(0, ''), [handed]: arrived({ slug: 'epic', worktree: CWD }) }, { cwd: CWD })
  w.clearsTo('session-2')

  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.events.slice(0, 2)).toEqual(['clear', 'submit: go epic'])
  expect(w.argvs().filter(argv => argv[1] === 'arrive' || argv[1] === 'start')).toEqual([handed.split(' ')])
})

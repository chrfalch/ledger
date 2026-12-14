import type { PluginState } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { done, ledgerOf, MAIN, ran, refused, removedSession, session, task, turnEnd, world, worktreeOf } from './fake-ledger.test-helper'
import { continueTypedArgs, GO_FROM_SUBAGENT, lookupFailedMessage, newThreadMixMessage, NEXT_FROM_SUBAGENT, nextAfterSwitchMessage, noLedgerMessage, notClearedMessage, oneSwitchPerTurnMessage, removedFolderMessage, typedOnlyMessage } from './ledger'

const CWD = worktreeOf('epic')
const SESSION = `session ${CWD} --json`
const EPIC = ledgerOf('epic')
const UNCHANGED = 'Nothing was written, and the session was not cleared.'

const autoPrune = (worktree: string) => `worktrees auto-prune ${worktree} --json`
const autoClean = (worktree: string) => `worktrees auto-clean --session session-1 --worktree ${worktree} --json`
const cleanArgv = (worktree: string) => ['worktrees', 'auto-clean', '--session', 'session-1', '--worktree', worktree, '--json']
const unchanged = (worktree: string, finished = false) => done({ ledger: EPIC, worktree, marker: '', finished, outcome: 'unchanged' })

/** `ledger go --json` of a task that already has a worktree, unless `fields` say otherwise. */
const started = (slug: string, fields: object = {}) =>
  done({ slug, main: MAIN, ledger: ledgerOf(slug), worktree: worktreeOf(slug), branch: `me/${slug}`, promoted: false, chain: [], warnings: [], ...fields })

const ownEpic = (extra: Parameters<typeof task>[1] = {}) => session(CWD, task('epic', extra))

// close and next

test('/ledger:close passes the task to close.md, and the turn end clears without a go', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })

  await $.command.run({ command: 'ledger:close', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.markdown()).toEqual({ command: 'ledger:close', args: 'ledger: epic' })
  expect(w.argvs()).toEqual([
    ['session', CWD, '--json'],
    ['task', 'release', '--all', '--session', 'session-1'],
    cleanArgv(CWD),
  ])
  expect(w.events).toEqual(['clear'])
})

test('/ledger:close names a task whose repo is not the session repo as <slug>@<main>, as ledger notes --task takes it', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic({ main: '/lib' }) }, { cwd: CWD })

  await $.command.run({ command: 'ledger:close', args: '' })

  expect(w.markdown()).toEqual({ command: 'ledger:close', args: 'ledger: epic@/lib' })
})

test('/ledger:close in a removed session folder tells close.md there is no ledger, and still clears', async ($, on) => {
  const gone = worktreeOf('gone')
  const w = world(on, { [`session ${gone} --json`]: removedSession(gone) }, { cwd: gone, missing: [gone] })

  await $.command.run({ command: 'ledger:close', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.markdown()).toEqual({ command: 'ledger:close', args: 'ledger: none' })
  expect(w.calls[0]?.cwd).toBe(`${MAIN}/.claude/worktrees`)
  expect(w.events).toEqual(['clear'])
})

test('/ledger:next in a removed session folder says so and arms nothing', async ($, on) => {
  const gone = worktreeOf('gone')
  const w = world(on, { [`session ${gone} --json`]: removedSession(gone) }, { cwd: gone, missing: [gone] })

  const { text } = await $.command.run({ command: 'ledger:next', args: '' })

  expect(text).toBe(removedFolderMessage(gone))
  expect(w.armed).toEqual([])
  expect(w.markdown()).toBeUndefined()
})

for (const command of ['ledger:close', 'ledger:next']) {
  test(`/${command} in a folder with no ledger of its own says so and arms nothing`, async ($, on) => {
    const w = world(on, { [`session ${MAIN} --json`]: session(MAIN, undefined, [task('epic')]) }, { cwd: MAIN })

    const { text } = await $.command.run({ command, args: '' })

    expect(text).toBe(noLedgerMessage(MAIN))
    expect(w.armed).toEqual([])
    expect(w.markdown()).toBeUndefined()
  })
}

test('/ledger:next clears at the turn end, then continues the same task with go <slug>', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })

  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.markdown()?.command).toBe('ledger:next')
  expect(w.events).toEqual(['clear', 'submit: go epic'])
  expect(w.argvs()).toEqual([
    ['session', CWD, '--json'],
    ['task', 'release', '--all', '--session', 'session-1'],
    cleanArgv(CWD),
    ['task', 'arrive', 'epic', '--resume', '--from', 'session-1', '--session', 'session-1', '--json'],
  ])
})

test('/ledger:next of a finished child task shows the prune, how to finalize it, and that control goes back to its parent', async ($, on) => {
  const parent = { slug: 'umbrella', main: MAIN }
  const w = world(
    on,
    {
      [SESSION]: ownEpic({ parent }),
      [autoClean(CWD)]: done({ finished: true, message: 'Freed 1.2 GB: build folders of the finished task 1.2 GB (epic).' }),
    },
    { cwd: CWD },
  )

  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.events).toEqual([
    'clear',
    'log: Freed 1.2 GB: build folders of the finished task 1.2 GB (epic).',
    'log: Task epic is finished. Ask the question `ledger task gate finalize epic` prints.',
    'log: epic is a child task of umbrella: control goes back to umbrella, which starts its next child.',
    'submit: go epic',
  ])
  expect(w.argvs().some(argv => argv[0] === 'tree')).toBe(false)
})

test('a turn that ends without an answer clears nothing, and the arm is gone after it', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })

  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete({ ...turnEnd, reason: 'aborted', isAborted: true })
  await $.turn.complete({ ...turnEnd, turnId: 't2' })

  expect(w.events).not.toContain('clear')
})

test('a subagent turn end neither clears nor runs bin/ledger', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })

  await $.command.run({ command: 'ledger:close', args: '' })
  const before = w.calls.length
  await $.turn.complete({ ...turnEnd, agentId: 'a1' })

  expect(w.events).toEqual([])
  expect(w.calls.length).toBe(before)
})

// go

test('/ledger:go <slug> reads the session ledger, starts the task with one ledger go call, then clears and sends go <slug>', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid'), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.argvs()).toEqual([['session', CWD, '--json'], ['go', 'kid', '--session', 'session-1', '--json']])
  expect(w.calls[1]?.cwd).toBe(CWD)
  expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic' })
  expect(w.armed.length).toBe(1)
  await $.turn.complete(turnEnd)
  expect(w.events).toEqual(['clear', 'submit: go kid'])
})

test('/ledger:go gives ledger go the longest timeout, as its package install can take minutes', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid'), [autoPrune(EPIC)]: unchanged(EPIC) }, { cwd: CWD })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.calls[1]?.timeoutMs).toBe(600_000)
})

test('a ledger go whose package install failed (exit 5) says the worktree and ledger are kept and how to retry, and does not clear', async ($, on) => {
  const failed = refused('Could not install the packages of /repo/.claude/worktrees/kid: `npm ci` failed, as it exited 1.', 5)
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': failed }, { cwd: CWD })

  const { text = '' } = await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(text).toContain('packages did not install')
  expect(text).toContain('worktree and ledger are kept')
  expect(text).toContain('/ledger:go kid')
  expect(text).toContain('`npm ci` failed, as it exited 1.')
  expect(text).not.toContain(UNCHANGED)
  expect(w.markdown()).toBeUndefined()
  expect(w.armed).toEqual([])
  expect(w.events.filter(event => event === 'clear')).toEqual([])
})

test('/ledger:go of the own task of the session arms no previous task: the same slug and repo is the same task', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go epic --session session-1 --json': started('epic', { ledger: 'the store copy of epic' }) }, { cwd: CWD })

  await $.command.run({ command: 'ledger:go', args: 'epic' })

  expect(w.armed).toEqual([{ mode: 'go', slug: 'epic', sessionId: 'session-1', worktree: CWD, repo: 'repo' }])
  expect(w.markdown()?.args).toBe('task: epic\nledger: epic')
})

test('/ledger:go <parent> passes on the child it picked, the promotion, the unpark, the mark and each warning', async ($, on) => {
  const w = world(
    on,
    {
      [`session ${MAIN} --json`]: session(MAIN, undefined, [task('busy')]),
      'go epic --session session-1 --json': started('kid', {
        promoted: true,
        base: 'origin/main @ abc1234',
        chain: [{ slug: 'epic', main: MAIN }, { slug: 'kid', main: MAIN }],
        unparked: { date: '2026-11-10', reason: 'not yet' },
        marked: { parent: { slug: 'epic', main: MAIN }, ledger: '/home/.claude/ledger-backlog/repo/epic.md' },
        warnings: ['kid is not marked started in umbrella: gone'],
      }),
    },
    { cwd: MAIN },
  )

  await $.command.run({ command: 'ledger:go', args: 'epic' })

  expect(w.markdown()?.args).toBe(
    [
      'task: kid',
      'ledger: none',
      'parked: 2026-11-10 — not yet',
      `promoted: ${worktreeOf('kid')}`,
      'picked: epic > kid',
      'marked: /home/.claude/ledger-backlog/repo/epic.md',
      'warning: kid is not marked started in umbrella: gone',
    ].join('\n'),
  )
  await $.turn.complete(turnEnd)
  expect(w.events).toEqual(['clear', 'submit: go kid'])
})

test('/ledger:go <parent> whose child is in another repo says where it was started, and stays in this session', async ($, on) => {
  const lib = '/lib'
  const w = world(
    on,
    {
      [SESSION]: ownEpic(),
      'go umbrella --session session-1 --json': started('lib-part', {
        main: lib,
        ledger: ledgerOf('lib-part', lib),
        worktree: worktreeOf('lib-part', lib),
        promoted: true,
        chain: [{ slug: 'umbrella', main: MAIN }, { slug: 'lib-part', main: lib }],
        marked: { parent: { slug: 'umbrella', main: MAIN }, ledger: ledgerOf('umbrella') },
      }),
    },
    { cwd: CWD },
  )

  const { text } = await $.command.run({ command: 'ledger:go', args: 'umbrella' })

  expect(text).toContain('lib-part')
  expect(text).toContain(worktreeOf('lib-part', lib))
  expect(text).toContain(`Marked lib-part started in ${ledgerOf('umbrella')}.`)
  expect(text).toContain('The session was not cleared')
  expect(w.armed).toEqual([])
  expect(w.markdown()).toBeUndefined()
})

test('/ledger:go <new slug> asks go.md to make the task, and clears once a ledger has that slug', async ($, on) => {
  const w = world(
    on,
    {
      [SESSION]: ownEpic(),
      'go new-api --session session-1 --json': refused('No backlog task new-api for the repo at /repo.', 2),
      'list --json': done({ tasks: [task('new-api', { status: 'active' })] }),
      [autoPrune(CWD)]: unchanged(CWD),
    },
    { cwd: CWD },
  )

  await $.command.run({ command: 'ledger:go', args: 'new-api' })
  expect(w.markdown()?.args).toBe('task: new-api\nledger: epic\nnew: yes')
  await $.turn.complete(turnEnd)

  expect(w.argvs().slice(0, w.callsBeforeClear[0]).slice(-2)).toEqual([['list', '--json'], ['task', 'release', '--all', '--session', 'session-1']])
  expect(w.events).toEqual(['clear', 'submit: go new-api'])
})

test('/ledger:go <new slug> does not clear when go.md made no task', async ($, on) => {
  const w = world(
    on,
    { [SESSION]: ownEpic(), 'go new-api --session session-1 --json': refused('No backlog task new-api for the repo at /repo.', 2), 'list --json': done({ tasks: [task('epic')] }) },
    { cwd: CWD },
  )

  await $.command.run({ command: 'ledger:go', args: 'new-api' })
  await $.turn.complete(turnEnd)

  expect(w.events.length).toBe(1)
  expect(w.events[0]).toContain('did not create task new-api')
})

/** go.md made new-api, and its `ledger go` failed, so the task waits in the backlog. */
const NEW_API_IN_BACKLOG = {
  [SESSION]: ownEpic(),
  'go new-api --session session-1 --json': refused('No backlog task new-api for the repo at /repo.', 2),
  'list --json': done({ tasks: [task('epic'), task('new-api', { status: 'backlog' })] }),
  [autoPrune(CWD)]: unchanged(CWD),
}
const asking = (...labels: string[]) => {
  const questions = [{ question: 'What now?', header: 'Next', options: labels.map(label => ({ label, description: `Picks ${label}.` })), multiSelect: false }]
  return { tool: 'AskUserQuestion', questions } as const
}
const clearsAndSends = (w: ReturnType<typeof world>) => w.events.filter(event => event === 'clear' || event.startsWith('submit: '))

test('/ledger:go <new slug> neither clears nor sends go <slug> once go.md asks the operator about an exit 6', async ($, on) => {
  const w = world(on, { ...NEW_API_IN_BACKLOG }, { cwd: CWD })

  await $.command.run({ command: 'ledger:go', args: 'new-api' })
  await $.tool.call(asking('I fixed it', 'Pick another task', 'Stop'))
  await $.turn.complete(turnEnd)

  expect(clearsAndSends(w)).toEqual([])
  expect(w.argvs().filter(([command, action]) => command === 'task' && action === 'release')).toEqual([])
})

test('/ledger:go <new slug> neither clears nor sends go <slug> when its ledger task start fails with no question, as that go would only resume', async ($, on) => {
  const w = world(on, { ...NEW_API_IN_BACKLOG }, { cwd: CWD })
  on('tool.call', { tool: 'Bash' }, async () => ({ isError: true, result: { stdout: '', stderr: 'clone failed', interrupted: false }, text: 'Exit code 1' }))

  await $.command.run({ command: 'ledger:go', args: 'new-api' })
  await $.tool.call({ tool: 'Bash', command: "/repo/bin/ledger task start --new --slug new-api --goal 'Serve the API.' --kind code" })
  await $.turn.complete(turnEnd)

  expect(clearsAndSends(w)).toEqual([])
})

test('/ledger:go <new slug> still clears after a question that offers no "I fixed it"', async ($, on) => {
  const w = world(on, { ...NEW_API_IN_BACKLOG }, { cwd: CWD })

  await $.command.run({ command: 'ledger:go', args: 'new-api' })
  await $.tool.call(asking('Code', 'Docs'))
  await $.turn.complete(turnEnd)

  expect(clearsAndSends(w)).toEqual(['clear', 'submit: go new-api'])
})

test('after go.md asks about an exit 6 of a new task, an "I fixed it" pick may start it with /ledger:go in the same turn, and that switch clears', async ($, on) => {
  const w = world(on, { ...NEW_API_IN_BACKLOG }, { cwd: CWD })
  w.answerQuestion({ answers: { 'What now?': 'I fixed it' } })

  await $.command.run({ command: 'ledger:go', args: 'new-api' })
  await $.tool.call(asking('I fixed it', 'Pick another task', 'Stop'))
  w.reply('go new-api --session session-1 --json', started('new-api'))
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'new-api' })
  await $.turn.complete(turnEnd)

  expect(answer.deny).toBeUndefined()
  expect(clearsAndSends(w)).toEqual(['clear', 'submit: go new-api'])
})

const PERSON_TEXT = 'Git storage is not set up in ~/.claude/ledger-data: it is missing.\nRun ledger store sync init <url>.'
const PERSON_LINE = 'needs-operator: Git storage is not set up in ~/.claude/ledger-data: it is missing. Run ledger store sync init <url>.'
const needsPerson = ran(6, JSON.stringify({ ok: false, error: PERSON_TEXT, needsOperator: true }))

for (const command of ['ledger:close', 'ledger:next']) {
  test(`/${command} whose session lookup stops for a person to act hands its markdown a needs-operator: line, arms nothing and does not clear after the question`, async ($, on) => {
    const w = world(on, { [SESSION]: needsPerson }, { cwd: CWD })

    await $.command.run({ command, args: '' })
    await $.tool.call(asking('I fixed it', 'Stop'))
    await $.turn.complete(turnEnd)

    expect(w.markdown()).toEqual({ command, args: PERSON_LINE })
    expect(w.armed).toEqual([])
    expect(clearsAndSends(w)).toEqual([])
    expect(w.argvs().filter(([command, action]) => command === 'task' && action === 'release')).toEqual([])
  })

  test(`/${command} whose session lookup stops for a person looks the session up once in its turn, not again at the turn end`, async ($, on) => {
    const w = world(on, { [SESSION]: needsPerson }, { cwd: CWD })

    await $.command.run({ command, args: '' })
    await $.tool.call(asking('I fixed it', 'Stop'))
    await $.turn.complete(turnEnd)

    expect(w.argvs().filter(([action]) => action === 'session')).toHaveLength(1)
  })

  test(`/${command} whose session lookup stops for a person looks the session up once, also after a tool call of its turn may have opened a PR`, async ($, on) => {
    const w = world(on, { [SESSION]: needsPerson }, { cwd: CWD })
    on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout: '', stderr: '', interrupted: false } }))

    await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
    await $.command.run({ command, args: '' })
    await $.turn.complete(turnEnd)

    expect(w.argvs().filter(([action]) => action === 'session')).toHaveLength(1)
  })

  test(`/${command} whose session lookup stops for a person drops the clear an earlier command of its turn armed`, async ($, on) => {
    const replies = { [SESSION]: ownEpic() }
    const w = world(on, replies, { cwd: CWD })

    await $.command.run({ command: command === 'ledger:close' ? 'ledger:next' : 'ledger:close', args: '' })
    replies[SESSION] = needsPerson
    await $.command.run({ command, args: '' })
    await $.turn.complete(turnEnd)

    expect(w.markdown()).toEqual({ command, args: PERSON_LINE })
    expect(clearsAndSends(w)).toEqual([])
  })

  test(`/${command} whose session lookup fails with exit 1 answers that it could not check the ledger, and arms nothing`, async ($, on) => {
    const w = world(on, { [SESSION]: refused('The store is locked.') }, { cwd: CWD })

    const { text } = await $.command.run({ command, args: '' })

    expect(text).toBe(lookupFailedMessage('The store is locked.'))
    expect(w.markdown()).toBeUndefined()
    expect(w.armed).toEqual([])
  })
}

test('/ledger:go answers a refusal of ledger go with its error, and arms nothing', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go epic-two --session session-1 --json': refused('The branch epic-two already exists in /repo.') }, { cwd: CWD })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'epic-two' })

  expect(text).toContain('The branch epic-two already exists in /repo.')
  expect(text).toContain(UNCHANGED)
  expect(w.armed).toEqual([])
  expect(w.markdown()).toBeUndefined()
})

test('/ledger:go of a missing task whose name cannot be a new slug is refused, not created', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go Fix_Login --session session-1 --json': refused('No backlog task Fix_Login for the repo at /repo.', 2) }, { cwd: CWD })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'Fix_Login' })

  expect(text).toContain('No backlog task Fix_Login')
  expect(w.armed).toEqual([])
})

test('/ledger:go with no slug or with a description answers usage and runs nothing', async ($, on) => {
  const w = world(on, {}, { cwd: CWD })

  const empty = await $.command.run({ command: 'ledger:go', args: ' ' })
  const description = await $.command.run({ command: 'ledger:go', args: 'fix the login page' })

  expect(empty.text).toContain('Usage: /ledger:go <slug>')
  expect(description.text).toContain('/ledger:task fix the login page.')
  expect(w.calls).toEqual([])
})

test('a turn switches once: /ledger:go after /ledger:next is refused before ledger go runs', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })

  await $.command.run({ command: 'ledger:next', args: '' })
  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(text).toBe(oneSwitchPerTurnMessage({ mode: 'next', slug: 'epic' }, 'kid'))
  expect(w.argvs()).toEqual([['session', CWD, '--json']])
  await $.turn.complete(turnEnd)
  expect(w.events).toEqual(['clear', 'submit: go epic'])
})

test('a second /ledger:go in the same turn is refused', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid') }, { cwd: CWD })

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  const { text } = await $.command.run({ command: 'ledger:go', args: 'other' })

  expect(text).toBe(oneSwitchPerTurnMessage({ mode: 'go', slug: 'kid' }, 'other'))
  expect(w.argvs().filter(([command]) => command === 'go')).toEqual([['go', 'kid', '--session', 'session-1', '--json']])
})

// go through the Skill tool

test('/ledger:go through the Skill tool starts the task and hands go.md the same lines', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid') }, { cwd: CWD })

  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' })

  expect(answer.deny).toBeUndefined()
  expect(w.skills).toEqual([{ skill: 'ledger:go', args: 'task: kid\nledger: epic' }])
  await $.turn.complete(turnEnd)
  expect(w.events).toEqual(['clear', 'submit: go kid'])
})

test('/ledger:go through the Skill tool from a subagent is refused before anything runs', async ($, on) => {
  const w = world(on, {}, { cwd: CWD })

  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid', agentId: 'a1' })

  expect(answer.deny).toBe(GO_FROM_SUBAGENT)
  expect(w.calls).toEqual([])
  expect(w.armed).toEqual([])
})

test('/ledger:go through the Skill tool with the task: and ledger: lines as its argument is refused', async ($, on) => {
  const w = world(on, {}, { cwd: CWD })

  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'task: kid\nledger: epic' })

  expect(answer.deny).toContain('takes a task slug, such as kid')
  expect(w.calls).toEqual([])
})

test('a No at the permission prompt disarms /ledger:go and says what was already done', async ($, on) => {
  const w = world(
    on,
    { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid', { promoted: true, base: 'origin/main @ abc1234' }), [autoPrune(CWD)]: unchanged(CWD) },
    { cwd: CWD },
  )
  w.answerSkill({ isError: true, text: 'The user said no.' })

  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(answer.text).toContain(`Promoted backlog task kid: its branch, worktree and ledger are at ${worktreeOf('kid')}.`)
  expect(w.events).not.toContain('clear')
})

// next through the Skill tool, after the operator's pick in the clear-point question box

const CLEAR_POINT = 'Clear point. Ledger updated. Clear the session and continue?'
const clearPointQuestions = [
  {
    question: CLEAR_POINT,
    header: 'Clear point',
    options: [
      { label: 'Save, clear and continue (Recommended)', description: 'Writes the ledger, clears the session and continues the task.' },
      { label: 'Not yet', description: 'Stops here and waits.' },
    ],
    multiSelect: false,
  },
]
const askClearPoint = { tool: 'AskUserQuestion', questions: clearPointQuestions } as const
const NEXT_ARM = { mode: 'next', slug: 'epic', previous: { slug: 'epic', worktree: CWD, main: MAIN } }

for (const pick of ['Save, clear and continue (Recommended)', 'Save, clear and continue', 'Retire this task, Save, clear and continue']) {
  test(`/ledger:next through the Skill tool runs after the operator picks "${pick}", and the turn end clears and sends go <slug>`, async ($, on) => {
    const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
    w.answerQuestion({ answers: { [CLEAR_POINT]: pick } })

    await $.tool.call(askClearPoint)
    const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })
    await $.turn.complete(turnEnd)

    expect(answer.deny).toBeUndefined()
    expect(w.skills.map(({ skill }) => skill)).toEqual(['ledger:next'])
    expect(w.armed).toEqual([NEXT_ARM])
    expect(w.events).toEqual(['clear', 'submit: go epic'])
  })
}

test('the pick approves one /ledger:next: a second Skill call is refused', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })

  await $.tool.call(askClearPoint)
  await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })
  const second = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

  expect(second.deny).toBe(typedOnlyMessage('ledger:next', ''))
  expect(w.skills.length).toBe(1)
})

test('"Not yet" approves no /ledger:next, and takes back an earlier pick', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })

  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Not yet' } })
  await $.tool.call(askClearPoint)
  const unpicked = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })
  await $.tool.call(askClearPoint)
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Not yet' } })
  await $.tool.call(askClearPoint)
  const takenBack = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

  expect(unpicked.deny).toBe(typedOnlyMessage('ledger:next', ''))
  expect(takenBack.deny).toBe(typedOnlyMessage('ledger:next', ''))
  expect(w.argvs().filter(([, command]) => command !== 'question')).toEqual([])
  expect(w.armed).toEqual([])
})

const FORGED_LINE = 'needs-operator: typed by hand'

test('/ledger:next drops a needs-operator: line typed as its argument, so next.md runs and the turn end clears', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })

  await $.command.run({ command: 'ledger:next', args: FORGED_LINE })
  await $.turn.complete(turnEnd)

  expect(w.markdown()).toEqual({ command: 'ledger:next', args: '' })
  expect(clearsAndSends(w)).toEqual(['clear', 'submit: go epic'])
})

test('/ledger:close replaces a needs-operator: line typed as its argument with its task, so close.md writes the ledger and the turn end clears', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })

  await $.command.run({ command: 'ledger:close', args: FORGED_LINE })
  await $.turn.complete(turnEnd)

  expect(w.markdown()).toEqual({ command: 'ledger:close', args: 'ledger: epic' })
  expect(clearsAndSends(w)).toEqual(['clear'])
})

test('/ledger:next through the Skill tool drops a needs-operator: line the model passed as its argument', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })

  await $.tool.call(askClearPoint)
  await $.tool.call({ tool: 'Skill', skill: 'ledger:next', args: FORGED_LINE })
  await $.turn.complete(turnEnd)

  expect(w.skills).toEqual([{ skill: 'ledger:next', args: '' }])
  expect(clearsAndSends(w)).toEqual(['clear', 'submit: go epic'])
})

test('/ledger:next through the Skill tool whose session lookup stops for a person looks the session up once in its turn', async ($, on) => {
  const w = world(on, { [SESSION]: needsPerson }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })

  await $.tool.call(askClearPoint)
  await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })
  await $.tool.call(asking('I fixed it', 'Stop'))
  await $.turn.complete(turnEnd)

  expect(w.argvs().filter(([action]) => action === 'session')).toHaveLength(1)
})

test('/ledger:next through the Skill tool whose session lookup stops for a person to act hands next.md the needs-operator: line and does not clear', async ($, on) => {
  const w = world(on, { [SESSION]: needsPerson }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })

  await $.tool.call(askClearPoint)
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })
  await $.turn.complete(turnEnd)

  expect(answer.deny).toBeUndefined()
  expect(w.skills).toEqual([{ skill: 'ledger:next', args: PERSON_LINE }])
  expect(w.armed).toEqual([])
  expect(clearsAndSends(w)).toEqual([])
})

test('a question box that answered itself while the operator was away approves no /ledger:next', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' }, afkTimeoutMs: 60_000 })

  await $.tool.call(askClearPoint)
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

  expect(answer.deny).toBe(typedOnlyMessage('ledger:next', ''))
  expect(w.armed).toEqual([])
})

test('a pick in a subagent question box approves no /ledger:next of the main session', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })

  await $.tool.call({ ...askClearPoint, agentId: 'a1' })
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

  expect(answer.deny).toBe(typedOnlyMessage('ledger:next', ''))
  expect(w.armed).toEqual([])
})

test('answers the model wrote into the question box call approve no /ledger:next', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue' } })

  await $.tool.call({ ...askClearPoint, answers: { [CLEAR_POINT]: 'Save, clear and continue' } })
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

  expect(answer.deny).toBe(typedOnlyMessage('ledger:next', ''))
  expect(w.armed).toEqual([])
})

test('answers the model wrote into the question box call take back an earlier pick', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })

  await $.tool.call(askClearPoint)
  await $.tool.call({ ...askClearPoint, answers: { [CLEAR_POINT]: 'Save, clear and continue' } })
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

  expect(answer.deny).toBe(typedOnlyMessage('ledger:next', ''))
  expect(w.armed).toEqual([])
})

for (const [failure, times] of [
  ['once', 1],
  ['every time', Number.POSITIVE_INFINITY],
] as const) {
  test(`a write of the pick that fails ${failure} still hands back the answer, asks once, and leaves no earlier pick`, async ($, on) => {
    const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
    w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })
    await $.tool.call(askClearPoint)

    w.answerQuestion({ answers: { [CLEAR_POINT]: 'Not yet' } })
    w.breakCall('approval', times)
    const notYet = await $.tool.call(askClearPoint)
    const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

    expect(notYet).toMatchObject({ result: { answers: { [CLEAR_POINT]: 'Not yet' } } })
    expect(w.asked.length).toBe(2)
    expect(answer.deny).toBeDefined()
    expect(w.skills).toEqual([])
    expect(w.armed).toEqual([])
  })
}

test('/ledger:next through the Skill tool from a subagent is refused even after the pick', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })

  await $.tool.call(askClearPoint)
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:next', agentId: 'a1' })

  expect(answer.deny).toBe(NEXT_FROM_SUBAGENT)
  expect(w.argvs().filter(([, command]) => command !== 'question')).toEqual([])
  expect(w.armed).toEqual([])
})

test('a subagent ledger:next leaves the pick to the main session, whose ledger:next then runs', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })

  await $.tool.call(askClearPoint)
  const fromSubagent = await $.tool.call({ tool: 'Skill', skill: 'ledger:next', agentId: 'a1' })
  const fromMain = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

  expect(fromSubagent.deny).toBe(NEXT_FROM_SUBAGENT)
  expect(fromMain.deny).toBeUndefined()
  expect(w.armed).toEqual([NEXT_ARM])
})

test('the pick ends with the main turn: /ledger:next in the next turn is refused', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })

  await $.tool.call(askClearPoint)
  await $.turn.complete(turnEnd)
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

  expect(answer.deny).toBe(typedOnlyMessage('ledger:next', ''))
  expect(w.armed).toEqual([])
})

test('a subagent turn end keeps the pick: /ledger:next of the main session still runs', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })

  await $.tool.call(askClearPoint)
  await $.turn.complete({ ...turnEnd, agentId: 'a1' })
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

  expect(answer.deny).toBeUndefined()
  expect(w.armed).toEqual([NEXT_ARM])
})

test('a /ledger:go that overlaps a /ledger:next still checking the pick is refused before ledger go runs', async ($, on) => {
  let reached!: () => void
  let release!: () => void
  const held = new Promise<void>(resolve => (reached = resolve))
  const gate = new Promise<void>(resolve => (release = resolve))
  on('state.get', async (_, e, next) => {
    if (e.key === 'clearApproved') {
      reached()
      await gate
    }
    return next(e)
  })
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid') }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })

  await $.tool.call(askClearPoint)
  const nextCall = $.tool.call({ tool: 'Skill', skill: 'ledger:next' })
  await held
  const goAnswer = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' })
  release()
  const nextAnswer = await nextCall

  expect(goAnswer.deny).toBe(oneSwitchPerTurnMessage({ mode: 'next' }, 'kid'))
  expect(nextAnswer.deny).toBeUndefined()
  expect(w.argvs().filter(([command]) => command === 'go')).toEqual([])
  expect(w.armed).toEqual([NEXT_ARM])
})

test('two /ledger:next calls through the Skill tool that overlap start only the first', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })

  await $.tool.call(askClearPoint)
  const [first, second] = await Promise.all([$.tool.call({ tool: 'Skill', skill: 'ledger:next' }), $.tool.call({ tool: 'Skill', skill: 'ledger:next' })])

  expect(first.deny).toBeUndefined()
  expect(second.deny).toBe(nextAfterSwitchMessage({ mode: 'next' }))
  expect(w.skills.length).toBe(1)
  expect(w.armed).toEqual([NEXT_ARM])
})

for (const [command, args] of [
  ['ledger:close', ''],
  ['ledger:park', 'waits for review'],
] as const) {
  test(`/${command} through the Skill tool stays refused after the pick`, async ($, on) => {
    const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
    w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })

    await $.tool.call(askClearPoint)
    const answer = await $.tool.call({ tool: 'Skill', skill: command, args })

    expect(answer.deny).toBe(typedOnlyMessage(command, args))
    expect(w.armed).toEqual([])
  })
}

test('/ledger:next through the Skill tool after /ledger:go in the same turn is refused, and the go stays armed', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid'), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.tool.call(askClearPoint)
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })
  await $.turn.complete(turnEnd)

  expect(answer.deny).toBe(nextAfterSwitchMessage({ mode: 'go', slug: 'kid' }))
  expect(w.skills).toEqual([])
  expect(w.events).toEqual(['clear', 'submit: go kid'])
})

test('/ledger:next through the Skill tool in a folder with no ledger of its own says so and arms nothing', async ($, on) => {
  const w = world(on, { [`session ${MAIN} --json`]: session(MAIN, undefined, [task('epic')]) }, { cwd: MAIN })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })

  await $.tool.call(askClearPoint)
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

  expect(answer.deny).toBe(noLedgerMessage(MAIN))
  expect(w.armed).toEqual([])
  expect(w.skills).toEqual([])
})

test('/ledger:next through the Skill tool in a removed session folder says so and arms nothing', async ($, on) => {
  const gone = worktreeOf('gone')
  const w = world(on, { [`session ${gone} --json`]: removedSession(gone) }, { cwd: gone, missing: [gone] })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })

  await $.tool.call(askClearPoint)
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

  expect(answer.deny).toBe(removedFolderMessage(gone))
  expect(w.armed).toEqual([])
})

test('a No at the permission prompt disarms /ledger:next: the turn end does not clear', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })
  w.answerSkill({ isError: true, text: 'The user said no.' })

  await $.tool.call(askClearPoint)
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })
  await $.turn.complete(turnEnd)

  expect(answer.text).toBe('The user said no.')
  expect(w.events).not.toContain('clear')
})

test('a deny of the /ledger:next Skill call disarms it: the turn end does not clear', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })
  w.answerSkill({ deny: 'Blocked.' })

  await $.tool.call(askClearPoint)
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })
  await $.turn.complete(turnEnd)

  expect(answer.deny).toBe('Blocked.')
  expect(w.events).not.toContain('clear')
})

// park

test('/ledger:park <reason> parks this task after the model turn, then clears without a go', async ($, on) => {
  const w = world(
    on,
    {
      [SESSION]: ownEpic(),
      'list --json': done({ tasks: [task('epic')] }),
      'task park epic --reason waits for review --json': done({ slug: 'epic', main: MAIN, ledger: EPIC, parked: { date: '2026-11-18', reason: 'waits for review' } }),
    },
    { cwd: CWD },
  )

  await $.command.run({ command: 'ledger:park', args: 'waits for review' })
  expect(w.markdown()).toEqual({ command: 'ledger:park', args: 'task: epic\nledger: epic\nreason: waits for review' })
  expect(w.argvs().some(([group, command]) => group === 'task' && command === 'park')).toBe(false)
  await $.turn.complete(turnEnd)

  expect(w.argvs().slice(-2)).toEqual([
    ['task', 'park', 'epic', '--reason', 'waits for review', '--json'],
    ['task', 'release', '--all', '--session', 'session-1'],
  ])
  expect(w.events).toEqual(['clear'])
})

const ON_HOST_A = 'fix-login is active in the worktree /other/repo/.claude/worktrees/fix-login on host-a, which is not on this machine, and this machine has only a read-only copy of its ledger. Continue the task on host-a.'

test('/ledger:park <slug of a task on another machine> <reason> answers that it is read-only here, and parks nothing here', async ($, on) => {
  const w = world(
    on,
    {
      [SESSION]: ownEpic(),
      'list --json': done({ tasks: [task('epic'), { ...task('fix-login'), main: undefined, place: 'active', elsewhere: true, host: 'host-a' }] }),
      'task park fix-login --reason waits for review --json': refused(ON_HOST_A),
    },
    { cwd: CWD },
  )

  const { text } = await $.command.run({ command: 'ledger:park', args: 'fix-login waits for review' })
  await $.turn.complete(turnEnd)

  expect(text).toBe(`Could not park fix-login. ${ON_HOST_A}`)
  expect(w.armed).toEqual([])
  expect(w.markdown()).toBeUndefined()
  expect(w.events).not.toContain('clear')
})

const APP_KEY = 'github.com/me/app'
const keyedSession = done({ folder: CWD, removed: false, main: MAIN, repo: APP_KEY, own: true, title: 'epic', ledgers: [{ ...task('epic'), repo: APP_KEY }] })

test('/ledger:park <slug> <reason> finds a task on another machine by the repo key of the session, not by the folder name of its main checkout', async ($, on) => {
  const w = world(
    on,
    {
      [SESSION]: keyedSession,
      'list --json': done({ tasks: [{ ...task('epic'), repo: APP_KEY }, { ...task('fix-login'), repo: APP_KEY, main: undefined, place: 'active', elsewhere: true, host: 'host-a' }] }),
      'task park fix-login --reason waits for review --json': refused(ON_HOST_A),
    },
    { cwd: CWD },
  )

  const { text } = await $.command.run({ command: 'ledger:park', args: 'fix-login waits for review' })

  expect(text).toBe(`Could not park fix-login. ${ON_HOST_A}`)
  expect(w.armed).toEqual([])
})

test('/ledger:park <slug> <reason> finds a task on another machine filed under an old repo key by the key it is an alias of', async ($, on) => {
  const w = world(
    on,
    {
      [SESSION]: keyedSession,
      'list --json': done({
        tasks: [{ ...task('epic'), repo: APP_KEY }, { ...task('fix-login'), repo: 'app', currentRepo: APP_KEY, main: undefined, place: 'active', elsewhere: true, host: 'host-a' }],
      }),
      'task park fix-login --reason waits for review --json': refused(ON_HOST_A),
    },
    { cwd: CWD },
  )

  const { text } = await $.command.run({ command: 'ledger:park', args: 'fix-login waits for review' })

  expect(text).toBe(`Could not park fix-login. ${ON_HOST_A}`)
  expect(w.armed).toEqual([])
  expect(w.markdown()).toBeUndefined()
})

test('/ledger:park <slug> <reason> takes a task on another machine in a repo whose key is only the folder name of this main checkout as part of the reason', async ($, on) => {
  const w = world(
    on,
    {
      [SESSION]: keyedSession,
      'list --json': done({ tasks: [{ ...task('epic'), repo: APP_KEY }, { ...task('fix-login'), repo: 'repo', main: undefined, place: 'active', elsewhere: true, host: 'host-a' }] }),
    },
    { cwd: CWD },
  )

  await $.command.run({ command: 'ledger:park', args: 'fix-login waits for review' })

  expect(w.markdown()?.args).toBe('task: epic\nledger: epic\nreason: fix-login waits for review')
  expect(w.argvs().some(([group, command]) => group === 'task' && command === 'park')).toBe(false)
})

test('/ledger:park <slug> <reason> finds a task of this machine in another clone of the repo by the repo key, though its main differs', async ($, on) => {
  const w = world(
    on,
    {
      [SESSION]: ownEpic(),
      'list --json': done({ tasks: [task('epic'), task('fix-login', { main: '/second-clone' })] }),
      'task park fix-login --reason waits for review --json': done({ slug: 'fix-login', main: '/second-clone', ledger: ledgerOf('fix-login', '/second-clone'), parked: { date: '2026-11-18', reason: 'waits for review' } }),
    },
    { cwd: CWD },
  )

  const { text } = await $.command.run({ command: 'ledger:park', args: 'fix-login waits for review' })

  expect(text).toBe('Parked fix-login. Parked: 2026-11-18 — waits for review')
  expect(w.armed).toEqual([])
})

test('/ledger:park <slug> <reason> takes a task whose main is this main checkout but whose repo key is another as part of the reason', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'list --json': done({ tasks: [task('epic'), { ...task('fix-login'), repo: 'github.com/someone/else' }] }) }, { cwd: CWD })

  await $.command.run({ command: 'ledger:park', args: 'fix-login waits for review' })

  expect(w.markdown()?.args).toBe('task: epic\nledger: epic\nreason: fix-login waits for review')
  expect(w.argvs().some(([group, command]) => group === 'task' && command === 'park')).toBe(false)
})

test('/ledger:park <own slug> <reason> parks this task, with the reason after the slug', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })

  await $.command.run({ command: 'ledger:park', args: 'epic waits for review' })

  expect(w.markdown()?.args).toBe('task: epic\nledger: epic\nreason: waits for review')
  expect(w.argvs()).toEqual([['session', CWD, '--json']])
})

test('/ledger:park <other slug> <reason> parks that task at once and arms no clear', async ($, on) => {
  const w = world(
    on,
    {
      [SESSION]: ownEpic(),
      'list --json': done({ tasks: [task('epic'), task('fix-login', { status: 'backlog' })] }),
      'task park fix-login --reason waits for review --json': done({ slug: 'fix-login', main: MAIN, ledger: '/b/fix-login.md', parked: { date: '2026-11-18', reason: 'waits for review' } }),
    },
    { cwd: CWD },
  )

  const { text } = await $.command.run({ command: 'ledger:park', args: 'fix-login waits for review' })

  expect(text).toBe('Parked fix-login. Parked: 2026-11-18 — waits for review')
  expect(w.armed).toEqual([])
  expect(w.markdown()).toBeUndefined()
})

test('a park that fails at the turn end says so and does not clear', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'task park epic --reason later --json': refused('epic is retired: only its archive copy is left.') }, { cwd: CWD })

  await $.command.run({ command: 'ledger:park', args: 'epic later' })
  await $.turn.complete(turnEnd)

  expect(w.events.length).toBe(1)
  expect(w.events[0]).toContain('could not mark epic parked')
  expect(w.events[0]).toContain('epic is retired')
})

test('/ledger:park with no reason answers its usage and runs nothing', async ($, on) => {
  const w = world(on, {}, { cwd: CWD })

  const { text } = await $.command.run({ command: 'ledger:park', args: '  ' })

  expect(text).toContain('Usage: /ledger:park')
  expect(w.calls).toEqual([])
})

// turn end without a switch

test('an answered turn names the session after its task once per title, and runs auto-prune once per turn', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })

  await $.turn.complete(turnEnd)
  await $.turn.complete({ ...turnEnd, turnId: 't2' })

  expect(w.events).toEqual(['rename: epic'])
  expect(w.argvs()).toEqual([['session', CWD, '--json'], ['worktrees', 'auto-prune', CWD, '--json'], ['session', CWD, '--json'], ['worktrees', 'auto-prune', CWD, '--json']])
})

test('an answered turn shows the line auto-prune gives when it pruned a finished task', async ($, on) => {
  const w = world(
    on,
    { [SESSION]: ownEpic({ finished: true }), [autoPrune(CWD)]: done({ ledger: EPIC, worktree: CWD, marker: '', finished: true, outcome: 'pruned', message: 'Pruned the build folders of epic.' }) },
    { cwd: CWD },
  )

  await $.turn.complete(turnEnd)

  expect(w.events).toEqual(['rename: epic', 'log: Pruned the build folders of epic.'])
})

test('a turn that clears neither renames nor runs auto-prune a second time', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD), 'go kid --session session-1 --json': started('kid') }, { cwd: CWD })

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(w.events).toEqual(['clear', 'submit: go kid'])
  expect(w.argvs().filter(([, command]) => command === 'auto-prune' || command === 'auto-clean').length).toBe(1)
})

test('an answered turn in a folder with no ledger of its own renames nothing and prunes nothing', async ($, on) => {
  const w = world(on, { [`session ${MAIN} --json`]: session(MAIN, undefined, [task('epic')]) }, { cwd: MAIN })

  await $.turn.complete(turnEnd)

  expect(w.events).toEqual([])
  expect(w.argvs()).toEqual([['session', MAIN, '--json']])
})

test('no switch runs a program other than bin/ledger', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid', { promoted: true }), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(w.others).toEqual([])
})

// park: a slug alone

test('/ledger:park <other slug> with no reason answers its usage: it parks neither task and clears nothing', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'list --json': done({ tasks: [task('epic'), task('fix-login', { status: 'backlog' })] }) }, { cwd: CWD })

  const { text } = await $.command.run({ command: 'ledger:park', args: 'fix-login' })
  await $.turn.complete(turnEnd)

  expect(text).toContain('Usage: /ledger:park')
  expect(w.armed).toEqual([])
  expect(w.markdown()).toBeUndefined()
  expect(w.argvs().some(([group, command]) => group === 'task' && command === 'park')).toBe(false)
  expect(w.events).not.toContain('clear')
})

test('/ledger:park <one word> that is no task slug parks this task with that word as the reason', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'list --json': done({ tasks: [task('epic')] }) }, { cwd: CWD })

  await $.command.run({ command: 'ledger:park', args: 'later' })

  expect(w.markdown()?.args).toBe('task: epic\nledger: epic\nreason: later')
})

test('/ledger:park <slug of a task in another repo> <reason> parks this task, with the whole text as the reason', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'list --json': done({ tasks: [task('epic'), { ...task('fix-login', { main: '/other', status: 'backlog' }), repo: 'github.com/me/other' }] }) }, { cwd: CWD })

  await $.command.run({ command: 'ledger:park', args: 'fix-login waits for review' })

  expect(w.markdown()?.args).toBe('task: epic\nledger: epic\nreason: fix-login waits for review')
  expect(w.argvs().some(([group, command]) => group === 'task' && command === 'park')).toBe(false)
})

// clear and submit failures

test('a /clear that fails at the turn end says so in the log, and sends no go', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid') }, { cwd: CWD })
  w.breakCall('clear')

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(w.events.length).toBe(1)
  expect(w.events[0]).toContain('/ledger:go could not clear the session: ')
  expect(w.events[0]).toContain('Run /clear, then say: go kid.')
})

test('a prompt submit that fails after the clear says what to type', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
  w.breakCall('submit')

  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.events[0]).toBe('clear')
  expect(w.events[1]).toContain('/ledger:next cleared the session but could not send "go epic": ')
  expect(w.events.length).toBe(2)
})

// go: races, denials and throws

test('two /ledger:go calls that overlap start only the first: the second is refused before ledger go runs', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid'), 'go other --session session-1 --json': started('other') }, { cwd: CWD })

  const [first, second] = await Promise.all([$.command.run({ command: 'ledger:go', args: 'kid' }), $.command.run({ command: 'ledger:go', args: 'other' })])

  expect(first.text).toBe('')
  expect(second.text).toBe(oneSwitchPerTurnMessage({ mode: 'go', slug: 'kid' }, 'other'))
  expect(w.argvs().filter(([command]) => command === 'go')).toEqual([['go', 'kid', '--session', 'session-1', '--json']])
})

test('a deny of the Skill call after ledger go disarms /ledger:go and answers with the deny', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid'), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
  w.answerSkill({ deny: 'Skill calls are blocked here.' })

  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(answer.deny).toBe('Skill calls are blocked here.')
  expect(w.events).not.toContain('clear')
})

test('a deny of the Skill call after a promotion says what was already done', async ($, on) => {
  world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid', { promoted: true }) }, { cwd: CWD }).answerSkill({ deny: 'Blocked.' })

  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' })

  expect(answer.deny).toContain(`Promoted backlog task kid: its branch, worktree and ledger are at ${worktreeOf('kid')}.`)
  expect(answer.deny).toContain('Then the Skill call was denied: Blocked.')
})

test('a typed /ledger:go whose markdown throws after the arm disarms it: the turn end does not clear', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid'), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
  w.breakCall('markdown')

  await $.command.run({ command: 'ledger:go', args: 'kid' }).catch(() => undefined)
  await $.turn.complete(turnEnd)

  expect(w.armed.length).toBe(1)
  expect(w.events).not.toContain('clear')
})

test('a /ledger:go Skill call that throws after the arm disarms it: the turn end does not clear', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid'), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
  w.breakCall('skill')

  await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' }).catch(() => undefined)
  await $.turn.complete(turnEnd)

  expect(w.armed.length).toBe(1)
  expect(w.events).not.toContain('clear')
})

test('/ledger:go with the task: and ledger: lines it wrote itself passes them to go.md untouched', async ($, on) => {
  const w = world(on, {}, { cwd: CWD })
  const lines = 'task: kid\nledger: epic'

  await $.command.run({ command: 'ledger:go', args: lines })

  expect(w.markdown()).toEqual({ command: 'ledger:go', args: lines })
  expect(w.calls).toEqual([])
  expect(w.armed).toEqual([])
})

test('/ledger:go through the Skill tool with a leading slash on its name starts the task', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid') }, { cwd: CWD })

  await $.tool.call({ tool: 'Skill', skill: '/ledger:go', args: 'kid' })

  expect(w.skills).toEqual([{ skill: '/ledger:go', args: 'task: kid\nledger: epic' }])
  expect(w.argvs()).toEqual([['session', CWD, '--json'], ['go', 'kid', '--session', 'session-1', '--json']])
})

// go: tasks in other repos, and slugs that name no new task

test('/ledger:go <slug>@<path> starts the task in that repo with ledger go <slug>@<path>, and the session stays here', async ($, on) => {
  const lib = '/lib'
  const w = world(
    on,
    { [SESSION]: ownEpic(), 'go part@/lib --session session-1 --json': started('part', { main: lib, ledger: ledgerOf('part', lib), worktree: worktreeOf('part', lib), promoted: true }) },
    { cwd: CWD },
  )

  const { text } = await $.command.run({ command: 'ledger:go', args: 'part@/lib' })

  expect(w.argvs()).toEqual([['session', CWD, '--json'], ['go', 'part@/lib', '--session', 'session-1', '--json']])
  expect(text).toContain(`Task part belongs to the repo at ${lib}`)
  expect(text).toContain(worktreeOf('part', lib))
  expect(text).toContain('The session was not cleared')
  expect(w.armed).toEqual([])
  expect(w.markdown()).toBeUndefined()
})

test('/ledger:go <slug>@<key>, as another machine relays it, hands ledger go the target unchanged, so ledger go reads the key as a key', async ($, on) => {
  const lib = '/lib'
  const w = world(
    on,
    { [SESSION]: ownEpic(), 'go part@github.com/me/lib --session session-1 --json': started('part', { main: lib, ledger: ledgerOf('part', lib), worktree: worktreeOf('part', lib), promoted: true }) },
    { cwd: CWD },
  )

  const { text } = await $.command.run({ command: 'ledger:go', args: 'part@github.com/me/lib' })

  expect(w.argvs()).toEqual([['session', CWD, '--json'], ['go', 'part@github.com/me/lib', '--session', 'session-1', '--json']])
  expect(text).toContain(`Task part belongs to the repo at ${lib}`)
})

test('/ledger:go of a task that ledger go refuses as one of another repo makes no new task', async ($, on) => {
  const w = world(
    on,
    { [SESSION]: ownEpic(), 'go part --session session-1 --json': refused('No task part in the repo at /repo: it is a task of the repo at /lib. Run: ledger go part --repo /lib', 3) },
    { cwd: CWD },
  )

  const { text } = await $.command.run({ command: 'ledger:go', args: 'part' })

  expect(text).toContain('it is a task of the repo at /lib')
  expect(w.armed).toEqual([])
})

test('/ledger:go <new slug> does not clear when only another repo has a task with that slug', async ($, on) => {
  const w = world(
    on,
    {
      [SESSION]: ownEpic(),
      'go new-api --session session-1 --json': refused('No backlog task new-api for the repo at /repo.', 2),
      'list --json': done({ tasks: [task('new-api', { main: '/other' })] }),
    },
    { cwd: CWD },
  )

  await $.command.run({ command: 'ledger:go', args: 'new-api' })
  await $.turn.complete(turnEnd)

  expect(w.events.length).toBe(1)
  expect(w.events[0]).toContain('did not create task new-api')
})

test('/ledger:go <new slug> does not clear when only another machine has a task with that slug in this repo', async ($, on) => {
  const w = world(
    on,
    {
      [SESSION]: ownEpic(),
      'go new-api --session session-1 --json': refused('No backlog task new-api for the repo at /repo.', 2),
      'list --json': done({ tasks: [task('epic'), { ...task('new-api'), main: undefined, place: 'active', elsewhere: true, host: 'host-a' }] }),
    },
    { cwd: CWD },
  )

  await $.command.run({ command: 'ledger:go', args: 'new-api' })
  await $.turn.complete(turnEnd)

  expect(w.events.length).toBe(1)
  expect(w.events[0]).toContain('did not create task new-api')
})

test('/ledger:go <new slug> does not clear when ledger list fails at the turn end, and says why', async ($, on) => {
  const w = world(
    on,
    { [SESSION]: ownEpic(), 'go new-api --session session-1 --json': refused('No backlog task new-api for the repo at /repo.', 2), 'list --json': refused('git is broken') },
    { cwd: CWD },
  )

  await $.command.run({ command: 'ledger:go', args: 'new-api' })
  await $.turn.complete(turnEnd)

  expect(w.events.length).toBe(1)
  expect(w.events[0]).toContain('git is broken')
  expect(w.events[0]).toContain('was not cleared')
  expect(w.events[0]).not.toContain('did not create')
})

test('/ledger:go passes on the parent of the task it starts and the status of each of its children', async ($, on) => {
  const w = world(
    on,
    {
      [SESSION]: ownEpic(),
      'go kid --session session-1 --json': started('kid', {
        parent: { slug: 'epic', main: MAIN },
        children: [
          { slug: 'a', main: MAIN, status: 'active' },
          { slug: 'b', main: '/lib', status: 'backlog' },
        ],
      }),
    },
    { cwd: CWD },
  )

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.markdown()?.args).toBe('task: kid\nledger: epic\nparent: epic\nchildren: a (active), b@/lib (backlog)')
})

// the lines after a finished task's clear

const finishedClean = done({ finished: true, message: 'Freed 1.2 GB: build folders of the finished task 1.2 GB (epic).' })
const RETIRE_PLAN = 'task retire epic --dry-run --json'
const retirePlan = (worktree: object, fields: object = {}) =>
  done({
    slug: 'epic',
    main: MAIN,
    place: 'active',
    ledger: EPIC,
    dryRun: true,
    blocked: false,
    needsForce: false,
    blockers: [],
    steps: [],
    warnings: [],
    done: [],
    worktree: { folder: CWD, branch: 'me/epic', defaultBranch: 'main', dirty: 0, ...worktree },
    ...fields,
  })

test('/ledger:go from a finished task shows how to finalize it, and looks up no next child: go already picked it', async ($, on) => {
  const w = world(
    on,
    { [SESSION]: ownEpic({ finished: true, parent: { slug: 'umbrella', main: MAIN } }), 'go kid --session session-1 --json': started('kid'), [autoClean(CWD)]: finishedClean },
    { cwd: CWD },
  )

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(w.events[0]).toBe('clear')
  expect(w.events).toContain('log: Task epic is finished. Ask the question `ledger task gate finalize epic` prints.')
  expect(w.events.at(-1)).toBe('submit: go kid')
  expect(w.argvs().some(([command]) => command === 'tree')).toBe(false)
})

test('a finished task whose branch is merged gets the line to finalize it', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic({ finished: true }), [autoClean(CWD)]: finishedClean, [RETIRE_PLAN]: retirePlan({ ahead: 0, mergedPr: 'at-head', merged: true }) }, { cwd: CWD })

  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.events).toContain('log: Task epic is finished and merged. Ask the question `ledger task gate finalize epic` prints.')
})

test('a finished, merged task whose retire is blocked says what blocks it, not that retire will work', async ($, on) => {
  const blockers = [
    { kind: 'dirty', reason: 'it has 2 uncommitted changes', forceable: true },
    { kind: 'children', reason: 'it has active children: part', forceable: true },
  ]
  const plan = retirePlan({ ahead: 0, mergedPr: 'at-head', merged: true, dirty: 2 }, { blocked: true, needsForce: true, blockers })
  const w = world(on, { [SESSION]: ownEpic({ finished: true }), [autoClean(CWD)]: finishedClean, [RETIRE_PLAN]: plan }, { cwd: CWD })

  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.events).toContain(
    'log: Task epic is finished and merged, but it cannot be retired yet: it has 2 uncommitted changes; it has active children: part. Run `/ledger:retire epic --dry-run` to see the details; once that is cleared, ask the question `ledger task gate finalize epic` prints.',
  )
  expect(w.events.some(event => event.includes('finished and merged. Ask'))).toBe(false)
})

test('a finished task whose PR is still open says so, and to finalize it once the PR merges', async ($, on) => {
  const w = world(
    on,
    { [SESSION]: ownEpic({ finished: true }), [autoClean(CWD)]: finishedClean, [RETIRE_PLAN]: retirePlan({ ahead: 3, mergedPr: 'none', merged: false, openPr: 12 }) },
    { cwd: CWD },
  )

  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.events).toContain('log: Task epic is finished, and its PR #12 is still open. After it merges, ask the question `ledger task gate finalize epic` prints.')
})

test('a finished child task hands back to its parent and never looks up a next child', async ($, on) => {
  const parent = { slug: 'umbrella', main: MAIN }
  const w = world(on, { [SESSION]: ownEpic({ finished: true, parent }), [autoClean(CWD)]: finishedClean }, { cwd: CWD })

  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.events).toContain('log: epic is a child task of umbrella: control goes back to umbrella, which starts its next child.')
  expect(w.events.some(event => event.includes('/ledger:go umbrella') || event.includes('no child task left'))).toBe(false)
  expect(w.argvs().some(argv => argv[0] === 'tree')).toBe(false)
  expect(w.events.at(-1)).toBe('submit: go epic')
})

test('a finished child task of a parent in another repo names the parent as /ledger:go takes it', async ($, on) => {
  const parent = { slug: 'umbrella', main: '/lib' }
  const w = world(on, { [SESSION]: ownEpic({ finished: true, parent }), [autoClean(CWD)]: finishedClean }, { cwd: CWD })

  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.events).toContain('log: epic is a child task of umbrella@/lib: control goes back to umbrella@/lib, which starts its next child.')
})

// rename

test('a /rename that fails is tried again at the next turn end', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
  w.breakCall('rename', 1)

  await $.turn.complete(turnEnd)
  await $.turn.complete({ ...turnEnd, turnId: 't2' })
  await $.turn.complete({ ...turnEnd, turnId: 't3' })

  expect(w.events).toEqual(['rename: epic'])
})

// a host with no person at the prompt, where a submitted prompt gets no turn

const sdkStart = { cwd: CWD, surface: null, isInteractive: false } as const

test('/ledger:go in a session with no person at the prompt hands go.md the typed continue line, and the turn end does not clear but says what to do if no new session starts', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid'), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(w.markdown()).toEqual({ command: 'ledger:go', args: `task: kid\nledger: epic\n${continueTypedArgs('kid')}` })
  expect(w.armed).toEqual([{ mode: 'go', slug: 'kid', sessionId: 'session-1', previous: { slug: 'epic', worktree: CWD, main: MAIN }, typed: true, repo: 'repo' }])
  expect(w.events).toEqual([`log: ${notClearedMessage('go', 'kid')}`])
})

test('/ledger:go through the Skill tool with no person at the prompt hands go.md the same continue line', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid'), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })

  await $.session.start(sdkStart)
  await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(w.skills).toEqual([{ skill: 'ledger:go', args: `task: kid\nledger: epic\n${continueTypedArgs('kid')}` }])
  expect(w.events).toEqual([`log: ${notClearedMessage('go', 'kid')}`])
})

test('/ledger:next with no person at the prompt hands next.md the typed continue line, and the turn end does not clear but says what to do if no new session starts', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.markdown()).toEqual({ command: 'ledger:next', args: continueTypedArgs('epic') })
  expect(w.armed).toEqual([{ ...NEXT_ARM, typed: true }])
  expect(w.events).toEqual([`log: ${notClearedMessage('next', 'epic')}`])
})

test('/ledger:next through the Skill tool with no person at the prompt hands next.md the continue line', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })

  await $.session.start(sdkStart)
  await $.tool.call(askClearPoint)
  await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })
  await $.turn.complete(turnEnd)

  expect(w.skills).toEqual([{ skill: 'ledger:next', args: continueTypedArgs('epic') }])
  expect(w.events).toEqual([`log: ${notClearedMessage('next', 'epic')}`])
})

test('/ledger:go and /ledger:next in an interactive session still send go <slug> after the clear', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid'), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })

  await $.session.start({ ...sdkStart, surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)
  expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic' })
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete({ ...turnEnd, turnId: 't2' })

  expect(w.markdown()).toEqual({ command: 'ledger:next', args: '' })
  expect(w.events).toEqual(['clear', 'submit: go kid', 'clear', 'submit: go epic'])
})

test('a start with no person at the prompt counts only for its own session: a later session sends go <slug> again', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })

  await $.session.start(sdkStart)
  w.newSession('session-2')
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.markdown()).toEqual({ command: 'ledger:next', args: '' })
  expect(w.events).toEqual(['clear', 'submit: go epic'])
})

// a T3 thread that queues `go <slug>` in a fresh run of its own

const T3_SEND = 'mcp__t3-code__t3_thread_send'
const queueGo = (slug: string) => ({ tool: T3_SEND, threadId: 't', message: `go ${slug}`, mode: 'queue', freshContext: true }) as const

/** Stands for T3's MCP server, which queues the message and answers at once. */
const t3Thread = (on: Parameters<typeof world>[0]) => on('tool.call', { tool: T3_SEND }, async () => ({ result: {} }))

// Only the ledger-t3 mod reads a queued go; the core mod acts on the arm as it was armed, and clears no typed one.

test('/ledger:next with no person at the prompt, after the model queued go <slug> in a fresh T3 run, does not clear and says what to do if no new session starts', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
  t3Thread(on)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.tool.call(queueGo('epic'))
  await $.turn.complete(turnEnd)

  expect(w.armed).toEqual([{ ...NEXT_ARM, typed: true }])
  expect(w.events).toEqual([`log: ${notClearedMessage('next', 'epic')}`])
})

test('/ledger:go with no person at the prompt, after the model queued go <slug> in a fresh T3 run, does not clear and says what to do if no new session starts', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid'), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
  t3Thread(on)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.tool.call(queueGo('kid'))
  await $.turn.complete(turnEnd)

  expect(w.armed).toEqual([{ mode: 'go', slug: 'kid', sessionId: 'session-1', previous: { slug: 'epic', worktree: CWD, main: MAIN }, typed: true, repo: 'repo' }])
  expect(w.events).toEqual([`log: ${notClearedMessage('go', 'kid')}`])
})

test('a T3 send with no arm passes through and arms nothing', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
  t3Thread(on)

  const answer = await $.tool.call(queueGo('epic'))

  expect(answer.deny).toBeUndefined()
  expect(w.armed).toEqual([])
})

test('a turn cut short after the model queued go <slug> in a fresh T3 run releases the claims, as that run starts anyway, but does not clear', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
  t3Thread(on)

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.tool.call(queueGo('epic'))
  await $.turn.complete({ ...turnEnd, reason: 'aborted', isAborted: true })

  expect(w.argvs()).toContainEqual(['task', 'release', '--all', '--session', 'session-1'])
  expect(w.events).toEqual([`log: ${notClearedMessage('next', 'epic')}`])
})

test('a T3 send in an interactive session is no queued go: /ledger:next still clears and sends go <slug>', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
  t3Thread(on)

  await $.session.start({ ...sdkStart, surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.tool.call(queueGo('epic'))
  await $.turn.complete(turnEnd)

  expect(w.events).toEqual(['clear', 'submit: go epic'])
})

// with no person at the prompt and no ledger-t3 mod: no T3 text, and a hand-off the operator types

const T3_WORDS = ['T3', 't3_thread', 't3-code']
const expectNoT3 = (text: string | undefined) => {
  for (const word of T3_WORDS) expect(text).not.toContain(word)
}
const GO_KID_ARM = { mode: 'go', slug: 'kid', sessionId: 'session-1', previous: { slug: 'epic', worktree: CWD, main: MAIN }, repo: 'repo' }
const RELEASE = ['task', 'release', '--all', '--session', 'session-1']

test('/ledger:go with no person at the prompt hands go.md no T3 instruction', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid') }, { cwd: CWD })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.markdown()?.args).toStartWith('task: kid\nledger: epic')
  expectNoT3(w.markdown()?.args)
})

test('/ledger:go through the Skill tool with no person at the prompt hands go.md no T3 instruction', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid') }, { cwd: CWD })

  await $.session.start(sdkStart)
  await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' })

  expect(w.skills.map(({ skill }) => skill)).toEqual(['ledger:go'])
  expectNoT3(w.skills[0]?.args)
})

test('/ledger:next with no person at the prompt hands next.md no T3 instruction', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })

  expect(w.markdown()?.command).toBe('ledger:next')
  expectNoT3(w.markdown()?.args)
})

test('/ledger:next the model starts after a clear-point pick, with no person at the prompt, hands next.md no T3 instruction', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
  w.answerQuestion({ answers: { [CLEAR_POINT]: 'Save, clear and continue (Recommended)' } })

  await $.session.start(sdkStart)
  await $.tool.call(askClearPoint)
  await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

  expect(w.skills.map(({ skill }) => skill)).toEqual(['ledger:next'])
  expectNoT3(w.skills[0]?.args)
})

test('/ledger:go with no person at the prompt releases the claims and hands the task over, but does not clear, and tells the operator in plain words to clear and say go <slug> if no new session starts', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), 'go kid --session session-1 --json': started('kid'), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD, t3: 'renames' })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(w.argvs()).toContainEqual(RELEASE)
  const [line = '', ...rest] = w.events
  expect(rest).toEqual([])
  expect(line).toStartWith('log: ')
  expect(line).toContain('If no new session starts by itself, run /clear, then type: go kid')
  expectNoT3(line)
  expect(w.mcp).toEqual([])

  w.newSession('session-2')
  await $.prompt.submit({ text: 'go kid' })

  expect(w.argvs().at(-1)).toEqual(['task', 'arrive', 'kid', '--resume', '--from', 'session-1', '--session', 'session-2', '--json'])
})

test('/ledger:next with no person at the prompt releases the claims, but does not clear, and tells the operator in plain words to clear and say go <slug> if no new session starts', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.argvs()).toContainEqual(RELEASE)
  const [line = '', ...rest] = w.events
  expect(rest).toEqual([])
  expect(line).toContain('If no new session starts by itself, run /clear, then type: go epic')
  expectNoT3(line)
})

// the completed arm, which tells another mod that a switch ends; a typed one, whose new session that mod may have queued,
// never clears

test('the turn end rewrites a typed arm with phase complete, as the arm was armed, and does not clear', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.armed).toEqual([{ ...NEXT_ARM, typed: true }])
  expect(w.completed).toEqual([{ ...NEXT_ARM, typed: true, phase: 'complete' }])
  expect(w.events).toEqual([`log: ${notClearedMessage('next', 'epic')}`])
})

test('an interactive turn end rewrites the arm with phase complete too, then clears and sends go <slug>', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })

  await $.session.start({ ...sdkStart, surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.completed).toEqual([{ ...NEXT_ARM, phase: 'complete' }])
  expect(w.events).toEqual(['clear', 'submit: go epic'])
})

type On = Parameters<typeof world>[0]
type Arm = NonNullable<PluginState['ledger']['armed']>
const ARMED = { plugin: 'ledger', key: 'armed' } as const

/** Refuses the turn end's writes of ledger.armed: with `completion` its write with phase complete, with `disarm` the null after it. */
function refuseTurnEndWrites(on: On, { completion, disarm }: { completion: boolean; disarm: boolean }) {
  let completing = false
  on('state.set', ARMED, async (_, e, next) => {
    if (e.value !== null) completing = 'phase' in e.value
    const refused = e.value === null ? completing && disarm : completing && completion
    return refused ? { deny: 'state store unwritable' } : next(e)
  })
}

/** Answers each read of ledger.armed after the turn end's write with phase complete with `answer`, given the arm as armed. */
function readAfterCompletion(on: On, answer: (arm: Arm) => { value: { value: Arm; version: number } } | { deny: string }) {
  let asArmed: Arm | undefined
  let completed = false
  on('state.set', ARMED, async (_, e, next) => {
    if (e.value !== null) {
      completed = 'phase' in e.value
      if (!completed) asArmed = e.value
    }
    return next(e)
  })
  on('state.get', ARMED, async (_, e, next) => (completed && asArmed !== undefined ? answer(asArmed) : next(e)))
}

const typedTurnEnds = [
  ['ends with an answer', turnEnd],
  ['is cut short', { ...turnEnd, reason: 'aborted', isAborted: true }],
  ['ends with its completion write refused', turnEnd, (on: On) => refuseTurnEndWrites(on, { completion: true, disarm: false })],
  ['ends with its disarm refused', turnEnd, (on: On) => refuseTurnEndWrites(on, { completion: false, disarm: true })],
  ['ends with its completion write and its disarm refused', turnEnd, (on: On) => refuseTurnEndWrites(on, { completion: true, disarm: true })],
  ['ends with a stale completed arm of an earlier run in the store', turnEnd, (on: On) => readAfterCompletion(on, arm => ({ value: { value: { ...arm, phase: 'complete' }, version: 1 } }))],
  ['ends with an arm that cannot be read after its completion', turnEnd, (on: On) => readAfterCompletion(on, () => ({ deny: 'state store unreadable' }))],
] as const

for (const [mode, args, slug, replies, from] of [
  ['next', '', 'epic', {}, ['--from', 'session-1']],
  ['go', 'kid', 'kid', { 'go kid --session session-1 --json': started('kid') }, ['--from', 'session-1']],
] as const) {
  for (const [what, end, setUp] of typedTurnEnds) {
    test(`a typed /ledger:${mode} whose turn ${what} does not clear, and still releases the claims, cleans up, shows the retire hint and says what to do; the next go <slug> claims as after a clear`, async ($, on) => {
      const w = world(
        on,
        { [SESSION]: ownEpic({ finished: true }), [autoClean(CWD)]: finishedClean, [RETIRE_PLAN]: retirePlan({ ahead: 0, mergedPr: 'at-head', merged: true }), ...replies },
        { cwd: CWD },
      )
      setUp?.(on)

      await $.session.start(sdkStart)
      await $.command.run({ command: `ledger:${mode}`, args })
      await $.turn.complete(end)

      expect(w.argvs()).toContainEqual(RELEASE)
      expect(w.argvs()).toContainEqual(cleanArgv(CWD))
      expect(w.events).toEqual([
        'log: Freed 1.2 GB: build folders of the finished task 1.2 GB (epic).',
        'log: Task epic is finished and merged. Ask the question `ledger task gate finalize epic` prints.',
        `log: ${notClearedMessage(mode, slug)}`,
      ])

      w.newSession('session-2')
      await $.prompt.submit({ text: `go ${slug}` })

      expect(w.argvs().at(-1)).toEqual(['task', 'arrive', slug, '--resume', ...from, '--session', 'session-2', '--json'])
    })
  }
}

/** Refuses each read of ledger.armed once `unreadable` says so. */
function refuseArmReads(on: On, unreadable: () => boolean) {
  on('state.get', ARMED, async (_, e, next) => (unreadable() ? { deny: 'state store unreadable' } : next(e)))
}

for (const [mode, args, slug, replies, from, arm] of [
  ['next', '', 'epic', {}, ['--from', 'session-1'], { ...NEXT_ARM, typed: true }],
  ['go', 'kid', 'kid', { 'go kid --session session-1 --json': started('kid') }, ['--from', 'session-1'], { ...GO_KID_ARM, typed: true }],
] as const) {
  test(`a typed /ledger:${mode} whose arm cannot be read at the turn end still ends from the arm as the mod wrote it: it completes it, releases the claims, hands the task over and says what to do`, async ($, on) => {
    const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD), ...replies }, { cwd: CWD })
    let atTurnEnd = false
    refuseArmReads(on, () => atTurnEnd)

    await $.session.start(sdkStart)
    await $.command.run({ command: `ledger:${mode}`, args })
    atTurnEnd = true
    await $.turn.complete(turnEnd)

    expect(w.completed).toEqual([{ ...arm, phase: 'complete' }])
    expect(w.argvs()).toContainEqual(RELEASE)
    expect(w.events).toEqual([`log: ${notClearedMessage(mode, slug)}`])

    w.newSession('session-2')
    await $.prompt.submit({ text: `go ${slug}` })

    expect(w.argvs().at(-1)).toEqual(['task', 'arrive', slug, '--resume', ...from, '--session', 'session-2', '--json'])
  })

  test(`a typed /ledger:${mode} whose disarm is refused leaves its completed arm stored, which the next turn end drops instead of ending the switch again`, async ($, on) => {
    const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD), ...replies }, { cwd: CWD })
    refuseTurnEndWrites(on, { completion: false, disarm: true })

    await $.session.start(sdkStart)
    await $.command.run({ command: `ledger:${mode}`, args })
    await $.turn.complete(turnEnd)
    await $.turn.complete({ ...turnEnd, turnId: 't2' })

    expect(w.completed).toEqual([{ ...arm, phase: 'complete' }])
    expect(w.argvs().filter(argv => argv.join(' ') === RELEASE.join(' '))).toHaveLength(1)
    expect(w.events.filter(event => event.startsWith('log: '))).toEqual([`log: ${notClearedMessage(mode, slug)}`])
    expect(w.events).not.toContain('clear')
  })

  test(`a typed /ledger:${mode} whose completion write and disarm are both refused ends the switch once, not again at the next turn end`, async ($, on) => {
    const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD), ...replies }, { cwd: CWD })
    refuseTurnEndWrites(on, { completion: true, disarm: true })

    await $.session.start(sdkStart)
    await $.command.run({ command: `ledger:${mode}`, args })
    await $.turn.complete(turnEnd)
    await $.turn.complete({ ...turnEnd, turnId: 't2' })
    await $.turn.complete({ ...turnEnd, turnId: 't3' })

    expect(w.argvs().filter(argv => argv.join(' ') === RELEASE.join(' '))).toHaveLength(1)
    expect(w.events.filter(event => event.startsWith('log: '))).toEqual([`log: ${notClearedMessage(mode, slug)}`])
    expect(w.events).not.toContain('clear')
  })
}

test('an interactive arm that cannot be read at the turn end stops it, as before: no release, no clear, no go <slug>', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
  let atTurnEnd = false
  refuseArmReads(on, () => atTurnEnd)

  await $.session.start({ ...sdkStart, surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'ledger:next', args: '' })
  atTurnEnd = true
  await $.turn.complete(turnEnd)

  expect(w.argvs()).not.toContainEqual(RELEASE)
  expect(w.events).toEqual([])
})

test('an interactive arm whose completion write is refused still clears and sends go <slug>', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
  refuseTurnEndWrites(on, { completion: true, disarm: false })

  await $.session.start({ ...sdkStart, surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.events).toEqual(['clear', 'submit: go epic'])
})

test('an interactive arm whose disarm is refused stops the turn end, as before: no release, no clear, no go <slug>; the next turn end, whose disarm lands, switches', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [autoPrune(CWD)]: unchanged(CWD) }, { cwd: CWD })
  let disarmRefused = false
  on('state.set', ARMED, async (_, e, next) => {
    if (e.value !== null || disarmRefused) return next(e)
    disarmRefused = true
    return { deny: 'state store unwritable' }
  })

  await $.session.start({ ...sdkStart, surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'ledger:next', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.argvs()).not.toContainEqual(RELEASE)
  expect(w.events).toEqual([])

  await $.turn.complete({ ...turnEnd, turnId: 't2' })

  expect(w.argvs()).toContainEqual(RELEASE)
  expect(w.events).toEqual(['clear', 'submit: go epic'])
})

const NEW_KID = {
  [SESSION]: ownEpic(),
  'go kid --session session-1 --json': refused('No backlog task kid for the repo at /repo.', 2),
  [autoPrune(CWD)]: unchanged(CWD),
}

test('a typed /ledger:go of a new task that go.md made does not clear: it releases the claims, hands the task over and says what to do', async ($, on) => {
  const w = world(on, { ...NEW_KID, 'list --json': done({ tasks: [task('epic'), task('kid')] }) }, { cwd: CWD })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(w.argvs()).toContainEqual(RELEASE)
  expect(w.events).toEqual([`log: ${notClearedMessage('go', 'kid')}`])

  w.newSession('session-2')
  await $.prompt.submit({ text: 'go kid' })

  expect(w.argvs().at(-1)).toEqual(['task', 'arrive', 'kid', '--resume', '--from', 'session-1', '--session', 'session-2', '--json'])
})

test('a typed /ledger:go of a new task that go.md did not make neither clears nor releases the claims, and says to stop a new session that starts by itself', async ($, on) => {
  const w = world(on, { ...NEW_KID, 'list --json': done({ tasks: [task('epic')] }) }, { cwd: CWD })

  await $.session.start(sdkStart)
  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(w.argvs()).not.toContainEqual(RELEASE)
  const [line = '', ...rest] = w.events
  expect(rest).toEqual([])
  expect(line).toContain('did not create task kid')
  expect(line).toContain('If a new session starts by itself with "go kid", stop it there.')
  expectNoT3(line)
})

// the seam another mod uses to stop a /ledger:go before ledger go, or to name its retry after a stop for a person

const GO_KID = 'go kid --session session-1 --json'

/** Records each write of ledger.goStart, with the bin/ledger commands that ran before it. */
function goStarts(on: Parameters<typeof world>[0], w: ReturnType<typeof world>) {
  const written: { value: unknown; before: string[] }[] = []
  on('state.set', { plugin: 'ledger', key: 'goStart' }, async (_, e, next) => {
    written.push({ value: e.value, before: w.argvs().map(([command]) => command) })
    return next(e)
  })
  return written
}

/** Stands for a mod such as ledger-t3 that stops a /ledger:go at its start, with lines for go.md or with a text. */
const stopsGo = (on: Parameters<typeof world>[0], stop: { lines: string[] } | { text: string }) =>
  on('state.set', { plugin: 'ledger', key: 'goStart' }, async (_, e, next) => next(e.value?.phase === 'start' ? { ...e, value: { ...e.value, stop } } : e))

/** Stands for a mod that names the command go.md's "I fixed it" runs after a stop for a person. */
const retriesGo = (on: Parameters<typeof world>[0], retry: string) =>
  on('state.set', { plugin: 'ledger', key: 'goStart' }, async (_, e, next) => next(e.value?.phase === 'stopped' ? { ...e, value: { ...e.value, retry } } : e))

test('/ledger:go writes ledger.goStart at its start, after the session lookup and before ledger go, and with no mod on it starts the task as before', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [GO_KID]: started('kid') }, { cwd: CWD })
  const written = goStarts(on, w)

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(written).toEqual([{ value: { phase: 'start', sessionId: 'session-1', target: 'kid', ownTask: false, takeOver: false }, before: ['session'] }])
  expect(w.argvs()).toEqual([['session', CWD, '--json'], GO_KID.split(' ')])
  expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic' })
  expect(w.armed).toEqual([GO_KID_ARM])
  expect(w.mcp).toEqual([])
})

test('the arm of /ledger:go kid names the repo key of the checkout ledger go started kid in, so that another mod tells kid from a task of its slug in another repo', async ($, on) => {
  const w = world(on, { [SESSION]: done({ folder: CWD, removed: false, main: MAIN, repo: 'github.com/me/repo', own: false, ledgers: [] }), [GO_KID]: started('kid') }, { cwd: CWD })

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.armed).toEqual([{ mode: 'go', slug: 'kid', sessionId: 'session-1', repo: 'github.com/me/repo' }])
})

for (const [kind, args, fields] of [
  ["the session's own task", 'epic', { target: 'epic', ownTask: true, takeOver: false }],
  ['a take-over', 'kid --take-over', { target: 'kid', ownTask: false, takeOver: true }],
  ['a task of another repo', 'kid@/lib', { target: 'kid@/lib', ownTask: false, takeOver: false }],
] as const) {
  test(`ledger.goStart of /ledger:go of ${kind} says so`, async ($, on) => {
    const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
    const written = goStarts(on, w)

    await $.command.run({ command: 'ledger:go', args })

    expect(written[0]?.value).toEqual({ phase: 'start', sessionId: 'session-1', ...fields })
  })
}

test('ledger.goStart of a /ledger:go without --new-thread has no newThread field', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [GO_KID]: started('kid') }, { cwd: CWD })
  const written = goStarts(on, w)

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect('newThread' in (written[0]?.value as object)).toBe(false)
})

test('a typed /ledger:go kid --new-thread hands newThread: true on ledger.goStart, and with no mod on it starts the task here as before', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [GO_KID]: started('kid') }, { cwd: CWD })
  const written = goStarts(on, w)

  await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })

  expect(written).toEqual([{ value: { phase: 'start', sessionId: 'session-1', target: 'kid', ownTask: false, takeOver: false, newThread: true }, before: ['session'] }])
  expect(w.argvs()).toEqual([['session', CWD, '--json'], GO_KID.split(' ')])
  expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic' })
  expect(w.armed).toEqual([GO_KID_ARM])
})

test('a /ledger:go kid --new-thread through the Skill tool hands newThread: true on ledger.goStart, and with no mod on it starts the task here', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [GO_KID]: started('kid') }, { cwd: CWD })
  const written = goStarts(on, w)

  await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid --new-thread' })

  expect(written[0]?.value).toEqual({ phase: 'start', sessionId: 'session-1', target: 'kid', ownTask: false, takeOver: false, newThread: true })
  expect(w.skills).toEqual([{ skill: 'ledger:go', args: 'task: kid\nledger: epic' }])
  expect(w.armed).toEqual([GO_KID_ARM])
})

test('a /ledger:go kid --new-thread --take-over hands both on ledger.goStart', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
  const written = goStarts(on, w)

  await $.command.run({ command: 'ledger:go', args: 'kid --new-thread --take-over' })

  expect(written[0]?.value).toEqual({ phase: 'start', sessionId: 'session-1', target: 'kid', ownTask: false, takeOver: true, newThread: true })
})

test('a mod that stops a /ledger:go --new-thread with a text answers with it and starts nothing here', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
  stopsGo(on, { text: 'Started kid in a new session.' })

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid --new-thread' })
  await $.turn.complete(turnEnd)

  expect(text).toBe('Started kid in a new session.')
  expect(w.markdown()).toBeUndefined()
  expect(w.argvs().filter(([command]) => command === 'go')).toEqual([])
  expect(w.armed).toEqual([])
  expect(w.events).not.toContain('clear')
})

for (const [args, word] of [
  ['kid --new-thread --here', '--here'],
  ['kid --here --new-thread', '--here'],
  ['kid --new-thread --dispatch', '--dispatch'],
  ['kid --new-thread --on mini', '--on'],
] as const) {
  test(`/ledger:go ${args} is refused, as only one of them may pick where the task starts`, async ($, on) => {
    const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
    const written = goStarts(on, w)

    const typed = await $.command.run({ command: 'ledger:go', args })
    const skill = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args })

    expect(typed.text).toBe(newThreadMixMessage(word))
    expect(skill.deny).toBe(newThreadMixMessage(word))
    expect(written).toEqual([])
    expect(w.calls).toEqual([])
    expect(w.markdown()).toBeUndefined()
    expect(w.skills).toEqual([])
    expect(w.armed).toEqual([])
  })
}

test('a /ledger:go that stops before its start, such as a second one in a turn, writes no ledger.goStart', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [GO_KID]: started('kid') }, { cwd: CWD })
  const written = goStarts(on, w)

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  const before = written.length
  await $.command.run({ command: 'ledger:go', args: 'other' })

  expect(before).toBe(1)
  expect(written).toHaveLength(before)
})

test('a mod that stops a typed /ledger:go with lines hands go.md the core fields and then those lines, and nothing is started, armed or cleared', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
  stopsGo(on, { lines: ['dispatch: mini'] })

  await $.command.run({ command: 'ledger:go', args: 'kid' })
  await $.turn.complete(turnEnd)

  expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic\ndispatch: mini' })
  expect(w.argvs().filter(([command]) => command === 'go')).toEqual([])
  expect(w.armed).toEqual([])
  expect(w.events).not.toContain('clear')
})

test('a mod that stops a /ledger:go through the Skill tool with lines hands go.md the core fields and then those lines', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
  stopsGo(on, { lines: ['dispatch: mini'] })

  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' })

  expect(answer.deny).toBeUndefined()
  expect(w.skills).toEqual([{ skill: 'ledger:go', args: 'task: kid\nledger: epic\ndispatch: mini' }])
  expect(w.argvs().filter(([command]) => command === 'go')).toEqual([])
  expect(w.armed).toEqual([])
})

test('a mod that stops /ledger:go with a text answers the typed command with it, and denies the Skill call with it, starting nothing', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic() }, { cwd: CWD })
  stopsGo(on, { text: 'Started kid on mini.' })

  const typed = await $.command.run({ command: 'ledger:go', args: 'kid' })
  const skill = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' })

  expect(typed.text).toBe('Started kid on mini.')
  expect(skill.deny).toBe('Started kid on mini.')
  expect(w.markdown()).toBeUndefined()
  expect(w.skills).toEqual([])
  expect(w.argvs().filter(([command]) => command === 'go')).toEqual([])
  expect(w.armed).toEqual([])
})

test('a /ledger:go whose ledger.goStart write fails starts the task as with no mod', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [GO_KID]: started('kid') }, { cwd: CWD })
  on('state.set', { plugin: 'ledger', key: 'goStart' }, async () => ({ deny: 'goStart broke' }))

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.markdown()).toEqual({ command: 'ledger:go', args: 'task: kid\nledger: epic' })
  expect(w.armed).toEqual([GO_KID_ARM])
})

const goStartUnreadable = (on: Parameters<typeof world>[0]) =>
  on('state.get', { plugin: 'ledger', key: 'goStart' }, async () => ({ deny: 'state store unreadable' }))
const MAY_HAVE_STARTED = /may already have started kid elsewhere.*not started here/

test('a typed /ledger:go whose ledger.goStart was written but cannot be read back starts nothing here, as a mod may have started it elsewhere', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [GO_KID]: started('kid') }, { cwd: CWD })
  goStartUnreadable(on)

  const { text } = await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(text).toMatch(MAY_HAVE_STARTED)
  expect(text).toContain('state store unreadable')
  expect(w.argvs()).toEqual([['session', CWD, '--json']])
  expect(w.markdown()).toBeUndefined()
  expect(w.armed).toEqual([])
})

test('a /ledger:go through the Skill tool whose ledger.goStart was written but cannot be read back is denied, and starts nothing here', async ($, on) => {
  const w = world(on, { [SESSION]: ownEpic(), [GO_KID]: started('kid') }, { cwd: CWD })
  goStartUnreadable(on)

  const { deny } = await $.tool.call({ tool: 'Skill', skill: 'ledger:go', args: 'kid' })

  expect(deny).toMatch(MAY_HAVE_STARTED)
  expect(w.argvs()).toEqual([['session', CWD, '--json']])
  expect(w.armed).toEqual([])
})

test('a /ledger:go stopped for a person whose ledger.goStart cannot be read back gives go.md no retry: line, as nothing was started', async ($, on) => {
  const w = world(on, { [SESSION]: needsPerson }, { cwd: CWD })
  goStartUnreadable(on)

  await $.command.run({ command: 'ledger:go', args: 'kid' })

  expect(w.markdown()).toEqual({ command: 'ledger:go', args: `task: kid\nledger: none\n${PERSON_LINE}` })
})

for (const [kind, replies, ledger] of [
  ['ledger go', { [SESSION]: ownEpic(), [GO_KID]: needsPerson }, 'epic'],
  ['session lookup', { [SESSION]: needsPerson }, 'none'],
] as const) {
  test(`a /ledger:go whose ${kind} stops for a person writes ledger.goStart with phase stopped, and with no mod on it go.md gets no retry: line`, async ($, on) => {
    const w = world(on, { ...replies }, { cwd: CWD })
    const written = goStarts(on, w)

    await $.command.run({ command: 'ledger:go', args: 'kid' })

    expect(written.map(({ value }) => value).at(-1)).toEqual({ phase: 'stopped', sessionId: 'session-1', target: 'kid' })
    expect(w.markdown()).toEqual({ command: 'ledger:go', args: `task: kid\nledger: ${ledger}\n${PERSON_LINE}` })
    expect(w.mcp).toEqual([])
  })

  test(`a mod's retry for a /ledger:go whose ${kind} stops for a person goes on go.md's retry: line`, async ($, on) => {
    const w = world(on, { ...replies }, { cwd: CWD })
    retriesGo(on, '/ledger:go kid --again')

    await $.command.run({ command: 'ledger:go', args: 'kid' })

    expect(w.markdown()).toEqual({ command: 'ledger:go', args: `task: kid\nledger: ${ledger}\n${PERSON_LINE}\nretry: /ledger:go kid --again` })
  })
}

import { expect, test } from 'claude-code/testing'

import { done, ledgerOf, MAIN, removedSession, session, task, turnEnd, world, worktreeOf } from './fake-ledger.test-helper'

const CWD = worktreeOf('epic')
const SESSION = `session ${CWD} --json`
const EPIC = ledgerOf('epic')
const AUTO_PR = `task auto-pr ${CWD} --json`
const AUTO_PRUNE = `worktrees auto-prune ${CWD} --json`
const AUTO_CLEAN = 'worktrees auto-clean --session session-1 --json'
const AUTO_CLEAN_EPIC = `worktrees auto-clean --session session-1 --worktree ${CWD} --json`
const RECORDED = 'Recorded PR https://github.com/me/app/pull/7 on epic; the task is waiting.'
const FREED = 'Freed 23.1 GB: orphan build folders 23.0 GB (cadence), old session scratch 0.1 GB (3 sessions).'

const unchanged = done({ ledger: EPIC, worktree: CWD, marker: '', finished: false, outcome: 'unchanged' })

const OWN_EPIC = { [SESSION]: session(CWD, task('epic')), [AUTO_PRUNE]: unchanged }

// A PR opened outside `ledger task pr`

test('a turn that runs gh pr create in Bash records the PR of the session task at its end, and shows the line', async ($, on) => {
  const w = world(on, { ...OWN_EPIC, [AUTO_PR]: done({ recorded: true, message: RECORDED }) }, { cwd: CWD })
  on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout: '', stderr: '', interrupted: false } }))

  await $.tool.call({ tool: 'Bash', command: 'git push -u origin HEAD && gh pr create --fill' })
  await $.turn.complete(turnEnd)

  expect(w.argvs()).toContainEqual(['task', 'auto-pr', CWD, '--json'])
  expect(w.events).toContain(`log: ${RECORDED}`)
})

test('a turn that calls an MCP tool whose name ends in pull_request_create records the PR of the session task at its end', async ($, on) => {
  const w = world(on, { ...OWN_EPIC, [AUTO_PR]: done({ recorded: true, message: RECORDED }) }, { cwd: CWD })
  on('tool.call', { tool: 'mcp__github__pull_request_create' }, async () => ({ result: {} }))

  await $.tool.call({ tool: 'mcp__github__pull_request_create', title: 'Fix login' })
  await $.turn.complete(turnEnd)

  expect(w.argvs()).toContainEqual(['task', 'auto-pr', CWD, '--json'])
  expect(w.events).toContain(`log: ${RECORDED}`)
})

test('a subagent that runs gh pr create has the PR recorded at the end of the main turn', async ($, on) => {
  const w = world(on, { ...OWN_EPIC, [AUTO_PR]: done({ recorded: true, message: RECORDED }) }, { cwd: CWD })
  on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout: '', stderr: '', interrupted: false } }))

  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill', agentId: 'a1' })
  await $.turn.complete({ ...turnEnd, agentId: 'a1' })
  expect(w.argvs()).not.toContainEqual(['task', 'auto-pr', CWD, '--json'])
  await $.turn.complete(turnEnd)

  expect(w.argvs()).toContainEqual(['task', 'auto-pr', CWD, '--json'])
})

test('a turn whose tool calls open no PR asks for none', async ($, on) => {
  const w = world(on, OWN_EPIC, { cwd: CWD })
  on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout: '', stderr: '', interrupted: false } }))

  await $.tool.call({ tool: 'Bash', command: 'gh pr view 7' })
  await $.turn.complete(turnEnd)

  expect(w.argvs().some(([group, command]) => group === 'task' && command === 'auto-pr')).toBe(false)
})

test('the PR check runs once: the turn after the one that opened the PR asks for none', async ($, on) => {
  const w = world(on, { ...OWN_EPIC, [AUTO_PR]: done({ recorded: false }) }, { cwd: CWD })
  on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout: '', stderr: '', interrupted: false } }))

  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' })
  await $.turn.complete(turnEnd)
  await $.turn.complete({ ...turnEnd, turnId: 't2' })

  expect(w.argvs().filter(([group, command]) => group === 'task' && command === 'auto-pr').length).toBe(1)
  expect(w.events.filter(event => event.startsWith('log:'))).toEqual([])
})

// A Bash command that opens a PR

for (const command of [
  'gh pr create --fill',
  'git push -u origin HEAD && gh pr create --fill',
  'false || gh pr create --fill',
  'cd /repo; gh pr create --fill',
  'cat body.md | gh pr create --body-file -',
  '(gh pr create --fill)',
  'git push\ngh pr create --fill',
  'GH_TOKEN=abc GH_HOST=github.com gh pr create --fill',
  '  gh  pr  create',
  'gh pr create --body "see --help"',
  "gh pr create --body 'x -h'",
  'gh pr create --title "Document -h and --help" --fill',
  `gh pr create --title x --body "$(cat <<'EOF'\nRun it with -h first.\nEOF\n)"`,
  'command gh pr create --fill',
  'VAR=x gh pr create',
  'if gh pr create --fill; then echo opened; fi',
  'gh pr create --fill # not --help',
  `cat <<'EOF' | gh pr create --title x --body-file -\nRun it with --help first.\nEOF`,
  '2>/dev/null gh pr create --fill',
  '>pr.log 2>&1 gh pr create --fill',
  'gh pr create --fill 2>-h',
]) {
  test(`a turn that runs ${JSON.stringify(command)} records the PR`, async ($, on) => {
    const w = world(on, { ...OWN_EPIC, [AUTO_PR]: done({ recorded: false }) }, { cwd: CWD })
    on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout: '', stderr: '', interrupted: false } }))

    await $.tool.call({ tool: 'Bash', command })
    await $.turn.complete(turnEnd)

    expect(w.argvs()).toContainEqual(['task', 'auto-pr', CWD, '--json'])
  })
}

for (const command of [
  'echo gh pr create',
  'grep "gh pr create" notes.md',
  'gh pr create --help',
  'gh pr create -h',
  'git push && gh pr create --title x --help',
  'gh pr create --title "a; b" --help',
  'gh pr createx',
  'man gh pr create',
  "echo '; gh pr create --fill'",
  'git commit -m "Ready; gh pr create --fill comes next"',
  `git commit -m "$(cat <<'EOF'\nFix login\n\ngh pr create --fill\nEOF\n)"`,
  `cat > steps.md <<'EOF'\ngh pr create --fill\nEOF`,
  'cat <<-EOF > steps.md\n\tgh pr create --fill\n\tEOF',
  'echo done # then; gh pr create --fill',
  "gh pr create '--help'",
  'gh pr create --title x "-h"',
  'steps=(gh pr create)',
  'steps+=(\n  gh pr create\n)',
]) {
  test(`a turn that runs ${JSON.stringify(command)} asks for no PR`, async ($, on) => {
    const w = world(on, OWN_EPIC, { cwd: CWD })
    on('tool.call', { tool: 'Bash' }, async () => ({ result: { stdout: '', stderr: '', interrupted: false } }))

    await $.tool.call({ tool: 'Bash', command })
    await $.turn.complete(turnEnd)

    expect(w.argvs().some(([group, command]) => group === 'task' && command === 'auto-pr')).toBe(false)
  })
}

// Clear points

test('/ledger:close shows one line for all its clean-up freed: auto-clean prunes the task worktree too, and no auto-prune runs', async ($, on) => {
  const w = world(on, { ...OWN_EPIC, [AUTO_CLEAN_EPIC]: done({ finished: true, message: FREED }) }, { cwd: CWD })

  await $.command.run({ command: 'ledger:close', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.events).toEqual(['clear', `log: ${FREED}`])
  expect(w.argvs()).toContainEqual(['worktrees', 'auto-clean', '--session', 'session-1', '--worktree', CWD, '--json'])
  expect(w.argvs().some(([, command]) => command === 'auto-prune')).toBe(false)
})

for (const [name, run, extra] of [
  ['/ledger:close', { command: 'ledger:close', args: '' }, {}],
  ['/ledger:next', { command: 'ledger:next', args: '' }, {}],
  [
    '/ledger:go',
    { command: 'ledger:go', args: 'kid' },
    { 'go kid --session session-1 --json': done({ slug: 'kid', main: MAIN, ledger: ledgerOf('kid'), worktree: worktreeOf('kid'), branch: 'me/kid', promoted: false, chain: [], warnings: [] }) },
  ],
] as const) {
  test(`${name} cleans up for the session and its task worktree at its clear point, and shows the one line of what that freed`, async ($, on) => {
    const w = world(on, { ...OWN_EPIC, ...extra, [AUTO_CLEAN_EPIC]: done({ finished: false, message: FREED }) }, { cwd: CWD })

    await $.command.run(run)
    await $.turn.complete(turnEnd)

    expect(w.argvs()).toContainEqual(['worktrees', 'auto-clean', '--session', 'session-1', '--worktree', CWD, '--json'])
    expect(w.argvs().some(([, command]) => command === 'auto-prune')).toBe(false)
    expect(w.events.filter(event => event.startsWith('log:'))).toEqual([`log: ${FREED}`])
    expect(w.events.indexOf(`log: ${FREED}`)).toBeGreaterThan(w.events.indexOf('clear'))
  })
}

test("/ledger:go of the session's own task, from its worktree, still cleans up for that worktree at its clear point", async ($, on) => {
  const w = world(
    on,
    {
      ...OWN_EPIC,
      'go epic --session session-1 --json': done({ slug: 'epic', main: MAIN, ledger: EPIC, worktree: CWD, branch: 'me/epic', promoted: false, chain: [], warnings: [] }),
      [AUTO_CLEAN_EPIC]: done({ finished: false, message: FREED }),
    },
    { cwd: CWD },
  )

  await $.command.run({ command: 'ledger:go', args: 'epic' })
  await $.turn.complete(turnEnd)

  expect(w.argvs()).toContainEqual(['worktrees', 'auto-clean', '--session', 'session-1', '--worktree', CWD, '--json'])
  expect(w.events.filter(event => event.startsWith('log:'))).toEqual([`log: ${FREED}`])
})

test('a clean-up that freed nothing shows nothing', async ($, on) => {
  const w = world(on, { ...OWN_EPIC, [AUTO_CLEAN_EPIC]: done({ finished: false }) }, { cwd: CWD })

  await $.command.run({ command: 'ledger:close', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.argvs()).toContainEqual(['worktrees', 'auto-clean', '--session', 'session-1', '--worktree', CWD, '--json'])
  expect(w.events).toEqual(['clear'])
})

test('/ledger:close in a removed session folder names no worktree, and still cleans up', async ($, on) => {
  const gone = worktreeOf('gone')
  const w = world(on, { [`session ${gone} --json`]: removedSession(gone), [AUTO_CLEAN]: done({ message: FREED }) }, { cwd: gone, missing: [gone] })

  await $.command.run({ command: 'ledger:close', args: '' })
  await $.turn.complete(turnEnd)

  expect(w.argvs()).toContainEqual(['worktrees', 'auto-clean', '--session', 'session-1', '--json'])
  expect(w.events).toEqual(['clear', `log: ${FREED}`])
})

test('an answered turn that clears nothing cleans up nothing', async ($, on) => {
  const w = world(on, OWN_EPIC, { cwd: CWD })

  await $.turn.complete(turnEnd)

  expect(w.argvs().some(([, command]) => command === 'auto-clean')).toBe(false)
})

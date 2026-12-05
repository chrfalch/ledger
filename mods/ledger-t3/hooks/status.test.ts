import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { done, LEDGER, refused, threadLink, world, worktreeOf, type FakeMachines, type FakeThread, type Reply } from './fake-ledger.test-helper'

const CWD = worktreeOf('epic')
const plugins = { plugins: [LEDGER] }
const NOW = Date.parse('2026-12-05T10:00:00.000Z')
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const ago = (ms: number): string => new Date(NOW - ms).toISOString()
const status = { command: 'ledger-t3:status' } as const

const LIST = 'list --no-pr-check --json'
const HOSTS = 'hosts --json'

const DESK: FakeThread[] = [
  { threadId: 't-self', title: 'This one', status: 'running', updatedAt: ago(0) },
  { threadId: 't-ask', title: 'Login', status: 'waiting', updatedAt: ago(5 * MINUTE) },
  { threadId: 't-run', title: 'Refactor', status: 'running', updatedAt: ago(10 * MINUTE) },
  { threadId: 't-done', title: 'Docs', status: 'completed', updatedAt: ago(2 * HOUR) },
  { threadId: 't-old-done', title: 'Old docs', status: 'completed', updatedAt: ago(30 * HOUR) },
  { threadId: 't-sub', title: 'Helper', status: 'running', updatedAt: ago(MINUTE), relationshipToParent: 'subagent' },
]

const MINI: FakeThread[] = [
  { threadId: 'm-perm', title: 'Deploy', status: 'waiting', updatedAt: ago(72 * HOUR) },
  { threadId: 'm-fail', title: 'Flaky', status: 'failed', updatedAt: ago(48 * HOUR) },
  { threadId: 'm-wait', title: 'Fleet', status: 'running', updatedAt: ago(HOUR), blockedOnThreadWait: true },
  { threadId: 'm-quiet', title: 'Build', status: 'running', updatedAt: ago(45 * MINUTE) },
  { threadId: 'm-int', title: 'Halted', status: 'interrupted', updatedAt: ago(HOUR) },
  { threadId: 'm-idle', title: 'Tidy', status: 'idle', updatedAt: ago(20 * MINUTE) },
]

const machines = (fields: Partial<FakeMachines> = {}): FakeMachines => ({
  here: 'env-desk',
  links: [
    { environmentId: 'env-mini', label: 'mini', status: 'reachable' },
    { environmentId: 'env-old', label: 'old', status: 'unreachable' },
  ],
  busy: {},
  projects: {},
  currentThread: 't-self',
  threads: { 'env-desk': DESK, 'env-mini': MINI },
  pending: {
    'env-desk': { 't-ask': { list: { requestIds: ['r1'] }, read: { r1: { requestId: 'r1', questions: [{ id: 'q1', question: 'Merge the PR now?', options: [] }] } } } },
  },
  ...fields,
})

const tasks = done({
  tasks: [
    { slug: 'login', thread: 't-ask', environment: 'env-desk', stage: 'review', pr: 'https://github.com/me/repo/pull/7', parent: { slug: 'auth' }, next: 'Merge after review.\nThen retire.', status: 'active' },
    { slug: 'ghost', thread: 'm-fail', environment: 'env-desk', stage: 'build', next: '', status: 'active' },
    { slug: 'build-cache', thread: 'm-quiet', stage: 'build', next: 'Run the suite.', status: 'active' },
  ],
  labelColours: {},
})

const hosts = done({ hosts: [{ host: 'desk', environment: 'env-desk' }, { host: 'attic', environment: 'env-old' }] })

function statusWorld(on: On, fields: Partial<FakeMachines> = {}, replies: Record<string, Reply> = { [LIST]: tasks, [HOSTS]: hosts }) {
  mock.clock(on, { now: NOW })
  return world(on, replies, { cwd: CWD, machines: machines(fields) })
}

const lines = (text: string | undefined): string[] => (text ?? '').split('\n')
const lineOf = (text: string | undefined, environment: string, thread: FakeThread): string | undefined =>
  lines(text).find(line => line.includes(threadLink(environment, thread)))
const desk = (id: string): FakeThread => DESK.find(({ threadId }) => threadId === id) ?? { threadId: id, status: '', updatedAt: '' }
const mini = (id: string): FakeThread => MINI.find(({ threadId }) => threadId === id) ?? { threadId: id, status: '', updatedAt: '' }

// States

test('a waiting thread with a question shows the question, on the machine ledger hosts names', plugins, async ($, on) => {
  statusWorld(on)

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-desk', desk('t-ask'))).toStartWith('- desk: ')
  expect(lineOf(text, 'env-desk', desk('t-ask'))).toContain('waiting for you: Merge the PR now?')
})

test('the question of a request listed as objects is read by its requestId', plugins, async ($, on) => {
  const pending = { 'env-desk': { 't-ask': { list: { requests: [{ requestId: 'r9' }] }, read: { r9: { question: 'Which branch?' } } } } }
  const w = statusWorld(on, { pending })

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-desk', desk('t-ask'))).toContain('waiting for you: Which branch?')
  expect(w.t3Calls).toContainEqual({ tool: 't3_pending_request', args: { action: 'read', threadId: 't-ask', environmentId: 'env-desk', requestId: 'r9' } })
})

test('a waiting thread on a linked machine shows its question, read on that machine', plugins, async ($, on) => {
  const pending = { 'env-mini': { 'm-perm': { list: { requestIds: ['r2'] }, read: { r2: { question: 'Deploy to production?' } } } } }
  const w = statusWorld(on, { pending })

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-mini', mini('m-perm'))).toContain('waiting for you: Deploy to production?')
  expect(w.t3Calls).toContainEqual({ tool: 't3_pending_request', args: { action: 'read', threadId: 'm-perm', environmentId: 'env-mini', requestId: 'r2' } })
})

test('the request ids are read from their own key, even after another array in the answer', plugins, async ($, on) => {
  const pending = { 'env-desk': { 't-ask': { list: { warnings: [], requestIds: ['r1'] }, read: { r1: { question: 'Merge the PR now?' } } } } }
  statusWorld(on, { pending })

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-desk', desk('t-ask'))).toContain('waiting for you: Merge the PR now?')
})

test('a question over several lines is shown whole, on one line', plugins, async ($, on) => {
  const pending = { 'env-desk': { 't-ask': { list: { requestIds: ['r1'] }, read: { r1: { question: 'Merge the PR now?\n  It has two approvals.' } } } } }
  statusWorld(on, { pending })

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-desk', desk('t-ask'))).toContain('waiting for you: Merge the PR now? It has two approvals.')
})

test('a waiting thread whose pending requests cannot be listed still waits for the operator', plugins, async ($, on) => {
  statusWorld(on, { links: [], threads: { 'env-desk': [desk('t-ask')] }, pending: { 'env-desk': { 't-ask': { listError: 'requests are off' } } } })

  const { text } = await $.command.run(status)

  expect(lines(text)[0]).toBe('Needs you')
  expect(lineOf(text, 'env-desk', desk('t-ask'))).toMatch(/ — waiting for you\. Task login/)
})

test('a waiting thread with no question listed is probably at a permission prompt, on the machine its link names', plugins, async ($, on) => {
  statusWorld(on)

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-mini', mini('m-perm'))).toStartWith('- mini: ')
  expect(lineOf(text, 'env-mini', mini('m-perm'))).toContain('probably a permission prompt')
})

test('a running thread that moved in the last 30 minutes is running', plugins, async ($, on) => {
  statusWorld(on)

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-desk', desk('t-run'))).toMatch(/ — running\.?$/)
})

test('a running thread that waits on another thread says so, however long it has been quiet', plugins, async ($, on) => {
  statusWorld(on)

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-mini', mini('m-wait'))).toContain('running, waiting on another thread')
})

test('a running thread quiet for more than 30 minutes says for how long', plugins, async ($, on) => {
  statusWorld(on)

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-mini', mini('m-quiet'))).toContain('quiet for 45 min')
})

test('a thread quiet for hours says it in hours', plugins, async ($, on) => {
  statusWorld(on, { threads: { 'env-desk': [{ threadId: 't-long', status: 'starting', updatedAt: ago(3 * HOUR + 10 * MINUTE) }], 'env-mini': [] } })

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-desk', { threadId: 't-long', status: '', updatedAt: '' })).toContain('quiet for 3 h')
})

test('completed and idle threads are finished', plugins, async ($, on) => {
  statusWorld(on)

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-desk', desk('t-done'))).toContain('finished')
  expect(lineOf(text, 'env-mini', mini('m-idle'))).toContain('finished')
})

test('a failed thread says failed, and an interrupted one says which way it failed', plugins, async ($, on) => {
  statusWorld(on)

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-mini', mini('m-fail'))).toContain('failed')
  expect(lineOf(text, 'env-mini', mini('m-int'))).toContain('interrupted')
})

test('cancelled and rolled back threads failed, and a queued one is running', plugins, async ($, on) => {
  const threads: FakeThread[] = [
    { threadId: 't-cancel', status: 'cancelled', updatedAt: ago(MINUTE) },
    { threadId: 't-back', status: 'rolled_back', updatedAt: ago(2 * MINUTE) },
    { threadId: 't-queue', status: 'queued', updatedAt: ago(3 * MINUTE) },
  ]
  statusWorld(on, { links: [], threads: { 'env-desk': threads } })

  const { text } = await $.command.run(status)

  expect(lines(text)).toEqual([
    'Needs you',
    `- desk: ${threadLink('env-desk', threads[0])} — failed: cancelled.`,
    `- desk: ${threadLink('env-desk', threads[1])} — failed: rolled back.`,
    '',
    'Running',
    `- desk: ${threadLink('env-desk', threads[2])} — running.`,
    '',
    '2 need you, 1 running, 0 finished on 1 machine.',
  ])
})

// What is listed

test('only the last 24 hours are listed, except threads that wait or failed', plugins, async ($, on) => {
  statusWorld(on)

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-desk', desk('t-old-done'))).toBeUndefined()
  expect(lineOf(text, 'env-mini', mini('m-perm'))).toBeDefined()
  expect(lineOf(text, 'env-mini', mini('m-fail'))).toBeDefined()
})

test('a running thread quiet for more than 24 hours stays, as quiet under Needs you', plugins, async ($, on) => {
  const stuck: FakeThread = { threadId: 't-stuck', status: 'running', updatedAt: ago(30 * HOUR) }
  statusWorld(on, { links: [], threads: { 'env-desk': [stuck] } })

  const { text } = await $.command.run(status)

  expect(lines(text)).toEqual(['Needs you', `- desk: ${threadLink('env-desk', stuck)} — quiet for 30 h.`, '', '1 needs you, 0 running, 0 finished on 1 machine.'])
})

test('the asking thread and subagent threads are left out', plugins, async ($, on) => {
  statusWorld(on)

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-desk', desk('t-self'))).toBeUndefined()
  expect(lineOf(text, 'env-desk', desk('t-sub'))).toBeUndefined()
  expect(lineOf(text, 'env-desk', desk('t-ask'))).toBeDefined()
  expect(lineOf(text, 'env-desk', desk('t-run'))).toBeDefined()
  expect(lineOf(text, 'env-desk', desk('t-done'))).toBeDefined()
})

test('the list asks each machine for every unsettled top-level thread of every project, page by page', plugins, async ($, on) => {
  const w = statusWorld(on, { threadPageSize: 2 })

  const { text } = await $.command.run(status)

  const lists = w.t3Calls.filter(({ tool }) => tool === 't3_thread_list').map(({ args }) => args)
  expect(lists).toContainEqual({ environmentId: 'env-mini', allProjects: true, includeSubagents: false, settled: false, limit: 100 })
  expect(lists).toContainEqual({ environmentId: 'env-mini', allProjects: true, includeSubagents: false, settled: false, limit: 100, cursor: 4 })
  expect(lineOf(text, 'env-mini', mini('m-idle'))).toBeDefined()
})

test('a thread that moved onto the next page while the list was read is shown and counted once', plugins, async ($, on) => {
  const flaky: FakeThread = { threadId: 't-flaky', title: 'Flaky', status: 'failed', updatedAt: ago(MINUTE) }
  statusWorld(on, { links: [], threadPageSize: 2, threads: { 'env-desk': [flaky, desk('t-run'), { ...flaky, title: 'Moved', status: 'running' }] } })

  const { text } = await $.command.run(status)

  expect(lines(text)).toEqual([
    'Needs you',
    `- desk: ${threadLink('env-desk', flaky)} — failed.`,
    '',
    'Running',
    `- desk: ${threadLink('env-desk', desk('t-run'))} — running.`,
    '',
    '1 needs you, 1 running, 0 finished on 1 machine.',
  ])
})

test('a machine that never stops giving a next page is read for 10 pages, and the list says it was cut', plugins, async ($, on) => {
  const many = Array.from({ length: 12 }, (_, i): FakeThread => ({ threadId: `n-${i}`, status: 'completed', updatedAt: ago(i * MINUTE) }))
  const w = statusWorld(on, { threadPageSize: 1, threads: { 'env-desk': many, 'env-mini': [] } })

  const { text } = await $.command.run(status)

  expect(w.t3Calls.filter(({ tool, args }) => tool === 't3_thread_list' && args.environmentId !== 'env-mini')).toHaveLength(10)
  expect(text).toContain('desk had more threads than 10 pages; the rest are not listed.')
  expect(lineOf(text, 'env-desk', many[9])).toBeDefined()
  expect(lineOf(text, 'env-desk', many[10])).toBeUndefined()
})

test('when a machine has more threads than 10 pages, the list opens with that, not with Nothing needs you', plugins, async ($, on) => {
  const many = Array.from({ length: 11 }, (_, i): FakeThread => ({ threadId: `n-${i}`, status: 'completed', updatedAt: ago(i * MINUTE) }))
  statusWorld(on, { links: [], threadPageSize: 1, threads: { 'env-desk': many } })

  const { text } = await $.command.run(status)

  expect(lines(text)[0]).toBe('desk had more threads than 10 pages; the rest are not listed.')
  expect(text).not.toContain('Nothing needs you')
})

test('a machine whose list fails after the first page shows what it read, and says its list is incomplete', plugins, async ($, on) => {
  statusWorld(on, { threadPageSize: 2, threadListFails: { 'env-mini': { atCursor: 2, message: 'server went away' } } })

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-mini', mini('m-perm'))).toBeDefined()
  expect(lineOf(text, 'env-mini', mini('m-quiet'))).toBeUndefined()
  expect(lines(text)[0]).toBe('The thread list for mini is incomplete: server went away')
})

test('when a machine cannot list its threads, the list opens with that, not with Nothing needs you', plugins, async ($, on) => {
  statusWorld(on, { links: [{ environmentId: 'env-mini', label: 'mini', status: 'reachable' }], threads: { 'env-desk': [desk('t-run')] }, threadListFails: { 'env-mini': { atCursor: 0, message: 'server went away' } } })

  const { text } = await $.command.run(status)

  expect(lines(text)[0]).toBe('Could not list the threads on mini: server went away')
  expect(text).not.toContain('Nothing needs you')
  expect(lineOf(text, 'env-desk', desk('t-run'))).toBeDefined()
  expect(lines(text).at(-1)).toBe('0 need you, 1 running, 0 finished on 1 machine.')
})

test('this machine counts as a machine even when its own list fails, and the list says it failed', plugins, async ($, on) => {
  statusWorld(on, { links: [], threadListFails: { 'env-desk': { atCursor: 0, message: 'server went away' } } })

  const { text } = await $.command.run(status)

  expect(lines(text)).toEqual(['Could not list the threads on desk: server went away', '', '0 need you, 0 running, 0 finished on 1 machine.'])
})

// Tasks

test('a thread is joined with the task whose thread and environment match, or whose environment is not recorded', plugins, async ($, on) => {
  statusWorld(on)

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-desk', desk('t-ask'))).toContain('Task login, under auth, stage review, PR https://github.com/me/repo/pull/7. Next: Merge after review. Then retire.')
  expect(lineOf(text, 'env-mini', mini('m-quiet'))).toContain('Task build-cache, stage build. Next: Run the suite.')
  expect(lineOf(text, 'env-mini', mini('m-fail'))).not.toContain('ghost')
})

test('a thread is joined with the task recorded on its machine before a task with no environment', plugins, async ($, on) => {
  const rows = [
    { slug: 'anywhere', thread: 'm-quiet', stage: 'build', next: '', status: 'active' },
    { slug: 'on-mini', thread: 'm-quiet', environment: 'env-mini', stage: 'review', next: '', status: 'active' },
  ]
  statusWorld(on, {}, { [LIST]: done({ tasks: rows }), [HOSTS]: hosts })

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-mini', mini('m-quiet'))).toContain('Task on-mini, stage review.')
})

test('when T3 names no environment for this machine, its threads join no task recorded on a linked machine', plugins, async ($, on) => {
  const rows = [
    { slug: 'on-mini', thread: 't-ask', environment: 'env-mini', stage: 'build', next: '', status: 'active' },
    { slug: 'somewhere', thread: 't-run', environment: 'env-gone', stage: 'build', next: '', status: 'active' },
  ]
  statusWorld(on, { here: '', threads: { '': [desk('t-ask'), desk('t-run')], 'env-mini': [] } }, { [LIST]: done({ tasks: rows }), [HOSTS]: hosts })

  const { text } = await $.command.run(status)

  expect(lineOf(text, '', desk('t-ask'))).not.toContain('on-mini')
  expect(lineOf(text, '', desk('t-run'))).toContain('Task somewhere, stage build.')
})

test('a thread with no task still shows, with no task details', plugins, async ($, on) => {
  statusWorld(on)

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-desk', desk('t-run'))).toBe(`- desk: ${threadLink('env-desk', desk('t-run'))} — running.`)
})

test('when the task list cannot be read, the threads still show and one line says so', plugins, async ($, on) => {
  statusWorld(on, {}, { [LIST]: refused('store locked'), [HOSTS]: hosts })

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-desk', desk('t-ask'))).not.toContain('Task')
  expect(text).toContain('Could not read the task list: store locked')
})

// Machines

test('a machine that is not reachable gets one offline line, named by ledger hosts', plugins, async ($, on) => {
  const w = statusWorld(on)

  const { text } = await $.command.run(status)

  expect(lines(text)).toContain('- attic is offline.')
  expect(w.t3Calls.some(({ args }) => args.environmentId === 'env-old')).toBe(false)
})

test('a machine that ledger hosts does not know is named by its link label', plugins, async ($, on) => {
  statusWorld(on, {}, { [LIST]: tasks, [HOSTS]: done({ hosts: [] }) })

  const { text } = await $.command.run(status)

  expect(lines(text)).toContain('- old is offline.')
  expect(lineOf(text, 'env-desk', desk('t-ask'))).toStartWith('- this machine: ')
})

test('when T3 cannot list the links, the list opens with that, not with Nothing needs you', plugins, async ($, on) => {
  statusWorld(on, { linksError: 'links are off', threads: { 'env-desk': [desk('t-run')] } })

  const { text } = await $.command.run(status)

  expect(lines(text)[0]).toBe('Could not list the other machines (links are off), so this shows this machine only.')
  expect(text).not.toContain('Nothing needs you')
  expect(lines(text).at(-1)).toBe('0 need you, 1 running, 0 finished on 1 machine.')
})

test('a linked machine with no host name and no label is called a linked machine, not by its environment id', plugins, async ($, on) => {
  const links = [
    { environmentId: 'env-mini', label: '', status: 'reachable' },
    { environmentId: 'env-old', label: '', status: 'unreachable' },
  ]
  statusWorld(on, { links }, { [LIST]: tasks, [HOSTS]: done({ hosts: [] }) })

  const { text } = await $.command.run(status)

  expect(lines(text)).toContain('- a linked machine is offline.')
  expect(lineOf(text, 'env-mini', mini('m-quiet'))).toStartWith('- a linked machine: ')
})

test('when T3 cannot list the links, only this machine is asked, and one line says so', plugins, async ($, on) => {
  const w = statusWorld(on, { linksError: 'links are off' })

  const { text } = await $.command.run(status)

  expect(text).toContain('Could not list the other machines (links are off), so this shows this machine only.')
  expect(lineOf(text, 'env-desk', desk('t-ask'))).toStartWith('- this machine: ')
  expect(lineOf(text, 'env-mini', mini('m-quiet'))).toBeUndefined()
  expect(w.t3Calls.filter(({ tool }) => tool === 't3_thread_list').map(({ args }) => args.environmentId)).toEqual([undefined])
})

test('when T3 names no environment for this machine, the linked machines still show, reachable or offline', plugins, async ($, on) => {
  statusWorld(on, { here: '', threads: { '': [desk('t-run')], 'env-mini': [mini('m-idle')] } })

  const { text } = await $.command.run(status)

  expect(lines(text)).toEqual([
    'Nothing needs you right now.',
    '',
    'Running',
    `- this machine: ${threadLink('', desk('t-run'))} — running.`,
    '',
    'Finished',
    `- mini: ${threadLink('env-mini', mini('m-idle'))} — finished.`,
    '',
    'Offline',
    '- attic is offline.',
    '',
    '0 need you, 1 running, 1 finished on 2 machines.',
  ])
})

// Layout

test('sections run Needs you, Running, Finished, then offline machines, newest first, and end with the counts', plugins, async ($, on) => {
  statusWorld(on)

  const { text = '' } = await $.command.run(status)

  const at = (needle: string) => text.indexOf(needle)
  const [needsAt, runningAt, finishedAt, offlineAt] = ['Needs you\n', '\n\nRunning\n', '\n\nFinished\n', '\n\nOffline\n'].map(at)
  expect(needsAt).toBe(0)
  expect(runningAt).toBeGreaterThan(needsAt)
  expect(finishedAt).toBeGreaterThan(runningAt)
  expect(offlineAt).toBeGreaterThan(finishedAt)
  const inOrder = (ids: string[], from: number, to: number) => {
    const found = ids.map(id => at(`/${id})`))
    for (const index of found) {
      expect(index).toBeGreaterThan(from)
      expect(index).toBeLessThan(to)
    }
    expect(found).toEqual([...found].sort((a, b) => a - b))
  }
  inOrder(['t-ask', 'm-quiet', 'm-int', 'm-fail', 'm-perm'], needsAt, runningAt)
  inOrder(['t-run', 'm-wait'], runningAt, finishedAt)
  inOrder(['m-idle', 't-done'], finishedAt, offlineAt)
  expect(lines(text).at(-1)).toBe('5 need you, 2 running, 2 finished on 2 machines.')
})

test('a finished thread gets one short line, with only its task slug', plugins, async ($, on) => {
  statusWorld(on, {}, { [LIST]: done({ tasks: [{ slug: 'docs', thread: 't-done', environment: 'env-desk', stage: 'pr', next: 'Wait.', status: 'active' }] }), [HOSTS]: hosts })

  const { text } = await $.command.run(status)

  expect(lineOf(text, 'env-desk', desk('t-done'))).toBe(`- desk: ${threadLink('env-desk', desk('t-done'))} — finished, task docs.`)
})

test('when nothing needs the operator, the list says so first and has no Needs you section', plugins, async ($, on) => {
  statusWorld(on, { links: [], threads: { 'env-desk': [desk('t-run')] } })

  const { text } = await $.command.run(status)

  expect(lines(text)[0]).toBe('Nothing needs you right now.')
  expect(text).not.toContain('Needs you')
  expect(lines(text).at(-1)).toBe('0 need you, 1 running, 0 finished on 1 machine.')
})

test('one thread that needs the operator is counted in the singular', plugins, async ($, on) => {
  statusWorld(on, { links: [], threads: { 'env-desk': [desk('t-ask')] } })

  const { text } = await $.command.run(status)

  expect(lines(text).at(-1)).toBe('1 needs you, 0 running, 0 finished on 1 machine.')
})

// Read only

test('it reads only: three T3 tools, pending requests listed or read, and bin/ledger list and hosts', plugins, async ($, on) => {
  const w = statusWorld(on)

  await $.command.run(status)

  expect(new Set(w.mcpCalls.map(({ server }) => server))).toEqual(new Set(['t3-code']))
  const called = w.mcpCalls.map(({ tool, args }) => (tool === 't3_pending_request' ? `${tool} ${args.action}` : tool))
  expect(new Set(called)).toEqual(new Set(['t3_environment_links', 't3_thread_list', 't3_pending_request list', 't3_pending_request read']))
  expect(w.runs.every(([program = '']) => program.endsWith('/bin/ledger'))).toBe(true)
  expect(w.calls.map(args => args.join(' ')).sort()).toEqual([HOSTS, LIST])
})

test('the Skill tool gets the same list as context, without running the markdown', plugins, async ($, on) => {
  const w = statusWorld(on)

  const typed = await $.command.run(status)
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger-t3:status' })

  expect(answer.deny).toBeUndefined()
  expect(answer.context).toEqual([typed.text])
  expect(w.skills).toEqual([])
})

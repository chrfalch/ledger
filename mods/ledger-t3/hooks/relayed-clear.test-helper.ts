import type { On } from 'claude-code'
import { mock } from 'claude-code/testing'

import { type FakeMachines, LEDGER, MAIN, done, sessionAt, task, world, worktreeOf } from './fake-ledger.test-helper'

export const plugins = { plugins: [LEDGER] }
const CWD = worktreeOf('part')
const MACHINES: FakeMachines = { here: 'env-desk', links: [{ environmentId: 'env-mini', label: 'mini', status: 'reachable' }], busy: {}, projects: {} }
export const PARENT = 'T-epic'
export const CLEAR_QUESTION = 'Save the ledger, clear the session and continue?'
export const OTHER_QUESTION = 'Which storage should the cache use?'

const ask = (question: string, labels: string[]) =>
  ({ tool: 'AskUserQuestion', questions: [{ question, header: 'Next', options: labels.map(label => ({ label, description: `Picks ${label}.` })), multiSelect: false }] }) as const

export const ASK_CLEAR = ask(CLEAR_QUESTION, ['Save, clear and continue (Recommended)', 'Not now', 'Close'])
export const ASK_OTHER = ask(OTHER_QUESTION, ['SQLite (Recommended)', 'Files'])

/** A message the agent in T3 thread `thread` sent this thread, as T3 delivers it: its relay line, then `lines`. */
export const relayed = (thread: string, ...lines: string[]) => [`[T3 Code: the agent in T3 thread "${thread}" sent this message, not the user.]`, ...lines].join('\n')
export const answer = (question: string, label: string) => `Answer to "${question}": ${label}`
export const PICKED_CLEAR = relayed(PARENT, answer(CLEAR_QUESTION, 'Save, clear and continue (Recommended)'))

/**
 * A session in the worktree of `part`, a child of `epic` that the parent's thread T-epic on mini started, in T3 thread
 * T-part. Its clock times each relay to the parent's thread.
 */
export function childWorld(on: On) {
  mock.clock(on)
  on('env.get', async (_, e) => ({ value: e.name === 'T3CODE_THREAD_ID' ? 'T-part' : undefined }))
  const startedBy = { thread: PARENT, environment: 'env-mini' }
  const ledger = { ...task('part'), parent: { slug: 'epic', main: MAIN }, startedBy, parentAddress: startedBy }
  const session = done({ folder: CWD, removed: false, main: MAIN, repo: 'repo', own: true, title: 'part', ledgers: [ledger] })
  return world(on, { [sessionAt(CWD)]: session }, { cwd: CWD, machines: MACHINES, send: 'queues' })
}

export const nextCalls = (w: ReturnType<typeof world>) => w.skills.filter(({ skill }) => skill === 'ledger:next')

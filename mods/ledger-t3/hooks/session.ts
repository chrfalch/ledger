import type { EngineInterface } from 'claude-code'

import { runFolder } from './cli'

type T3Thread = { thread: string; environment?: string }

/**
 * `ledger session <folder> --json`, as far as this mod reads it: `main` is the main checkout of the repo that holds the
 * folder, and `repo` the key the store files that repo under; `own` says whether its one ledger is the folder's own
 * task. A parent's `thread` is the T3 thread the parent task
 * runs in, and the T3 environment of that thread's machine when the parent records one. `startedBy` is the T3 thread of
 * the parent's run that launched the task, given only for a task with a parent signal: a `- started by:` line that names
 * its parent. The folder's own task with one also has `parentAddress`, where its questions go: the parent's thread now,
 * else that one.
 */
export type Session = {
  folder: string
  main?: string
  repo?: string
  own?: boolean
  title?: string
  ledgers: { slug: string; title?: string; parent?: { slug: string; main?: string; thread?: T3Thread }; startedBy?: T3Thread; parentAddress?: T3Thread }[]
}

const isSession = (answer: unknown): answer is Session =>
  typeof answer === 'object' && answer !== null && 'ok' in answer && answer.ok === true && 'ledgers' in answer && Array.isArray(answer.ledgers) &&
  (!('repo' in answer) || answer.repo === undefined || typeof answer.repo === 'string')

/**
 * The ledgers a session in `folder` works on, or in the nearest folder above it when it is gone or no folder; undefined
 * when no such folder is found, or bin/ledger, which sits beside the mods, failed: a run that exits other than 0, as one
 * killed after it printed, gave no answer to trust. With no `timeoutMs`, it may take the default time.
 */
export async function readSession($: EngineInterface, folder: string, timeoutMs?: number): Promise<Session | undefined> {
  try {
    const here = await runFolder($, folder)
    if (here === undefined) return undefined
    const { exitCode, stdout } = await $.process.run([`${$.plugin.root}/../../bin/ledger`, 'session', here, '--json'], { cwd: here, timeoutMs })
    if (exitCode !== 0) return undefined
    const answer: unknown = JSON.parse(stdout)
    return isSession(answer) ? answer : undefined
  } catch {
    return undefined
  }
}

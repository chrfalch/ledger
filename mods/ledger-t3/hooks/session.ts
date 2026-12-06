import type { EngineInterface } from 'claude-code'

import { runFolder } from './cli'

/**
 * `ledger session <folder> --json`, as far as this mod reads it: `main` is the main checkout of the repo that holds the
 * folder; `own` says whether its one ledger is the folder's own task. A parent's `fleet` is the T3 thread that runs
 * /ledger-t3:fleet of it, and the T3 environment of that thread's machine when the parent records one.
 */
export type Session = {
  folder: string
  main?: string
  own?: boolean
  title?: string
  ledgers: { slug: string; title?: string; parent?: { slug: string; main?: string; fleet?: { thread: string; environment?: string } } }[]
}

const isSession = (answer: unknown): answer is Session =>
  typeof answer === 'object' && answer !== null && 'ok' in answer && answer.ok === true && 'ledgers' in answer && Array.isArray(answer.ledgers)

/**
 * The ledgers a session in `folder` works on, or in the nearest folder above it when it is gone or no folder; undefined
 * when no such folder is found, or bin/ledger, which sits beside the mods, failed.
 */
export async function readSession($: EngineInterface, folder: string): Promise<Session | undefined> {
  try {
    const here = await runFolder($, folder)
    if (here === undefined) return undefined
    const { stdout } = await $.process.run([`${$.plugin.root}/../../bin/ledger`, 'session', here, '--json'], { cwd: here })
    const answer: unknown = JSON.parse(stdout)
    return isSession(answer) ? answer : undefined
  } catch {
    return undefined
  }
}

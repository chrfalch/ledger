import type { EngineInterface } from 'claude-code'

import type { CarriedOn, Claim, ListedTask, ThreadStart } from './ledger'

/** The longest `$.process.run` allows. A retire or prune of a big worktree outlasts the default, and a kill midway skips steps. */
export const LONG_TIMEOUT_MS = 600_000

/** A question box waits on its meter call before it hands the answer back, so a slow ledger must not hold the box up. */
export const METER_TIMEOUT_MS = 3_000

/** Every later tool call of a turn waits on the mid-turn clear-point check, so a slow ledger must not hold the turn up. */
export const CLEAR_POINT_TIMEOUT_MS = 3_000

export const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const parentFolder = (folder: string): string => folder.slice(0, folder.lastIndexOf('/')) || '/'

/**
 * The session folder, or the nearest folder above it when it is gone, as after a retire from inside the worktree: a
 * process cannot start in a folder that does not exist.
 */
async function runFolder($: EngineInterface, cwd: string): Promise<string> {
  for (let folder = cwd; ; folder = parentFolder(folder)) {
    if (await $.fs.stat(folder).then(() => true, () => false)) return folder
    if (folder === '/') return cwd
  }
}

type Ran = { exitCode: number; stdout: string; stderr: string }

export function ledgerBin($: EngineInterface): string {
  return `${$.plugin.root}/../../bin/ledger`
}

async function run($: EngineInterface, args: string[], timeoutMs?: number): Promise<Ran | { error: string }> {
  try {
    const cwd = await runFolder($, await $.session.cwd())
    return await $.process.run([ledgerBin($), ...args], { cwd, timeoutMs })
  } catch (error) {
    return { error: `bin/ledger did not run: ${message(error)}` }
  }
}

/** `ledger <args>` as the operator would see it in a terminal: stdout, then stderr, which holds errors and warnings. */
export async function ledgerText($: EngineInterface, args: string[], timeoutMs?: number): Promise<string> {
  return (await ledgerOutput($, args, timeoutMs)).text
}

export type Answered = { text: string; ok: boolean }

/** What ledgerText shows, and whether the command exited 0. */
export async function ledgerAnswer($: EngineInterface, args: string[], timeoutMs?: number): Promise<Answered> {
  const { text, stdout } = await ledgerOutput($, args, timeoutMs)
  return { text, ok: stdout !== undefined }
}

/** What ledgerText shows, and `stdout` alone when the command exited 0. */
export async function ledgerOutput($: EngineInterface, args: string[], timeoutMs?: number): Promise<{ text: string; stdout?: string }> {
  const ran = await run($, args, timeoutMs)
  if ('error' in ran) return { text: ran.error }
  const stdout = ran.exitCode === 0 ? { stdout: ran.stdout } : {}
  const shown = [ran.stdout, ran.stderr].map(text => text.trimEnd()).filter(text => text !== '')
  if (shown.length > 0) return { text: shown.join('\n\n'), ...stdout }
  return { text: ran.exitCode === 0 ? 'Done.' : `bin/ledger failed (exit ${ran.exitCode}) and printed nothing.`, ...stdout }
}

const isClaim = (value: unknown): value is Claim =>
  typeof value === 'object' &&
  value !== null &&
  'session' in value &&
  typeof value.session === 'string' &&
  'since' in value &&
  typeof value.since === 'string' &&
  'active' in value &&
  typeof value.active === 'string'

/**
 * A `--json` answer: the fields of `{"ok":true,...}`, or the error of `{"ok":false,...}` with the exit code. `held` is the
 * live claim of another session that made the command refuse; `needsOperator` says a person must act before it can work;
 * `task: null` says the folder has no task.
 */
export type Answer<T> = ({ ok: true } & T) | { ok: false; error: string; exitCode?: number; held?: Claim; needsOperator?: true; task?: null; code?: string }

/**
 * Runs `ledger <args> --json`, with --json before a `--` in `args`, after which every word is an argument. Its fields
 * are pinned by tests/ledger-core-json.test.ts, so they are read as `T` without a check.
 */
export async function ledgerJson<T>($: EngineInterface, args: string[], timeoutMs?: number): Promise<Answer<T>> {
  const end = args.indexOf('--')
  const ran = await run($, end < 0 ? [...args, '--json'] : [...args.slice(0, end), '--json', ...args.slice(end)], timeoutMs)
  if ('error' in ran) return { ok: false, error: ran.error }
  let answer: unknown
  try {
    answer = JSON.parse(ran.stdout)
  } catch {
    return { ok: false, error: `bin/ledger ${args[0]} printed no JSON (exit ${ran.exitCode}). ${ran.stderr.trim()}`.trim(), exitCode: ran.exitCode }
  }
  if (typeof answer !== 'object' || answer === null || !('ok' in answer)) return { ok: false, error: `bin/ledger ${args[0]} printed no JSON object.`, exitCode: ran.exitCode }
  if (answer.ok === true) return answer as Answer<T>
  const error = 'error' in answer ? String(answer.error) : 'unknown error'
  return {
    ok: false,
    error,
    exitCode: ran.exitCode,
    ...('held' in answer && isClaim(answer.held) ? { held: answer.held } : {}),
    ...('needsOperator' in answer && answer.needsOperator === true ? { needsOperator: true } : {}),
    ...('task' in answer && answer.task === null ? { task: null } : {}),
    ...('code' in answer && typeof answer.code === 'string' ? { code: answer.code } : {}),
  }
}

type Ref = { slug: string; main: string }

/** `main` is the main checkout of the repo that holds the folder, and `repo` the key the store files that repo under. */
export type Session = { folder: string; removed: boolean; main?: string; repo?: string; own: boolean; title?: string; ledgers: ListedTask[] }

/** The ledgers this session works on. The folder is an argument, so a removed one is reported rather than a failed start. */
export async function readSession($: EngineInterface, timeoutMs?: number): Promise<Answer<Session>> {
  return ledgerJson<Session>($, ['session', await $.session.cwd()], timeoutMs)
}

export type OwnTask = ListedTask & { worktree: string }

/**
 * The session's own task: the active task of the linked worktree it is in, which `ledger session` lists first. It is
 * found by that worktree, so it always names one.
 */
export const ownTask = (session: Session): OwnTask | undefined => (session.own ? (session.ledgers[0] as OwnTask) : undefined)

/** What `ledger go` did in this session; `status` and `start` when it went on in place through a start of its own. */
export type Started = {
  status?: 'in-place'
  start?: string
  slug: string
  main: string
  ledger: string
  worktree: string
  promoted: boolean
  chain: Ref[]
  parent?: Ref
  children: (Ref & { status: string })[]
  unparked?: { date: string; reason: string }
  marked?: { parent: Ref; ledger: string }
  warnings: string[]
}

/** What `ledger go` does: start the task in this session, or in a T3 thread. */
export type GoAnswer = Started | ThreadStart

type NotStarted = { status: 'refused'; reason: string }

/** `ledger task arrive --json`. */
export type Arrival = (CarriedOn & { status: 'arrived' }) | NotStarted

/** `ledger task start --json`. */
export type TaskStart = ThreadStart | (CarriedOn & { status: 'in-place' }) | { status: 'asks'; question: string; options: string[] } | NotStarted

export type AutoPruned = { finished: boolean; message?: string }

/** What `ledger task auto-pr` did, as the line to show, when there is one. */
export type Shown = { message?: string }

/** What `ledger worktrees auto-clean` freed, as one line, and whether the task of the worktree it was given is finished. */
export type Cleaned = { finished?: boolean; message?: string }

export type RetirePlan = { worktree?: { merged: boolean; openPr?: number }; blocked: boolean; blockers: { reason: string }[] }

export type Parked = { parked: { date: string; reason: string } }

export type Touched = { touched: string[] }

/** What `ledger task meter` did: `added` is false when the meter of task `slug` had the event already. */
export type Metered = { slug: string; added: boolean }

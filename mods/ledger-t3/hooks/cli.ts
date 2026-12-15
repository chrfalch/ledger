import type { EngineInterface, PluginState } from 'claude-code'

type Offer = NonNullable<PluginState['ledger-t3']['dispatchOffer']>
export type DispatchPick = Extract<Offer['pick'], { here: false }>
export type HereSite = Extract<Offer['pick'], { here: true }>
export type ProjectSetup = DispatchPick['setup']
export type ProjectIcon = NonNullable<ProjectSetup['projectIcon']>
export type DispatchTask = Offer['task']

/**
 * The /ledger:go target a launch on another machine runs: the task with the key of its repo, which names the repo there
 * whatever the path of its checkout, so that machine starts no task of another repo.
 */
export const launchTarget = ({ slug, key }: DispatchTask): string => `${slug}@${key}`

/** The message a launch sends; `from` is the parent's thread, `<thread>@<environment>`, that the child asks its questions. */
export const relayedGo = (task: DispatchTask, from?: string): string => `/ledger:go ${launchTarget(task)} --here${from === undefined ? '' : ` --from ${from}`}`

export const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** The longest `$.process.run` allows, which the ledger mod gives `ledger go` too: a push and a store sync can outlast the default. */
export const LONG_TIMEOUT_MS = 600_000

/**
 * A `--json` answer of bin/ledger: the fields of `{"ok":true,...}`, or the error of `{"ok":false,...}` with its code when it
 * names one. `unanswered` marks an error that is no answer of bin/ledger, as when it timed out, printed no JSON, or exited
 * non-zero after `{"ok":true,...}`: what it did, if anything, is unknown.
 */
/** `needsOperator`: the command exited 6, as a person must act before it can work. */
export type Answer<T> = ({ ok: true } & T) | { ok: false; error: string; code?: string; unanswered?: true; needsOperator?: true }

const parentFolder = (folder: string): string => folder.slice(0, folder.lastIndexOf('/')) || '/'

/**
 * The session folder, or the nearest folder above it when it is gone, as after a retire from inside the worktree, or is a
 * file: a process cannot start in either. None when no folder up to / is found, so that nothing runs.
 */
export async function runFolder($: EngineInterface, cwd: string): Promise<string | undefined> {
  for (let folder = cwd; ; folder = parentFolder(folder)) {
    if (await $.fs.stat(folder).then(stat => stat.kind !== 'file', () => false)) return folder
    if (folder === '/') return undefined
  }
}

/** Runs `ledger <args> --json` with bin/ledger, which sits beside the mods, in the session folder; with no `timeoutMs`, for the default time. */
export async function ledgerJson<T>($: EngineInterface, args: string[], timeoutMs?: number): Promise<Answer<T>> {
  try {
    const cwd = await $.session.cwd()
    const here = await runFolder($, cwd)
    if (here === undefined) return { ok: false, error: `bin/ledger ${args[0]} did not run: no folder was found at ${cwd} or above it.` }
    const { exitCode, stdout } = await $.process.run([`${$.plugin.root}/../../bin/ledger`, ...args, '--json'], { cwd: here, timeoutMs })
    const answer: unknown = JSON.parse(stdout)
    if (typeof answer !== 'object' || answer === null || !('ok' in answer)) return { ok: false, error: `bin/ledger ${args[0]} printed no JSON object.`, unanswered: true }
    // bin/ledger exits 0 with every {"ok":true}: a run that exits otherwise, as one killed after it printed, gave no answer to trust.
    if (answer.ok === true) return exitCode === 0 ? (answer as Answer<T>) : { ok: false, error: `bin/ledger ${args[0]} exited ${exitCode} after it printed its answer.`, unanswered: true }
    const error = 'error' in answer ? String(answer.error) : 'unknown error'
    return {
      ok: false,
      error,
      ...('code' in answer && typeof answer.code === 'string' ? { code: answer.code } : {}),
      ...('needsOperator' in answer && answer.needsOperator === true ? { needsOperator: true as const } : {}),
    }
  } catch (error) {
    return { ok: false, error: message(error), unanswered: true }
  }
}

/**
 * `ledger task start --json`: a thread it opened on `host`, another start under way there, this session going on in the
 * task's `worktree`, or none for a parent, one question with its options, or why nothing started. With `--on` another
 * machine: the start `start` waits in the mailbox of `host`, or `line`, the start line, is this session's to launch on
 * `host` over MCP, in its checkout `root` there, or in the folder `clone` makes from `url`, while the start holds the
 * task until `expires`. A new thread it opened here with a pool of Claude accounts and no --provider names its
 * `account`, or with no `instanceId` why the pool is not used.
 */
export type TaskStart =
  | { status: 'started'; slug: string; repo: string; host: string; thread: string; account?: { instanceId?: string; reason: string } }
  | { status: 'starting'; slug: string; repo: string; host: string }
  | { status: 'in-place'; slug: string; repo: string; worktree?: string }
  | { status: 'requested'; slug: string; repo: string; host: string; start: string; note?: string }
  | ({ status: 'relay'; slug: string; repo: string; host: string; start: string; expires: string; line: string } & ({ root: string } | { clone: { url: string; folder: string } }))
  | { status: 'asks'; question: string; options: string[] }
  | { status: 'refused'; reason: string }

/**
 * `ledger task reserve --host --json`: the start reserved for a parent run's launch of a child; another start of the
 * child under way on `host`, or a launch of it that a parent notes, `noted`; or why no thread may be launched for it.
 */
export type ChildReservation =
  | { status: 'reserved'; start: string; host: string }
  | { status: 'starting'; host: string; own?: true }
  | { status: 'starting'; noted: true }
  | { status: 'refused'; reason: string }

/**
 * `ledger task reserve --thread --json`: whether the start holds the thread now, and the parent to note the launch in;
 * `reason` says why the run's start did not take the thread, and is absent when the run holds no start of the task, as
 * there is nothing to record. `--parent --json` gives the parent alone.
 */
export type ThreadRecorded = { recorded?: boolean; reason?: string; parent?: string }

/** A machine `ledger dispatch pick` ranked: its running threads, and the threads it runs at full load. */
export type DispatchCandidate = { host: string; here: boolean; busy: number | null; capacity: number }

/**
 * The machines `ledger dispatch pick` left out: for a requirement, which refuses a start there all the same, and only
 * for advice, with the pick of each one an operator who names it overrides.
 */
type LeftOut = {
  excluded?: { host: string; reason: string; kind: 'requirement' }[]
  overridable?: { pick: DispatchPick; reason: string; kind: 'advice' }[]
}

/**
 * `ledger dispatch pick --json`: no pick, with why, for a task not in the backlog or quick work outside a checkout; no
 * machine, with the requirement this one fails and the machines left out, when no other one is eligible; else the
 * machine, why the pick asks though dispatch.auto is on, each candidate's load, the machines left out, and with a pool of
 * Claude accounts the `account` of the pick (LLP 0007); then `of`:
 * the task a launch there starts, or the repo of the quick work.
 */
type MachinePicked<Of> =
  | { pick: null; reason?: string }
  | NoMachine<Of>
  | ({ pick: DispatchPick | LocalPick; ask: boolean; askReason?: string; candidates: DispatchCandidate[]; alternatives?: (DispatchPick | LocalPick)[]; account?: DispatchAccount['account'] } & LeftOut & Of)

/** No machine for a task: none but this one is eligible, and this one fails a requirement, which `reason` gives. */
export type NoMachine<Of> = { pick: null; reason: string } & Required<LeftOut> & Partial<Of>

/**
 * With --move, for a task to move rather than start: `movedTo` names the machine a move already handed it to. `parent`
 * names the parent of a child, as `ledger notes note --task` takes it.
 */
export type Picked = MachinePicked<{ task: DispatchTask; parent?: string; movedTo?: string }> | UnderWay

/** No pick, as a start under way or a launch its parent notes holds the task, which `reason` gives; with the task a pick names. */
export type UnderWay = { pick: null; reason: string; underWay: true; task: DispatchTask; parent?: string }

/**
 * `ledger task move --json`: the machine the task left, the one it now names as its host, and the branch it pushed;
 * `unsynced` is why the store did not sync, so `to` cannot see the move yet. `localStore` says that the store has no
 * remote, so `to` sees the move only if it shares this store.
 */
export type Moved = { slug: string; from: string; to: string; branch: string; unsynced?: string; localStore?: string }

/** `ledger dispatch pick --quick --json`: as Picked, with the main checkout and the repo key of the quick work. */
export type QuickPicked = MachinePicked<{ quick: { main: string; key: string } }>

/**
 * This machine, as `ledger dispatch pick` picks it, with the thread's settings, `runtimeMode` when its host has one set, and
 * the setup of its project at its checkout of the repo, else why it has none.
 */
export type LocalPick = { host: string; here: true; model: string; provider: string; runtimeMode?: string } & ({ setup: ProjectSetup } | { problem: string })

/** A Claude account a launch runs on, by its T3 instance id, and why the pool picked it. */
type LaunchAccount = { instanceId: string; reason: string }

/**
 * `ledger dispatch account <host> --json` (LLP 0007, "Thread launch"): no `account` without a pool, when a launch runs on
 * dispatch.provider. For this machine the account picked, or with no `instanceId` why the pool is not used here; for
 * another machine, which picks its own, the `fallback` a launch there that no ledger picks for runs on.
 */
export type DispatchAccount = {
  host: string
  account?: LaunchAccount | { instanceId?: undefined; reason: string } | { deferred: true; host: string; reason: string; fallback: LaunchAccount }
}

/**
 * `ledger tree run <parent> --json`: the children of `parent` that run, and those to start now, up to `limit` at a time.
 * It exits non-zero for a task that is no parent, with the code `not-a-parent`, and for a slug no task has, with the code
 * `no-such-task`.
 */
export type TreeRun = { parent: string; limit: number; running: string[]; start: DispatchTask[] }

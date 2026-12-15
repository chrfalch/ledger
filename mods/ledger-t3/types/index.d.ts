export type ProjectIcon = { kind: 'lucide' | 'emoji' | 'monogram'; name?: string; emoji?: string; text?: string; color?: string }

/**
 * How the mod reaches the T3 project of a repo on a machine before it launches there: the project whose root is
 * `workspaceRoot`, the machine's checkout. With none listed at that root, it clones `cloneUrl` to `workspaceRoot` when
 * `clone` says so and the folder holds no checkout of the repo yet, registers that folder as `title`, and gives it the
 * icon of the repo's project elsewhere; `faviconPath` is relative to `workspaceRoot`. `repoKeys` are the repo's key and its
 * aliases in lowercase, the key first: a project T3 reads with any of them is of the repo.
 */
export type ProjectSetup = {
  repoKey: string
  repoKeys: string[]
  cloneUrl?: string
  workspaceRoot: string
  clone: boolean
  title: string
  projectIcon?: ProjectIcon
  faviconPath?: string
}

/**
 * Another machine `ledger dispatch pick` chose for a backlog task: its T3 environment, the setup of its project at its
 * checkout of the task's repo, and the thread's settings.
 */
export type DispatchPick = { host: string; here: false; environmentId: string; runtimeMode: string; model: string; provider: string; setup: ProjectSetup }

/** This machine as the site of a launch in a new T3 thread: its T3 environment and the setup of its project at its checkout of the repo. */
export type HereSite = { host: string; here: true; environmentId: string; runtimeMode?: string; model: string; provider: string; setup: ProjectSetup }

/**
 * The task a launch on the picked machine starts, as `ledger dispatch pick` resolved it: for a parent, its child. `main`
 * is its main checkout on this machine, `key` the key of its repo, which names the repo on every machine. `parent`, for a
 * child, names its parent as `ledger notes note --task` takes it, so that a launch of the child is noted there; the
 * pick gives it beside the task.
 */
export type DispatchTask = { slug: string; main: string; key: string; parent?: string }

declare module 'claude-code' {
  interface PluginState {
    /**
     * `threadTitle`: the title the mod last gave, or tried to give, the T3 Code thread of session `sessionId`, and whether
     * the rename went through in time; only for a session that knows no thread of its own, as in T3 the title work alone
     * renames a thread.
     * `dispatchOffer`: the machine /ledger:go of session `sessionId` offered in this turn to start task `slug` on, which a
     * launch there starts as `task`; `from` and `parent` for a child of a parent run, whose launch tells the child which
     * thread started it, `<thread>@<environment>`, and is noted in the ledger of `parent`, and whose "Start here" approves
     * no /ledger:go --here, as the session stays on the parent. `orchestratorMayStart` marks such a child's offer whose pick
     * asks only because dispatch.auto is off, with no reason to ask: the model may run /ledger:go <slug> --dispatch for it
     * with no operator answer, until an operator's answer about it. `alternatives` and `overridable` are the other machines an
     * operator's typed answer may name, as `ledger dispatch pick` lists them; `overridden` is why the pick left out the
     * offered machine, which the operator named all the same. `newThread` for a /ledger:go --new-thread run, whose task starts
     * only in a new T3 thread, wherever the operator picks: then `pick` may be this machine, and `here` is this machine's
     * site for an answer that picks it, none when this machine has no checkout of the task's repo and can clone none.
     * `pooled`: the pick named a Claude account, so the dispatch settings have a pool of them (LLP 0007), and a launch whose
     * own pick of an account fails says so.
     * `dispatchApproved`: the token of the option the operator's last answer in a question box picked for that offer, as
     * it stood when the box was called, so the model may start /ledger:go <slug> <token> once; for --dispatch, only while
     * the offer still names the machine `environmentId`. The model's own T3 launch of /ledger:go <task.slug>@<task.key>
     * --here there is refused all the same, as only code sends a start command. `setupOn` is the host of that machine, whose
     * project at its checkout only --dispatch finds or sets up. A --here approval names the offer's `task` when the
     * operator picked this machine in its question.
     * `hereNeedsOperator`: the task whose /ledger:go <slug> --here in session `sessionId` stopped in this turn on a cause only
     * a person can clear, when it is the latest /ledger:go; the operator's "I fixed it" in the next question box approves
     * --here for it once more.
     * `selfLaunch`: the T3 launch of /ledger:go <target> --here in the project `projectId` on the machine `environmentId`, of
     * a thread titled `title`, that session `sessionId` makes itself to start a pick, or of exactly `message`, quick work
     * or the start line `ledger task start --on` gave, while it runs; the engine runs that call through this mod's
     * t3_thread_launch hook too, which lets it through once. The hook uses up the pass the mod holds in memory for that
     * launch, and lets it by only while this value, as hooks on its write left it, names the launch too.
     * `launchUnconfirmed`: by launch target, `<slug>@<key>`, the last launch of it that T3 gave no answer to, tried at `at`,
     * in milliseconds since the epoch, when the clock answered, which may have started a thread titled `title` in the
     * project `projectId` on the machine `environmentId`, the host `host`, with the first message `text`; a mark an older
     * version wrote names no `text`, and its launch was the relayed /ledger:go. Every later launch of the target in this session,
     * and every start here of a task of its slug but a take-over, looks for that thread first: a thread of that title made
     * from `at`, less a margin for the clock of that machine, on; with no `at`, any thread of that title. The mod keeps each
     * mark in memory too, so that a write of it here that fails still has the next start look. It outlives the turn and any
     * offer; a lookup that finds the thread, a later launch that T3 confirms, or a start here that `ledger task start`
     * confirms ends it. It is this session's by design: a start of the task in another session is guarded by the ledger's
     * own claim on the task, which the relayed /ledger:go --here takes on the machine that runs it.
     * `quickOffer`: the machine `site` that /ledger:quick of session `sessionId` offered in this turn for the quick work
     * `request`; the operator's answer to the question about it uses it up, and launches the work there on "Start on <host>".
     * `pooled` as for `dispatchOffer`.
     * `quickThread`: session `sessionId` got the quick-work message as a prompt, so it does that work itself, and its
     * /ledger:quick launches no other thread.
     */
    'ledger-t3': {
      threadTitle: { sessionId: string; title: string; renamed: boolean } | null
      dispatchOffer: {
        sessionId: string
        slug: string
        pick: DispatchPick | HereSite
        task: DispatchTask
        from?: string
        parent?: string
        orchestratorMayStart?: true
        alternatives?: (DispatchPick | { host: string; here: true })[]
        overridable?: { pick: DispatchPick; reason: string }[]
        overridden?: string
        newThread?: { here?: HereSite }
        pooled?: true
      } | null
      dispatchApproved: { slug: string; token: '--dispatch'; environmentId: string; task: DispatchTask; setupOn?: string } | { slug: string; token: '--here'; task?: DispatchTask } | null
      hereNeedsOperator: { sessionId: string; slug: string } | null
      selfLaunch: ({ sessionId: string; environmentId: string; projectId: string; title: string } & ({ target: string } | { message: string })) | null
      launchUnconfirmed: Record<string, { host: string; environmentId: string; projectId: string; title: string; text?: string; at?: number }> | null
      quickOffer: { sessionId: string; request: string; site: DispatchPick | HereSite; pooled?: true } | null
      quickThread: { sessionId: string } | null
    }
  }
}

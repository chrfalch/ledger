/** Another machine `ledger dispatch pick` chose for a backlog task: its T3 environment and project, and the thread's settings. */
export type DispatchPick = { host: string; here: false; environmentId: string; projectId: string; runtimeMode: string; model: string; provider: string }

/**
 * The task a launch on the picked machine starts, as `ledger dispatch pick` resolved it: for a parent, its child. `main`
 * is its main checkout on this machine, `key` the key of its repo, which names the repo on every machine.
 */
export type DispatchTask = { slug: string; main: string; key: string }

declare module 'claude-code' {
  interface PluginState {
    /**
     * `threadTitle`: the title the mod last gave, or tried to give, the T3 Code thread of session `sessionId`, and whether
     * the rename went through.
     * `dispatchOffer`: the machine /ledger:go of session `sessionId` offered in this turn to start task `slug` on, which a
     * launch there starts as `task`; `from` and `parent` for a child of a parent run, whose launch tells the child which
     * thread started it, `<thread>@<environment>`, and is noted in the ledger of `parent`, and whose "Start here" approves
     * no /ledger:go --here, as the session stays on the parent. `alternatives` and `overridable` are the other machines an
     * operator's typed answer may name, as `ledger dispatch pick` lists them; `overridden` is why the pick left out the
     * offered machine, which the operator named all the same.
     * `dispatchApproved`: the token of the option the operator's last answer in a question box picked for that offer, as
     * it stood when the box was called, so the model may start /ledger:go <slug> <token> once; for --dispatch, only while
     * the offer still names the machine `environmentId`, or launch a T3 thread there whose message is
     * /ledger:go <task.slug>@<task.key> --here.
     * `hereNeedsOperator`: the task whose /ledger:go <slug> --here in session `sessionId` stopped in this turn on a cause only
     * a person can clear, when it is the latest /ledger:go; the operator's "I fixed it" in the next question box approves
     * --here for it once more.
     * `selfLaunch`: the T3 launch of /ledger:go <target> --here on the machine `environmentId` that session `sessionId` makes
     * itself to start a pick, while it runs; the engine runs that call through this mod's t3_thread_launch hook too, which
     * lets it through once.
     */
    'ledger-t3': {
      threadTitle: { sessionId: string; title: string; renamed: boolean } | null
      dispatchOffer: {
        sessionId: string
        slug: string
        pick: DispatchPick
        task: DispatchTask
        from?: string
        parent?: string
        alternatives?: (DispatchPick | { host: string; here: true })[]
        overridable?: { pick: DispatchPick; reason: string }[]
        overridden?: string
      } | null
      dispatchApproved: { slug: string; token: '--dispatch'; environmentId: string; task: DispatchTask } | { slug: string; token: '--here' } | null
      hereNeedsOperator: { sessionId: string; slug: string } | null
      selfLaunch: { sessionId: string; target: string; environmentId: string } | null
    }
  }
}

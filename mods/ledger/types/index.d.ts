/** The session's task before a switch, as `ledger session` gave it when the command ran. */
export type PreviousTask = { slug: string; worktree: string; main?: string; parent?: { slug: string; main?: string } }

/**
 * A /ledger:close, /ledger:next, /ledger:go or /ledger:park that ran in this turn: the session clears when the turn ends.
 * After /ledger:next and /ledger:go, the new session continues with `go <slug>`. When `previous` is finished, a line on how
 * to retire it is shown first. /ledger:park first parks `slug` with `reason`. `isNew` means /ledger:go asked go.md to
 * create the task in the repo at `main`, so the clear waits until a ledger of that repo has its slug. `sessionId` is the
 * session that ran `ledger go`, whose claim the new session takes over. `typed` means no person was at the prompt when the
 * session started, as under the Agent SDK, whose host cuts the turn of a submitted prompt: the operator types `go <slug>`.
 * `queued` means the model asked T3 to run `go <slug>` in a fresh run of its own thread once this turn ends, so the turn
 * end releases the claims and hands the task over, but neither clears nor sends `go <slug>`. A /ledger:close names the
 * `worktree` of its task, whose build folders the turn end prunes, as after /ledger:next and /ledger:go. So does a
 * /ledger:go of the session's own task, which has no `previous` task.
 */
export type LedgerArmed =
  | { mode: 'close'; slug: string; worktree?: string }
  | { mode: 'next'; slug: string; previous: PreviousTask; typed?: true; queued?: true }
  | { mode: 'go'; slug: string; sessionId: string; previous?: PreviousTask; worktree?: string; typed?: true; queued?: true }
  | { mode: 'go'; slug: string; sessionId: string; previous?: PreviousTask; worktree?: string; typed?: true; queued?: true; isNew: true; main: string }
  | { mode: 'park'; slug: string; reason: string }

/** Another machine `ledger dispatch pick` chose for a backlog task: its T3 environment and project, and the thread's settings. */
export type DispatchPick = { host: string; here: false; environmentId: string; projectId: string; runtimeMode: string; model: string; provider: string }

declare module 'claude-code' {
  interface PluginState {
    /**
     * `titled`: the title the mod last gave session `sessionId` with /rename. `threadTitled`: the title the mod last gave
     * the T3 Code thread of session `sessionId`. `claimedTask`: the task session
     * `sessionId` last claimed with a `go <slug>` prompt, which names the session in a folder with no ledger of its own. `clearApproved`: the operator's last answer in a
     * question box picked "Save, clear and continue", so the model may start /ledger:next once. `clearPoint`: for session
     * `sessionId`, the context size in tokens that marks the next clear-point offer, and `pending`, the size at a marked
     * offer no prompt has carried yet. `touched`: when, in ms of the engine clock, the turn end of session `sessionId` last
     * marked its claims active. `touchStopped`: session `sessionId`, whose mark exited 6 as a person must act first; its
     * turn ends mark nothing until a `go <slug>` prompt claims a task.
     * `heldTask`: the task another session held when a `go <slug>` prompt or /ledger:go of
     * session `sessionId` last found one held. `takeOverApproved`: that task's slug, when the operator's last answer in a
     * question box picked "Take over", so the model may start /ledger:go <slug> --take-over for it once. `handover`: the
     * task an armed /ledger:go cleared the session for, and the session `from` that claimed it, for the next `go <slug>`
     * prompt. `sessionStart`: whether a person was at the prompt when session `sessionId` started. `prOpened`: a tool
     * call of session `sessionId` may have opened a PR, which its turn end records on the task. `lookupStopped`: the session
     * lookup of /ledger:next or /ledger:close exited 6 in this turn, so its turn end does not look the session up again.
     * `dispatchOffer`: the machine /ledger:go of session `sessionId`, or its latest `ledger dispatch pick --json` in Bash,
     * offered in this turn to start task `slug` on; `auto` when dispatch.auto starts it there without asking, and `fleet`
     * for the pick in Bash, whose "Start here" approves no /ledger:go --here, as fleet.md starts that child in a new thread.
     * `dispatchApproved`: the token of the option the operator's last answer in a question box picked for that offer, as
     * it stood when the box was called, so the model may start /ledger:go <slug> <token> once; for --dispatch, only while
     * the offer still names the machine `environmentId`, or launch a T3 thread there whose message is /ledger:go <slug> --here.
     * `hereNeedsOperator`: the task whose /ledger:go <slug> --here in session `sessionId` stopped in this turn on a cause only
     * a person can clear, when it is the latest /ledger:go; the operator's "I fixed it" in the next question box approves
     * --here for it once more.
     * A StateRead gives undefined when the value was never written.
     */
    ledger: {
      armed: LedgerArmed | null
      titled: { sessionId: string; title: string } | null
      threadTitled: { sessionId: string; title: string } | null
      claimedTask: { sessionId: string; slug: string } | null
      clearApproved: boolean
      heldTask: { sessionId: string; slug: string } | null
      takeOverApproved: string | null
      handover: { slug: string; from: string } | null
      clearPoint: { sessionId: string; threshold: number; pending: number | null }
      touched: { sessionId: string; at: number }
      touchStopped: { sessionId: string } | null
      sessionStart: { sessionId: string; interactive: boolean }
      prOpened: { sessionId: string } | null
      lookupStopped: boolean
      dispatchOffer: { sessionId: string; slug: string; pick: DispatchPick; auto?: true; fleet?: true } | null
      dispatchApproved: { slug: string; token: '--dispatch'; environmentId: string } | { slug: string; token: '--here' } | null
      hereNeedsOperator: { sessionId: string; slug: string } | null
    }
  }
}

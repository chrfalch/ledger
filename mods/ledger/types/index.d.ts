/** The session's task before a switch, as `ledger session` gave it when the command ran. */
export type PreviousTask = { slug: string; worktree: string; main?: string; parent?: { slug: string; main?: string } }

/**
 * A /ledger:close, /ledger:next, /ledger:go or /ledger:park that ran in this turn: the session clears when the turn ends.
 * After /ledger:next and /ledger:go, the new session continues with `go <slug>`. When `previous` is finished, a line on how
 * to retire it is shown first. /ledger:park first parks `slug` with `reason`. `isNew` means /ledger:go asked go.md to
 * create the task in the repo at `main`, so the clear waits until a ledger of that repo has its slug. `sessionId` is the
 * session that ran `ledger go`, whose claim the new session takes over. `typed` means no person was at the prompt when the
 * session started, as under the Agent SDK, whose host cuts the turn of a submitted prompt: the operator types `go <slug>`.
 * A /ledger:close names the `worktree` of its task, whose build folders the turn end prunes, as after /ledger:next and
 * /ledger:go. So does a /ledger:go of the session's own task, which has no `previous` task.
 */
export type LedgerArmed = (
  | { mode: 'close'; slug: string; worktree?: string }
  | { mode: 'next'; slug: string; previous: PreviousTask; typed?: true }
  | { mode: 'go'; slug: string; sessionId: string; previous?: PreviousTask; worktree?: string; typed?: true }
  | { mode: 'go'; slug: string; sessionId: string; previous?: PreviousTask; worktree?: string; typed?: true; isNew: true; main: string }
  | { mode: 'park'; slug: string; reason: string }
) &
  ArmCompletion

/**
 * The add-on contract: how another mod's `state.set` hook on `ledger.armed` takes over the continuation of a switch.
 * Add-ons also read `ledger.titled` at a turn end, the title the mod last gave the session, which it writes only when the
 * title changes; and they watch `ledger.claimedTask`, to learn which task a session took on.
 */
export type ArmCompletion = {
  /** Set by the turn end, which writes the arm once more with it, then acts on the arm as the hooks handed that write on. */
  phase?: 'complete'
  /** Set by a mod on the completed arm of a /ledger:next or /ledger:go whose task it continues in a run of its own: the turn end, even of a turn cut short, releases the claims and hands the task over, but neither clears nor sends `go <slug>`. */
  continuedElsewhere?: boolean
}

declare module 'claude-code' {
  interface PluginState {
    /**
     * `titled`: the title the mod last gave session `sessionId` with /rename. `claimedTask`: the task session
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
     * lookup of /ledger:next or /ledger:close exited 6 in this turn, so its turn end does not look the session up again. A StateRead gives
     * undefined when the value was never written.
     */
    ledger: {
      armed: LedgerArmed | null
      titled: { sessionId: string; title: string } | null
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
    }
  }
}

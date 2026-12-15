/** The session's task before a switch, as `ledger session` gave it when the command ran. */
export type PreviousTask = { slug: string; worktree: string; main?: string; parent?: { slug: string; main?: string } }

/**
 * A /ledger:close, /ledger:next, /ledger:go or /ledger:park that ran in this turn: the session clears when the turn ends.
 * After /ledger:next and /ledger:go, the new session continues with `go <slug>`. When `previous` is finished, a line on how
 * to retire it is shown first. /ledger:park first parks `slug` with `reason`. `isNew` means /ledger:go asked go.md to
 * create the task in the repo at `main`, so the clear waits until a ledger of that repo has its slug. `sessionId` is the
 * session that ran `ledger go`, whose claim the new session takes over. `typed` means no person was at the prompt when the
 * session started, as under the Agent SDK, whose host cuts the turn of a submitted prompt. The turn end of a typed switch,
 * even one cut short, never clears, as another mod may have queued its new session; the operator clears and types
 * `go <slug>` if none starts. A /ledger:close names the `worktree` of its task, whose build folders the turn end prunes, as
 * after /ledger:next and /ledger:go. So does a /ledger:go of the session's own task, which has no `previous` task. `repo`
 * is the key of the repo of the task a /ledger:go started, when it is the repo of the session's checkout.
 */
export type LedgerArmed = (
  | { mode: 'close'; slug: string; worktree?: string }
  | { mode: 'next'; slug: string; previous: PreviousTask; typed?: true }
  | { mode: 'go'; slug: string; sessionId: string; previous?: PreviousTask; worktree?: string; typed?: true; repo?: string }
  | { mode: 'go'; slug: string; sessionId: string; previous?: PreviousTask; worktree?: string; typed?: true; isNew: true; main: string }
  | { mode: 'park'; slug: string; reason: string }
) &
  ArmCompletion

/**
 * The add-on contract: another mod's `state.set` hook on `ledger.armed` learns from the completed arm that the switch ends
 * with this turn, and may start its new session. Add-ons also read `ledger.titled` at a turn end, the title the mod last
 * gave the session, which it writes only when the title changes; and they watch `ledger.claimedTask`, to learn which task a
 * session took on.
 */
export type ArmCompletion = {
  /**
   * Set by the turn end on one more write of the arm, for the hooks alone: it acts on the arm as armed, whether or not that
   * write lands. A typed switch's completed arm that stays stored, as its disarm was refused, is dropped by the next turn
   * end, which does not write it again.
   */
  phase?: 'complete'
}

/**
 * The add-on contract for /ledger:go: the mod writes `ledger.goStart` for a run, then reads it back and acts on it as the
 * hooks handed that write on, so another mod's `state.set` hook on the key can stop the run or name its retry. `target` is
 * the task as /ledger:go names it: a slug, or `<slug>@<path>`. A write that fails leaves the run as the mod alone would go
 * on with it. A read that fails after the write ends a start with an error, as a mod may already have acted on it, and
 * leaves a stop for a person with no retry.
 */
export type GoStart =
  | {
      /** After the mod's checks, before `ledger go` runs. */
      phase: 'start'
      sessionId: string
      target: string
      /** The target is the task this session already works on. */
      ownTask: boolean
      /** The run ends another session's claim with --take-over. */
      takeOver: boolean
      /**
       * The operator asked with --new-thread that the task start in a new session, on the machine best suited to it. A
       * mod that can do that stops the run; without one, the run goes on in this session.
       */
      newThread?: true
      /**
       * Set by a mod that takes the run over; then `ledger go` does not run, and nothing is armed. With `lines`, go.md gets
       * the mod's `task:` and `ledger:` fields, then these lines, which that mod's own instructions explain. With `text`,
       * the run answers with it, as when the mod started the task elsewhere.
       */
      stop?: { lines: string[] } | { text: string }
    }
  | {
      /** The session lookup or `ledger go` exited 6: a person must act first, and go.md asks the operator. */
      phase: 'stopped'
      sessionId: string
      target: string
      /** Set by a mod: the command go.md's "I fixed it" runs, in place of `/ledger:go <task>`. */
      retry?: string
    }
  | {
      /**
       * `ledger go` started the task `<slug>@<repo>` in its own new work thread, so this session neither claimed nor armed
       * it. Only a report: the mod reads nothing back, and a write that fails is let go.
       */
      phase: 'handedOff'
      sessionId: string
      target: string
      slug: string
      repo: string
    }

/**
 * The add-on contract for /ledger:quick, handed over in `ledger.quickStart` the same way as GoStart. A mod that starts the
 * work elsewhere, such as in a new session, sets `stop`. With `text`, the command answers with it and does nothing else.
 * With `lines`, quick.md gets a `request:` field, then these lines, which that mod's own instructions explain, as when it
 * must ask the operator first. Without a stop, this session does the work as quick work with no task.
 */
export type QuickStart = {
  sessionId: string
  /** The work as the operator asked for it. */
  request: string
  /** This session's folder. */
  cwd: string
  stop?: { lines: string[] } | { text: string }
}

declare module 'claude-code' {
  interface PluginState {
    /**
     * `titled`: the title the mod last gave session `sessionId` with /rename. `claimedTask`: the task session
     * `sessionId` last claimed with a `go <slug>` prompt, which names the session in a folder with no ledger of its own. `enteredFolder`: the
     * folder session `sessionId` last moved into on purpose, where it ended its first turn or a main-agent EnterWorktree
     * took it; only there, or in its claimed task's worktree, does a turn end name it after the worktree's task. `clearApproved`: the operator's last answer in a
     * question box picked "Save, clear and continue", so the model may start /ledger:next once. `clearPoint`: for session
     * `sessionId`, the context size in tokens that marks the next clear-point offer, and `pending`, the size at a marked
     * offer no prompt has carried yet. `touched`: when, in ms of the engine clock, the turn end of session `sessionId` last
     * marked its claims active. `touchStopped`: session `sessionId`, whose mark exited 6 as a person must act first; its
     * turn ends mark nothing until a `go <slug>` prompt claims a task. `meteredFolder`: the folder whose task's meter
     * the turn end of session `sessionId` last added the session to.
     * `heldTask`: the task another session held when a `go <slug>` prompt or /ledger:go of
     * session `sessionId` last found one held, with the `--from` that /ledger:go passed on, which a take-over of the task
     * keeps. `takeOverApproved`: that task's slug, when the operator's last answer in a
     * question box picked "Take over", so the model may start /ledger:go <slug> --take-over for it once. `handover`: the
     * task an armed /ledger:go cleared the session for, and the session `from` that claimed it, for the next `go <slug>`
     * prompt. `sessionStart`: whether a person was at the prompt when session `sessionId` started. `prOpened`: a tool
     * call of session `sessionId` may have opened a PR, which its turn end records on the task. `lookupStopped`: the session
     * lookup of /ledger:next or /ledger:close exited 6 in this turn, so its turn end does not look the session up again.
     * `goStart`: the latest /ledger:go run as the add-on contract GoStart hands it to other mods. `quickStart`: the latest
     * /ledger:quick run, as QuickStart hands it. A StateRead gives undefined when the value was never written.
     */
    ledger: {
      armed: LedgerArmed | null
      titled: { sessionId: string; title: string } | null
      claimedTask: { sessionId: string; slug: string } | null
      enteredFolder: { sessionId: string; folder: string }
      clearApproved: boolean
      heldTask: { sessionId: string; slug: string; from?: string } | null
      takeOverApproved: string | null
      handover: { slug: string; from: string } | null
      clearPoint: { sessionId: string; threshold: number; pending: number | null }
      touched: { sessionId: string; at: number }
      touchStopped: { sessionId: string } | null
      meteredFolder: { sessionId: string; folder: string }
      sessionStart: { sessionId: string; interactive: boolean }
      prOpened: { sessionId: string } | null
      lookupStopped: boolean
      goStart: GoStart | null
      quickStart: QuickStart | null
    }
  }
}

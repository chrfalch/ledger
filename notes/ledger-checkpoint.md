# Ledger checkpoints

Read when you cite files in the ledger, when it passes ~4k tokens, or on a size reminder.

### Checkpoint gate
The **task ledger** records the task. See `ledger --help`.

- Every non-trivial task has a ledger: goal, plan, step status, decisions,
  reasons, constraints, worktree, branch, reports, questions, next step.
- The ledger lives in the ledger store. Read it with `ledger show`. Write it
  with `ledger notes batch`, one per update. `stage` and `label` still run as
  separate commands. Keep cited files small, in the worktree's
  `.claude/evidence/`, never in the session scratchpad.
- Work outside the ledger's goal is a new task
  (`/ledger:task <what the task is>`). If unclear, ask in one line.
- Update the ledger with `/ledger:update` at every pipeline boundary. The
  boundaries are after plan approval, after red tests, after each implementer
  report and after each review verdict. Write decisions as you make them.
- Keep the ledger under ~4k tokens. Past that, first move long reports, logs
  and lists to `.claude/evidence/` and cite them. Split into child tasks only
  when the work itself splits. A fact still true next week goes in a rule
  file or auto memory, not the ledger.
- **Clear point.** After each review verdict with work left, a rejected
  verdict too, update the ledger and continue. On a size reminder, end with one
  line suggesting `/ledger:next`. Ask the clear-point question only when the
  operator asks to stop or clear. "Save, clear and continue (Recommended)"
  runs `/ledger:next` with the Skill tool. "Not now" continues. On "Close",
  tell the operator to type `/ledger:close`. If `/ledger:next` or
  `/ledger:close` fails to clear, tell the operator to type `/clear`, then
  `go`. After the last review verdict, accept; no clear point.

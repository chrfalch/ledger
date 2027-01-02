# Resume

Read when the operator types "go" or "continue" in a new or cleared session.

- Continue from the saved next step. It is in the last report and the description
  of the Ledger task, or in the file in `.claude/evidence/`. If neither exists, ask
  which work they mean.
- Run `ledger-v2 --space SPACE read-saved TASK` for saved drafts and decisions.
- Enter the worktree it names with `EnterWorktree`. Do not re-read files or rerun
  tests to re-establish state.
- If the task has a parent or children, read its tree first.
- Read an old v1 task only when the operator names it. Never write to it.

# Resume

Read when the operator types "go" or "continue".

- Continue from the saved next step. It is in the last report and the description
  of the Ledger task, or in the file in `.claude/evidence/`. If the operator names
  neither, and the worktree holds no such file, ask which work they mean.
- Enter the worktree it names with `EnterWorktree`. Do not re-read files or rerun
  tests to re-establish state.
- If the task has a parent or children, read its tree first.
- An old v1 task still opens with `ledger show <slug>`. Read it only when the
  operator names it, and do not write to it.

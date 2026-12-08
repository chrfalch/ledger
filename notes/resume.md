# Resume

Read when the operator types "go" or `go <slug>`.

- **Resume.** On "go" or `go <slug>`, continue from the ledger's Next step.
  Session start gives a short report; `ledger show` gives the plan,
  decisions and reports.
  With several ledgers, "go" first asks which task. `go <slug>` never asks: it
  enters the ledger's Location with `EnterWorktree`, unless already there. A
  backlog task has no worktree: run `/ledger:go <slug>` yourself. If the task
  has a parent or children, show its tree with `/ledger:parent <parent>`. Do not re-read
  files or rerun tests to re-establish state. When every plan step is done,
  run `ledger task gate pr` and its `autonomy.run`, before any question. A
  task with no PR asks `ledger task gate goal` instead.

# Parent tasks

Read when work ships as two or more PRs or merges, before any child work starts.

**Split work gets a parent task first.** This is a hard rule on the board.
Work not on the board: ask once whether it should be. On no, the plan
holds the split. The rule applies when the approved plan has two or more parts
that ship separately. Make the parent task and one child task for each part. Put
the split and the order in the parent. Do all of this before any child work
starts. If the current work already has a worktree, it becomes the first child
task. The `planning` guide of the `ledger-everywhere` skill gives the commands.
- **Hard rule:** make a parent task only for work that ships as two or more
  separate PRs or merges.
- Send a child task in another repo to its own subagent, with that worktree's
  absolute path. `EnterWorktree` cannot enter another repo.

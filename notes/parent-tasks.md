# Parent tasks

Read when work ships as two or more PRs or merges, before any child work starts.

**Split work gets a parent task first.** This is a hard rule. When the
approved plan has two or more parts that ship separately, make the parent task
and each child task. Then attach each child task to the parent task. Put the
split and the order in the parent task's goal: the `--goal` text of
`ledger task new`. Do all of this before any child work starts. If the current
task already has a worktree, it becomes the first child task. Make a new
parent task with `/ledger:task <what the task is>` for the parent alone, and
attach the current task and each other part to it. The parent task stays in
the backlog, with no worktree. `ledger tree --help` gives the commands.
- **Hard rule:** make a parent task only for work that ships as two or more
  separate PRs or merges. Send a child task in another repo to its own
  subagent, with that worktree's absolute path.
  `EnterWorktree` cannot enter another repo.

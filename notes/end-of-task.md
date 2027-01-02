# End of a task

Read before a merge, before you call work without a PR done, or before you remove a worktree.

- **Merge.** When a PR's checks and review passed, ask whether to merge it. Merge
  only on "Merge now", and only where you may merge. Otherwise give the link.
- **Goal met.** Work with no PR is done only when the operator answers
  "Goal met". When its last step passes, or the operator calls it finished, ask.
- **End of task.** When work becomes done, bring its Ledger task up to date, if
  it has one. Look back. Did the operator correct you, a decision change the
  workflow, or a mistake cost much? If so, ask which lessons to save, at most three, in a
  multi-select question. Saving nothing is a normal result. Save each ticked
  lesson to auto memory, or to a rule file; never to the Ledger task.
  Then always ask whether to remove the worktree and its branch, or keep them.
  The chosen option is the operator's approval to do it; Keep removes nothing.
  1. Look for uncommitted changes, commits that are not merged or pushed, and
     ignored files that do not come back. Stop on any of them, and say what is
     missing. Ask before you discard any change.
  2. `ExitWorktree` with `keep`, if this session is in the worktree.
  3. Remove the worktree, then the branch. Never pass `--force`.
     After a squash merge `git branch -d` refuses. Use `-D` only when `gh pr view`
     shows the PR merged at the branch's own commit.
     Last, run `ledger worktrees prune-orphans` in the repo, for the build folder.
- A hook denies the removal of a worktree that still holds an old v1 task. Do not
  work around it: tell the operator which task it names.
- An agent on a child task reports to its parent's agent and stops. It starts no
  sibling and closes no parent.
- When the last child of a parent is done, say that the whole tree is done.
- A child sends its report to the thread ID in its brief.

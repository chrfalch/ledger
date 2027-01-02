---
needs: gh-stack
---

# Stacked PRs

Read before you open, link, sync, rebase or merge a stacked PR.

This section applies only where the `gh stack` extension is installed. Ignore it
otherwise.

Stacks are the orchestrator's. Implementers and reviewers never run `gh stack`.

- Open the first PR, then `gh stack link` to attach it to its parent.
- `gh stack sync` after a parent branch moves, before you touch a child.
- Rebase a child onto its parent. Never merge a parent into a child.
- Merge bottom-up: a child does not merge before its parent.
- One worktree per stack entry. Three stacked PRs are three worktrees.
- One parent Ledger task per stack. Each stacked PR is a child task of it, and
  the order is the delivery order of the PRs. A parent task is not a parent
  branch. Work not on the board: ask once whether it should be. On no, the plan
  holds the split.
- Writing for humans applies to every PR in the stack. Each description states
  in plain words what it depends on.

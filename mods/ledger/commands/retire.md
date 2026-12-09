---
description: Archive a task's ledger and evidence, remove its worktree and build folders, and delete its branch when every commit is in the default branch or a merged PR. Uncommitted changes, ignored files that do not come back (such as `.env.local`), commits outside the default branch with no merged PR, and active child tasks need `--force`. A backlog task's ledger is archived, then deleted; `--repo <repo>` (key, alias or label) retires one of another repo, even with no checkout here. `--dry-run` only shows the plan. Without a slug it retires this session's task.
argument-hint: "[<slug>] [--repo <repo>] [--dry-run] [--force]"
---

The ledger mod's hook answers this command, so this text reaches you only when
that hook did not answer. Say in one line that the hook did not answer, and
suggest `/reload-plugins`. Do nothing else.

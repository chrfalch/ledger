---
description: Show each linked worktree's size, last commit, dirty files, ledger and PR, largest first; `--label <label>`, repeatable, keeps those whose task has every label. `prune <name>`, `prune --all` and `prune-orphans` delete the build folders of one, every or removed worktrees; `--dry-run` only lists them.
argument-hint: "[--label <label>]… | prune <name> [--dry-run] | prune --all [--dry-run] | prune-orphans [--dry-run]"
---

The ledger mod's hook answers this command, so this text reaches you only when
that hook did not answer. The Skill tool does not run this command. If you ran
it that way, ask the operator to type it. Otherwise, say in one line that the
hook did not answer, and suggest `/reload-plugins`. Do nothing else.

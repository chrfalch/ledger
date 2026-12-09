---
description: Show a parent task with each child's labels, status and next step; `--label <label>`, repeatable, keeps children with every label. `add <child>` adds a child with the parent's labels; `remove <child>` keeps its labels. `<slug>@<path>` names a task in another repo.
argument-hint: "<slug> [--label <label>]… | <slug> add <child> | <slug> remove <child>"
---

The ledger mod's hook answers this command, so this text reaches you only when
that hook did not answer. The Skill tool does not run this command. If you ran
it that way, ask the operator to type it. Otherwise, say in one line that the
hook did not answer, and suggest `/reload-plugins`. Do nothing else.

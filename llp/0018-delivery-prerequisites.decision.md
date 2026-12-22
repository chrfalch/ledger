# LLP 0018: Prerequisites for pull requests and releases

**Type:** Decision
**Status:** Draft
**Date:** 2026-12-20

## B.20 · One graph for delivery order

A task can already require tasks, PRs and exact npm releases. Allow a delivery
PR or release to require any of those three kinds as well. Side by side links
have no implied order. Retain direct delivery links for completion and
inspection. [LLP 0019](0019-display-graph.decision.md) defines the current
rendering. An arrow runs from a prerequisite to the item that waits for it.
Containment shows which task owns a private delivery. Shared deliveries
keep independent relationships to their tasks.

For a CLI fix, link the merge and exact publication to the task. Make the
publication depend on the merge. After merge an agent can see that publishing
is next. A dependent version bump becomes available only when the original
task verifies. Use the prerequisites as a plan, never as evidence that the
published artifact contains a particular commit.

## Scope and behaviour

Scope each ordering rule to the space and to one task's delivery link.
The same PR can require approval for one task and merge for another.
Reference a delivery by task and immutable PR identity or exact package
version. Tracking has no completion semantics. Reject cycles across children,
dependencies and delivery links. Missing evidence holds a gate. Missing or
hidden targets must not disclose details. A removed link cannot silently
satisfy a prerequisite. Keep existing unconfigured graphs unchanged.

A PR in a stack can name its final branch while it targets another one. It
waits until it merges into the final branch. A merge elsewhere blocks it,
because the change then reaches the final branch through another PR. This
applies only to links marked as stacked and only to the merge condition.
A closed PR labelled “Merged” needs a person to confirm that it landed.

Resolve prerequisites before a node's own condition. Preserve observations
that arrive out of order. Never infer an instruction to repeat an action
already observed. Respect the local handoff, manual decisions and ownership
boundaries in [LLP 0017](0017-automatic-completion.decision.md).

## Responsibility and attention

Optional fulfilment is automatic, agent, agent with approval or operator.
Unspecified means the owner is unknown. Report what is missing and who acts.
Notify on the transition to actionable work for explicitly human or agent
owned actions. Automatic waits stay quiet. Retire obsolete attention, avoid
duplicates on restart and preserve [other alerts](0014-actionable-attention.decision.md).
No permission to publish, merge, launch a worker or poll more often follows
from a rule. A fresh session can inspect the graph and edit it with guarded
planning commands. Show ordering on the canvas and in the task sheet.

## Handoff and recovery

Use `schema apply set-delivery-order` to inspect the command. Read
`reconcile TASK_ID` for the current revision, prerequisites, responsibility
and next action. Preview the replacement with `apply --dry-run` before
saving. Clearing the prerequisites and omitting fulfilment restores an
unordered link. Keep the returned revision for the next edit.

Unknown evidence cannot unlock a new action. A previous automatic verification
can survive stale evidence only for the same requirements, including nested
delivery prerequisites. Withhold action prompts while evidence is unknown
and retain acknowledgements across refreshes and restarts.

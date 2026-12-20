# LLP 0014: Actionable attention

**Type:** Decision
**Status:** Proposed
**Date:** 2026-12-20
**Related:** LLP 0011, LLP 0012

## Decision

A red badge points to the task where work or a decision is outstanding.
Task state and attention are independent. A change in attention never
starts work, completes a task, grants permission or releases a dependency.

- **Ready.** When verification clears the final prerequisite of a planned
  or waiting task, put attention on that dependent. Evaluate each branch
  separately. Starting work resolves readiness. Rechecking a completed
  prerequisite must not produce another badge.
- **Blocked.** Surface a new blocker or regression where it affects work.
  Retire the signal when it no longer applies.
- **Decision.** Surface an explicit review request until acknowledged or
  superseded. Preserve questions, comments and unexpected failures.

## Evidence and delivery

Keep ordinary successful observations in history. For example, a required
merge into the intended branch is quiet when it is the only change.
A closed unmerged PR, a tracking-only observation, an observation gap or
a mixed update containing a comment still deserves inspection. Under [LLP 0017](0017-automatic-completion.decision.md), verification
follows satisfaction of every registered requirement and local handoff where needed. If the verified delivery unlocks a planned
backport, the badge belongs on that backport. With no follow-up there is
no badge. Never infer tasks from titles or repository conventions.

## Lifecycle

Record transitions with the planning write. Existing work starts without
retrospective graph alerts. A dry run or failed write leaves none. Scope
signals to the space and task. Preserve a distinction between an operator
acknowledgement and a condition that has resolved. Neither may swallow
later events or unrelated updates. Canvas badges, filter exceptions, space
indicators and agent change pages use the same active signals. Keep the
underlying report and observation histories available.

Only authoritative changes are inputs. A machine becoming available is
not a task transition unless a recorded prerequisite changes. No extra
GitHub polling, startup reads, automatic execution or preference changes.

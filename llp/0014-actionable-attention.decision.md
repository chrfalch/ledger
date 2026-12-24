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

The operator's own comments and reviews are history. Unknown authorship is
not. A Verified or Abandoned report, an observed merge or close, and a round
decision for a PR at a head each cover the events observed before them.
A check rerun at the same head is history until its result differs from the
last settled one.
Later events are news again. These rules are derived from recorded facts.
They never write an acknowledgement on the operator's behalf.

A request to check notifications is permission to acknowledge what the agent
then reports. Items that need the operator stay unread.

A ready step inside a pinned review run belongs to that run's next steps
and to the round. It carries no badge until it waits for the operator's
decision or approval. Ready still applies to every other task.

An observation names who acted and which jobs failed, so an agent can tell a
bot from a reviewer without calling GitHub. It keeps logins, job names and
links. Comment text, including excerpts, stays on GitHub. A cancelled run
is not a failure.

## Operator inbox

A badge says that something changed. It does not say that the operator must
act, and it is spread over every space. One inbox answers that for all
visible spaces. It shows current state, so reading or marking updates as
seen never removes an entry. Each task appears once, in the first that fits:

- **Needs you.** The current report has a `needs` line, or is a Review for
  the operator, or a workflow step waits for the operator's decision or
  approval. Only these count in the number on the button. Failed checks
  alone never do. Agents often expect them, and only they know.
- **Ready to start.** The prerequisites cleared and neither the task nor a
  subtask has a newer report. Other planned tasks are not listed.
- **Stuck.** The current report is Blocked and asks nothing.

The numbers in the space menu and the **Needs me** filter of the board read
these **Needs you** entries, so all three agree. Other unread changes get a
quiet mark in that menu.

Everything else that is unread is a count, with plain sentences on demand.
Entries are listed longest waiting first. A new entry joins at the end of
its section, so the ones above it do not move. Repeating the same request
keeps its start time.

A request ends with the next report without it, or when the task finishes.
The operator can also mark it done. That covers one exact report revision,
and agents see it on the report and in `changes`. It proves nothing and
changes no task state. A later report with the same request asks again.
A workflow decision or approval has no Done, because its answer is the
record. Dismissing a ready task covers that one signal.

Done, dismiss and marking updates as seen can be undone. The page keeps the
exact rows that its request changed and sends them back, so an undo cannot
touch later events. The store keeps no undo history.

`needs` lives beside the progress table, because earlier installations read
that table by position. The inbox reads the latest reports and signals. It
projects a workflow step only if that step may wait for the operator, and
it never contacts GitHub.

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

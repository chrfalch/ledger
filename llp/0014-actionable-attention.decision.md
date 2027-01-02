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
  Retire the signal when it no longer applies. Archiving or abandoning a
  prerequisite is news for every unfinished card that waits for it. Only cards
  in the same finished tree stay quiet.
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
last settled one. When Ledger finishes a card because its subject ended
([LLP 0021](0021-on-call-rounds.plan.md#merged-and-closed)), its report covers
only the end itself.
Later events are news again. These rules are derived from recorded facts.
They never write an acknowledgement on the operator's behalf.

A request to check notifications is permission to acknowledge what the agent
then reports. Items that need the operator stay unread.

A ready step inside a pinned review run belongs to that run's next steps
and to the round. It carries no badge until it waits for the operator's
decision or approval. Ready still applies to every other task.

An observation names who acted and which jobs failed, so an agent can tell a
bot from a reviewer without calling GitHub. It keeps logins, job names and
links. Comment text, including excerpts, stays on GitHub. The one exception
is read and dropped at once: the text of a comment by a review bot that the
space names, to store its decision as one word from a fixed list. A cancelled
run is not a failure. A run that waits for approval is not a pass.

## Operator inbox

A badge says that something changed. It does not say that the operator must
act, and it is spread over every space. One inbox answers that for all
visible spaces. It shows current state, so reading or marking updates as
seen never removes an entry. Each task appears once in a space, in the first
that fits. Only an unanswered [start](0026-dispatch-on-the-canvas.decision.md#the-inbox)
has a row of its own beside it:

- **Needs you.** The current report has a `needs` line, or is a Review for
  the operator, or a workflow step waits for the operator's decision or
  approval, or the delivery rules give the operator a merge or publication
  whose turn it is, or a [reason](#reasons) holds. Only these count in the number on
  the button. Failed checks alone never do. Agents often expect them, and only
  they know.
- **Ready to start.** The prerequisites cleared, or the operator approved the
  step, and neither the task nor a subtask has a report. Other planned tasks
  are not listed. The card says "Ready to start" by the same rule. Only the
  inbox leaves out a dismissed task, one with an open start, and a step of a
  pinned review, which belongs to its round.
- **Stuck.** The current report is Blocked and asks nothing.

There is one answer to what a task asks the operator now: `asks()` in
`v2/core/asks.ts`, plus the starts and the reasons that the host adds. It is
worked out on the projection that the canvas uses, with the same evidence. The
card, the rows of a run, the inbox and `ledger inbox` all read it. None of them
may filter on its own first, because partial evidence makes them disagree. A
folded card says that it asks, but not what.

The numbers in the space menu and the **Needs me** filter of the board read
these **Needs you** entries, so all three agree. The filter also shows the
other cards that an entry names, each only in the space where it asks. Other
unread changes get a quiet mark in that menu.

Everything else that is unread is a count, with plain sentences on demand.
Entries are listed longest waiting first. A new entry joins at the end of
its section, so the ones above it do not move. Repeating the same request
keeps its start time.

A request ends with the next report without it, or when the task finishes.
Finished is the task's effective state, not the stage in its last report: a
skipped step, or Verified, Archived or Abandoned, also when Ledger completed
it. A step whose last report is one of these asks nothing either, even when a
rename undid its approval: no answer is accepted any more. A finished or
abandoned workflow run ends the requests, the decisions and the stuck reports
of its steps too. This is worked out on each read and nothing is written, so
a step that applies again gets its request back. The card follows the same
rule. A skipped step whose earlier work is open again says what it waits for,
and does not repeat its old request.

A row shows what an agent or a workflow asked for before what Ledger observed,
and then the oldest. The others are counted as "and *n* more".

**Needs you** joins the cards about one pull request, such as its tracking
card and the steps of its review. Joining must never hide a request, so when
in doubt a card keeps its own row. Cards share a row only when:

- they are in the same space;
- there is only one pull request on each card, counting every link that tracks
  or delivers one and the recorded subject of its run, and the text names no
  other, linked or not;
- everything they ask can be marked done. A workflow decision or approval and
  a start are answered in a place of their own, so they stay apart.

Everything from the other cards is written out below the row, whatever its
kind, with the title of its card, and opens that card. Done covers only the
request that the row shows. The next one then takes its place. **Ready to
start** and **Stuck** keep one row for each task.

A row about a pull request starts with its number and the title of its
tracking card, or of the run when it has no card. A step adds its own title
before its request. The title, the text and the link name the same pull
request. When nobody can say which one is meant, the title has no number.

The operator can also mark it done. That covers one exact report revision,
and agents see it on the report and in `changes`. It proves nothing and
changes no task state. A later report with the same request asks again.
A workflow decision or approval has no Done, because its answer is the
record. Dismissing a ready task covers that one time it is ready. It is
listed again after a new signal, a new answer to its step or a change to
what it waits for.

Done, dismiss and marking updates as seen can be undone. The page keeps the
exact rows that its request changed and sends them back, so an undo cannot
touch later events. The store keeps no undo history.

`needs` lives beside the progress table, because earlier installations read
that table by position. The inbox projects each space once, so a read grows
with the board as a canvas read does. It never contacts GitHub.

### Reasons

A reason is a recorded fact that needs the operator although no agent asked.
Each kind says when it begins, when it ends and what records the operator's
answer. It begins at a fixed time and is listed while the facts hold. Nothing
has to be written to start or end it. Its key names one occurrence, so an
answer never covers a later one. A task with several entries shows the oldest,
except that a [request that someone made](#operator-inbox) goes first. The
"what moved" part of an on-call round reads the same reasons.

Unless a kind says otherwise, the answer is Done, kept in
`inbox_reasons_done`, and it can be undone.

### Pull requests from outside

These reasons cover open PRs with a tracking link, by an author who is not on
the space's lists, in a repository with [on-call rounds](0021-on-call-rounds.plan.md).
Other tracked PRs only report changes. A PR shows its first reason in this order.

| Reason | Begins | Ends |
|---|---|---|
| The bot asked for changes | its decision on the current commit | the author replies, a new commit, a colleague reviews this commit |
| Checks failed | Ledger first sees the commit | other checks result, a new commit |
| The bot decided, commit unproven | its decision | proof, a new commit, a colleague's review |
| Ready for the operator | the bot's decision on the current commit | a new commit, a colleague reviews this commit |
| The author replied | the author's latest comment | a colleague or the bot writes |
| New commits after a review | Ledger first sees the commit | a review of this commit, a new request to the bot, a new decision in a round |
| No result from the bot | 2 hours after the request | the bot decides, the request is gone |
| The bot is done, its answer could not be read | the bot's last text after the operator asked it in a round | a decision on this commit, a colleague's review, a new commit |
| Agreed, but a part failed or did not happen | its failure, or the decision, shown after 15 minutes | it is recorded as done, GitHub shows it, a new commit. A review shows it only when the operator's own account wrote it after the answer |
| Agreed to ask the bot, never asked | the decision in the round, shown after 15 minutes | a request, a review of this commit |

Every one also ends when the PR closes and with Done. Failed checks count here
only after the operator said yes to that commit. After Later a PR is
quiet until a later commit, comment or review. A draft shows only what its
author did.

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

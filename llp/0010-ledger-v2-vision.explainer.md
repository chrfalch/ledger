# LLP 0010: Ledger v2 — Vision and working model

**Type:** Explainer
**Status:** Draft
**Systems:** visualiser, ledger CLI, ledger serve, ledger store, ledger-t3 mod
**Author:** Codex, from the operator interview
**Date:** 2026-12-16
**Related:** LLP 0001, LLP 0002, LLP 0004, LLP 0005, LLP 0006, LLP 0008, LLP 0009, LLP 0011

## A day with Ledger

In the morning I open the mobile space on my phone or desktop and jump to
a bookmarked feature. Three children finished overnight. The parent
answered one question and started the next child. Another decision needs
me. I can tell all of this from the tree and its activity log. I can hide
finished work, scrub back to see why something stopped, or open the exact
T3 thread. I don't need a morning briefing.

I choose **Discuss further** on one proposed solution. In T3 I ask what
it would cost to change the architecture. Discussing an option leaves
the question open. Once I choose, the child resumes and Ledger shows
when it applied my answer. Other branches kept moving overnight.

I select a screenshot and a task and ask an agent to interview me about a
new feature. As we talk, I see the plan take shape. I ask for CI coverage
and a row appears in the card. I ask to promote the third row and it
becomes a connected child. I start the research and keep talking about
another idea. Closing the browser leaves the research running.

This is the intended experience. [LLP 0009](0009-ledger-v2.rfc.md) covers
the technical proposal, feasibility tests and conditions for migration.
This document records preferences and examples. It grants no permissions
and makes no claim that the integrations already exist.

## Who it serves

Build a personal tool that can evolve with one operator. Keep it private
by default and easy to configure for someone else later. Leave publishing,
team accounts, shared billing and collaborative editing outside this work.
A clean installation knows nothing about the operator's repositories,
accounts, machines, agent names or preferred review process.

Judge v2 by successful work with fewer interruptions, reliable recovery,
fast tests and understandable decisions. Agents should spend less effort
finding ready work, reconstructing context and keeping the board current.
Ledger should supply the next eligible task with its context and reflect
execution on the canvas without a second reporting step. The early code reduction estimate
has served its purpose. Preserve useful v1 behaviour even where a rewrite
would look simpler on paper.

## Spaces and the canvas

A space is a persistent arrangement of work across repositories. A task
can appear in several spaces. Editing the task updates every view. Moving
its card, folding a tree or removing a bookmark affects that view alone.
Removing a card from a space must leave the task and its children intact.

Start with a pannable, zoomable canvas. Preserve the familiar stages,
colours, labels, dependency connections, hide-done control and detail
sheets. Add and edit tasks in place. Lay out each tree automatically and
let the operator position whole trees and individual subtrees. Preserve
positions as work changes. Dragging a subtree across the canvas must never
silently reparent it. Make a change to an edge a deliberate edit.

| Object | What the operator expects |
|---|---|
| Idea | Capture a thought by voice or text without choosing a project. Keep it for later without launching anything. |
| Backlog task | A commitment to pursue work. Promote an idea with its original context intact. Start separately. |
| Subtask | A compact row within a card. The parent can do it or delegate it. Promote it when it needs a separate plan. |
| Child task | A full task with its own progress, dependencies, subtasks and children. |
| PR | A prominent linked deliverable within a card. Open GitHub for detailed review. |

Ideas should remain easy to find without crowding the active canvas.
Support deliberate backlog housekeeping. Avoid automatic promotion,
deletion or unsolicited searches for new work.

Later, place notes, screenshots, agent-generated HTML prototypes and
diagrams beside work. Select alternatives and attach the chosen design
to implementation. Keep Kanban available as a secondary view. The current
dense text list is a low priority. A freeform canvas need not ship all
these objects before it helps with real work.

Automatic layout wraps at five cards per row or fewer on narrow displays.
Apply the same limit inside parent groups. Prefer a readable view starting
at the top and fitting the available width, even when more work continues
below the viewport. Keep an explicit control to fit the entire graph.

### Show me where work is happening

Use one short halo in the card's state colour. Pulse once for a new card or
content update, twice for a stage change and three times for an agent cue.
Outline a parent frame as one unit. For a hidden child use the nearest
visible ancestor. Coalesce simultaneous signals on one frame. Respect
reduced motion with a steady temporary outline and immediate navigation.

An agent can **highlight** a card in the current space without moving
the viewport. Only explicit **focus** may pan and fit the requested card
or group. Keep filters, folds and saved positions intact. Neither action
grants permission, launches work or adds history. In the trusted pilot,
an idle open canvas reads the most recent cue on its usual refresh. Cues
expire after ten seconds. Missing a cue must never affect task execution.

Initially fold verified leaf tasks for a quieter overview. Keep parents
available so outstanding work remains visible. This default is local to
the view. Opening a compact card must not change shared placements.
A report of verification is still separate from task completion.

## Talk in T3, act on the canvas

Use the visualiser in T3's integrated browser or alongside T3 in a
separate browser. In the personal fleet pilot, a selection tells the
agent what to work on. Assume every participating agent can read the
whole pilot workspace. Keep private and unrelated material out of it.
Sharing context alone never authorises edits or execution.

For isolated production use, any compatible T3 agent should be able to plan
through MCP. Several threads may work on different selections. The
operator chooses what each one sees. The rest of the canvas is off
limits, including indirectly linked content.

The planning conversation can begin without a task, repo or tree. Pick a
model, research freely, interview, then create the agreed tasks. Launch a
separate orchestrator for the feature. The planning thread stays available
for the next topic. Asking an assistant to look across spaces would need
a separate, explicit selection or grant. Defer global retrieval.

Keep voice, chat, raw output and tool details in T3. The standalone
visualiser supports direct editing, decisions, approvals and monitoring.
No embedded chat. Try the unfolded phone with the real T3 and browser
experience before designing special mobile arrangements.

## Launch and authority

Show the resolved defaults before launch and allow changes within policy.
Keep routine placement automatic. The operator should be able to say
“Use one agent for up to an hour” on a research child or “Prioritise mobile
until Monday” without programming a scheduler.

| Decision | Who makes it |
|---|---|
| Eligible machines, agents, concurrency and account weighting | Ledger applies configured capabilities, available capacity, subscriptions and task constraints. |
| Delivery permissions and identity | The operator defines repository policy and approves exceptions explicitly. |
| Scope, goals, budget, priority and permission to reshape the tree | The operator and planning agent agree these per task. |
| Scheduling and recovery | Ledger tracks prerequisites, reserves capacity, retries known deferrals and records when the parent needs to act. An uncertain launch holds its claim until reconciled. |
| Breakdown, changes of approach and delivery shape | The parent chooses within the agreed scope and repository rules. |
| Questions | The parent handles what it can. Escalate decisions beyond its authority with options and a recommendation. |

For example, Ledger development may permit autonomous merges. Library and
framework work may stop at drafts. A bot account is the everyday
identity on some machines. Even posting a comment as the operator needs
approval. An operator can authorise pushing branches and opening drafts
for a specific feature in advance, leaving review publication, marking
ready and merging outside that approval. Show the scope and allow
revocation. Changing machines, accounts or context cannot widen it.

## Run, recover and finish

Preserve the working habits that motivated Ledger in the first place.

- **Iterate.** Plan, implement, test, review, fix and review again.
  Keep specialised agents, hooks and gates. Record decisions, attempts,
  evidence and the next action as work happens. At a useful checkpoint,
  save progress, clear context and continue through the existing
  `/ledger:next` experience. A crash should lead back to the same work.
- **Persist proportionately.** Try inexpensive fixes and pursue well
  defined goals. Change approach when repeating a failure. Pause a branch
  when scope, cost or uncertainty grows materially. Explain the blocker
  and keep independent work moving. Track consumption through retries
  and delegation. A fresh session must remember what already failed.
- **Move safely.** Keep isolated worktrees in the repo's ignored folder.
  Prefer any eligible machine, including one that needs an authorised
  clone and setup. Resume from verified source and saved context. Preserve
  local-only work and prevent competing writers before reassignment.
- **Wait cheaply.** When a PR is the deliverable, keep the task waiting
  through review. Reclaim reproducible build files and dependencies while
  retaining the worktree. Reinstall when feedback arrives. A draft is a
  useful stopping point. Verified delivery and retirement remain separate.
- **Leave a useful record.** Put rationale, relevant alternatives and
  verification in the PR for future maintainers. Ledger holds working
  memory and inspectable history. Defer a separate knowledge base.

Show who told whom, when the recipient acted, and what changed. Preserve
events for read-only timeline playback, including changes to the tree.
A message receipt alone cannot explain whether a parent progressed.
Keep detailed transcripts out of the activity log.

## Improve the tool through use

Start new work on request. “Do another round of library triage” can use the
last round as a starting point. End the round when complete. Monitoring
agreed checks on active work is part of finishing it. Leave continuous
discovery of unrelated issues out. A quick colleague PR review should
need little ceremony. Whether it creates a visible task remains open.

Make measurement part of the core from the first run. Preserve existing
meter events and distinguish observed tokens, estimated cost, elapsed
time and unavailable data. Include delegates once. Relate consumption to
outcomes, interventions, retries and the workflow version. Record enough
to compare similar work without attributing every change to the workflow.

Develop five capabilities progressively.

1. Edit a review rule or add a workflow without changing the core.
2. On request, examine past runs and propose improvements.
3. Turn a recurring correction into a reviewable change to future practice.
4. Compare workflow variants using cost, quality and delivery evidence.
5. Use Ledger to plan, test, review and deliver improvements to Ledger.

Keep changes inspectable and reversible. Improving a workflow cannot
expand its permissions. Make feedback fast with deterministic tests of
the common paths and separate real adapter checks. Measure suite time
before choosing numerical targets.

## First demonstration on the trusted fleet

The proposed T1–T4 pilot in [LLP 0011](0011-ledger-v2-implementation.plan.md)
uses one scoped Ledger change on a disposable feature branch. On M5 Pro 1
the T3 parent uses its orchestration skill to request an assignment from
Ledger and delegate through T3. On M5 Pro 2 the child uses its worker skill
to claim that assignment, report progress, test the change and commit
locally. Stop there. No push, PR or merge is in scope.

I should be able to close the browser and come back to see the assignment,
child reports, local commit ID, test result and parent's decision without
anyone copying status into the board. Ledger keeps that history in SQLite.
The parent can recover the review patch after a restart, judge the
result and escalate a scope change to me. Label
agent reports clearly wherever independent verification is unavailable.
Skills guide trusted participants and grant no additional permissions.

## Later demonstration with isolated access

Open a bookmarked tree. Select two tasks and ask a T3 agent to add a
test subtask. See it appear, promote it and verify another thread cannot
read the selection. Launch a research child with a time limit. Close
the browser, recover after a session reset, then inspect the parent's
decision, next action and metered usage from a second device.

This exercises the everyday experience before tackling automatic merge,
full playback or interactive previews. The later delivery trial and
migration checks in LLP 0009 still apply. Keep open the exact priority
and preemption rules, treatment of quick work, and mobile layout until
real use gives us evidence.

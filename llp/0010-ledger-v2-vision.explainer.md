# LLP 0010: Ledger v2 — Vision and working model

**Type:** Explainer
**Status:** Draft
**Systems:** visualiser, ledger CLI, ledger serve, ledger store, ledger-t3 mod
**Author:** Codex, from the operator interview
**Date:** 2026-12-16
**Updated:** 2026-12-20
**Related:** LLP 0001, LLP 0002, LLP 0004, LLP 0005, LLP 0006, LLP 0008, LLP 0009, LLP 0011, LLP 0012

## What comes first

I can open any agent and ask where we left off. Give me the short version
and a link to the task. If I ask a question, answer it. When I say to take
the lead, keep independent work moving within the agreed scope. If another
agent owns the tree, pass my instruction along and show me whether it was
received and acted on. Let me choose a successor if that owner disappears.

The [development roadmap](0011-ledger-v2-implementation.plan.md#development-roadmap)
orders the work by the benefit to the operator.

1. **A · Everyday Ledger.** Resume work, coordinate across repositories and
   keep small fixes cheap. Any capable agent can use the same protocol.
2. **B · Follow-up and waiting.** Ask what needs me across projects, see
   what changed on a PR and release resources safely while waiting.
3. **C · Metering and workflow improvement.** See what the work cost and
   teach the agent a better procedure. Review a suggestion before using it.
4. **D · Distributed coordination.** Reserve work across machines, keep
   one owner and recover an interrupted handoff without duplicating work.

The canvas supports all four. Agents include direct task links in progress
updates. Other people's additions and removals leave my view in place.
Only an explicit request to focus should move my camera to another card.
I can rearrange the graph when I choose. Rich media and Kanban can wait.

## A day with Ledger

This opening example assumes an authorised orchestrator remains active
overnight. In the everyday pull workflow, ready work can wait for my
next check-in.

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
becomes a connected child. I ask the agent to start the research and keep talking about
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
On request, Ledger should supply the next eligible task with its context and reflect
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
| PR | Follow changes independently or link a deliverable to a task. Open GitHub for detailed review. |

When I ask an agent to deliver a change through a PR, show the PR beside
its task. I can follow a labelled arrow from the prerequisite to the waiting
task, tap it to see what is missing, and open GitHub from the PR. A shared PR
appears once per space. Show its number, repository, title, GitHub state,
checks, review status and last observation. Keep unobserved details unknown.

Use green for active work and blue with a clock for Waiting. Keep planned
work grey, Review amber, Blocked red, Deferred muted and Verified recessed
with a tick. Keep GitHub's own colours and icons on PRs. A parent that only
coordinates a stack can wait too. By default I am waiting for
merge. I can ask for review, approval or checks instead. If the PR closes
without the required merge, show Blocked, explain why and flag the task
in **What's new**. When the final condition clears, show me
what is ready to verify. I decide when to ask an agent to act.

With automatic PR monitoring (B.9), I can close every canvas and leave
agents idle. Ledger checks groups of PRs within a shared budget, so changes
can take several minutes to appear. When I return, a tracked PR shows what changed and when
Ledger last checked it. An open task sheet updates without losing my draft.
I can refresh a PR or inspect monitoring health in the space log. If
GitHub is unreachable, I can see the gap. I still decide when to involve
an agent. A pasted URL or an imported archive starts no monitoring.

Ideas should remain easy to find without crowding the active canvas.
Support deliberate backlog housekeeping. Avoid automatic promotion,
deletion or unsolicited searches for new work.

Later, place notes, screenshots, agent-generated HTML prototypes and
diagrams beside work. Select alternatives and attach the chosen design
to implementation. Keep Kanban available as a secondary view. The current
dense text list is a low priority. A freeform canvas need not ship all
these objects before it helps with real work.

On explicit Auto layout, wrap rows to the visible width at the current
zoom, including inside parent groups. Zooming alone preserves positions. Prefer a readable view starting
at the top and fitting the available width, even when more work continues
below the viewport. Keep an explicit control to fit the entire graph.

### SDK on-call example

I keep one SDK on-call space. A weekly parent can group the tasks I took
on that week. I can ask an agent on my MacBook to track a colleague's PR
and the issue it addresses. Ledger resolves both on the host. The task
shows the PR's draft, review and CI status alongside the issue's state.
Closing the issue leaves my task open for my own decision.

If a second task needs the first PR to land, I explicitly require its
merge. A backport can have a separate task and target branch. A merge
into main says nothing about the backport. When I ask “What changed in
SDK on-call?”, any agent can group the updates by task and tell me what
still needs attention. Reading this summary leaves badges alone. I can
ask to acknowledge specific updates. Posting a reply, closing an issue
or merging a PR always needs my separate instruction.

### One on-call round from a fresh conversation (proposed)

I can say **on-call round** to Claude or Codex from an unrelated project.
The agent finds my approved round for this space and tells me what changed,
what it found and where we left off. If I only ask “What changed?”, give me
the summary and stop. The board carries the handover across machines.

I see the full PR URL, the triage numbers and their sources before I choose
**Workflow** or **Skip** for that PR. I can ask about one skipped PR again
without replaying the queue. A workflow never starts CI. Requesting an
expo-bot review and approving CI are separate decisions for later.

The round organises the queue. The saved SDK duty procedure handles one PR.
A preference such as how to ask questions applies more broadly. Keep these
three scopes visible. Show me the proposed round before saving it. I should
never have to install a project-specific memory on every machine.

When I ask about progress, tell me what is running, what is waiting and why.
If the evidence only says who last reported, say that. A pause leaves the
work resumable. I can ask for a workflow improvement review separately.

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

## Continue from any agent

Opening a repository or asking a technical question costs no Ledger
lookup. When I ask to resume a project, show the agent only relevant
counts and ways to fetch details. For example, three changed tasks and
a command to read them. Let the skill guide further reads. I may just
want yesterday's reasoning repeated. Wait for me to delegate initiative.

I can ask in a new session, on a different machine or through a different
harness. One orchestrator owns the parent task, even if two React Native
PRs and one Expo PR make up the feature. Relay my changes to that owner.
If it is unavailable, let me choose who takes over. I accept that ready
work may wait until check-in. I can ask what changed or look at the graph.

A red dot on the space chooser tells me something changed. I open it and
see two affected tasks in Expo. Twenty comments on one PR still count as
one changed task if only one task is waiting on it. A collapsed parent
points me to changes inside. I open the task, read **What's new** and ask
an agent to look into it if I want. I can also say “I know, mark this as
seen” or clear a space in one step. Questions still need answers. I have
no separate inbox to manage.

For a small self-contained fix, offer **Quick Work**. With my agreement
the agent handles it directly, observing repository rules without
consulting Ledger. Ask about creating a task if the scope grows.
A PR from that fix can be followed independently of the task graph.

While planning, keep the task ready for a handover. A fresh agent should
know what we agreed, why we ruled out alternatives and where we stopped.
Keep the operator summary short. The orchestrator can link to the relevant
LLPs in the parent and leave the details in the repository.

### T3 as an example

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
model, research freely, interview, then create the agreed tasks. On request,
the current agent or a separate agent can orchestrate the feature. The
planning thread stays available for the next topic. Asking an assistant to look across spaces would need
a separate, explicit selection or grant. Defer global retrieval.

Keep voice, chat, raw output and tool details in T3. The standalone
visualiser supports direct editing, decisions, approvals and monitoring.
No embedded chat. Try the unfolded phone with the real T3 and browser
experience before designing special mobile arrangements.

## Launch and authority

Under [LLP 0012](0012-agent-owned-execution.decision.md), I can ask
Claude to coordinate Codex workers, reverse the roles, or use another
agent. Ledger provides the same task record and reservation checks in
each case. The agent uses the tools it already has. If those tools cannot
delegate, it can still plan and tell me what remains pending.

I trust the current orchestrator to check who ran the work, where it ran
and whether it finished. If a reply disappears, investigate before trying
again. Keep the assignment reserved while uncertain. Show me which facts
the orchestrator reported and which Ledger verified independently.

Show the resolved defaults before launch and allow changes within policy. The operator should be able to say
“Use one agent for up to an hour” on a research child or “Prioritise mobile
until Monday” without programming a scheduler.

| Decision | Who makes it |
|---|---|
| Eligible machines, agents, concurrency and account weighting | Ledger applies configured capabilities, available capacity, subscriptions and task constraints. |
| Delivery permissions and identity | The operator defines repository policy and approves exceptions explicitly. |
| Scope, goals, budget, priority and permission to reshape the tree | The operator and planning agent agree these per task. |
| Scheduling and recovery | Ledger records readiness, reservations and uncertainty. The active orchestrator delegates and checks the outcome. An ambiguous attempt retains its claim. |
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
  Use specialised agents where available. Keep required checks. Record decisions, attempts,
  evidence and the next action as work happens. At a useful checkpoint,
  save progress and continue from the task in a fresh context. A crash should lead back to the same work.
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
  through review. Release compute, reproducible outputs and the clean
  worktree once work is safely preserved, unless I ask to retain them.
  Restore on demand. A draft is a useful stopping point. Verified delivery and retirement remain separate.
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
discovery of unrelated issues out. A colleague's PR can be followed without creating a task.

Teach procedures in conversation. For a colleague's Expo PR I might ask
for an @expo-bot review and wait. On SDK duty I may instead work through
twenty PRs. For an internal React Native change I may authorise re-review
after updates and still want to sign off on the exact reply. Multiple
approvals may remain outstanding. These are examples the agent can recall
and suggest in context. Keep them out of repository-independent code.

Offer a short description with **OK** and **Cancel** in the conversation
or accept an explicit text answer. Repeated choices never remove that
gate. Cancellation leaves the proposed action unexecuted. Any broader
authority must be explicit. Defer personal triage, prioritisation and
reminders until experience shows which procedures are worth keeping.

**How I want to teach Ledger (C.7, experimental).** During SDK duty I say,
“Check whether the backport landed before suggesting we close the PR.”
The agent shows the one change to my Expo SDK duty procedure and asks
**Save workflow** or **Cancel**. Next week I start a fresh conversation on
another machine and ask for an on-call round. For each eligible PR,
**Workflow** accepts the plan for that PR and **Skip** passes it over.
That replaces the generic plan-use question. I answer only once.
I still approve any comment or closure separately. A colleague review
in the same repository gets its own procedure. I can inspect the change,
disable it or restore a previous version from the canvas.

**How I want to teach an interaction preference (C.8, experimental).**
I say “Always use the buttons for small decisions. I’m on my phone.”
The agent asks “Save globally? Use a short question with the recommended
choice first for simple decisions.” I can save, limit it to this project,
keep it in this conversation or cancel. I see the final wording and scope
before saving. The next fresh conversation should follow it even if I
never mention Ledger. If a decision needs a long explanation, let me read
and discuss it before opening a question that could cover the explanation.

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
and preemption rules and mobile layout until
real use gives us evidence.

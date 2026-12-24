# LLP 0020: Repeatable tasks

**Type:** Decision
**Status:** Draft
**Date:** 2026-12-21

## C.12 · Repeat a task tree

Use the ordinary task editor and graph as the authoring surface. Make
repeatable captures a reviewed snapshot of the selected tree in the current
space. Keep the original IDs and history. A definition is reusable planning
data and contributes no unfinished tasks. Preserve work already under way.
An explicit update creates a new version. Never propagate run edits back
silently. Compare a proposed update with the current definition first.

Discover the operator's definitions from the current space up through its
ancestors, nearest first. Show the origin and resolve by ID. Inheritance
confers no access or authority. Copy locally before customising an inherited
definition. A move changes discovery, never the contents of an old run.
Retire a definition without erasing its history.

For a new attempt, create a fresh ordinary tree in the caller’s space.
Check for a resumable machine run or reviewer attempt under the SDK
review lifecycle below. For fresh tasks reset progress,
approvals, worker state and live external links. Remap internal prerequisites
and checklists. Refuse ambiguous external dependencies. Pin inputs and the
expanded plan, including referenced workflow versions, at creation. Reject
cycles and excessive expansion. Resume opens the existing run. Never start
a worker, schedule a job, delete files, contact a forge or transfer consent
by saving or starting a workflow. Treat all task content as data.

Use Disk cleanup as a machine-bound example. Preserve its nine steps,
exclusions, before/after evidence and per-run decisions. Preview only until
the operator selects the actual target and approves a run. Saving a machine
name does not verify execution placement or authorise deletion.

## Machine history and resume · C.17

For workflows declaring only `machine`, resolve a run by operator, current
space, definition ID and machine name. Ignore ASCII case and trailing spaces.
Keep aliases distinct. A machine name is a label and cannot verify a host.
A workflow with other inputs can use the machine filter without sharing runs.

Index the bound name from existing immutable runs. Page exact matches through
`workflow runs ID --machine NAME`, optionally with `--open`. Show the machine
in each row and the latest available root report on detail. Record measured
before and after space and reclaimed GB there. Never infer missing results.

Repeat the lookup during confirmation under the write lock. One open run
resumes its pinned version, tasks and decisions. Stop on ambiguous or missing
trees. Verified, skipped, archived and abandoned runs stay searchable. A
subsequent start creates a fresh tree with no inherited approvals. Recheck
actual candidates and exclusions even on resume. No cleanup runs on start.

## Retire fixed PR procedures

Supersede C.7's fixed vocabulary for new work. Convert the operator's actual
ordered steps with a reviewed preview, private scope and provenance. Keep
historical receipts and unfinished rounds readable. Do not silently publish
private plans. The SDK reviewer example has triage, an optional separately
authorised bot request, waiting for review, a draft review and a backport
check. Bind the PR and current head on each run. Keep Workflow / Skip,
guidance, stale-head checks and independent action confirmations. Replaying
a selection cannot create duplicate trees. Retire legacy editing once the
replacement is available. No speculative data deletion.

**Amended 2026-12-24.** In an on-call round the bot request belongs to
[the one yes to a review](0021-on-call-rounds.plan.md#what-one-yes-allows). A
reviewer workflow should not ask for it again, and its draft should not wait
for the bot. Open trees keep the version they started with. The yes never
approves a step of theirs that asks for approval.

## After migration

Task trees are the only active workflow model. Keep old receipts and
versions in a private offline archive. Use the workflow ID for history.
The SDK reviewer binding pins the repository, PR and head on a normal
tree. A new reviewer can be registered from any suitable task tree.
Retirement never falls back to a fixed procedure.

On explicit resume, keep an older round’s queue, decisions and cutoff.
Rotate its token and return an outstanding offer to the queue for a
fresh choice. No earlier decision authorises task creation.

## C.13 · Conditional steps

An optional rule on a task describes when the step applies and who decides.
Workflow definitions store rules only. Each run starts with fresh decisions
on its own task IDs. Keep ordinary tasks unchanged. Show the rule in previews
and make pending decisions, waits and skips visible on the canvas and to
agents. A condition is descriptive data, never an executable expression.

- Ledger evaluates a named signal against linked evidence on the run task.
  Missing, ambiguous, stale or inconclusive evidence stays pending. Never
  assume that an open PR will not merge or an unpublished version will never
  appear. Use existing observations without extra polling. On the normal
  host tick, record a conclusive skip for a PR closed without meeting the
  condition. A recorded skip stays final for that run. A changed PR head
  requires fresh approval. Shared placements direct decisions back to the
  original space without disclosing the operator’s answer.
- Agents may resolve agent judgement with a recorded reason. Operators can
  resolve human decisions in the canvas. Never trust a caller-supplied actor.
- Approval is independent of applicability. Declining leaves a wait. Explicit
  skipping needs its own reason. An approval records a planning decision only
  and grants no tool permissions or authorisation for external actions.
- Pending and waiting steps cannot be reported as done. A skipped step
  satisfies its parent and dependents without claiming verification. Retain
  the reason and keep the decision local to this run. Recheck prerequisites,
  the task revision and evidence on confirmation. Reject stale answers.
- Test Disk cleanup and SDK review patterns on disposable data. Leave saved
  definitions and existing runs untouched until an explicit update is approved.

## C.18 · Review exact workflow targets from chat

The disk cleanup incident exposed two different questions. Does the step
apply? Has the operator approved the particular work? An agent answered
the first correctly, acted on a chat answer and discovered the second was
still waiting when it tried to report completion.

**T3 boundary.** T3 Code 0.1.17 exposes `t3_pending_request respond` to
agents. It can answer an ordinary question. It explicitly excludes native
permission approvals. The installed client dispatches user-input answers
and permission decisions separately. Neither interface supplies Ledger
with an independently verifiable operator receipt for a specific target
list. See also [LLP 0001](0001-ledger-workflow.plan.md#11-questions-to-the-operator)
and [LLP 0004](0004-task-start.decision.md). A widget response, transcript,
agent summary, permission to run a command or opened link cannot stand in
for a Ledger decision. Revisit native approvals if T3 can attest to the
operator, challenge, scope and answer with replay protection.

**Decision.** Reuse the authenticated canvas decision route and existing
workflow decision history. A planning client can prepare a request and
share a focused link in T3. Only the operator route can approve. This
retains the existing canvas identity boundary. It cannot distinguish a
person from arbitrary software controlling that same authenticated session.
Agents must never drive the operator route or browser to approve their own work.

1. Resolve applicability and prerequisites first. Inspect actual candidates
   against the exclusions and keep rules. If none apply, record a justified
   skip where allowed. Missing evidence means pause.
2. Preview `workflow request-approval TASK REVISION REQUEST_JSON` with a
   concrete action summary and 1–50 distinct exact targets. Each is a
   trimmed single line of up to 240 characters. Include identifying evidence
   where a path may be reused. Do not include secrets or truncate a list.
   The names are visible on the original board. Confirming the preview
   records the request only. It neither schedules nor performs work.
3. Bind the request to the authenticated operator, space, pinned run,
   machine input if present, step, revision, current scope and literal list.
   The chat link contains the space, task and request ID only. Opening it
   displays the request. It cannot acknowledge activity or record consent.
   Require the current request ID on decisions. Preview and confirm the
   operator decision separately. A changed request invalidates old links,
   previews and prior approval. Declining leaves the step waiting. Preserve
   the ordinary manual decision path for steps without a request.
4. Stop until reconciliation shows ready and approved for the identical
   request. Recheck the machine, targets and mandate immediately before
   acting. Ledger cannot observe external filesystem changes or prevent an
   agent from invoking shell tools. Submit changed candidates for fresh
   approval. Never treat a report or the approval as execution evidence.
5. On a handoff after work already happened, preserve the actual sequence.
   Never repeat removal, invent prior approval or skip to erase the mismatch.
   Explain what happened to the operator, check what remains and record
   any later reconciliation separately.

Exercise signed and local requests, stale links, changed lists, declines,
retries, shared placements and a phone-width confirmation on disposable
runs. Leave the real cleanup, saved workflows and preferences unchanged.

## C.14 · Workflow graphs

Use **More options → Workflows** for the library. Keep preferences and
guidance in a separate dialog. A task’s **Make repeatable** action opens
the workflow editor directly.

A saved workflow is a read-only graph. Render its pinned task tree using
the board's layout and dependency routing. A frame means containment.
Only declared prerequisites produce arrows, from prerequisite to dependent.
Keep independent steps beside each other and show joins explicitly.
Do not infer order from the sequence of children in a template.

Use the same graph in the library, for the proposed and previous versions
of a change, for historical versions and for the preview with bound inputs.
Selecting a step reveals its full instructions, acceptance criteria, links,
checklist, requirements and prerequisites. Show conditions and approval
requirements on cards without inventing progress or live decisions.
A step that might be skipped still has its place in the definition.

Browsing and inspecting a preview never creates tasks, records decisions,
changes board selection or grants authority. Keep explicit confirmation
separate. Open existing runs on their real board with their own statuses.
Check the nine-step cleanup and five-step SDK review patterns, a parallel
join, nested groups and a single task on desktop and mobile.

## C.15 · Conditional workflow graphs

Keep the existing board layout for tasks, groups and prerequisites. Inside
each conditional step, project a small [ELK JSON graph](https://eclipse.dev/elk/documentation/tooldevelopers/graphdatastructure/jsonformat.html).
ELK Layered orders these local choices downward. Render smooth paths and
label the outcomes. These nodes have no task IDs or execution authority.
Use only structural geometry in the layout cache. Never send workflow text
or run data to an external layout service.

- Show who evaluates the condition. Yes leads to work or to a separate
  approval. No skips the step with a reason. Unknown stays at the question.
- Approval alone can be the first decision. Approving permits work to
  proceed under the existing mandate. Declining pauses there. A separate
  explicit skip is possible. Approval never counts as verification.
- Show where verified and skipped paths rejoin. Each later prerequisite
  still applies. Skipping a new bot request must leave the check for an
  outstanding review intact. Skipping a group covers its descendants.
- Show both paths in saved definitions, history and previews. Any simulation
  stays local and is labelled as such. In a run, use recorded state, keep
  decisions separate from the diagram, and collapse resolved paths by
  default. Never turn a diagram interaction into a write.

In More options put Workflows first, below only what a phone has no room
for in its bars. Put Refresh and Theme below the separator, on every width.

## C.16 · Workflow improvements

The saved definition is independently editable, even for a reviewer with
no source task or runs. Work in the owning space or make a local copy.
A proposal holds one candidate tree, its base version, a rationale and
optional evidence. Store at most one pending draft per operator and local
workflow. Require its exact digest to replace or dismiss it. Publishing a
version invalidates old drafts and previews. Do not mutate the source,
past runs, reviewer binding, pinned inclusions or earlier versions.

Both people and agents can prepare changes. Show the previous and proposed
graphs, changed steps and reasons. Only publish after explicit approval
of the exact preview. Advance the version once, even on a retried receipt.
Future starts use that version. A draft or a publication grants no authority
to execute steps, approve work or change preferences.

Treat explicit feedback as a reason to propose immediately. For inferred
improvements, require the same pattern in at least two distinct local runs
of the current definition version. Surface evidence in workflow history,
without polling, startup reads or interrupting the operator. Keep evidence
separate from instructions. A repeated skip does not mean a safety check
can be removed. Avoid repeating a dismissed suggestion without new evidence.

## SDK review lifecycle

[LLP 0021](0021-on-call-rounds.plan.md) proposes a scoped resume check for
SDK reviews, durable round history and bounded evidence reads. Workflows with neither a reviewer binding nor a sole machine input start fresh. Direct reviewer starts share the round guard. A review may span several rounds.

## Templates and runs on the board

The source of a saved workflow and a finished run share a title. The source
then looks like abandoned work beside its own result. Label both from
recorded data and leave titles, reports and history alone.

- A source with nothing recorded on its tree is shown as **Template** with a
  step count. A report, a ticked checklist row or a delivery link anywhere in
  the tree makes it ordinary work again, with its usual state and progress.
- Template is its own choice in the state filter, never part of Planned. A
  parent's visible count leaves templates out and names them separately.
- This is display only. A parent holding a template still cannot verify
  automatically. Definitions are private to one operator and completion is a
  shared record, so [LLP 0017](0017-automatic-completion.decision.md) stands.
- A template starts folded until the operator first changes that card's
  placement. Any later fold or unfold is kept.
- A run shows its machine or PR and its start date, read from the run index.
  Existing runs need no rewrite.

### Runs as rows

A tree per run fills the board with copies of the same steps. Show a run as
one row inside its owner and open it in the side panel.

- The owner is the review's tracking task, otherwise the workflow's source.
  A run stays a normal card when that owner is not a task in the space, when
  the operator filed the run under another parent, or when the owner is
  itself part of a run. The server decides this once per read, before folded
  branches lose their details, so a saved fold never hides an approval.
- Rows are newest first. A finished run is collapsed only when a newer run
  exists for the same machine or review subject. Unfinished runs stay in
  view, including one on an older head.
- **Needs you** means an operator approval or decision that can be answered
  now. Decisions by an agent and steps with unmet prerequisites don't count.
  Neither a state filter nor the older list can hide such a run.
- Unread marks from any step appear on the row and on the owner. Arrows to
  or from a step attach to the owner. An open PR or release that only a run
  links stays beside the owner. Settled ones are in the panel.
- Links, search and bookmarks open the exact step in the panel. **Focus**
  still shows that run's steps as cards.
- This is display only. Parents, placements, approvals, progress and
  completion stay as stored. A run never counts towards its owner.

## Link to a definition

`#SPACE?workflow=ID` opens one saved definition in the space it names. It
pins no version and carries no inputs, target or consent. Combining it with
a task, repeating it or naming an unknown ID shows an error instead of
falling back to another view. Unsaved edits hold the page.

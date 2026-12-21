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

In the compact menu put Workflows below Activity and Theme below the
separator. Keep the desktop toolbar controls.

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

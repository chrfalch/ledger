# LLP 0019: Separate the display graph from task state

**Type:** Decision
**Status:** Draft
**Date:** 2026-12-21

## A.11 · Render one plan in different ways

Project the visible selection into a disposable, JSON-serializable compound graph.
Stable IDs join measured nodes to card content and editing actions. A parent
contains its children. Only a dependency constrains execution. A checklist
changes the size of a card without introducing task nodes. Preserve task
prerequisites, tracking, required deliveries and delivery order as distinct
relations. Only hide a redundant direct connector when the same task's
prerequisite path is visible, as in LLP 0018. Keep shared resources unique.

The projection decides what is visible. Layout receives IDs, containment,
connections and dimensions, returning positions and frame sizes. React Flow
owns gestures, smooth edges, focus, accessibility and edits via existing
commands. Geometry has no authority to change completion, dispatch an agent,
publish a package or write the plan. No new persistence format or API.

## Qualification

Keep the existing packer as the default. Compare ELK Layered offline on
the same inputs at phone and desktop widths. Inspect bounds, overlaps,
determinism and cost, including nested frames and a 200-task board. Revisit
the default only with evidence of better readability and stability.

Use synthetic examples for a checklist fix, Review Tools, parallel work,
stacked PRs, on-call tracking, a release train and a large project. In Review
Tools the CLI merge precedes publication and publication gates the bump PR.
Allow preparation of the bump before publication. Show title, checks, reviews
and freshness even when experimenting with compact inline deliveries.
Keep shared or cross-task connections traceable and the original board
available while comparing presentations.

## Decision after comparison

Retain the packer. Both engines placed all seven examples twice at each
width with stable coordinates, no sibling overlaps and no frame violations.
For the 200-node stress case at a 390 px budget, the packer used 392 × 26,562
graph units and ELK used 6,652 × 1,352. The packer favours vertical scrolling
at the cost of a long overview. Whole-board ELK layout remains an offline experiment.
For conditional workflow steps, [C.15](0020-repeatable-tasks.decision.md#c15--conditional-workflow-graphs)
uses ELK locally inside the space reserved for a single step. The packer
still positions the surrounding workflow and its prerequisites.

Coordinate checks alone missed a line through the bump task on desktop.
Align delivery chains vertically, even across cards, without creating a
task prerequisite. Keep compact delivery rows opt-in. The
[example guide](../v2/canvas/graphExamples.md) documents the comparison
and screenshot commands. Inspect the images when changing routing.

## A.12 · Show what has to wait

Supersede the opt-in experiment and the arrow direction in LLP 0018 for the
canvas only. Draw a smooth blue arrow **from a prerequisite to what waits**.
Use the smallest applicable endpoints. Containment expresses ownership.
Position helps reading but never grants permission or imposes an order.
Keep tracking links distinguishable, without arrowheads. Preserve accessible
explanations and the existing task and delivery commands.

- Place each private delivery inside its task. Show the PR title, state,
  checks, reviews and freshness, or the package, version and publication.
  Keep the checklist local. Show explicit order between deliveries and
  drop ownership arrows. A draft bump can start before publication.
- Place a shared delivery once inside the nearest common visible group,
  or at space level. Fork to the exact gates. A shared PR can gate two
  releases without ordering them. Keep passive watchers distinct.
- A task prerequisite points to the task boundary. A delivery prerequisite
  points to the delivery, even across tasks. For a join, both branches
  must finish before the final task can start. Ready differs from Verified.
- Fold private deliveries into a status summary. Redirect crossing edges
  to the folded task and omit internal loops. Expansion restores endpoints.
  Preserve filters and manual fold controls. Keep progress visible on group
  overviews, compact evidence on the board and full details in the sheet.
  Do not change status chips on zoom.

Qualify shared releases, mixed tasks, parallel joins and ordered deliveries
in synthetic phone and desktop captures. Check automatic and manual folding,
tracking, navigation, existing fixtures and large boards. No migration,
new execution gates or changes to the source plan.

## A.13 · Preserve completed delivery chains

Keep the same endpoints at three levels of detail. Expanded tasks show
checklists and full delivery evidence. Verified leaves start compact, with
title, repository, status and short delivery rows inside the task. Keep
those rows as real endpoints. A deliberate group collapse can hide the
interior, retaining progress, outstanding requirements and crossing edges.
Centre narrow contents in the available frame. Zoom never changes state.

A satisfied row shows the outcome once. Keep conditions available on
inspection. A confirmed merge into the required base survives ageing CI.
An observed publication of the exact version remains satisfied until
contrary evidence such as withdrawal or replacement. Never infer success
from an unknown observation or carry it across identities. Reconcile and
the graph must agree. This adds no polling or execution authority.

When several repositories contribute to one outcome, default to a separate
coordination parent with sibling tasks. Each child owns its repository and
completion conditions. For Review Tools, group the CLI fix and Expo adoption
under “Surface provider errors in Expo reviews”. The CLI merge (#124) gates publication of @expo/code-review-cli
0.27.1. That exact version gates the Expo bump merge (#55849). Preparation
can proceed early. Preserve the chain when the bump is compact and when
the CLI task itself owns the bump as a child. Keep local checks inline.
Do not invent a separate verification step for a predicted effect.

## A.14 · Land cross-task arrows on task boundaries

Supersede the A.12 and A.13 endpoint rules for incoming delivery order
across tasks. Keep the heading and repository above stacked deliveries.
Within one task, draw the arrow to the exact delivery. Across tasks, draw
it from the prerequisite delivery to the receiving task boundary when
the target belongs to that task alone. Keep shared targets explicit.
Keep tracking lines passive and preserve existing fold behaviour.

A line must not cross a task or group it does not belong to, because that
reads as a relationship. Keep it off the headings of its own groups too,
unless the way around is much longer. Route it through the gaps
and end at the same task, on its side if the top is not reachable. A line
with a clear way keeps its curve. Lines from different sources stay apart.

For Review Tools, draw CLI PR #124 → npm 0.27.1 → Expo bump task.
Keep PR #55849 visible inside the bump. Inspection must identify the
exact merge that waits for publication. Draft preparation can start
earlier. This changes only presentation. Preserve canonical edges,
evidence, readiness, completion and agent instructions about execution.

## A.15 · Model outcomes before drawing the graph

Use the same modelling guide for planning, delegation and handoff. Name
the outcome first. Give independently deliverable changes their own tasks,
local checks inline rows, and coordination-only parents no extra work.
Distinguish work that cannot start from a merge or publication that must
wait. Keep parallel branches independent until a real join. Link a PR to the
task that delivers it, and let other work depend on that task. Share a PR
only when separate tasks each need just its merge. Use one shared
delivery identity with explicit roles. The A.14 arrow endpoint alone does
not imply a start constraint.

Compare new plans with six cases in the graph examples catalogue. Preview
tree edits before writing. Return advisory findings alongside the existing
rollback result for new structural concerns, including redundant paths,
questionable nesting and possible extra gates. Explain what to inspect.
Intent is a human judgement. Never silently rewrite, block an otherwise
valid plan, add requirements, or infer approval. Preserve existing access
boundaries. Reconcile the actual links and parent after the authorised edit.
Qualify local and signed previews, clean examples, and fresh-agent recall.

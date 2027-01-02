# LLP 0017: Verify work when its requirements are met

**Type:** Decision
**Status:** Draft
**Date:** 2026-12-20

## B.19 · One completion rule

Use a single space-scoped decision for the canvas, planning clients, attention
and the host journal. Show effective state separately from the last report
and its revision. A read never writes. A task becomes eligible when every
required child, checklist row, prerequisite and delivery condition is met
and independent local work has been handed off. Missing children, cycles,
out-of-space dependencies and unconfirmed observations cannot prove completion.

A pure grouping parent needs no local handoff. A checklist can also represent
the entire task. An ordinary leaf does not finish merely because its prerequisites
clear. Tracking links are informational and never a requirement here. A card
that only follows GitHub ends with its subjects, by the separate rule in
[LLP 0021](0021-on-call-rounds.plan.md#merged-and-closed). A card that the rule
opened again waits for that rule, even with a finished checklist. A card with a
delivery requirement finishes only by this document. Independent work includes an active
task's own work and delivery handoff. Show the remaining requirements, including
local work. Do not infer acceptance from prose. Do not start agents, grant
permissions or add external polling.

## Expected outcomes and required checks

At planning time, identify the event that completes the requested work.
Keep predicted effects in the description's context. Do not turn them into
a checklist row, dependency, waiting state or follow-up task by default.

For example, merging a PR that pins a CLI version completes a version bump.
The next bot run is expected to use that version. Ledger can verify the bump
and roll up its parent without waiting for the bot. If the operator explicitly
requires proof from a run before completion, add that check to the original
task before handoff. Create a downstream task only for separately requested
work. Preserve existing agreed criteria. If their meaning is unclear and
would change completion, clarify before changing scope.

Preserve explicit review, blocked, deferred, archived and abandoned decisions,
manual verification and coordinator signature boundaries. Distinguish an
automatic report by stored provenance, never by its author string. Recheck
automatic completion after edits and confirmed regressions. Do not undo an
observed successful delivery solely because cached data ages. Keep history
and allow new explicit decisions. Avoid duplicate transitions on replay.

## Settlement

The configured host evaluates local state using existing observer evidence.
Record completion bottom-up, under the planning write lock. Recheck before
writing. Signal newly actionable dependents once, keep routine success
quiet and avoid retrospective alerts on upgrade. Never mark work complete
from a dry run, a missing requirement or expired mutable evidence.
A confirmed merge into the pinned base and a confirmed exact publication
remain facts when checks age. An agent that has confirmed a merge itself can
report Verified before the observer reads it. It requests a new read, and
reconcile says that the merge is unread instead of reporting a conflict.
The age of open evidence is shown on read and never stored. See [LLP 0019](0019-display-graph.decision.md#a13--preserve-completed-delivery-chains).

## Qualification

Exercise nested and folded groups, partial and reopened checklists, independent
work, PR and npm delivery, protected tasks, missing evidence, repeated ticks,
restart, read-only access and downstream attention. Use disposable fixtures
before rollout. Existing task criteria are outside this implementation.

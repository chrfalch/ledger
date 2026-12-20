# LLP 0017: Verify work when its requirements are met

## B.19 · One completion rule

Use a single space-scoped decision for the canvas, planning clients, attention
and the host journal. Show effective state separately from the last report
and its revision. A read never writes. A task becomes eligible when every
required child, checklist row, prerequisite and delivery condition is met
and independent local work has been handed off. Missing children, cycles,
out-of-space dependencies and unconfirmed observations cannot prove completion.

A pure grouping parent needs no local handoff. A checklist can also represent
the entire task. An ordinary leaf does not finish merely because its prerequisites
clear. Tracking links are informational. Independent work includes an active
task's own work and delivery handoff. Show the remaining requirements, including
local work. Do not infer acceptance from prose. Model a required runtime
check as a checklist row before handing off. Do not start agents, grant
permissions or add external polling.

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
from a dry run, a missing requirement or a stale delivery observation.

## Qualification

Exercise nested and folded groups, partial and reopened checklists, independent
work, PR and npm delivery, protected tasks, missing evidence, repeated ticks,
restart, read-only access and downstream attention. Use disposable fixtures
before rollout. Existing task criteria are outside this implementation.

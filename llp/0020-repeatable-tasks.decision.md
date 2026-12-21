# LLP 0020: Repeatable tasks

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

Start creates a fresh ordinary tree in the caller's space. Reset progress,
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

# Planning store

## Inline subtasks

Send row commands through `PlanningStore.apply`. Each command includes a
caller-generated `operation`, the owning task's `parentId`, a stable `rowId`,
and an expected row `revision`.

| Action | Input | Result |
| --- | --- | --- |
| `create-row` | New row ID, revision `0`, title, optional link and completion | Row at revision `1`, appended to the parent's rows |
| `edit-row` | Current row revision and any of title, link or completion | Updated row with the same position and the next revision |
| `promote-row` | Current row revision and a new item ID in `childId` | `{ row, child }` |

Links are HTTP(S) or T3 thread URLs, or `null`. Completion defaults to `false`. Omitted
fields on edit retain their current values. Row revisions are independent
of item and placement revisions. Retry with the same operation and inputs
to receive the original result. Stale edits and operation IDs reused with
different inputs fail.

Promotion creates a task at revision `1` with the row's title, link and
completion. The source row retains its ID, position and progress, and
becomes a read-only reference to the child. `get(childId)` includes
`parentId`, `sourceRowId`, `link` and `completed`. The child history starts
at promotion. Add placements explicitly with `add-placement`.

`view(spaceId)` includes a `rows` array on entries with rows, in insertion
order. A promoted row has `promoted: true`, and it includes `childId` only
when the child has an active placement in that space. A promoted child
entry includes the parent and source row IDs only when its parent is
placed there. Promotion has no execution effects.

## Dependencies

Send `add-dependency` and `remove-dependency` through `PlanningStore.apply`.
Both commands take `operation`, `taskId` (the waiting task), `dependsOn`
(its prerequisite), and the expected `revision`. Both endpoints must be
existing task IDs. Titles, ideas and inline row IDs cannot serve as endpoints.

Each directed pair has its own revision. Add a new pair at revision `0`.
Remove an active pair at its current revision, and use the returned removal
revision to re-add it. Every successful write increments the pair's revision.
`getDependency(taskId, dependsOn)` returns the current pair, with `removed: true`
after removal, or `undefined` for an unused pair. Retrying the same operation
and inputs returns the original result. Dependency edits leave item revisions,
item history and placement revisions intact.

Dependency edits and row promotions validate the whole task graph within the
write transaction, including dependencies across spaces and the parent links
created by promotion. A rejected cycle reports the milestone chain and any
implicit waits. Planning row completion records progress. The fixture has no
verified terminal completion evidence to release dependency waits.

In `view(spaceId)`, a waiting task entry includes sorted `dependencyIds` for
active prerequisites and a `dependencyRevisions` map keyed by prerequisite ID
for both active and removed pairs. Missing keys start at revision zero.
Both endpoints must be placed in the space and visible after folding.
Empty fields are omitted. Hiding an endpoint preserves the stored dependency.
The loopback API reports cycles without sending the milestone chain to the browser.

## Fixture schema

Create a fresh schema 4 fixture with `PlanningStore.create(path)` and
reopen it with `PlanningStore.open(path)`. The fixture guard rejects
earlier schema versions and leaves their files intact.

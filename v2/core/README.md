# Inline subtasks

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

Create a fresh schema 3 fixture with `PlanningStore.create(path)` and
reopen it with `PlanningStore.open(path)`. The fixture guard rejects
earlier schema versions and leaves their files intact.

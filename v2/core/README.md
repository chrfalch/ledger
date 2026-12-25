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

## Reparenting existing tasks

Send `reparent` through `PlanningStore.apply` to move an existing task under a
new parent task without recreating the card. Provide `operation`, `id`, the
task's exact current `revision`, target `parentId`, a fresh `rowId` for the
parent's new child row, and an optional `parentRevision` guard.

Reparenting preserves the task's `id`, `kind`, `title`, `description`,
`requirements`, `dependencies`, `progress` updates, child rows/subtasks,
item history (including an earlier promotion origin), and any existing `link`
and `completed` state from a prior source row. The task's item `revision`
increments by 1. Its placements across all spaces remain untouched: spaces
where the new parent is not placed do not gain a placement for it and omit
`parentId` and `sourceRowId` in `view(spaceId)`. When moving from an earlier
parent, the previous source row is detached and hidden from active rows while
preserving event foreign keys. Both endpoints must be tasks, moving to the
current parent is rejected, and the full task graph is validated atomically
for parent and dependency cycles (including across spaces).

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

## Atomic placement

Use `createAndPlace` or `promoteAndPlace` to commit an item creation or inline
row promotion together with its initial space placement in one SQLite write
transaction:

```ts
store.createAndPlace(
  input: Extract<ItemCommand, { action: 'create' }>,
  spaceId: string,
  placementOperation: string,
): Item

store.promoteAndPlace(
  input: Extract<RowCommand, { action: 'promote-row' }>,
  spaceId: string,
  placementOperation: string,
): RowPromotion
```

`createAndPlace` creates an `idea` or `task` at revision `1` and adds its
revision-`1` placement in `spaceId`, returning the created `Item`. If either
write fails—for example, an unknown `spaceId`, a duplicate item ID, or a reused
operation ID—the entire transaction rolls back and leaves no item, placement, or
event behind.

Both methods record two event receipts that each bind the complete pair
(`operation`, inputs, `spaceId`, and `placementOperation`). Retrying with the
exact same inputs replays the original result without overwriting later edits or
resurrecting a removed placement. Retrying with a different destination,
different operation IDs, or standalone `apply` calls reusing either operation ID
fails. Standalone `apply` for `create`, `promote-row`, and `add-placement`
retains its separate receipt semantics and cannot be replayed through
`createAndPlace` or `promoteAndPlace`.

In `activity(spaceId)`, a paired `createAndPlace` appears once as a normal
`create` entry for the visible item, without exposing placement events or paired
receipt metadata.

## Space activity

`PlanningStore.activity(spaceId, { limit, before })` reads one page of planning
events, newest first. Omit the options for the latest 50 entries. An unknown
space returns `undefined`. A known space with no matching events returns
`{ entries: [] }`.

```ts
const latest = store.activity('canvas', { limit: 20 });
if (latest?.nextBefore !== undefined) {
  const older = store.activity('canvas', { limit: 20, before: latest.nextBefore });
}
```

`limit` accepts integers from 1 to 100. `before` is an exclusive positive
safe integer. Only pages with more visible events include `nextBefore`.
It is the last returned SQLite event sequence. Appending events or retrying
a command leaves the older page boundary intact. Sequences are fixture-wide
and can have gaps. The journal records a time with each new event for the live
log, but an entry carries neither times nor actors. Events from earlier
releases stay undated.

Each `ActivityEntry` carries `sequence`, `action`, `itemId` and the resulting
`revision` of the item, row or dependency pair that changed. Consecutive item
revisions whose operation IDs share a `typing-<uuid>-` prefix come from one
edit in the canvas. They appear once, as the last of them, with their number in
`saves`. `history(id)` still returns each one.

| Action | Meaning of `itemId` | Additional fields |
| --- | --- | --- |
| `create`, `rename`, `promote` | Idea or task | Recorded `kind` and `title` |
| `reparent` | Moved task | Target `parentId` and new `rowId` (shown only when both task and parent are visible) |
| `create-row`, `edit-row` | Owning task | `rowId`, recorded `title` and `completed` |
| `promote-row` | Owning task | `rowId` and `childId` |
| `add-dependency`, `remove-dependency` | Waiting task | `dependsOn` |

Each page uses the space's current placements and folds in one read
transaction. A folded card remains visible and hides its placed descendants.
Row creation and edits belong to the visible parent. A promotion appears
once when both parent and child are visible. Dependency changes also require
both endpoints, even for a removed pair. A child's own renames can appear
without its parent and omit all inherited fields.

Shared items bring their earlier history into each space, including changes
before placement. Removing a placement hides that history. Re-adding it
restores the history. Refresh from the newest page after visibility changes
because pages share no snapshot. The query reads the current space view
on each call and applies the page limit to matching events.

Space and placement commands, operations, raw requests and results, and
link fields are excluded. Titles are literal planning text. A link-only row
edit still appears as an edit without its URL. This fixture query provides
no historical layout reconstruction, execution history, HTTP route or UI.

## Fixture schema

Create a fresh schema 4 fixture with `PlanningStore.create(path)` and
reopen it with `PlanningStore.open(path)`. The fixture guard rejects
earlier schema versions and leaves their files intact.

The first plan edit in an older store adds the index `item_event_action`. It
finds the last step, container or requirements event of a task without
reading the task's whole history. Earlier programs can use the same store.
SQLite keeps the index current for them. Dropping it is safe, and the next
edit adds it again.

Disk fixtures use local SQLite WAL, FULL synchronous writes and foreign
keys. Use SQLite backup or close all connections before copying the main
database. An active WAL can hold committed changes. Direct access is
limited to the trusted local planning lab.

Task images are files in `images/` beside the database, named by content
hash. A backup needs both. Copy the database first, then the directory.
Files never change and saved ones are never deleted, so the later copy holds
every file the earlier database names. Replacing the installed app or canvas
build does not touch either.

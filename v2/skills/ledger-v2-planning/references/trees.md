# Create and change task trees

### Check fields and preview edits

Run `"$plan" schema` offline before guessing fields. Narrow it with
`schema apply set-description`, `schema update-tree create-row`,
`schema create-tree` or `schema report`. Use the chosen verb's schema.
For example, `apply create-row` needs a fresh rowId and revision 0.
An `update-tree` create-row step can generate its rowId.

Preview tree edits with `"$plan" --space SPACE update-tree --dry-run -`
and the JSON on stdin. This also works for `apply`, `create-tree` and
`report`. Check for `dryRun: true`. The preview rolls back, consumes no
revision and grants no approval. For an authorised edit, submit the
reviewed input without `--dry-run`. Recheck guards after conflicts.
Never probe the live history with test writes.

Spaces accept `repositories` as an array of GitHub owner/name strings on
create-space and rename-space. A task's set-description replaces the entire
description. Read it first and preserve context, goal, acceptanceCriteria
(strings), links (array) and any optional repository (GitHub owner/name),
branch and pullRequest (full GitHub PR URL) unless changing them deliberately.

Use `delete-row` with parentId, rowId and the observed row revision for
an authorised inline row removal. A promoted row represents a child task.
Report progress on that child. Editing or deleting its source row is refused.
A minimum Xcode version uses `tool.xcode>=27.3`, an exact version uses
`tool.xcode=27.3`. An unversioned machine report proves neither.

### Create task trees (`create-tree`)

For a requested new tree or new subtree under an existing task, pass one JSON
object as a single literal argument (or `-` with stdin) to `"$plan" [--space SPACE] create-tree`.
Always use a fresh UUID for `operation`. Optional `id` and `rowId` fields are
derived deterministically from `operation` when omitted, making exact retries
replay-safe without duplicating cards.

Create a new root tree (with nested `children`, inline `rows`, optional `requirements`,
`description`, layout flags and `dependsOn` referencing sibling `ref` aliases or
existing placed task IDs):

```sh
"$plan" --space my-space --canvas-url "$canvas_url" create-tree --dry-run '{
  "operation": "FRESH-UUID",
  "spaceRevision": 1,
  "root": {
    "ref": "epic",
    "title": "Support a round trip",
    "children": [
      { "ref": "reader", "title": "Read records", "rows": [{ "title": "Reject malformed input" }] },
      { "ref": "writer", "title": "Write records" },
      { "title": "Integrate the round trip", "dependsOn": ["reader", "writer"] }
    ]
  }
}'
```

Attach new rows and/or promoted child tasks under an existing placed task (pass
the observed `parentRevision` to guard against concurrent edits):

```sh
"$plan" --space my-space create-tree --dry-run '{
  "operation": "FRESH-UUID",
  "parentId": "EXISTING-TASK-ID",
  "parentRevision": 2,
  "rows": [{ "title": "Check docs" }],
  "children": [{ "title": "Migrate the sample app" }]
}'
```

### Update task trees with revision guards (`update-tree`)

Read the latest tree or card first (`tree` or `show`). Pass one JSON object to
`"$plan" [--space SPACE] update-tree` with a fresh UUID `operation`, optional
`spaceRevision` / `rootId` / `rootRevision` guards, and an ordered `operations`
array. Every mutation requires the exact observed `revision` (item, row,
dependency or placement). The CLI pre-validates revisions, space membership,
graph cycles and forbidden launch actions before committing any step.

Supported `update-tree` step actions:
- `set-step` takes `id`, item `revision` and a source `step` rule or null to clear it. See Conditional steps below.
- `create-and-place`: `title` (optional `kind` defaulting to `task`, `id`, `ref`, `description`, `operation`, `placementOperation`)
- `reparent`: `id`, `revision`, `parentId` (existing placed task ID or earlier step `ref`; optional `parentRevision`, `rowId`). Moves an existing task under a new parent while preserving its ID, metadata, dependencies, progress updates, child subtree and placements across other spaces.
- `rename`: `id`, `revision`, `title`
- `promote`: `id`, `revision` (idea to task)
- `set-container` takes `id`, item `revision` and boolean `containerOnly`. Set true only for a coordinating parent. False keeps independent work separate from child progress. Reports remain intact.
- `set-requirements`: `id`, `revision`, `requirements`
- `set-description`: `id`, `revision`, `description`
- `create-row`: `parentId`, `title` (optional `parentRevision`, `rowId`, `link`, `completed`)
- `edit-row`: `parentId`, `rowId`, `revision` and changed `title`, `link` or `completed`
- `promote-and-place`: `parentId`, `rowId`, `revision` (optional `childId`, `placementOperation`)
- `add-child`: `parentId`, `title` (creates source row + promotes & places child; optional `parentRevision`, `id`, `ref`, `rowId`, `rows`, `children`, `dependsOn`, `requirements`, `step`, `description`, layout)
- `add-dependency` / `remove-dependency`: `taskId`, `dependsOn`, `revision` (`0` for first add, or the pair's `dependencyRevisions` value)
- `update-placement`: `itemId`, `revision`, `position`, `folded`, `bookmarked` (preserve unrelated fields)
- `add-placement` / `remove-placement`: `itemId`, `revision` (share or hide an item across spaces)

Example — atomically create a new parent and move existing placed task cards under it (using a fresh UUID for `operation` and each card's observed item `revision`; shared placements in other spaces stay untouched and do not receive the new parent):

```sh
"$plan" --space release update-tree --dry-run '{
  "operation": "FRESH-UUID",
  "spaceRevision": 1,
  "operations": [
    { "action": "create-and-place", "ref": "release-planning", "kind": "task", "title": "release planning" },
    { "action": "reparent", "id": "shared-layout", "revision": 1, "parentId": "release-planning" },
    { "action": "reparent", "id": "baseline", "revision": 1, "parentId": "release-planning" }
  ]
}'
```

### Single low-level commands (`apply`)

For one raw command (including `create-space`, `rename-space`, `arrange`, or
individual `create-and-place`, `reparent`, `rename`, `promote`, `set-container`, `set-requirements`,
`set-description`, `create-row`, `edit-row`, `promote-and-place`,
`add-dependency`, `remove-dependency`, `add-placement`, `update-placement`,
`remove-placement`), pass one JSON object to `"$plan" [--space SPACE] apply`.
Supply `action`, a fresh UUID `operation`, exact IDs, exact observed revisions,
and the resolved `spaceId` on space operations.

### Verification, conflicts and replay

Read back with `tree` or `show` and check `activity` for recorded changes
(layout changes have no activity event). On a stale revision or conflict, stop,
re-read the latest state and revisit the proposal—never silently advance a
revision. After a lost reply, replay only the exact identical `operation` and
inputs. Never substitute the disposable fixture for the shared plan. If the
local command is unavailable, report the missing host connection.

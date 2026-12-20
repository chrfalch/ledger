# Import one Ledger v1 tree

Use the trusted host checkout. Back up the database first. Put only the
selected active or backlog JSON files from one repository in a private
directory. Use one root and include every ancestor. Check for sensitive
text in goals and titles before importing. Preview output includes these
fields, so keep it private too.

```sh
node --import tsx v2/migration/import-tree.ts --db "$DB" --space "$SPACE" --repo owner/name --source "$SOURCE" --dry-run
```

Run on a backup copy first. Inspect the returned changes, IDs, descriptions
and stages. Repeat against the intended store. Replace `--dry-run` with `--commit DIGEST`
with the reviewed digest to apply atomically. Any mismatch requires a new
preview. Repeat without the flag to verify an empty change list.

Use an empty existing space for creation. Children follow numeric order,
with ties resolved by file name. Existing trees must match every source
record via a generated ID or a unique `Ledger v1 slug: SLUG` marker in an inline row or at the start of the description context.
Existing titles, order, rows and dependencies stay intact. Descriptions are
shared across placements. Preserve edited descriptions. Mismatched repositories, branches, PRs or a conflicting status
other than Working block the import.

For new descriptions an explicit acceptanceCriteria field wins. Otherwise
split the goal at “Done looks like” or “Done:” and retain the original wording.
Import explicit same-repository dependency slugs. Order controls display only.
Unresolved, cross-repository and previously removed dependencies stop the preview.
Map xcode>=27.3 and xcode=27.3 to versioned tool requirements. Unsupported or
conflicting constraints stop the preview. A plain Xcode requirement can be refined.
Branch and GitHub PR URL are optional. Missing
status leaves progress untouched. Waiting, done, parked and blocked become
Waiting, Verified, Deferred and Blocked. These are historical observations.
No PR refresh, launch, approval, or archive
classification occurs. Keep the original data for anything outside this scope.

## Full history across repositories

Use Ledger Everywhere 0.13 or later. The canvas host stages an explicit
selection once. A signed all-spaces planner can then preview and apply it
from any project. The older single-tree tool above remains available.

On the host, make a consistent private backup of the destination SQLite
database and use frozen, private v1 snapshots. A selection file looks like
this (replace the store path with the absolute path of the snapshot).

```json
{
  "space": "swiftpm",
  "stores": ["/private/snapshot"],
  "roots": [
    {"repo": "expo/expo", "slug": "expo-swiftpm-support"},
    {"repo": "facebook/react-native", "slug": "swiftpm"}
  ],
  "aliases": {"react/react-native": "facebook/react-native"}
}
```

```sh
umask 077
node --import tsx v2/migration/stage-history.ts --selection selection.json \
  --output reviewed.json --rehearsal "$PRIVATE_DB_COPY" >preview.json
```

Each output must be new. Review both private files. Source records come
from active, backlog and archive. Exactly matching replicas collapse.
Parent child lists and child parent references both contribute. The
retirement date selects a dated archive when slugs were reused. For an
exception verified against the source, use an `archives` object mapping
`owner/repo:slug` to a dated JSON basename. The file or internal slug
must match. Use `checkouts` to map historical absolute checkout paths to
repository names. Select additional roots for prerequisites. Only after
review, list explicitly out-of-scope `owner/repo:slug` children in the
`external` array to preserve their references without importing them.
Ambiguities, cycles, missing records and unresolved dependencies block
the batch. Reconcile divergent replicas in a private copy.

Inspect titles, descriptions, plans, reports, decisions, questions and
constraints for sensitive information before sharing. Free text may include
private content. Raw notes, credentials files, session fields and worktree
claims are excluded. Source fingerprints identify the original snapshots.
Retain those separately. Completed archives become Verified. Abandoned
and uncertain archives become Deferred with distinct provenance.
Historical PRs remain metadata until explicitly registered for monitoring.

Publish the reviewed JSON under the canvas service account, mode 0600,
next to the grants file as `planning-grants.json.history-SPACE.json`
(replace SPACE with the exact ID). Publishing permits signed all-spaces
planners to preview and commit that selection. Never publish raw stores.
After review from the client, commit only with operator approval.

```sh
ledger-v2 --space swiftpm import-v1 --dry-run
ledger-v2 --space swiftpm import-v1 --commit "$REVIEWED_DIGEST"
ledger-v2 --space swiftpm import-v1 --dry-run
ledger-v2 --space swiftpm v1-history "$TASK_ID"
```

Check for zero changes and zero gaps, then withdraw the staged file.
Prior evidence remains readable after withdrawal. The importer leaves
unrelated tasks and subsequent edits intact. Re-preview on any stale
digest or interrupted response. Existing v1 markers from other tools
require reconciliation. Imports never start workers or refresh PRs.

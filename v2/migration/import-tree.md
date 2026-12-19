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

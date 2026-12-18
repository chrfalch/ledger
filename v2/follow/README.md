# On-demand GitHub PR follow-up

Use a separate SQLite file in a private directory. Run from the Ledger checkout.
Only follow and check read GitHub, using the authenticated gh CLI. No background
process, model wake, review submission or merge is involved.

```sh
node --import tsx v2/follow/cli.ts ./follow.sqlite follow 'owner/repo#123' task-1
node --import tsx v2/follow/cli.ts ./follow.sqlite check 'owner/repo#123'
node --import tsx v2/follow/cli.ts ./follow.sqlite list
node --import tsx v2/follow/cli.ts ./follow.sqlite changes 0
node --import tsx v2/follow/cli.ts ./follow.sqlite unfollow 'owner/repo#123' task-1
```

GitHub PR URLs also work. Omit the optional task on both follow and unfollow
for standalone tracking. Task IDs are caller-supplied labels. Keep the returned
cursor per reader and pass it to changes for the next page (up to 100 events).
Reading does not mark anything read for other readers.

Each check compares snapshots. Intermediate transitions between checks may
be missed. Incomplete observations leave the previous snapshot intact and
record a gap for an existing follow. Limits include 100 reviews, top-level
comments, review threads and comments per thread, a 2 MiB response and a
15-second timeout. Tests use mocked GitHub replies.

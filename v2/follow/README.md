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

## Local PR inbox

```sh
node --import tsx v2/follow/cli.ts ./follow.sqlite unread alice
node --import tsx v2/follow/cli.ts ./follow.sqlite inbox alice
node --import tsx v2/follow/cli.ts ./follow.sqlite item alice 2 ledger-v2
node --import tsx v2/follow/cli.ts ./follow.sqlite mark-read alice 2
```

Use an item cursor from the inbox in place of 2. The count and unread list
cover initial snapshots, subsequent changes, gaps and reconnects. Follow
settings and freshness updates are excluded. Each change appears once with
its GitHub URL and task IDs at the time, even after unlinking. Supply the
optional space ID to item for canvas link fragments if those IDs belong
to that space. The store does not verify task membership.

Pass the returned cursor after the reader to page through up to 100 more
unread entries. Omit it to revisit earlier unread entries. Opening an item
leaves it unread. Only mark-read records a receipt for that reader and
cursor, including across restarts. Repeating it is safe. It sends no reply,
takes no PR action and leaves the change stream intact. Reader names are
local labels, not access controls. All four commands work offline on demand.

## Task notices

Use a dedicated `work-inbox.sqlite` beside the planning database on the
trusted canvas host. A local agent can post a concise question, instruction
or ready notice for the operator. Use a stable ID and retry the same payload.
This is a manual handoff. No scheduler, agent, or PR action runs on receipt.

```sh
work_inbox() { node --import tsx v2/follow/work-cli.ts "$directory/work-inbox.sqlite" "$@"; }
echo '{"id":"review-17","space":"canvas","task":"keyboard","kind":"question","message":"Which branch?"}' | work_inbox post
work_inbox count
work_inbox pending
work_inbox show review-17
```

Use `pending CURSOR` for the next 25 results. The trusted CLI sees all records.
The canvas shows only notices with an active task placement in the given space.
Mark read there to dismiss a ready notice or instruction. An unanswered
question remains pending. Only after the operator gives an explicit answer,
pass that text on stdin to `work_inbox answer review-17`. A different second
answer is rejected. A recorded answer grants no execution rights. Omit
secrets and private content. Anyone with local file access can write answers.

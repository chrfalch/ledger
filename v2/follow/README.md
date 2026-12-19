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

Observations include the draft flag when available and one GitHub state per
review. Reviews are ordered by identifier for stable comparisons. Only their
states and fingerprints persist, without raw review IDs, authors or bodies.
Each review change lists the states of added or edited reviews in
`changedReviews`. An empty list means removals only. Older snapshots lack this
detail, so the first read after upgrading establishes a baseline without
reporting every previous review as new. A single approval does not establish
that the pull request meets its merge requirements.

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
Mark a task seen there to clear its indicator. An unanswered
question remains pending. Only after the operator gives an explicit answer,
pass that text on stdin to `work_inbox answer review-17`. A different second
answer is rejected. A recorded answer grants no execution rights. Omit
secrets and private content. Anyone with local file access can write answers.

## Changed tasks from conversation

Only when asked, use the trusted local canvas data directory containing
`planning.sqlite` and its optional `pr-inbox.sqlite` and `work-inbox.sqlite`.
These commands read cached changes without calling GitHub, creating inbox
databases or marking a task seen.

```sh
task_changes() { node --import tsx v2/follow/changes-cli.ts "$directory" "$@"; }
task_changes list
space_snapshot=$(task_changes list canvas)
task_snapshot=$(task_changes show canvas keyboard)
printf '%s' "$task_snapshot" | jq '.details'
```

The first command counts changed tasks per space. The other two take exact
space and task IDs. Use the matching receipt from the displayed result only
after an explicit request to clear that task or space. Choose one command.

```sh
printf '%s' "$task_snapshot" | jq '.receipt' | task_changes seen canvas keyboard
printf '%s' "$space_snapshot" | jq '.receipt' | task_changes seen canvas
```

Pass receipts unchanged. Retrying the same receipt preserves newer updates.
A shared task clears across placements. A sibling linked to the same PR
keeps its own indicator. Clearing an indicator grants no authority, answers
no questions and leaves task state unchanged.

## Reconstruct a question

Past updates shows a question's notice number and whether it awaits an
answer, has a recorded answer or has a matching handled receipt. Seen is
independent. Only when explicitly asked to inspect the exact answer, use
the trusted local command with the original space, task and notice number.

```sh
task_changes wait canvas keyboard 17
```

This returns the question and its private answer locally. Keep private text
out of logs and shared reports. A null answer means the question remains
open. New notices record send and answer times. Legacy timestamps remain
unknown. A trusted worker can report receipt and application against the
original space, task and notice cursor using the local CLI.

```sh
node --import tsx v2/follow/work-cli.ts "$inbox" receipt canvas keyboard 17 received
node --import tsx v2/follow/work-cli.ts "$inbox" receipt canvas keyboard 17 applied
```

Record receipt only after getting the message. Record application only after
acting on it. A question must also have an answer. Retries preserve the
original timestamps. These are worker reports, with no independent proof
of actor identity or execution. Seen and handled never imply application.
A receipt grants no permission to act.

## Evidence for delivery PRs

An explicit GitHub check records the title, base branch, draft flag and
merge flag alongside the existing state, head and review metadata. Use
`resolvePr` to pin a unique active follow's stable repository ID, PR
number and current base on registration. A follow by itself creates no
delivery requirement. The title is untrusted display text.

`evaluateMerge` reads that pin and a local snapshot without network
access. Open and draft PRs wait. A confirmed close without merge blocks a
merge requirement until the observed PR reopens or merges. Only a matching
merged state and merge flag on the pinned destination satisfy it. Evidence
over 15 minutes old, future observations, gaps, missing fields, a different
repository or number, and base drift leave the outcome unknown. Refresh
legacy follows explicitly before registration. The freshness limit does
not start a timer or authorize a GitHub action. Review counts and check
summaries are informational. No outcome verifies a task.

# GitHub PR follow-up

Use a separate SQLite file in a private directory. Run from the Ledger checkout.
The standalone CLI reads GitHub only for follow, check and check-required.
The optional host observer uses the same authenticated gh CLI. Neither wakes
an agent, submits a review or merges code.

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
states, fingerprints and current-head submission timestamps persist, without raw review IDs or bodies.
`feedback` keeps the latest ten comments and ten reviews with author, time
and link, and whether the author is a bot or the operator. A bot is a GitHub
app, or an account named like `expo-bot`. Text is never stored, not even an
excerpt. It is requested only for new items by a space's `reviewBots`, to
find their decision. Read it from the link. `feedbackIncomplete` marks a PR
whose longer discussion is still waiting for its separate read. A digest of the items by other
people separates the operator's own activity.

`checks` is GitHub's rollup with one correction. GitHub reports a cancelled
job as a failure. When nothing failed, Ledger reports `CANCELLED`, or
`PENDING` while other jobs run. `failed` has the number of failing jobs and
up to ten names and links, also while other jobs still run. `passed` is the
number of jobs that succeeded, without skipped or neutral ones. It is absent
when GitHub gave no complete count, and a new number alone is not a change. A cancelled
required check still blocks delivery.
A workflow run that waits for a maintainer's approval has not run, and GitHub
leaves it out of the rollup. `awaiting` counts these runs. `checks` is then
`ACTION_REQUIRED`, unless something failed or still runs. Relabelling a failure stored before
this version is not reported as a change.
Each review change lists the states of added or edited reviews in
`changedReviews`. An empty list means removals only. Older snapshots lack this
detail, so the first read after upgrading establishes a baseline without
reporting every previous review as new. A single approval does not establish
that the pull request meets its merge requirements.

### The review bot and the author

A space names its review bots in `logins.reviewBots`. The first one is asked
for reviews. `triage` on an observation holds times, commits and one word:

- `decision` is what the bot decided: `ready`, `comments` (ready, with
  comments) or `changes`. It comes from a review's state, or from the line
  `**Decision:** …` in a comment that starts with a hidden marker. Any other
  text is no decision. `unread` means that the bot wrote something newer.
- `asked` and `pending` say when the bot was asked, and whether somebody on
  the operator's `own` or `internal` list did it. GitHub does not show who has
  write access, so those lists stand in for it.
- `author`, `team` and `teamReview` say who wrote last and which commit a
  colleague reviewed.

`coverage()` says whether the decision is about the current commit. A comment
names none, so it takes the commit of a review sent within ten minutes of it.
Without one, a decision before the last push is `old`. A decision after a
request that a listed account made for this commit is `current`, unless an
earlier review could still have been running. Everything else is `unknown`, and
`unknown` is never shown as ready. `botDecision` in `reconcile` shows both.

These facts come from the ordinary batch read. New bot items cost one more
request for the whole batch. They make no change entries of their own.
[LLP 0014](../../llp/0014-actionable-attention.decision.md#pull-requests-from-outside)
says when they need the operator.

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
access. A draft waits to be marked ready for review. An open PR shows
the next step from current-head review evidence, including requested
changes or outstanding approval. This explanation adds no new gate.
A confirmed close without merge blocks a
merge requirement until the observed PR reopens or merges. Only a matching
merged state and merge flag on the pinned destination satisfy it. For an existing
merge requirement, a complete confirmation remains valid when the observation
ages. Registration, checks, review and approval still require fresh evidence
within 15 minutes. Future observations, gaps, missing fields, a different
repository or number, and base drift leave the outcome unknown. Refresh
legacy follows explicitly before registration. The freshness limit does
not start a timer or authorize a GitHub action.

A stacked delivery (`link-pr ... --base main --stacked`) pins the final
branch. While the open PR targets another branch it waits with “Targets X,
must reach main”. The same link continues when GitHub retargets the PR. A
merge into any other branch blocks the link and names that branch. Links
without `--stacked` keep the exact-base rule.

Some repositories import a PR, close it and add a “Merged” label. The
observer stores that label as `landed` on a closed PR and asks a person to
confirm. It never satisfies a requirement. Review counts and check
summaries are informational. Completion follows LLP 0017.

### Review, approval and required checks

Use the host's explicit follow or check command to refresh review data.
Registration of a review requirement records the host time once. A submitted
review on the current head after that time qualifies, including a request for
changes. A comment outside a submitted review does not count. Approval needs
GitHub's current approval decision and an approval on the current head.
Incomplete pages or inaccessible decisions cannot establish approval.

For a checks requirement, refresh an existing follow with the additional
policy read before registration and on subsequent checks.

```sh
node --import tsx v2/follow/cli.ts ./follow.sqlite check-required 'owner/repo#123'
```

The extra GitHub query reads the target branch rules and individual check
contexts. Unavailable policy, required workflows, more than 100 rules or
contexts, and missing evidence give an unknown result. A regular check
without the policy read discards older checks evidence. A missing required
result waits. A failed required result blocks until a subsequent refresh.

Record the local handoff explicitly with `set-pr-handoff`. Once all delivery
requirements pass, the task displays Ready for verification in the Waiting
filter. Reports and task prerequisites remain unchanged.

### Delivery changes

Linking a PR records the current observer cursor. Subsequent observations,
gaps and reconnects appear in What's New on each linked task. A task that
also follows the same PR receives one entry per change. Its placements share
a receipt, while another task waiting on the PR keeps its own receipt.
Marking a change seen leaves the delivery gate intact.

The reason describes the evidence at the time of the event. Read
`pr-links TASK` for current evidence. Unlinking stops routing via that link,
including past events in the task view. The underlying journal and any
independent follows remain intact. Linking makes an active task eligible for the shared observer.


### Reading the journal

`journal.ts` keeps what these rules need from each journal row in the memory of
the process, one entry per database file. It uses that memory only while the
file is exactly the same: same file, size and times, and the same last row.
After any write, by any process, it parses all rows again. It also does so when
it cannot be sure: inside a write that is not committed, with a write-ahead log,
or within 100 ms of a write. So an edited, removed or restored row counts at
once. Links, receipts and handled decisions are never kept.

### What stays quiet

Every reader of the journal applies the same rules (`quietEvents`). They are
derived on each read, write no receipt and keep the event in history. Later
events stay unread, and correcting a report brings its events back.

- **Own activity.** An event is quiet when only comments or reviews changed
  and every item by someone else is unchanged. Own means the authenticated
  `gh` account and the space's `logins.own`. A missing author, a push, a
  state change, a resolved thread, an unread comment page or an issue with
  more than 100 comments leaves the event unread. No extra request is made.
- **Check rerun.** An event where only checks changed at the same head is
  quiet while they run, and when they settle to the same result as the last
  settled one at that head. Failures are the same only if both name every
  failed job and the names match. A new failure, a recovery, a changed
  required check, an unknown result, a new head or any other change stays
  unread. So does the first settled result at a head.
- **Finished task.** A Verified or Abandoned report covers what was observed
  up to that report. When Ledger ends a card made by hand, its report covers
  only an event with nothing but the end. An observed merge or close covers the earlier events of
  that PR or issue, and is itself news.
- **Round decision.** Workflow, Skip or Done for a PR at a head covers events
  observed up to that decision, no further than the last one seen at that
  head. It applies to tasks in the round's space. Imported decisions carry
  no real time and cover nothing.

The first complete comment read of a PR is a baseline. It is reported only if
someone else commented after the PR was first observed.

## Host observer (B.9)

A launchd tick checks local deadlines once a minute. Only explicitly
followed identities qualify. A placed nonterminal task or a standalone
follow keeps observation active. Archived, abandoned, deferred and verified
placements release capacity. Standalone merged PRs retire, closed standalone
PRs slow to six hours. Open pending CI targets three minutes, other active
PRs ten. `nextCheckAt` in the evidence is the earliest planned read. Capacity and
outages can extend these intervals. The canvas uses
the local journal even with multiple tabs open. Its refresh button queues
one request per linked identity with a minute cooldown. `refresh-pr TASK REF`
in the planner and the installed client uses the same queue and cooldown.

One host owns the inbox. Two serial batches of up to 25 PRs each can run per
tick. Each includes the head, state, CI rollup, review metadata and up to
ten top-level comment fingerprints. Larger conversations and inline threads
use a separate read on change or daily when idle. At most one supplemental
read runs per tick, shared with required-check evidence. A deferred detail
read can delay a comment notification. Required checks stay unknown without
current evidence. Intermediate states between samples can be missed.

The observer, queued refreshes and direct follow CLI for this inbox share
one rolling cap of 150 requests/hour, including up to 30 supplemental or
direct reads. Each call reserves five points against a 200-point target
before dispatch and settles at reported cost. A more expensive query can
exceed the estimate. Stop at 1,000 remaining points, respect Retry-After
and reset headers, and exponentially delay failed reads. Other GitHub
clients have independent traffic. See [GitHub rate limits](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api).

On the provisioned Mac host, verify the gh account first. Install the
bundle and run as the same login as the canvas. Keep the data directory
private. The .observer.sqlite, .observer.lock and .observer.json siblings
hold scheduling and budget state, exclusion, and health respectively.

```sh
d="$HOME/Library/Application Support/Ledger-v2-canvas"
plist="$HOME/Library/LaunchAgents/local.ledger-v2.observer.plist"
umask 077
node_modules/.bin/esbuild v2/follow/observer.ts --bundle --platform=node --format=esm --packages=external --outfile="$d/server/observer.mjs"
python3 v2/follow/observer-plist.py "$d" "$(node -p process.execPath)" > "$plist"
plutil -lint "$plist" && launchctl bootstrap "gui/$(id -u)" "$plist"
```

Check the space activity log for heartbeat and usage. Stop with
`launchctl bootout "gui/$(id -u)/local.ledger-v2.observer"` and move the
plist out of LaunchAgents to disable future logins. Keep the inbox and
sidecars in place. History and direct CLI checks remain available.

### First observations and issues

The host batches pending PR identities separately from active follows.
An authorised retry publishes the link after validation. Abandoned PR
lookups expire after an hour. A resolved lookup stays for a day, so a tracking
link can be finished later. Tracking needs only the PR's identity and accepts
that result at any age. Delivery still needs evidence from the last 15
minutes. An issue is always tracking-only. Its
observer records a baseline, then journals changes for linked tasks.
Comment counts and timestamps for the latest 100 comments can signal
activity. Edits outside that window can be missed. Bodies stay on GitHub.

Initial lookups, ongoing observations and supplemental reads share the
host budget. A mixed fixture exercises 250 PRs and 250 issues over 60
ticks. Its 120 requests measure batching under simulated conditions.
No browser or agent needs to poll GitHub. A caller can request a bounded
page of unseen task changes from the host independently of any canvas tab.

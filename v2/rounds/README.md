# On-call rounds

## Repeatable PR reviews

When the space has an SDK reviewer tree, the round pins
its definition ID and version. Explain that choosing Workflow will create
a task tree in the current space for this PR and head. Skip creates no
run. `plan.url` opens that workflow on the canvas. Resume with the same round and inspect `current.runTaskId` for task
progress. The tracking card and the run have separate identities. A
changed definition or stale PR invalidates the offer. Finishing a decision
does not mark the task tree verified or grant permission for GitHub actions.

An offer from before the migration requires a fresh decision on resume.
The queue, discovery window and previous decisions are preserved. Retiring
the reviewer disables new starts. On upgrade, Ledger matches typed tracking
links once and labels imported decisions `legacy`. It does not infer a run
from old notes. After upgrade, reopening an outstanding offer returns its
choices. Use the same offer after reconciliation.

Read `priorWork.reports` and `evidence` before asking. Reports are the
latest five visible notes on the current card. Evidence is a fresh local
observation for that head. A newer observation may validate an older
discovery row. Follow `approvalPolicy` even when an old prompt implies that
accepting requests a bot review. The saved preference is unchanged.

While offering a resumable review and while working, `nextSteps` lists the
steps of that run that can move now. `waiting` names an outstanding decision
or approval. `workflow run RUN_ID` returns the same list. These steps raise no
unread mark until one waits for the operator. Workflow, Skip and Done also
cover the earlier GitHub events of that PR at that head. See
[what stays quiet](../follow/README.md#what-stays-quiet).

GitHub reports a colleague with a private membership as an outside contributor.
List such logins on the space as `logins.internal`. Their PRs, and those of
`logins.own`, count as internal in that space's rounds. Issues are unaffected.
Change the list between rounds. In an active round, a refreshed PR by a newly
listed author can only be skipped, parked or carried. The list grants no access.

PR cards name everyone whose latest decision is an approval. The
check is green once a team member approved and grey otherwise. A login on any
space's list counts as a team member there. Approvals by bots are left out. An
unfinished PR also names everyone, bots included, whose latest decision is a
request for changes. Without a decision an open PR is waiting for review.

```sh
ledger-v2 --space canvas schema apply rename-space
```

A pending tracking link finishes on any later `link` once the host has looked
up the PR or issue, even if that evidence has since aged.

A subject-filtered history page includes each round's latest recorded
decision for that subject when available. `handoffs` counts outstanding
review handoffs. `issueHandoffs` counts issue referrals separately.

### Recovering a review

When an unfinished pre-upgrade run matches the repository name, number
and head, inspect the offered run ID and root. Confirm that the original
repository is the current stable repository ID before using `adopt TOKEN`.
This binds and resumes the same tree. It grants no GitHub permission.
Conflicting identities, multiple roots or a missing root allow Park or
Skip. Restore a removed placement on the board before `reoffer TOKEN`.
Re-offering rechecks local state, rotates the token and costs no discovery
requests. A superseded attempt must be terminal before explicit re-review.
For a review started without a tracking card, link the PR in this space.
A signal requires a single matching typed link and fresh evidence on the
pinned head. An existing tracking binding stays pinned to its card.

## Shared rounds

Ask for “on-call round” or use the all-spaces planner from any project.

```sh
ledger-v2 --space sdk-on-call on-call-round expo/expo
```

The host remembers one window per operator, space and repository. A first
run at 09:00 covers the preceding 24 hours. If you finish at 09:30, the
next run starts at 09:00 so arrivals during triage remain eligible. An
interrupted round resumes its original queue with no new discovery calls.
A preview from 0.18.0 has no saved window.

Append an action and the latest token to the command. Confirm the proposed
URLs before `add`, or use `decline`. Each `link` attempts one approved task,
giving untried links priority. The observer may need time to resolve a new
reference. Return later for pending links. For each PR, `offer` yields a
single decision. Choose `workflow` for a new attempt, `resume` for an open
attempt on that head or `skip` for this observation. Re-review after a
terminal outcome requires an explicit request. Confirm the choice,
then `done` after handling the saved workflow. Existing tracked external
PRs updated during the window join new arrivals. Issues have no PR prompts.

For a [registered reviewer](../procedures/README.md), `plan.definitionId`
identifies the pinned workflow. In the Workflow / Skip question, show the PR
and explain that Workflow creates a fresh task tree in this space for this
head. It does not start CI, request a bot or post a review. Skip creates no
run. Follow the returned guidance and inspect `current.runTaskId` with
`ledger-v2 --space sdk-on-call plan-tree TASK_ID`. Resume that same run after
interruption. Verify the current PR head before acting. Report actual step
outcomes on the tasks. The round's `done` only advances the queue.
Never create a second tree to resume an existing run.

Only `finish` advances coverage after decisions and links are complete.
An incomplete scan preserves the lower bound. Use `cancel` to abandon a
queue. It reports unresolved links and retains created tasks and the previous
cutoff. Reopen after a stale answer or missing reply. Use `continue TOKEN` on a resumable scan and `--offset N` to read the
next queue page. A stopped scan needs a fresh window. Refresh stale
evidence with `refresh TOKEN` and review any changed batch again. The
host caps refreshes at six calls across the round. Use `park` to revisit
an item or `carry` to defer it. Use `reconcile` after correcting tracking
links and `repin` after approving a new version for future attempts. No action
marks notifications seen, triggers CI or writes to GitHub.

## Round history

With all-spaces planning (or the trusted host planner), read indexed round
history for a registered repository without GitHub requests, discovery, token
rotation or active-round changes:

```sh
ledger-v2 --space sdk-on-call on-call-round expo/expo history
ledger-v2 --space sdk-on-call on-call-round expo/expo history --pr 55849 --limit 20
ledger-v2 --space sdk-on-call on-call-round expo/expo history --round ROUND_ID
```

`--pr` and `--issue` accept a bare number, `#number`, `owner/repo#number` or
exact GitHub URL matching the target repository. Pass `--round ID` to page
recorded events for one round. Pages default to 20 rows (cap 100); pass
`--cursor CURSOR` to continue and restart from page one if membership changes.
“Round finished” is distinct from “review verified”: a round records decisions
and handoffs and never owns review task completion.

## Read-only preview in Ledger Everywhere 0.18.0

After upgrading the host and client, run the following from any project
with your own registered space, repository and UTC cutoff.

```sh
ledger-v2 schema on-call-round
ledger-v2 --space trial on-call-round example/app --since 2026-12-20T08:00:00Z
```

The response separates space-wide unread changes from arrivals for the
requested repository. The latter include new open issues, new open external
PRs and older external drafts marked ready during the window. The host
uses GitHub author association to classify external contributors. It
counts excluded drafts, internal PRs and unknown authors separately.
The preview provides metadata, not per-PR triage comment analysis.

The host checks up to six GitHub pages with 50 results per active feed
per request, sharing the observer's rolling budget and rate pauses. The
host stops starting additional calls after 25 seconds. Matching requests
reuse the original window for up to 60 seconds. Board matches are rebuilt
on every read. A cache hit reports zero additional GitHub requests.

Read the coverage gaps before interpreting an empty result. An incomplete
scan labels unmatched arrivals unresolved. Inspect ambiguous, passive or
stale links before proposing any addition. No checkpoint advances, and
neither the new queue nor unread changes grant permission to act.

## Offline writer rehearsal

This repository CLI exercises the handover protocol on disposable data.
It reads supplied observations and writes a private fixture directory.
It has no GitHub client, board writer, skill trigger or scheduler. Owner
names and generation changes simulate authenticated transfers. Never use
them to authorize a live action.

From the repository root with Node 26, installed dependencies and jq, run
this self-contained example in a shell.

```sh
fixture=$(mktemp -d)
round_fixture() { node --import tsx v2/rounds/cli.ts --fixture "$fixture" "$@"; }
node --import tsx v2/rounds/cli.ts schema | jq .definition | round_fixture preview > "$fixture/preview"
cat "$fixture/preview"
# After reviewing this synthetic definition
jq '{next,confirm:.digest}' "$fixture/preview" | round_fixture save
echo '{"owner":"one","until":100,"budget":3}' | round_fixture on-call round
for source in board issue pr; do
  jq -nc --arg source "$source" '{owner:"one",generation:1,source:$source,cursor:null,next:null,
    items:(if $source=="pr" then [{kind:"pr",number:42,head:("a"*40),event:"opened",at:12,
      author:"demo",external:true,open:true,draft:false}] else [] end)}' | round_fixture page
done
round_fixture 'what changed?'
echo '{"parentRevision":1,"known":[]}' | round_fixture additions
echo '{"owner":"one","generation":1}' | round_fixture offer > "$fixture/offer"
jq '.prompt | {ticket,head,owner:"one",generation:1,answer:"Skip"}' "$fixture/offer" | round_fixture answer
echo '{"owner":"one","generation":1}' | round_fixture finish
```

- Each definition revision has a separate checkpoint. Finish the active round before changing it. After an interruption inspect any leftover definition lock or pending file before manual recovery. Never run two copies as independent authorities.
- Supply the full board link inventory with changes on every round. Only board pages can carry taskId or passive. Old observations can match links. PR and issue pages cover the inclusive time window. Use stable event identities and one clock. Missing triage figures are unknown. The fixture holds at most 2,000 references.
- Send a gap instead of a final page if coverage is uncertain. Resume with the current owner and generation and, if needed, a larger budget. A page costs one unit. Additions and decisions wait for complete discovery.
- Additions previews bounded requests. Supply known pairs of task ID and verified URL after an uncertain reply. Recheck the parent revision between chunks. Reconcile typed links separately. A missing former link, passive reference or ambiguous match requires review.
- A read never offers a question. Dismiss with the ticket or pause to leave an item pending. Explicitly offer a number to revisit it. A transfer requires the current writer, the new owner in to and confirmed set to true. Both Workflow and Skip record a disposition only. Neither clears unread updates or starts CI.

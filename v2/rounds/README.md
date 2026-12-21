# On-call rounds

## Repeatable PR reviews

When the operator has converted the SDK reviewer procedure, the round pins
its definition ID and version. Explain that choosing Workflow will create
a task tree in the current space for this PR and head. Skip creates no
run. Resume with the same round and inspect `current.runTaskId` for task
progress. The tracking card and the run have separate identities. A
changed definition or stale PR invalidates the offer. Finishing a decision
does not mark the task tree verified or grant permission for GitHub actions.

Unconverted procedures and existing private rounds retain the earlier
instruction-only behaviour. Retiring a converted definition disables new
starts without silently restoring the old procedure.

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
single Workflow or Skip question. Use `skip` or `workflow` as answered,
then `done` after handling the saved workflow. Existing tracked external
PRs updated during the window join new arrivals. Issues have no PR prompts.

For a [converted reviewer](../procedures/README.md), `plan.definitionId`
identifies the pinned workflow. In the Workflow / Skip question, show the PR
and explain that Workflow creates a fresh task tree in this space for this
head. It does not start CI, request a bot or post a review. Skip creates no
run. Follow the returned guidance and inspect `current.runTaskId` with
`ledger-v2 --space sdk-on-call plan-tree TASK_ID`. Resume that same run after
interruption. Verify the current PR head before acting. Report actual step
outcomes on the tasks. The round's `done` only advances the queue.
Previously opened legacy rounds keep their original plan. Never convert
or start a second tree merely to resume one.

Only `finish` advances coverage after decisions and links are complete.
An incomplete scan preserves the lower bound. Use `cancel` to abandon a
queue. It reports unresolved links and retains created tasks and the previous
cutoff. Reopen after a stale answer or missing reply. A changed PR or
expired addition preview requires a fresh scan before acting. No action
marks notifications seen, triggers CI or writes to GitHub.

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

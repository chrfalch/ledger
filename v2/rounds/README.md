# On-call round preview and rehearsal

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

# On-call rounds

## A round

Ask any agent for an “on-call round”, or run it from any project. It needs
all-spaces planning or the trusted host planner.

```sh
ledger-v2 --space garden on-call-round team/garden
```

Each response has a `next` with the exact command that follows. A round always
has [the same order](../../llp/0021-on-call-rounds.plan.md#the-round).

| Step | Command | What happens |
|---|---|---|
| What moved | no arguments | Ready for you, the author replied or pushed, went wrong, and one line for what ended. No GitHub requests. |
| New work | `continue TOKEN` | Finds and tracks new pull requests and issues. Lists them and five older ones to read for close candidates. `close TOKEN NUMBER - < FILE` keeps the comment for one and returns the command for the yes to it. |
| Drafts | `next TOKEN` | Hands out [at most five](../../llp/0021-on-call-rounds.plan.md#five-at-a-time) pull requests to [draft together](../../llp/0021-on-call-rounds.plan.md#draft-first), each with its commit, card and save command. Skipped when the drafts exist. |
| Questions | `next TOKEN` | The next pull request, why it comes now, its facts, the exact draft and the choices. |
| Answer | `post TOKEN`, `bot TOKEN`, `close TOKEN` or `later TOKEN` | Records the answer for this commit and returns the commands for it. `close TOKEN - < FILE` closes nothing. It returns the exact comment to show, and the command for the yes to it. `later` returns the next question. |
| Follow-up | `left NUMBER`, `record NUMBER HEAD PART RESULT` | What an answer still has to do, and what became of each part: `post`, `close`, `bot` or `ci`. The returned commands record it themselves. No token needed. |
| Summary | `finish TOKEN` | What was posted, asked or closed, who is waited for, how many more wait. Works at any time. |
| More | `more TOKEN` | The next five in the same round, only when the operator asks. |

Lost the answer, the chat or the token? Start again without a token. Questions
without an answer are kept and nothing is asked twice. If GitHub could not be
read completely, `continue` goes on where the scan stopped.

An answer covers
[exactly what it says, for one commit](../../llp/0021-on-call-rounds.plan.md#what-one-yes-allows).
The response has the exact commands. The agent runs them, since Ledger never
writes to GitHub. Each command stops when another agent is at it, looks whether
the text is already there, and records the result. The space must list the operator's
GitHub accounts in `logins.own` and the review bot in `logins.reviewBots`:

```sh
ledger-v2 schema apply rename-space
```

New tasks sit under one folded card for each month. Ledger makes their tracking
links when the observer has read the subject, and
[finishes the tasks](../../llp/0021-on-call-rounds.plan.md#merged-and-closed)
when the subject ends, unless someone added work or a report. A round makes no
review tree. One that an older round made ends with the answer, and one that
someone started by hand ends when its pull request closes.

GitHub reports a colleague with a private membership as an outside contributor.
List such logins on the space as `logins.internal`. Their pull requests, and
those of `logins.own`, are left out of that space's rounds. Issues are
unaffected. The list grants no access.

PR cards name everyone whose latest decision is an approval. The
check is green once a team member approved and grey otherwise. A login on any
space's list counts as a team member there. Approvals by bots are left out. An
unfinished PR also names everyone, bots included, whose latest decision is a
request for changes. Without a decision an open PR is waiting for review.

```sh
ledger-v2 --space garden schema apply rename-space
```

A subject-filtered history page includes each round's latest recorded
decision for that subject when available. `handoffs` counts unfinished reviews
that older rounds set up.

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

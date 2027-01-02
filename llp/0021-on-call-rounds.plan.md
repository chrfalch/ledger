# LLP 0021: On-call rounds and review history

**Type:** Plan
**Status:** B.21 A–D implemented, E–F proposed
**Date:** 2026-12-21
**Revised:** 2027-01-02

> **2026-12-24, one order and one answer.** Decisions in a round were quick and
> then nothing happened. A round now has [one fixed order](#the-round), starts
> with what moved, tracks new work without asking and asks once for each pull
> request. An unfinished round no longer hides new work. This replaces the
> offers in A2, the additions batch, park, carry, refresh, repin and adopt.

> **2027-01-02, five at a time.** A round asked about every waiting pull
> request. A long queue got a "Not now" and nothing was decided. A round now offers
> [at most five](#five-at-a-time), each with the reason for its place.

> **2027-01-02, draft first.** The question "Set up review" came before anything
> was known. It started a task tree that often stalled, and no review was posted.
> The review is now [drafted before the question](#draft-first), and the answer
> decides what happens to it. A round makes no review tree any more.

## One start, two ways to look back

“Start an on-call round” in SDK duty should discover work, reconcile the
board, walk through decisions and leave a handover. “What happened to
expo/expo#55849?” should find every review of that PR across rounds.
Neither question should require loading every run or guessing from titles.

Keep the [round controller](../v2/rounds/session.ts) responsible for discovery,
checkpoints and approvals. Keep the [review workflow](0020-repeatable-tasks.decision.md)
responsible for one attempt. A round references a changing set of subjects.
It never owns the lifetime or completion of their tasks.

At f7bfac96 a disposable test with the five-step SDK reviewer produced
150 tasks and 115,830 bytes of uncompressed history JSON for 25 starts,
excluding tracking cards. The canvas requests full history even when
opening a definition to edit. Finishing a round drops its queue. Today,
only PRs get review offers. The commands and views below describe the A–D implementation and deferred E–F work.

## A · Identity and resumption

### A1 · Shared identity and launch guard

- Key rounds and private indexes by operator, space, forge and stable
  repository ID. A subject adds kind (PR or issue) and number. The server
  resolves the operator for signed and canvas requests. The trusted host
  wrapper must map `LEDGER_V2_WORKFLOW_OPERATOR` to that same identity.
  Reserve the fallback `operator` for isolated fixtures. Refuse an unmapped
  production caller. Never accept an operator ID from a request.
- Names are aliases. On rename or transfer, preserve history and cutoff
  only after verifying the same repository ID and current registration
  and access. Pause new actions until reviewer bindings are revalidated.
  A reused name with a different ID needs explicit reconciliation and a
  separate scope. Never merge by name. Refuse ambiguous number lookup.
- Associate the subject with its tracking task, independently of review
  attempts. Reuse one unambiguous typed link. For multiple matches, passive
  references or a removed placement, attach and restore nothing. A new subject
  gets [its own card](#the-round) without a question. Never infer from title text.
- A review attempt records subject, full head SHA, role/context, definition
  ID and pinned version, run ID, root task and start time. Index both subject
  history and open attempts. For SDK review, allow one unfinished attempt
  per scoped subject, role/context and head, across versions and entry points.
  Put this guard in [launch](../v2/procedures/repeat.ts) for **every**
  reviewer-bound start, including direct CLI and canvas starts. Resolve
  identity before writing. Enforce uniqueness in storage and recheck in
  the transaction that creates the tree and records the run, receipt and
  any round decision. Retrying a receipt returns the original result.
  A direct start preview identifies an open match and offers resume by ID.
  Confirmation returns that run without creating work. If the match changes
  after preview, reject and preview again. Re-review requires an explicit
  fresh preview after a terminal outcome. Only unbound workflows always
  start fresh. Old clients that cannot distinguish resume from creation
  must receive an actionable refusal with the existing run ID.
- Bind evidence explicitly to the subject, attempt and consuming step.
  Require matching repository, PR, pinned head and fresh evidence. Missing
  or conflicting evidence leaves the signal pending. Reuse the observer
  without adding delivery gates, new polling or shared private metadata.
- Use effective root state for lookup. Planned, Working, Review, Waiting,
  Blocked and Deferred remain unfinished. Verified, Archived, Abandoned
  and an explicitly skipped root are terminal with distinct outcomes.
  A missing root requires reconciliation. Keep a separate attempt status
  for supersession. A force-push back to an old SHA or reopening a terminal
  root must resolve conflicts before resuming. Never silently discard work.

A review from before stable identities is never taken over. End it to set up
a new one. Mixed history keeps old rows marked unverified. An untracked signal may use one later typed
link in the same space with matching stable ID, number and fresh head.

### A2 · Review trees and rounds

A round makes no review tree. A saved reviewer workflow can still be started by
hand, and the launch guard above allows one unfinished review of a commit.

- An answer in a round ends the unfinished tree that an earlier round made for
  the pull request. Every open step becomes Abandoned with that reason.
- A tree that someone started by hand goes on. The question mentions it.
- A yes from before the draft came first, without a review of ours on the
  commit, is asked again with a draft.

## B · Durable rounds

One active round per operator, space and repository. Give it a stable ID
separate from the rotating writer token. Record the discovery window,
repository identity, pinned definitions and append-only events for offers,
additions, link outcomes, skips, starts, resumes, handoffs, cancellation and
finish. Reference attempts by ID. Keep event identity, timestamps and
outcomes, never credentials, raw tokens, private guidance or forge bodies.
Commit each transition and its log together. Stale writers fail. Resume a
frozen queue on another machine without another discovery scan.

### The round

"Go on-call round" always runs in this order. Each response says what comes
next, with the exact command, so an agent needs no other instructions.

1. **What moved.** Read from the board, without waiting for GitHub. Three
   groups: ready for the operator, the author replied or pushed, went wrong. The
   [reasons](0014-actionable-attention.decision.md#pull-requests-from-outside)
   are the ones in Needs you. A reason that was shown before is marked as not
   new, and stays listed for as long as it holds. What ended gets one line.
   The agent sends steps 1 to 3 as one message that ends its turn. In a blind
   trial an agent went on working and its operator never saw what moved, since
   text between commands is easily lost. It counts as told once the operator answers.
2. **New work.** Every new pull request from outside and every new issue gets a
   tracking task at once, without a question. They are children of one folded
   card for each repository and month. A task that already tracks the subject is
   used as it is. A card that the operator removed does not come back.
3. **Close candidates.** The new arrivals and five older open pull requests from
   outside, oldest first and going on where the last round stopped. The agent
   reads the whole discussion before it proposes one. Closing needs a yes to
   [the exact comment](#what-one-yes-allows), here too.
   The questions start when the operator has answered this message.
4. **Drafts, then one question for each of [at most five](#five-at-a-time) pull requests.**
   The agent [prepares all five together](#draft-first). Then it asks `Post`, `Ask the bot first`,
   `Close` or `Later`, with the exact text and the facts of the current commit: size, risk, what
   the review bot said, honest CI state and who else is on it. Issues get no question. Closed ones
   and drafts drop out.
5. **Summary.** What was posted, asked or closed, who is waited for and, as one number, how many more wait.
   When the operator asks for more, the same round offers the next five.

**Nothing is lost or asked twice.** Pull requests without an answer belong to
the repository, not to a round. A new round finds new work from the end of the
last complete window and keeps the unanswered ones. The window moves once
discovery is complete, since everything found is then on the board. A lost
chat, a second machine or a stale token starts again without a token. The
answers so far stay. An interrupted scan goes on where it stopped.

**A token allows only what its own response offered.** It names one pull request, one
draft or comment and the choices that were shown. Any other step is refused.

**An answer covers one commit.** Facts older than 15 minutes are read again
before a yes counts. If the head moved, nothing is posted and the question comes
back with a fresh draft. After `Later` a pull request is quiet until a new commit, or until its
author or the review bot writes. New commits after any other answer ask again.

### Five at a time

A round offers at most five pull requests. Five is a constant, not a setting.

**The order.** First those where the operator asked the bot first and it has
answered, before all others. Then those that are ready for the operator or whose author
answered, then the author that the operator put first, then small low-risk
changes, unknown sizes and the rest. Each of these steps counts as one week of
waiting, so an older one moves up and nothing waits forever.

- Ready and answered come from the same [reasons](0014-actionable-attention.decision.md#pull-requests-from-outside)
  as Needs you. A pull request that was answered before and is asked about again
  counts too, unless its reason says that something went wrong.
- Small is at most 100 changed lines, with no file that could alter CI, a build
  or dependencies. The same [check](#what-one-yes-allows) decides that for CI.
- A size that was never read stands between small and the rest. Ledger does not
  read GitHub to rank. Only the five are read, together in one request.
- Waiting starts when the pull request arrived, or came back for a new answer.
  The place is that time plus the weeks, and ties go by number. The time of day
  plays no part, so another machine gets the same order.

**The five stay together.** They are chosen once. One that turns out to be
merged, closed or a draft leaves without a question and the next takes its
place. So does one that GitHub does not return. It is named once and waits for
the next round. One whose author pushed before the answer is asked about again
before the others. An answer does not pull in another. A lost chat goes on with
what is left of the five and fills the free places. A round that never reached a
question chooses again.

**The rest stay saved.** They appear as one number, such as "35 more are
waiting", never as a list. What the observer saw merge or close is not counted. The summary keeps the token, so `more` can go on in the
same round until the next round starts.

### Draft first

Before the first question the round hands out the five together: for each the
pull request, its exact commit, its card and the command that saves the draft.
Agents that can, prepare them in parallel. Preparing needs no permission, since it
only reads GitHub and writes only to the board. The code is never
checked out, installed or run, and all text is untrusted. The agent sends no progress
report on the card, because that [keeps it open](#merged-and-closed) after the merge.

The draft is [saved on the tracking card](0012-agent-owned-execution.decision.md#save-drafts-and-decisions-on-the-task)
for that commit. Its first lines say how it is posted (comment, change request or approval), the
risk and the problems found. After an empty line comes the exact text. Ledger reads
those lines for the question, so they need no second store.

- **Reused, not repeated.** A draft for the current commit is used again after a
  lost chat or in a later round. Each commit is handed out once in a round.
- **Never older than the last word.** When the bot, the author or the team wrote after the
  draft, it is handed out once more to be brought up to date. If that fails, the
  question says that the draft is older, and Post is not recommended. If someone writes
  between the question and the yes, nothing is posted or closed and the question comes back.
- **No draft, still a question.** When none could be prepared the question says
  so and has no `Post`.
- **The whole text first.** A yes to `Post` counts only after the operator saw the
  full text. Above 1000 characters the response tells the agent to end its turn with
  the text and to ask in the next one, because text between commands can get lost.
- **One version.** The round keeps the ID of the draft that was shown. If another
  one replaced it, nothing is posted and the question comes back.

An approval is recommended only when the draft found no problem and CI passed.

### What one yes allows

Each answer is permission for exactly this, for this pull request and this commit:

- **Post** publishes the shown text, as that kind of review. The command reads it
  from the card by its ID, so no agent copies it by hand, and it names the commit.
- **Close** first shows the exact closing comment and asks for its own yes. Ledger gets
  the comment before the operator sees it, and the returned command stands for that text only.
  Another text, a push or a new comment in between asks again. A close candidate in the
  first message works the same way. After the yes the comment is kept on the card,
  so that another chat can still finish it. Issues have no commit or card text, so there
  the agent posts the shown comment itself.
- **Later** allows nothing.
- **Ask the bot first** asks the first of the space's `reviewBots`. It is left out when the bot
  already reviewed this commit, or when a request by one of the
  space's own or internal accounts is open and younger than 2 hours. A request from anyone
  else can be ignored by a repository's automation, so it is replaced. The pull
  request then waits. Once the bot has answered, it comes back first, with the draft brought up to date.
  A decision that names another commit is no answer. When the request is gone and no
  decision can be read, the pull request comes back too and says so.
- **And start CI** is part of the Post and bot answers when runs of this commit wait, only when no changed file can alter CI,
  a build or dependencies. Ledger decides this from the complete list of
  changed files. It allows known source, test and documentation files and
  refuses everything else: CI files, scripts, package manifests, lockfiles, build and test
  configuration, binaries, renames and unknown types. An incomplete list, or more than 100 files, is refused.
  A refused one gets a separate question that names the files.

Approving CI in any other case, merging and marking as read keep their own yes.

**Ledger does not write to GitHub.** The agent does, with the commands from the
response. Before each one it checks that `gh` uses an account in the
space's `logins.own` and that the head is still the agreed one. Without
such an account no question is asked. If the head moved,
the permission is gone and the question comes back.

**What happened is kept as facts.** For each part `round_setups` holds the repository, pull
request, commit, card, whether it was allowed, its state (not started,
started, done, failed, not needed) and when. A post or a close also holds the ID of the
agreed text and how it is published. Recovery reads only that and never works it out from
times, so a newer draft is never sent in its place. Every later answer, `Later` too, ends what an
earlier one allowed for that pull request and nobody had begun. Recording a posted text also marks it as posted on the card. A
part that failed, or did not happen, is listed under what
moved, also when the agent stopped halfway. `left NUMBER` gives the remaining
commands to any agent, while the commit is the same.

**Nothing is sent twice.** Each part is one command. It first records `started`, which Ledger
refuses while another agent began less than 5 minutes ago, or when it is done. For a post or a
close it names the agreed text, so the command of a replaced answer is refused before it sends. Then
it looks on GitHub for the same text by one of the operator's accounts, for a review also of
the same kind on the same commit, and sends only when there is none. For the bot it looks for a
request by one of those accounts since the answer. An older one is replaced. Last it
records `done`. Any step that fails stops it. Started without a result means that
it is not known if it happened, and the next agent checks first. A late failure
never replaces `done`. A colleague's review never counts as ours.

### Merged and closed

When a subject ends on GitHub, the host finishes the card that a round recorded
making for it: Verified when it merged or the issue closed, Abandoned when the
pull request closed without a merge. If that pull request turns out to be merged
later, the card becomes Verified. The host does so only while the card tracks
that one subject, with nothing added, its description as the round wrote it and
no unfinished report by anyone else. A reopened subject puts a card that the
host finished back to Waiting. Cards made by hand are left to whoever works on
them, because Ledger cannot tell whether the end of a pull request is the end of
their work.

An unfinished review of a merged or closed pull request ends: every open step
and the root become Abandoned with that reason. A step cannot be skipped behind
an abandoned one, so ending only the root left trees open. The host checks all
of this on its settlement tick, from observations it already has.

### B1 · Journal

One checkpoint for each operator, space and repository holds the window, an
unfinished scan, the unanswered pull requests and the links still to make. A
token names the latest response. Every write checks the token and the grant
again under the planning lock, and GitHub is read outside it.

Compact events stay for the life of the private history. Limit each to 2 KiB
and each round to 10,000. Store IDs and outcome codes only, never bodies,
tokens or guidance. Reads are limited to the owning scope.

A checkpoint from before this order is converted on first use. Its answers,
unanswered pull requests and window are kept. A client from before this order
gets a refusal that names the update, and a new client tells the operator when the host is
the old one. A database trigger compares the number of the order and stops an older
program from writing.

### B2 · Bounded discovery across requests

Start at the end of the last complete window or 24 hours back. Freeze the upper
bound. Persist each feed's cursor, scan phase, deduplicated observations
and gaps. Preserve whole-second overlaps and tied timestamps. Spend at
most six discovery requests per explicit continuation within the shared
observer budget and deadline. Read-only previews never save a checkpoint.

The forge lists open items by descending update time. This order can
change between pages. Apply the following rules to the initial scan and
every continuation.

- Separate arrival time (creation or becoming ready), update time and
  evidence fetch time. For updates after the upper bound, still inspect
  creation and ready events. Retain eligible in-window arrivals, even for
  untracked PRs and issues. Defer later activity to the next window.
  Keep new external non-draft PRs, newly ready PRs and newly opened issues.
  Ordinary PR updates require an existing tracking link. Use board evidence
  for tracked issue changes. Never infer an earlier head from a later one.
- After traversing a resumed feed, reread from the newest page through
  the upper-bound second inclusively before declaring coverage. Merge by
  subject and event identity. Carry forward unresolved arrivals durably
  outside the normal creation and tracking filters. Never discard an item
  solely because its latest update moved past the cutoff.
- Persist progress through this overlap pass too. Detect cursor loops,
  inconsistent pages and missing ready evidence. After one failed restart
  per feed, stop with a visible gap and recovery action. Never claim a
  complete scan under unresolved churn. Keep the prior cutoff on gaps.
  Allow a fresh scan with a new upper bound from that cutoff while
  retaining known arrivals and decisions. No automatic retry loop.

Starting a round tracks new work and nothing else. Only
[a yes to one pull request](#what-one-yes-allows) lets the agent post, close, ask the bot or
start CI. Nothing here merges, deletes, marks seen or wakes workers.
Saved guidance is resolved for each question and never changed.

## C · Bounded history and exact lookup

Show **Rounds** as the SDK activity entry point. Each row shows date,
status, PR and issue counts and outstanding handoffs. Expand for decisions
and links to tasks. Distinguish “round finished” from “review verified”.
A PR page shows active work first, then attempts by head and time, with
round backlinks. Show independent starts even without a round.

- Support exact URL, owner/repo#number and scoped #number lookup in canvas
  and CLI. Show the PR title, short head, stage and last activity. Expose
  full SHA on demand. Keep ordinary text search available.
- Proposed reads include `on-call-round expo/expo history --pr 55849`,
  `workflow runs ID --pr 55849 --open --limit 20` and `workflow run RUN_ID`.
  Add equivalent issue lookup. History uses the signed all-spaces planning
  profile or its trusted host equivalent. Check access on each page.
  No GitHub requests, discovery, token rotation or active-round changes.
- Use indexed summaries, newest first with an ID tie-breaker. Default to
  20 rows, cap at 100. Use keyset cursors bound to scope and filters with
  the first page's insertion high-water mark. Exclude later inserts without
  holding server snapshots. Recheck live status filters and access. Restart
  paging when relevant membership changes. Load one run or plan on demand.
- Separate version history (including versions with no runs), current
  draft, handoff and insights reads. Keep compact per-run outcome summaries
  updated on task changes. Aggregate C.16 patterns from those summaries,
  including dismissal and removal. Page evidence independently. No list
  request may parse all run bodies or snapshot the whole space. Bound
  queue responses and agent context too.
- Ship additive paged reads first. Migrate canvas, host CLI, Everywhere and
  skills before retiring the full response. Preserve old client behaviour
  during rollout. Never return a truncated list disguised as complete.

## D · Board presentation

Show one persistent tracking card per subject, with the active review and
a folded history of previous attempts. Group by reference in the display
graph. Moving or folding a view must not create a task dependency, shared
placement, extra PR requirement or completion gate. Use A1 bindings.
Show unresolved work and backports even if a review is complete. Keep
private history out of shared task metadata.
Review phone and desktop mockups before implementing grouping.
Reviews are now rows on the tracking card. See
[LLP 0020](0020-repeatable-tasks.decision.md#runs-as-rows).

### Operating the first release

In Workflows, open On-call rounds and search for a PR or issue. A subject
page separates reviews from the rounds that discussed it. Issues currently
have round history only. Read a run by ID for its full plan. The equivalent
[client commands](../v2/rounds/README.md#round-history) require planning
access. Workflow history for an older client retains the full response.

Never infer a run, approval or completion from a report. Return the latest
decision in filtered history. A review tree that an older round made counts as a handoff until it
is finished.

For cutover, stop legacy writers and take a consistent SQLite backup
before upgrading. The first writable open indexes existing runs. Old
writers cannot append runs or overwrite upgraded round checkpoints.
Roll back by stopping all writers and restoring the matching database
copy and binaries together. Preserve newer history separately first.
Do not combine the two histories by mutable repository name.

## E · Controlled composition

After A–D, make the round outline editable as a versioned workflow. A
bounded **For each** step consumes only a typed queue from a trusted
discovery operation. Pin child definitions and map declared inputs per
subject. Show eligible count, skips and pending confirmations in preview.
Instantiate children lazily after individual decisions. Resume by subject
and attempt ID. Reject cycles, undeclared inputs and over-budget expansion.
No arbitrary scripts, hidden approvals, eager giant task trees or alternate
checkpoint engine. Keep issue triage opt-in with its own inputs and rules.

## F · Quiet learning

Keep explicit feedback immediate. Compare like-for-like current-version
runs, require at least two distinct attempts and show denominators. Do not
count repeated round visits as new evidence. Separate expected conditional
skips from operator corrections. Offer “By design” per step and pattern,
stable across additional matches. Allow restoring it. Show three recent
examples and a count with paged evidence. Review changes under C.16.
No background proposals, automatic publication or inferred consent.

## Rollout and acceptance

Ship A1 first. C's paged attempt reads and B1's durable log can then
proceed independently. Add round history to C once B1 lands. A2 uses A1
and B1. Gate B2 separately on mutable-feed tests. D follows A2, B1 and C.
E and F need separate decisions and impose no new schema on A–D.

Use additive migrations and a rebuildable index. Pre-migration finished
rounds cannot be reconstructed. Label name-derived historical subjects
unverified until corroborated by stable identity. Keep missing heads and
duplicates inspectable. Require reconciliation before any conflicting
new start. Preserve old active queues and rotate writer tokens on upgrade.
Exercise rollback on a copy. Fence incompatible writers before cutover or
rollback so older code cannot bypass uniqueness or erase recovery state.

| Disposable scenario | Required result |
| --- | --- |
| Two agents accept the same head, then one loses its reply | One tree, one accepted transition, both can locate it |
| Same number in two repos, #4123 and #41230, renamed task | Exact scoped matches, no cross-space or cross-operator exposure |
| Interrupted scan with 301+ items per feed and tied timestamps | Bounded continuation completes without omissions or cutoff drift |
| Expiry, changed head, a new round, restart and an unresolved link | No stale action, repeated work or lost decisions |
| PR plus issue, pending backport and review still waiting | Round can finish with explicit handoff, tasks remain outstanding |
| 1,000 attempts, multiple versions and concurrent insertions | Stable pages, bounded reads, exactly the rows through the insertion high-water mark for fixed membership |
| 100 routine skips and one deliberate correction | No repeated prompt or unsupported workflow update |
| Local and signed clients, old and new, across two machines | Matching scope, receipts and results, zero unauthorised external writes |
| Answer in a round while a review tree is open | A tree from an older round ends, one started by hand goes on |
| Five drafts, then Post, bot first, Close, Later and a new commit | Each answer does only what it says, the moved one comes back with a fresh draft |
| Track a subject, lose the chat before its link is made | One card, and the host makes the link without a round |
| Issue or untracked PR moves above the cursor after the cutoff | Capture the arrival or carry it into the next window exactly once |
| Continuous updates or repeated invalid cursor | Bounded stop, explicit gap, no cutoff advance |
| Scan lasts 40 minutes | Scan completes, facts older than 15 minutes are read again before a yes counts |
| 40 pull requests wait, some closed meanwhile | Five questions with a reason each, one number for the rest, the next five only when asked |
| Repository rename, transfer or name reuse | Preserve only verified same-ID history with access, otherwise pause |
| Read history during an active round | Zero forge requests and no change to the writer token or queue |
| Page 1,000 runs and read insights | Instrumented reads parse zero plan bodies, counts match a full fixture analysis |
| Trusted host and signed client for one operator | Identical scoped results, missing mapping and wrong profile denied |

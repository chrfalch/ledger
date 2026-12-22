# LLP 0021: On-call rounds and review history

**Type:** Plan
**Status:** B.21 A–D implemented on branch, E–F proposed
**Date:** 2026-12-21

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
  references, a removed placement or missing evidence, show a reconciliation
  choice before attaching or restoring anything. Retain the existing batch
  preview and explicit consent for new cards. Never infer from title text.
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

A unique unverified legacy review on the same name, PR and head needs
explicit operator confirmation of its run, task and repository identity.
Adoption records a separate binding and preserves the immutable run.
Never adopt from notes or ambiguous evidence. Mixed history keeps old
rows marked unverified. An untracked signal may use one later typed
link in the same space with matching stable ID, number and fresh head.

### A2 · Offers

| Observation | Decision |
| --- | --- |
| Same head, open attempt | Resume or Skip. Resume retains the original version and task IDs. |
| Same head, terminal attempt | Show outcome and new activity. A comment never reopens work. Offer an explicit re-review only on request. |
| Changed head | Offer Workflow or Skip after rechecking eligibility. Keep earlier findings available. Never transfer approvals. |
| Existing attempts conflict | Pause the item for reconciliation. Never guess which attempt to continue. |

Missing roots allow Park or Skip. Restore the original placement and
re-offer locally with a new token. A terminal superseded review permits
explicit re-review. Repeated cancellation retains unfinished recoveries,
including active reviews and subjects absent from the current feed.
Inventory gaps must
leave cancellation available without authorizing a new review.

Mark a previous head superseded separately from completion. Keep its
unfinished work inspectable. A skip changes only the round disposition.

- Example: Monday accepts #55849 at head A. Tuesday's comment points to the
  same review if requested. Wednesday's head B gets a new offer. Searching
  the PR returns one subject with both attempts. Searching Monday returns
  its original decision, even if the review finished Wednesday.

## B · Durable rounds

One active round per operator, space and repository. Give it a stable ID
separate from the rotating writer token. Record the discovery window,
repository identity, pinned definitions and append-only events for offers,
additions, link outcomes, skips, starts, resumes, handoffs, cancellation and
finish. Reference attempts by ID. Keep event identity, timestamps and
outcomes, never credentials, raw tokens, private guidance or forge bodies.
Commit each transition and its log together. Stale writers fail. Resume a
frozen queue on another machine without another discovery scan.

### B1 · Journal and recovery

Retain compact events for the life of the private history. Restrict reads
to the owning scope. Retirement preserves this history. Remove it only
through explicit deletion of that private history. Limit each event to 2 KiB and each round to
10,000 events as initial limits. Store IDs and outcome codes only. Keep
titles (200 characters) and handles (128 characters) in the active queue
only, resolve current labels on read, and discard transient payloads on
finish or cancel. Reserve a final closure event. At capacity pause safely,
allow cancellation and preserve progress for a successor round. Never
truncate silently. Do not duplicate plans in the log.

1. **Discover.** Keep today's single-scan limit until B2 passes its tests.
   Preserve the existing SDK author order. Configurable priority is deferred.
2. **Reconcile.** Persist pending registration by scoped subject and tracking
   task in the same transaction as card creation. On reopen consult that
   record before classifying an item as new, even outside the next scan.
   Recheck access, placement and typed links. Retry the same registration
   idempotently, or reconcile conflicts explicitly. Cancel never erases
   this record. Clear it only after verified linking or explicit resolution.
   Bind additions to a reviewed batch. Refresh stale rows separately and
   reconfirm changed batches. Never repeat accepted writes.
3. **Decide.** Show one PR at a time with full URL, triage evidence, current
   head, prior attempt and pinned steps. Preserve Workflow / Skip or Resume /
   Skip. Each decision covers the PR's earlier events at that head, so handled
   news leaves the unread list. While working, return the run's next steps
   instead of raising unread marks for them. Issues are tracked and handed over separately until an issue
   workflow is configured. Skip applies to the observed item only. Reuse it
   on recovery for the same observation, never silently skip a changed item.
4. **Refresh evidence.** Age each observation from its actual fetch time,
   never the round cutoff. Require evidence no older than 15 minutes for
   additions and review starts, respecting stricter existing guards. Prefer
   current observer evidence. Batch stale subjects within the shared host
   budget, with at most six additional refresh requests per round, including
   retries. A continuation never resets this allowance. No per-item polling. Fetch outside the transaction. Inside it
   recheck the token, grant, identity, freshness, eligibility, head and
   pinned definition against newer evidence. Invalidate only the affected
   offer on mismatch. A changed definition needs a new version choice for
   future starts. Never silently upgrade a run. If the budget is exhausted,
   park affected items for fresh evidence or explicit carry-forward.
5. **Finish.** One active offer at a time. `done` may record a handoff to an
   unfinished task. It advances the queue without verifying the tree. Park
   a blocked item explicitly to continue with later items, then revisit it
   before finish or persist a subject-specific carry-forward with reason
   and next action. Surface carried items next round regardless of timestamps.
   Require all items accounted for and registrations resolved. Only finish
   advances the cutoff to the frozen upper bound. Cancel keeps the log,
   created work and pending links, leaves coverage unchanged and invalidates
   outstanding tokens. Reopen reconciles against those records.

### B2 · Bounded discovery across requests

Start at the last successful cutoff or 24 hours back. Freeze the upper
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

Starting the round grants no permission to add tasks, run CI, invoke a bot,
post reviews, merge, delete, mark seen or wake workers. Keep separate
confirmations and digest checks. Resolve current guidance at response time.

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

When upgrading an active checkpoint, rejoin typed tracking links for PRs
and issues before offering work. Record known dispositions as legacy events
at import time. Never infer a run, approval or completion from a report.
Show recent visible tracking notes and fresh matching-head evidence before
asking. Reopening an upgraded offer retains the choices. The approval policy
takes precedence over earlier wording about bot requests. Return the latest
decision in filtered history and count issue referrals separately from open
review handoffs.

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
| Expiry, changed head, cancellation, restart and an unresolved link | No stale action, repeated work or lost decisions |
| PR plus issue, pending backport and review still waiting | Round can finish with explicit handoff, tasks remain outstanding |
| 1,000 attempts, multiple versions and concurrent insertions | Stable pages, bounded reads, exactly the rows through the insertion high-water mark for fixed membership |
| 100 routine skips and one deliberate correction | No repeated prompt or unsupported workflow update |
| Local and signed clients, old and new, across two machines | Matching scope, receipts and results, zero unauthorised external writes |
| Accept, cancel, reopen, then start the same reviewer directly | Resume the same tree on both paths, no inherited authorisation |
| Add a card, cancel before linking, reopen | One card, one recoverable registration, no conflict loop |
| Issue or untracked PR moves above the cursor after the cutoff | Capture the arrival or carry it into the next window exactly once |
| Continuous updates or repeated invalid cursor | Bounded stop, explicit gap, no cutoff advance |
| Scan lasts 40 minutes | Fresh observations usable, at most six extra refresh calls, blocked items can be parked |
| Repository rename, transfer or name reuse | Preserve only verified same-ID history with access, otherwise pause |
| Read history during an active round | Zero forge requests and no change to the writer token or queue |
| Page 1,000 runs and read insights | Instrumented reads parse zero plan bodies, counts match a full fixture analysis |
| Trusted host and signed client for one operator | Identical scoped results, missing mapping and wrong profile denied |

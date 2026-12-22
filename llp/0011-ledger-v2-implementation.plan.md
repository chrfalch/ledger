# LLP 0011: Ledger v2 development and qualification

**Type:** Plan
**Status:** Draft
**Date:** 2026-12-16
**Updated:** 2026-12-22
**Related:** LLP 0002, LLP 0008, LLP 0009, LLP 0010, LLP 0012

## Development roadmap

[LLP 0012](0012-agent-owned-execution.decision.md) assigns delegation and
session control to the orchestrator. Ledger records intent, validates
reservations and reconciles evidence. Earlier experiments below do not
require a launch adapter, session manager, wake service or automatic
retry loop for v2. Keep their safety checks for applicable actions.

Use the four parent tasks in **Ledger v2 development** for current priorities.
Read A through D as the default order of investment. These letters do not
create dependencies, grant permission or require finishing a whole tree
before an independent task can proceed. Keep UI work parallel. A task on
another space or a successful fixture is insufficient evidence of delivery.

The stable parent IDs are `roadmap-A` through `roadmap-D`. Existing E cards
keep their IDs and history. A dotted number such as D.1 means a roadmap
child (`roadmap-D1`). Undotted D1, C1 and other pilot codes below retain
their original meanings. Keep the experiments as evidence and link to them
from current tasks instead of reopening a completed rehearsal.

### A quiet on-call round · Disposable trial

[Trial results and release gaps](../docs/ledger-v2-quiet-batch-2026-12-20.md)
cover the fixture implementation and development board tasks. Live activation
requires separate approval.

**First demonstration.** From an unrelated project, ask for one on-call
round. Switch agents halfway through. The second agent should know which
items are left, why a task is waiting and which decision needs an answer.
Use disposable data first. The tasks below do not enrol a tree or authorise a release.

| Order | Parallel work | Exit evidence |
| --- | --- | --- |
| 1 | B.13.1 defines the round. D.17a inventories available task evidence. C.8.5 tests interaction paths. | One shared intent and consent matrix, with real sources and explicit gaps. |
| 2 | B.13.2 discovery and B.13.3 reconciliation use the same frozen fixture. C.10 reviews approved outcomes independently. D.18 inventories provider signals. | Restartable queue, one writer, bounded reads, no unsolicited suggestions. |
| 3 | B.13.4–5 combine the queue and handover. D.17b proceeds only with authenticated owner evidence. | Repeat the demonstration in both directions with fresh agents. Record gaps per harness. |
| 4 | Consolidate the proven slices. | Reproducible release evidence and a tested rollback. Keep unqualified capabilities disabled. |

**Conversation evidence and interruption tests.** The operator asked why
work stopped inside an agreed mandate, explicitly paused another task
without parking it, named a machine before launch and rejected a second
notification inbox. In SDK duty the operator narrowed the decision to two
choices and later asked to revisit just one PR. Treat these as regression
cases. They convey no standing authority to start work or save settings.

| Situation | Expected behaviour |
| --- | --- |
| Status, space change, refresh, worker completion or ordinary wrap-up | No optional question, badge or automatic wake. Surface current evidence in the existing task and log. Continue eligible work under the active mandate. |
| One local decision, or a pause | Hold only affected work. Continue independent work if authorised. A tree-wide pause stops admission. Never infer parking, skip, acknowledgement or permission to resume. |
| One eligible PR, then a retry or another agent | One owner presents Workflow / Skip once. Skip advances this round and leaves the item unread. Dismissal or silence leaves it pending. No CI, reviewer request or repeat prompt. |
| Explicitly ask again about A after skipping A and B | Revalidate A and its current head. Offer A once. Leave B alone. Head drift invalidates old approval and does not itself prompt. |
| Long explanation on a phone | Discuss first. Wait for readiness, then ask one self-contained question. Test dismissal and numbered fallback without repeating a choice across devices. |
| “Improve this workflow” versus “review this PR” | Compare on the first request only. No learning prompt on the second. Never append a save question to Workflow / Skip. |

Count unsolicited questions, duplicate prompts, avoidable restarts and
missed required decisions separately per invocation. Require zero of each
in deterministic cases. Record necessary approvals separately. A silent
agent that skips required decisions fails. Use synthetic traces or approved
summaries, never copied transcripts.

### Ledger Everywhere · Deployment milestone

The [Everywhere tree](https://mac-mini-m5-pro-1.tail0e98ab.ts.net:8444/#ledger-v2?task=everywhere)
supports A through D. Use the [release instructions](../v2/everywhere/README.md).

- EW.1 and EW.2 deliver a portable GET-only reader and an on-demand
  skill. Keep startup silent and leave SQLite on M5 Pro 1.
- EW.3 and EW.4 verify one-command installation, local diagnostics,
  denied access, updates and rollback in disposable homes.
- EW.5 qualifies fresh Codex and Claude sessions on M5 Pro 2 using the
  [same prompts and evidence](../v2/everywhere/PILOT.md). A successful
  HTTP request alone cannot qualify skill discovery or continuation.
- EW.6 verifies scoped planning edits, revocation and revision checks.
  Confirm that a planning grant cannot start work or approve delivery.
  The trusted M5 Pro 2 planning pilot may sign a rename, checklist addition
  or child creation for an explicitly selected task in its granted space.
  Carry out clear instructions directly. Resolve ambiguity and obtain any
  needed confirmation in conversation. Retry the same draft after uncertainty.
  An expiring installation grant does not prove per-session identity, human
  approval or authority to launch workers.
- EW.7 stages read-only adoption per trusted host after EW.5. Retain the
  local route on any host that cannot reach the authenticated endpoint.
  Leave the previous Mac mini untouched.
- EW.8 resolves a space by exact ID or unique title for one command.
  A read never changes another session’s default space or selection.
- EW.9 adds a separately granted signed batch for a selected subtree.
  Validate resolved targets and both endpoints of dependencies, preserve
  revision guards and retry the same receipt after a lost reply. Keep new
  independent roots and cross-space placement changes on the trusted host
  during the single-space pilot.
- After the pilot, all four trusted machines have the same planning rights
  across current and future spaces. Remote commands reuse the host planner
  with a separate revocable installation key per machine. A named task or
  space can be edited without an open browser. Requests about a selection
  still require a numbered canvas. Keep execution, delegation and merging
  separate. Test stale revisions, key revocation and independent root creation.

- [Canvas addressing](https://mac-mini-m5-pro-1.tail0e98ab.ts.net:8444/#ledger-v2?task=item-2d791f50c4f8e36fcd1e0b5c5fc3318c)
  isolates two tabs on the same space. Verify reload, duplication, mobile
  selection, one-tab navigation, inactivity, number reuse and stale drafts.
  Keep targeting optional for ordinary task reads and mandatory for view
  commands and selection. Require no harness-specific connection.

### A · Everyday Ledger

- **E7** starts from the [E6 trial](../v2/continuation/trial/README.md).
  Resume a real task from a fresh conversation without coaching. Verify
  inherited restrictions, missing information and the next safe action.
  A recap must leave execution idle.
- **E8** relays a change across a parent with Expo and React Native
  deliveries. Verify one owner, acknowledgement, unanswered questions,
  operator-selected succession and rejection of writes by the former owner.
  Exercise LLP 0012 conversational confirmation, cancellation, stale
  proposals, competing successors and lost replies with no extra authority.
- **A.3** offers Quick Work, handles cancellation, isolates the build and
  asks before turning a small fix into tracked work. Offer E9 separately.
- **E11** qualifies stock React Native CI inputs and a full iOS build.
  Check checkout-local outputs and preview cleanup before approval. See
  [current build coverage](../v2/worktrees/README.md).

Keep placement advice separate from the agent’s decision to delegate.
The existing recommendation card is linked from A and D.1. No harness
adapter is required for ordinary planning. The orchestrator can use any
harness. Keep provider probes optional and separate from scheduling.
Rank hosts using machine evidence alone. A worker proposal also requires
an explicit provider, verified binding, fresh capacity and budget. Never
infer a worker account from the orchestrator. Test with an unfamiliar
provider, mixed parent and child providers, and no provider installed.
Missing usage leaves an attributed attempt with unknown coverage.

#### A.9 · Organise spaces as a tree

Follow [LLP 0013](0013-space-hierarchy.decision.md). Start with the storage contract. Navigation, editing and client support can then proceed independently.

- **A.9.1 · Store and validate space parents.** Preserve old spaces, prevent cycles, handle removal and restore, test revision guards and replay.
- **A.9.2 · Navigate branches on desktop and phone.** Expand independently, search and reveal active paths, retain unread indicators and keyboard access.
- **A.9.3 · Create and move subspaces.** Select a parent on creation or edit, exclude descendants and support moving back to the root. Show paths when sharing.
- **A.9.4 · Expose hierarchy to local and signed agents.** Include parent IDs in directory and space views. Document mutation and lookup with dry-run coverage.
- **A.9.5 · Qualify the tree and open a PR.** Run core and canvas checks on disposable data, preserve existing boards and submit a pull request against main. Track its merge on A.9.5 under LLP 0012. Keep delivery Waiting until the merge is confirmed and checked. Merge and deployment require separate approval.

#### A.10 · Trace tasks to LLP documents

Follow [LLP 0016](0016-task-llp-references.decision.md). Agree on the
reference format first. Build the following in parallel, then qualify together.

- **A.10.1** Resolve direct and inherited documents within the current space.
- **A.10.2** Show compact links on cards and editable, attributed references in details.
- **A.10.3** Return references to agents and flag missing links at handoff.
- **A.10.4** Backfill documented branches and verify local, signed and canvas reads.

#### A.11 · Separate the display graph from task state

Follow [LLP 0019](0019-display-graph.decision.md).

- **A.11.1** Project measured nodes and typed relations, isolate the packer.
- **A.11.2** Compare ELK Layered on the same geometry inputs.
- **A.11.3** Build seven reusable graph examples for agents and tests.
- **A.11.4** Prototype inline deliveries alongside checklist rows.
- **A.11.5** Qualify both layouts, interactions and visual examples.

#### A.12 · Show what has to wait

Follow [LLP 0019](0019-display-graph.decision.md#a12--show-what-has-to-wait).

- **A.12.1** Project shared ownership, forward arrows and collapsed endpoints.
- **A.12.2** Pack contained deliveries, forks and joins.
- **A.12.3** Render rich cards, folded summaries and interactive edges.
- **A.12.4** Exercise shared and mixed examples on phone and desktop.
- **A.12.5** Qualify the integrated board and reconcile the task tree.

#### A.13 · Preserve completed delivery chains

Follow [LLP 0019](0019-display-graph.decision.md#a13--preserve-completed-delivery-chains).

- **A.13.1** Keep exact delivery nodes and centre compact graphs.
- **A.13.2** Render compact outcomes and preserve detailed evidence.
- **A.13.3** Keep confirmed merges and publications consistent across reads.
- **A.13.4** Teach the Review Tools delivery pipeline to agents.
- **A.13.5** Verify the completed chain on phone and desktop and reconcile.

#### A.14 · Land cross-task arrows on task boundaries

- **A.14.1** Route incoming delivery arrows to the receiving task and retain exact gate details.
- **A.14.2** Cover sibling tasks, internal chains and shared deliveries in regression tests.
- **A.14.3** Verify Review Tools on phone and desktop and update the examples.

#### A.15 · Model outcomes before drawing the graph

- **A.15.1** Publish the shared modelling guide. Planning and orchestration agree on task boundaries and first-class delivery ownership.
- **A.15.2** Document six reusable graph examples. Examples cover fixes, releases, adoption, parallel work, joins and shared gates.
- **A.15.3** Detect questionable graph structure. Flag redundant paths, suspect nesting and possible invented gates with actionable advice.
- **A.15.4** Include quality findings in tree previews. Local and signed previews agree, roll back, and preserve existing write results.
- **A.15.5** Qualify guidance and planning checks. Check representative examples, agent recall, regression tests and board reconciliation.

### B · Follow-up and waiting

- **E9** follows one standalone PR and one linked PR through changed heads,
  checks, reviews, duplicate events, disconnect and closure without merge.
  Test unfollow, fresh and stale observations, and zero idle agent calls.
- **B.2** retains the internal event store, replay protection, receipts
  and targeted reads for follow-up across projects. Keep standalone PR
  observations available on request.
- **B.3** joins decisions, delivery evidence and plan changes in the
  timeline. Reconstruct an earlier wait and show which answer released it.
- **B.4** replaces standalone Inbox navigation with changed-task indicators
  per LLP 0009. Test red dots on the chooser, space counts, task cards and
  collapsed parents. Verify one count per affected task across repeated
  comments, shared placements, filters and reconnects. Show linked changes
  in **What's new**. Test opening a task, explicit task and space clears,
  and equivalent agent commands. Preserve unseen arrivals during a clear.
  Verify no answer, status change, publication, launch or merge follows.
- **B.5** lets the operator select several tasks in one space while the
  sheet edits one task. Test that a fresh agent can retrieve recent events
  for exactly those tasks after their badges clear. Record handled events
  individually, independently of seen receipts. Reject stale selections
  and unanswered questions. Selection never authorises execution.
- **E10** asks before removing a clean, reproducible checkout. Verify a
  pushed pin, stopped writers, retained evidence and safe reconstruction.
  Keep local-only changes, uncertain files and explicit retention overrides.

#### B.8 · PR nodes and external requirements

[Canvas milestone](https://mac-mini-m5-pro-1.tail0e98ab.ts.net:8444/#ledger-v2?task=roadmap-B8)
implements [the PR contract](0009-ledger-v2.rfc.md#pr-nodes-and-external-requirements).
Start the three ready tasks together. After identity and storage settle,
run the agent interface, merge reader and graph rendering in parallel.
Review and checks evidence can progress independently of the merge trial.
Use fixtures until a condition has enough evidence to be offered.

| Task | Deliverable | Depends on |
|---|---|---|
| B.8.1 | Make Waiting blue and reserve green for active work | Ready |
| B.8.2 | Store PR identities and guarded task requirements | Ready |
| B.8.3 | Distinguish container parents from independent work | Ready |
| B.8.4 | Register delivery PRs from any agent | B.8.2 |
| B.8.5 | Evaluate merge evidence and closure without merge | B.8.2 |
| B.8.6 | Draw PR nodes and labelled requirement edges | B.8.2 |
| B.8.7 | Derive Waiting, Blocked and Ready for verification | B.8.3, B.8.5 |
| B.8.8 | Explain PR changes on tasks and in agent reads | B.8.7 |
| B.8.9 | Qualify submitted review and required approvals | B.8.2 |
| B.8.10 | Qualify required checks on the current head | B.8.2 |
| B.8.11 | Rehearse the Siri PR stack and parent rollup | B.8.1, B.8.4, B.8.6, B.8.8 |
| B.8.12 | Verify graph, agents and rollout across machines | B.8.9, B.8.10, B.8.11 |

Recruit an agent to explicitly associate a delivery PR during the trial.
Default to merge. Allow explicit review, approval or checks. Verify a
shared PR across two repositories' tasks and a task with several PRs.
Closing without the required merge must show Blocked, explain the cause
and add a deduplicated **What's new** badge. Clearing the badge cannot
clear the blocker. A reopen re-evaluates the wait. A satisfied requirement
can make the task ready for verification without changing a recorded report.

Use a disposable Siri-AI snapshot first. Keep its three verified children,
four PR tasks and planned docs task. Check the docs prerequisite and parent
intent before deriving Waiting. Include a control with independent parent
work. Verify keyboard and touch access, GitHub iconography, both themes,
unchanged manual layout and no extra agent turns. Require an explicit
conversion preview for existing links. Leave unrelated follows alone.

#### B.9 · Keep tracked pull requests current (batched reads live, streams deferred)

Build on B.8 and E9. Ship a single host observer with a pull-based operator
experience under LLP 0009. Keep the manual check path available throughout.

| Task | Outcome | Depends on |
| --- | --- | --- |
| B.9.1 | Scope active PRs and probe observer access | Ready |
| B.9.2 | Record authoritative PR snapshots and gaps | B.9.1 |
| B.9.3 | Subscribe to GitHub Event Streams (deferred) | B.9.1 |
| B.9.4 | Batch reconciliation and handle overflow | B.9.1 |
| B.9.5 | Run one recoverable observer on the Ledger host | B.9.2, B.9.4 |
| B.9.6 | Keep PR cards and open sheets current | B.9.2 |
| B.9.7 | Verify scale, recovery and a staged rollout | B.9.5, B.9.6 |

Qualify both paths independently. The [GitHub preview](https://docs.github.com/en/integrations/how-tos/using-github-event-streams)
currently limits subscriptions to one PR each, 100 active subscriptions
per principal as documented, and 24 hours per subscription. Recheck at
rollout. The host bot returned 403 on 2026-12-20. Test denied access,
partial capacity, renewal, loss of access and reconnect without replay.
Use simulated streams until eligible. A fallback pass leaves live SSE
unverified. Never depend on T3 credentials or its watch lifecycle.

On 2026-12-20 the disk-backed simulation refreshed 500 quiet PRs six times
each in 120 requests over one hour. The burst hour reached 150 including
30 failed detail reads and still covered every PR. The host refreshed
four Siri-AI drafts with CI and comment metadata for one GraphQL point.
See the [observer runbook](../v2/follow/README.md#host-observer-b9).

For future streams, rehearse 500 tracked PRs plus passive history with clients closed.
Measure idle and burst requests, rate budget, update delay, coverage and
recovery after missed events. Simulate conversation comments, legacy
statuses, multiple suites, force pushes, merge, close and reopen. Assert
no false green, duplicate unread event, lost draft or idle model turn.
Pilot on explicitly selected PRs. Verify stop and rollback preserve
history and manual checks before expanding coverage.

#### B.10–B.12 · GitHub follow-up from any agent

Ledger Everywhere 0.15.0 implements the three paths together. Registration
uses the existing host observer and a signed retry. The observer never
commits a pending task edit by itself. Validate with disposable fixtures
before upgrading the host, then verify clients from unrelated directories.
Keep the real on-call import and any external actions separate. B.9.3
event streams remain deferred.

##### B.10 · Link a PR from any machine

Attach a new GitHub PR from a task in one explicit action. A fresh client and the canvas can link a previously unseen PR, share one observation and safely remove it.

| Task | Deliverable | Depends on | Acceptance check |
| --- | --- | --- | --- |
| B.10.1 | Define the shared GitHub reference contract | Ready | Specify typed URLs and owner/repo#number, stable identity, permissions, operation receipts and safe errors. Reject wrong kinds and unregistered repositories before observation. |
| B.10.2 | Queue and resolve first observations | B.10.1 | Coalesce concurrent requests with the B.9 scheduler. Reuse fresh evidence, persist pending work across restart and respect the existing combined budget and backoff. |
| B.10.3 | Commit guarded tracking and delivery links | B.10.2 | Recheck placement, access, identity, revision and delivery evidence at commit. Test retry, stale base, partial failure and cancellation without orphan follows or duplicate events. |
| B.10.4 | Expose PR linking in Ledger Everywhere | B.10.3 | Add signed link-pr, status and offline schema help. Preview without side effects. Verify tracking, default delivery merge and explicit review, approval and checks from outside a checkout. |
| B.10.5 | Resolve a new PR from the task sheet | B.10.3 | Use the same host path for Add PR. Show pending, retry, tracking or delivery, the next wait reason and unlink. Retain drafts during refresh. |
| B.10.6 | Qualify and roll out PR linking | B.10.4, B.10.5 | Test two machines racing to link one PR, old clients, rollback and last-consumer cleanup. Verify all four clients and both agent skills on disposable tasks. |

##### B.11 · Track GitHub issues on tasks

Give issues their own links, status and change history across spaces. A linked issue can close, reopen and receive updates without changing task completion or granting GitHub write access.

| Task | Deliverable | Depends on | Acceptance check |
| --- | --- | --- | --- |
| B.11.1 | Persist typed issue links and history | B.10.1 | Add versioned issue links and observations. Preserve PR data, enforce kind checks, isolate repositories and support many-to-many links, detach and replay. |
| B.11.2 | Observe issue changes within the shared budget | B.11.1, B.10.2 | Capture title, state, closure reason, reopen, labels, assignees and comment activity. Exercise gaps and mixed PR and issue traffic without a second request allowance. |
| B.11.3 | Link and inspect issues from the CLI | B.11.2, B.10.3 | Support signed link-issue, issue-links, unlink, preview and schema examples. Test repository scope, wrong kind, retry and replay from a remote agent. |
| B.11.4 | Show issues in the flow and task sheet | B.11.2, B.10.5 | Use distinct issue icons, labels, timestamps, one shared node and tracking lines. Support add, remove, refresh and What’s new. Test touch, keyboard, folded parents and stale evidence. |
| B.11.5 | Qualify issue lifecycle and rollout | B.11.3, B.11.4, B.10.6 | Verify close, not planned, reopen, comment, unlink, permission loss and old client compatibility. Confirm tasks remain unchanged and receipts remain scoped. |

##### B.12 · Catch up across a space on demand

Let an agent explain changed tasks across an authorised space without selecting a canvas or running a schedule. A fresh conversation can page through unseen PR and issue updates, inspect one task and leave all receipts intact until explicit acknowledgement.

| Task | Deliverable | Depends on | Acceptance check |
| --- | --- | --- | --- |
| B.12.1 | Project a bounded space change feed | B.10.1 | Reuse task receipts and What’s new. Test stable paging, concurrent arrivals, shared tasks, hidden placements, gaps and revoked access. No GitHub requests on read. |
| B.12.2 | Expose changes and scoped acknowledgement | B.12.1 | Add changes, task drill-down, cursor paging and explicit mark-seen in CLI schemas and skills. Require exact displayed cursors. Test no selection, no startup reads and no automatic clears. |
| B.12.3 | Include issue events in the same feed | B.11.2, B.12.1 | Route issue changes through the same task receipts as PRs. Show source type, references and observed time. Verify shared links do not duplicate task counts. |
| B.12.4 | Rehearse SDK on-call in a disposable space | B.10.6, B.11.5, B.12.2, B.12.3 | Use synthetic tracking PRs, a merge dependency, a backport task and an issue. Verify cross-machine catch-up, mixed-load fairness, draft safety, rollback and zero external writes or agent wakes. |

**Release gates.** Deploy backward-compatible host reads and migrations
before enabling writes. Pilot with disposable fixtures before upgrading
the canvas and clients. Verify M5 Pro 1, M5 Pro 2, Mini M4 and MacBook,
including discovery from unrelated projects in Claude and Codex. Simulate
500 mixed references, restarts, competing links and quota exhaustion.
Compare request counts, points and oldest due time with B.9. Stop on any
access leak, unexpected external action, duplicate receipt or starvation.
Disable new registrations first for rollback, drain or cancel pending
operations and retain journal data and existing PR links. A real on-call
migration needs a separate operator request.

#### B.13 · Run one SDK on-call round from any project (proposed)

B.10–12 cover known references and unseen changes. C.7 covers one PR.
The missing work is discovery, a resumable queue and a portable trigger.
Use the [round contract](0009-ledger-v2.rfc.md#workflows-resource-limits-and-measurement).
Keep B.9.3 event streams deferred.

1. **B.13.1 · Resolve intent and scope.** Expose the phrase “on-call round”
   through shared skill discovery and a proposed portable CLI preview.
   Distinguish a new round, resume, read-only catch-up and one PR.
   For a missing or ambiguous definition show the missing choices together.
   Resolve repository, external-author policy, first cutoff and destination
   parent before discovery. Never guess from the checkout. Confirm the
   exact definition before persistence. Use the existing space and links.
2. **B.13.2 · Discover within a budget.** Page B.12 changes. Independently
   find new open external non-draft PRs and new issues, excluding PRs from
   issue results. Include older drafts becoming ready. Freeze an upper
   bound, overlap boundary timestamps, deduplicate by repository ID, kind,
   number and event identity. Carry excluded drafts forward for readiness
   checks. Use B.9 batching, shared budget, cached observations and backoff.
   On gaps, clock uncertainty or rate limits report partial coverage and
   preserve the last safe position. No per-item polling or scheduled rounds.
3. **B.13.3 · Reconcile board additions.** Match existing typed links first.
   Flag ambiguous or passive matches. Preview additions and skips as one
   bounded batch. Require authority for the exact destination and edits.
   Recheck revisions and eligibility before writing. Split by encoded UTF-8
   request bytes including the signed envelope, within 16 KiB per planning
   request. Reject an oversized singleton visibly. Keep stable per-item
   operation IDs and reconcile lost replies before retrying create or link.
   Resume an unfinished link without creating another task.
4. **B.13.4 · Work one item at a time.** Draft SDK-specific defaults for
   operator review include juliusmarminge first, then stable time and number
   order, full URLs and triage figures with source and observation time.
   Distinguish expo-bot estimates, diff size and check results. Show unknown
   when absent. A dismissed review alone proves neither approval nor a
   screenshot reminder. Only suggest closure for confirmed external PRs.
   Keep issues separate from PR decisions. Use the two-choice interaction
   above. Requesting expo-bot, starting or approving CI, posting, closing,
   merging and marking displayed updates seen each need separate authority.
5. **B.13.5 · Rehearse handover.** Use 21+ unseen changes, tied timestamps,
   an older draft becoming ready, internal and unknown authors, a PR in
   issue results, a shared task, concurrent rounds, a changed head, a
   rate-limited page and a lost write reply. Switch Claude and Codex across
   machines after partial work. Test read-only recall before an approved
   transfer, then reject old-owner writes, prompts and pending answers.
   Assert identical remaining IDs and order,
   zero duplicate tasks or questions, no missed eligible arrivals, no badge
   clears and no GitHub writes. Repeat with a skipped PR still unread.
   Expect zero new tasks or prompts for unchanged evidence. A later
   arrival belongs to the next window. Record request counts and budget
   exhaustion. Verify the same contract from a plain shell.

The sample ordering and filters are proposed for this round only. A live
pilot requires a separate decision. Disable the trigger to stop new runs,
retain the checkpoint and leave existing tasks and receipts intact.

#### B.14 · Preview an on-call round from a fresh session

The first connected slice stops at a read-only summary. It requires a
space, one of its registered repositories and a UTC cutoff. The operator
can supply those together. A missing scope is a question, never a reason
to scan unrelated spaces or infer the previous round from a checkout.

1. **B.14.1** reads GitHub in bounded pages, including older drafts
   becoming ready. Use the observer's existing budget and pauses. Count
   unknown authors separately and exclude them from the external PR queue.
2. **B.14.2** reads space-wide unread evidence independently of new arrivals.
   Match repository ID, kind and number. Preserve ambiguity, stale evidence,
   folded references and passive mentions without creating links.
3. **B.14.3** requires the operator route and checks repository registration
   before and after discovery. Coalesce identical reads for up to a minute
   while rebuilding board matches. Partial results carry explicit gaps.
4. **B.14.4** exposes the preview in Ledger Everywhere 0.18.0 and the
   shared skill. A normal review or session startup does no discovery.
5. **B.14.5** checks the client through the HTTP server with disposable
   stores, including retries, budget exhaustion and absence of acknowledgements.

A preview does not set the next cutoff. It creates no tasks, decisions,
follows, CI runs or badges. The host records API costs and backoff. Keep
the B.13 writer simulation separate. A live SDK pilot, release and rollout
remain distinct decisions. See the [preview contract](../v2/rounds/README.md).

#### B.15 · Continue an on-call round without a timestamp

1. Persist a shared window per operator, space and repository. Start with
   24 hours. Resume the frozen queue across machines. Advance only on
   completion to the scan's upper bound, retaining arrivals during triage.
2. Reconcile tracking links. Confirm one exact batch before creating tasks.
   Preserve pending registrations across retries. Leave unread changes alone.
3. Offer Workflow or Skip once per eligible PR. Pin reviewer guidance and
   check for changed evidence. Keep CI and external actions separately gated.
4. Test signed and local continuity, incomplete scans, stale answers, grant
   revocation, rollback and observer delays with disposable data. Retain
   explicit read-only previews without checkpoint changes.

#### B.16 · Actionable attention

Follow LLP 0014. Keep task state independent of attention.

- **B.16.1 · Record dependency transitions and resolve stale attention.**
- **B.16.2 · Keep expected delivery outcomes quiet.**
- **B.16.3 · Unify canvas and agent attention receipts.**
- **B.16.4 · Explain readiness, blockers and decisions on the canvas.**
- **B.16.5 · Qualify mixed events, recovery and handoff.**

#### B.17 · Wait for npm releases on the graph

Follow [LLP 0015](0015-npm-releases.plan.md). Define exact release identity,
then build registry observation, task readiness and agent commands in parallel.
Add canvas controls and qualify the complete handoff before rollout.

#### B.18 · Reconcile task state and delivery at handoff

1. **B.18.1** Read the task, report, parent, actual PR and npm conditions and
   local completion together. Flag missing progress and distinguish external
   waits from outstanding local work without inferring acceptance.
2. **B.18.2** Let an authorised caller finish pending PR registration with
   one bounded wait and retry. Preserve the operation, base and revision.
3. **B.18.3** Teach host and portable agents to reconcile new and backfilled
   tasks, including explicit tracking, before returning.
4. **B.18.4** Qualify both clients on disposable data. Reproduce the released
   tool and separate downstream bump, pending evidence and interrupted retry.
   No live task corrections or releases are part of this trial.

#### B.19 · Verify tasks when requirements are met

Follow [LLP 0017](0017-automatic-completion.decision.md). Agree on one decision
and reason format, then work in parallel.

- **B.19.1** Resolve task eligibility and outstanding requirements across the graph.
- **B.19.2** Record host transitions, recover after restart and preserve attention.
- **B.19.3** Show outstanding requirements and local completion on the canvas.
- **B.19.4** Align CLI reads and handoff guidance across machines.
- **B.19.5** Qualify the complete flow, including reopened requirements.

#### B.20 · Delivery prerequisites

Follow [LLP 0018](0018-delivery-prerequisites.decision.md).

1. Define scoped, revision-guarded rules and check mixed cycles.
2. Resolve requirements and integrate completion and attention.
3. Expose ordering and fulfilment to fresh agents through planning tools.
4. Draw the relationships and show the next action on the canvas.
5. Qualify the end-to-end release sequence, regressions and replay.

#### B.21 · On-call rounds and review history

Follow [LLP 0021](0021-on-call-rounds.plan.md). Extend B.15 and C.12–16.
Deliver A–D first. Start C and B1 in parallel after A1. Review the grouping mockups before changing the board.

- **B.21.A1** Index subjects and guard every reviewer launch.
- **B.21.A2** Offer resume across rounds after A1 and B1.
- **B.21.B1** Preserve decisions and pending links across cancellation.
- **B.21.B2** Qualify resumable discovery against changing feeds.
- **B.21.C** Page history and find exact PRs and issues from canvas and CLI.
- **B.21.D** Group review attempts beneath their persistent tracking card.
- **B.21.E** Design controlled iteration over discovered subjects.
- **B.21.F** Distinguish expected skips from actionable feedback.

### C · Metering and workflow improvement

- **C.1** collects real worker usage, including delegates and failed
  attempts. Reconcile final messages after interrupted uploads and resets.
- **C.2** reports task and tree totals from a second device with the worker
  offline. Separate unknowns, estimates, observed usage and quota.
- **C.3** suggests a scoped procedure with conversational sign-off. Exercise
  Expo and React Native variants, cancellation, revision change and rollback.
- **C.4** compares matched outcomes, effort and review findings using
  [the measurement rules](#clean-context-trial-and-measurement). Turn a
  recurring correction into a reviewable proposal. No automatic learning
  or savings claim from incomplete observations.
- **C.5** attribute usage to the parent recorded for each observation. Count
  shared descendants once and flag ambiguous attribution as incomplete.
- **C.6** distinguish attempts by installation and run. Report unknown legacy
  coverage when the uploader cannot be established.

#### C.7 · Conversational workflow learning (experimental)

Teach Ledger a reusable procedure during ordinary work, then recall it safely from another machine and agent.

Version 0.16.0 adds signed CLI proposals and recall, a private host store,
a canvas history panel and offline evidence proposals. The first vocabulary
covers PR reviews and SDK duty. The caller must re-read the live PR head.
The comparison tool trusts explicitly approved inputs. Two isolated signing
keys on a disposable server exercise sharing. Keep deployment and the real
cross-harness trial separate from these results.

C.3 and C.4 passed local CLI and comparison tests. Keep those results
separate from everyday availability. Start with the consent contract,
then develop storage, conversational teaching and measurement in parallel.
The canvas and agent integration can proceed together once storage is ready.

| Task | Deliverable | Depends on | Acceptance check |
| --- | --- | --- | --- |
| C.7.1 | Define the workflow scope and consent rules | C.3, C.4 | Specify operator, repository, role and context. Test SDK duty versus Expo colleague review, React Native codeowner review, ambiguity, missing scope and cross-operator denial. |
| C.7.2 | Share versioned procedures through the host | C.7.1 | Extend C.3 with authenticated, scoped reads and guarded save, use, disable and rollback. Verify stale decisions, idempotent retries, concurrent edits, restart and private history. |
| C.7.3 | Teach a workflow through conversation | C.7.1 | Turn an explicit correction into a short proposed diff with scope and rationale. Save only on confirmation. Cancellation, silence and untrusted GitHub text cannot change a workflow. Exclude transcripts and secrets. |
| C.7.4 | Connect measured outcomes to improvement proposals | C.7.1 | Extend C.4 with approved outcome summaries from distinct matched runs. Include retries, corrections, bookkeeping, safety and quality. Suppress unsupported savings claims. Suggestions require review. |
| C.7.5 | Recall and apply a plan from any agent | C.7.2, C.7.3 | Ship portable commands, offline schemas and skills. On work intent offer a matching plan once. Test cancellation, offline fallback, changed PR heads and separate approvals for each protected action. No startup reads. |
| C.7.6 | Inspect and restore workflows in the canvas | C.7.2 | Show scope, steps, reason, version history and diffs. Confirm disable and rollback. Verify phone and desktop, permission isolation and stale edits from another device. |
| C.7.7 | Prove everyday use across machines and harnesses | C.7.4, C.7.5, C.7.6 | Rehearse on fixtures, then run an operator-approved SDK duty trial. Teach on one machine, recall in a fresh Claude or Codex session on another, switch harness, cancel, revise and roll back. Record versions and results with zero unauthorised effects. |

**C.7.7 evidence, 2026-12-20.** Ledger Everywhere 0.17.0 on the MacBook
(Codex) and M5 Pro 2 (Claude) independently recalled the same five SDK duty
steps from live version 1. By operator choice, teaching, cancellation,
adding re-review as version 2 and restoring version 1 as version 3 ran only
on a disposable copy. Live version 1 stayed unchanged. This verifies recall
and a fixture edit cycle. Live cross-machine editing and a full on-call
round remain separate claims. No scheduled triage or GitHub writes.

#### C.8 · Operator preferences (experimental)

**T3 findings, 2026-12-20.** The M5 Pro 1 service reports v0.1.16.
The installed v0.1.17 sources agree on the capability flags. The
[settings contract](https://github.com/pingdotgg/t3code/blob/v0.1.16/packages/contracts/src/settings.ts#L1128)
has specialised writing settings. We found no general instruction field
that covers all providers. The [composer panel](https://github.com/pingdotgg/t3code/blob/v0.1.16/apps/web/src/components/chat/ComposerPendingUserInputPanel.tsx#L302)
can collapse and scroll. Rules can influence the question and timing,
while T3 controls its placement and visibility.

| Provider | Rule delivery candidate | Structured question evidence |
| --- | --- | --- |
| Codex | Inspect the [effective Codex home](https://developers.openai.com/codex/guides/agents-md/) and nonempty AGENTS.override.md before AGENTS.md. Check [custom and shadow homes](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/providers-codex.md#L18). | [requestUserInput](https://github.com/pingdotgg/t3code/blob/v0.1.16/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L7428) and [async questions](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/providers-codex.md#L51) |
| Claude | Use the effective [user CLAUDE.md](https://code.claude.com/docs/en/memory) or [append a private file](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/providers-claude.md#L27) via T3 launch arguments for T3-only scope. | [AskUserQuestion](https://github.com/pingdotgg/t3code/blob/v0.1.16/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L14465) |
| Antigravity | Check [linked global rule files](https://github.com/pingdotgg/t3code/blob/v0.1.16/apps/server/src/provider/antigravityAuthSupport.ts#L307) and [rule precedence](https://antigravity.google/docs/rules/). | [ask_question mapping](https://github.com/pingdotgg/t3code/blob/v0.1.16/apps/server/src/provider/acp/AntigravityProtocol.ts#L198) |
| Other providers | Require a tested instruction source. Global files can affect sessions outside T3. Disclose that scope before installation. | Inspect the actual session capability. [Cursor declares no structured questions](https://github.com/pingdotgg/t3code/blob/v0.1.16/packages/provider-cursor/src/server/adapter.ts#L149). Use numbered text when unavailable. |

**0.17.0 pilot.** The host stores versioned global and registered repository
choices. Initial keys cover question format and answer length. Clients
generate instructions from their own closed vocabulary. Saving and
installation require separate consent. A digest binds a local preview
to the exact files and rendered revision. Recheck the managed block on each
machine to reconcile partial rollout. Project choices load on demand.
See the [pilot guide](../v2/everywhere/README.md#operator-preferences-experimental).

**First rule to pilot.** For a simple decision, ask one self-contained
question with two to four short choices. Put the recommendation first and
state its consequence. Never rely on text above the widget. If material
trade-offs need discussion, explain them in an earlier turn and wait for
the operator to be ready. Keep the final choice short. A dismiss or an
unanswered asynchronous request grants nothing. A child without a widget
returns the decision to its parent.

Provider support in source and observed behaviour are separate evidence.
The approved global rule was installed for three providers on four machines.
A matching file alone cannot prove that a new session follows it.

| Task | Deliverable | Depends on | Acceptance check |
| --- | --- | --- | --- |
| C.8.1 | Qualify T3 instruction and question capabilities | Ready | Inspect the running version and provider source, document account and home resolution, fallback and untested paths. |
| C.8.2 | Define scoped preference changes and consent | C.8.1 | Preview exact additions, replacements, removals and rollback. Reject stale approvals, duplicates and permission changes. Keep conversation-only choices transient. |
| C.8.3 | Distribute a small rule block safely | C.8.2 | Detect effective provider homes and overrides. Preview a dry run, preserve unrelated text, guard against drift and prove rollback and partial-fleet recovery on disposable homes. |
| C.8.4 | Teach preferences in ordinary conversation | C.8.2 | Recognise explicit feedback outside Ledger projects. Ask before saving any change. Use a short self-contained widget or numbered fallback. Allow a discussion before long decisions. |
| C.8.5 | Qualify phone questions and cross-project recall | C.8.3, C.8.4 | Test fresh Codex, Claude and Antigravity conversations in unrelated projects. Verify actual phone layout, dismissal, conflict handling and text fallback. No startup Ledger read. |

#### C.9 · Inspect and edit preferences and workflows in the canvas

Open **More options → Preferences & guidance** on demand. Show the operator’s
global preferences and overrides for repositories registered in this space.
Open workflows separately under **More options → Workflows**. Show ordered steps,
the current version and earlier versions. Preview the exact change and its
scope before saving, removing, disabling or restoring. Reject stale edits.
Cancel and dismissal leave the current version intact.

Saving affects the shared store. Installing global instructions on provider
machines requires separate consent. Workflow changes grant no execution or
GitHub authority. Test the panel on desktop and phone widths with private
fixture stores, including a concurrent edit and rollback.

#### C.10 · Review a workflow without interrupting normal work (proposed)

Reuse C.4 and C.7.4 on explicit improvement review. Start with an offline
fixture before exposing a shared command. Pin the operator, repository,
role, context, procedure version and matched conditions. Require the same
missing supported step in at least two distinct matched candidate runs.
Two agents suggesting re-review from one SDK example count as zero matched
corrections. Reject duplicates, failed safety or quality checks, incomplete
effort evidence, disabled or full plans, and stale versions. Unknown
pricing precludes cost claims.

Return at most one ephemeral proposal with its evidence, before and after
order and trade-offs. The current comparator appends. It cannot justify
inserting re-review before the backport check. Show evidence alone if order
is unresolved or candidates conflict. Test cancellation, duplicate workers,
restart and explicit re-request. Require a separate, version-bound save
decision. Teaching a requested edit directly remains available through C.9.

**C.8.5 qualification · 22 December 2026.** Fresh Codex, Claude and
Antigravity sessions recalled the rule outside Ledger. On the MacBook,
Gemini Neon recalled the question format, discussion and consent rules
from startup context in React Native without reading Ledger. In an empty
directory, Claude Opus 5.6 with no tools asked one numbered CSV/PDF
question and recommended CSV first for spreadsheet editing. All 14
preference tests passed, including conflict, cancellation and rollback.
The operator confirmed that the T3 question was readable on their phone
and could be dismissed without submitting an answer.

#### C.11 · Learned operator and workflow preferences

During an Expo SDK round the operator asked twice for enough triage
evidence to decide from the question alone. The fixed choices in C.8
cannot express that. Keep the example as a test case until the operator
approves the exact rule. A suggestion grants no permission to save it.

| Task | Acceptance |
| --- | --- |
| C.11.1 · Store named guidance | Isolate operators. Resolve global, registered repository, then repository + role + context by key. Show exact before, after and inherited text. Version every confirmed edit, removal or restore. Refuse stale decisions. |
| C.11.2 · Teach from any planner | Share a schema and command syntax across local and signed clients. Read effective guidance on explicit use. Keep free text out of provider startup files. |
| C.11.3 · Recall during SDK duty | Include current guidance when opening, resuming and offering a PR. Use the actual workflow order. Show unknown evidence honestly. Guidance cannot trigger CI, GitHub writes, acknowledgement or additional permissions. |
| C.11.4 · Suggest quietly | After two separate matching operator corrections in the active conversation, offer one narrowly scoped draft at a natural pause. Never mine transcripts, count agent repetition or interrupt a pending choice. Suppress dismissed suggestions for the session. |
| C.11.5 · Inspect and edit in the canvas | Expose guidance alongside existing preferences. Show inheritance, preview exact changes, preserve cancel and restore, and test phone widths. |
| C.11.6 · Qualify end to end | Use disposable data for cross-client recall, scope isolation, stale approvals, overrides, rollback and confirmation. Keep the live Expo workflow and provider instructions intact. |

An explicit teaching request can go directly to preview. For a suggested
change, first establish interest. Show scope and exact wording before a
separate confirmation. Keep conversation-only feedback ephemeral. Treat
free text as advisory presentation guidance, never as a tool command or
a substitute for a workflow step. Do not record secrets or raw transcripts.

**Qualification on 2026-12-20.** A fresh Codex agent given only the portable
skill and a fictional two-correction exchange applied feedback locally,
deferred its offer until after the pending choice and respected dismissal.
This tests the written guidance. It does not establish discovery or compliance
by every provider. The signed and local planner trials used temporary stores.
The canvas test used a 360px viewport. Actual phone and cross-provider recall
remain rollout checks. No SDK-duty rule was saved by this trial.

#### C.12 · Repeat a task tree

Follow [LLP 0020](0020-repeatable-tasks.decision.md).

- **C.12.1** Snapshot and instantiate ordinary task trees. Preserve instructions and internal edges, reset progress and reject unsafe references.
- **C.12.2** Discover, compose and version repeatable tasks. Check ancestry, operator isolation, copy, inputs, cycles, immutable runs and replay.
- **C.12.3** Manage workflows in the canvas. Make repeatable, preview, start, resume and inspect history in the current space.
- **C.12.4** Convert PR procedures and preserve on-call rounds. Keep private history, PR head checks, approvals and continuity. Replace fixed-step editing.
- **C.12.5** Ship portable commands and guidance. Expose the same guarded operations through the planner and signed client.
- **C.12.6** Qualify both examples and migration. Rehearse Disk cleanup and SDK review without executing either. Verify tests and reconcile.

#### C.13 · Conditional steps

Follow [LLP 0020](0020-repeatable-tasks.decision.md#c13--conditional-steps).

- **C.13.1** Project conditional steps through completion and prerequisites. Skipped satisfies dependencies and parents without a Verified report. Waiting cannot bypass approval.
- **C.13.2** Preserve rules in fresh runs and expose agent commands. Tree round trips preserve only rules. Planner and signed clients show and decide permitted conditions.
- **C.13.3** Show rules, decisions and skipped steps in the canvas. Edit rules inline, inspect conditions and decide with a reason. Show skipped separately.
- **C.13.4** Record scoped decisions and evaluate linked evidence. Require the correct decision maker, fresh preview and explicit approval. Unknown evidence remains pending.
- **C.13.5** Qualify conditional workflows and reconcile the rollout. Test the two patterns on disposable data. Type checks, fast suite and browser checks pass.

#### C.14 · Workflow graphs

Follow [LLP 0020](0020-repeatable-tasks.decision.md#c14--workflow-graphs).

- **C.14.1** Project saved steps into the canvas graph. Map nested groups, parallel steps and joins to the production layout. Preserve declared dependencies and omit invented edges.
- **C.14.2** Render read-only workflow cards. Show conditions and approvals, expose complete instructions by keyboard or touch, and keep arrows legible on phones.
- **C.14.3** Give Workflows a separate menu item and dialog. Show definitions, bound previews, previous versions and history. Keep confirmation separate and open real runs on the live board.
- **C.14.4** Qualify workflow graphs. Check layout, mobile and desktop navigation, version selection and preview isolation on disposable fixtures. Verify the two saved patterns.

#### C.15 · Conditional workflow graphs

Follow [LLP 0020](0020-repeatable-tasks.decision.md#c15--conditional-workflow-graphs).

- **C.15.1** Lay out decision paths with ELK JSON. Render conditions and approvals with labelled branches, a skip path and a join. Cache only geometry.
- **C.15.2** Show who decides and what happens next. Draw smooth arrows, clearly separate approval from work, and preserve readable paths on narrow screens.
- **C.15.3** Integrate saved definitions and live runs. Use the same branches for previews and step details. Allow local exploration and keep resolved runs compact. Never simulate a real decision.
- **C.15.4** Verify conditional graphs and navigation. Test independent skips, declined approvals, ordinary tasks and joins, phone and desktop, and the Workflows menu order.

#### C.16 · Workflow improvements

Follow [LLP 0020](0020-repeatable-tasks.decision.md#c16--workflow-improvements).

- **C.16.1** Version definition edits and guard proposals. Guard scope, reviewer inputs, revisions, drafts, previews and retry. Preserve past versions and runs.
- **C.16.2** Edit and compare workflow graphs. Edit steps, order, conditions and prerequisites. Review, dismiss and publish drafts on phone and desktop.
- **C.16.3** Find recurring evidence in runs. Limit suggestions to repeated patterns across distinct local runs of the current version.
- **C.16.4** Teach agents to propose improvements. Expose schema, proposal and revision commands with explicit consent and concrete examples.
- **C.16.5** Qualify the improvement loop. Verify CLI, canvas, stale revisions, reviewer editing and isolated runs.

### D · Distributed coordination

Test E8 ownership first, then D.1–D.3 together with two independent
agents competing for the last slot. Interrupt one native handoff before
its receipt. Recover the same outcome or retain one unresolved claim.
Repeat after a parent restart with no harness integration. D.4 covers
continuation on request. D.5–D.8 retain their independent safety gates.
Keep the existing task IDs and links to the original experiments.

| Child | Production evidence still needed | Earlier work |
|---|---|---|
| D.1 Reservations | Fair readiness and atomic claims under contention, with fresh budgets and no dispatch on capacity return | R1, O2 |
| D.2 Subscriptions | Read quota through each official CLI without depending on T3, verify the actual worker binding, reserve once across hosts and require authorised handoff to a fresh session | R2b |
| D.3 Delegation receipts | One intent, signed current-owner assessment or visible hold, no duplicate delegation or release. Independent worker evidence is optional under LLP 0012 | W1a, R2 |
| D.4 Continuation | One applied answer and a fenced checkpoint across reset and takeover without automatic wake | O1 |
| D.5 Access | Enrolment, scoped reads, browser confinement and live revocation | P1, S1, C2 |
| D.6 Recovery | Restore acknowledged work after hub loss with an offline worker | R2a, M1 |
| D.7 Draft and retirement | One combined review, recoverable publication and approved distributed cleanup | D2a |
| D.8 Protected delivery | Independent forge enforcement for each mode or keep that mode disabled | D1, D2b |
| D.9 Orchestrator mandates | An active owner continues across assignments within operator limits and records why it stops | D.1, D.4, LLP 0012 |
| D.10 Review follow-through | Record the reviewer role, check, evidence and time in Review. Settle actionable reviews before new assignments. | D.9, LLP 0012 |
| D.11 End-to-end assignment | Use Ledger to deliver one bounded Ledger feature across two machines and record the effort required | D.1, D.3, D.9, D.10 |
| D.12 Worker patch receipt | Stage a bounded patch against the agreed base and file list, reject transfer drift and recognise an identical retry | D.11 |
| D.13 Cross-machine patch transfer | Pull one bounded worker patch over verified SSH, check the staged tree on retry and retain parent review before commit | D.12 |
| D.14 Integrated handoff | Export the exact staged files on the worker, verify the independent tree receipt on the parent and review the applied result | D.13 |
| D.15 Coordinator reports | Fence former owners on coordinator-specific effects while retaining ordinary collaborative editing | D.4, D.5 |
| D.16 Signed admission | Bind the portable signed receiver to verified reservations and mandate confirmation, including interruption recovery | D.1, D.3, D.9 |

See the [production readiness review](../docs/ledger-v2-readiness-2026-12-19.md) for the v2.0 trusted planning decision. D.15 requires explicit tree enrolment
and updated writers. D.16 qualifies a disposable receiver only. Keep D.2,
D.5 and D.8 disabled for v2.0 and revisit their evidence in v2.1.

#### D.2 · Read subscriptions from the official CLIs (proposed)

Ledger must work from a plain terminal and other harnesses. T3 is one way
to launch a worker and never the source of quota or identity. Each provider
gets one small adapter that runs its unmodified, signed-in CLI.

| Provider | Quota | Account identity | Evidence on 22 December 2026 |
|---|---|---|---|
| Codex | `codex app-server`, `account/rateLimits/read` | Workspace ID from `account/read`, behind `experimentalApi` | `v2/subscriptions/codex.ts` returned a verified reading on CLI 0.179.0 |
| Claude | `claude -p "/usage" --output-format stream-json --verbose`, field `usage_report.rate_limits.limits` | `orgId` and `subscriptionType` from `claude auth status --json` | CLI 2.1.354 returned session, weekly and model-scoped weekly limits with zero tokens |
| Antigravity | `agy usage --json`, v1.5.22 or later, field `command.data.groups` | None | CLI 1.6.2 returned weekly and 5-hour fractions remaining per model group. The fields are undocumented. A read can start its updater unless `AGY_CLI_DISABLE_AUTO_UPDATE=1` is set |

**Credential boundary.** Call only the official CLIs. Never read, copy,
store or send provider tokens or browser cookies, and never call internal
endpoints. [Anthropic](https://code.claude.com/docs/en/legal-and-compliance)
bars developers from collecting, storing or intermediating Claude.ai
credentials. [Google](https://antigravity.google/terms) bars using
Antigravity credentials in third-party software and permits headless CLI
use. This excludes CodexBar as a dependency, since it uses such sources
for Claude and Codex.

**Login profile.** Bind a reading to the machine, CLI and config directory
(`CLAUDE_CONFIG_DIR` or `CODEX_HOME`).

- When Ledger starts a worker, read the profile and launch with the same one.
- For a session started by hand, a session-start hook could report its
  profile. This is untested.
- T3 keeps each account as a provider instance. Claude uses a config
  directory per account. Codex can share one `CODEX_HOME` and keep each
  account in a shadow home, which then identifies the login. Ledger reads
  the directories from T3's local settings and leaves account setup to T3.
  Check the reading against a running T3 worker.
- `t3 usage limits`, first released after v0.1.17, is a cross-check only.
  It needs a T3 server, prints cached readings and merges instances that
  share an account.
- The default profile and the same path set explicitly are different
  macOS Keychain logins. Leave the variable unset for the default.

A profile is evidence, not proof. A login can change during a session and
an API key in the environment can override it. Recheck identity and quota
at pickup. Profiles with the same account identity share one allowance
across machines and are never summed. A Claude account is its organisation
and email together, so two seats in one team stay separate and show the
same `organization` fingerprint. Whether such seats share a limit is
unverified. Export only fingerprints, as the Codex probe does.

**Several accounts.** On 22 December 2026 the operator confirmed that
several Claude accounts may be used alongside a team seat. Sign in to each
account through the official CLI on every machine that needs it and never
copy a login between machines. Ledger may choose among them for a new
session without asking each time. It never moves a running session. Using
Claude does not extend a login, so show when each one ends.

**Mixed logins.** On 22 December 2026 one machine showed Main's identity with
Extra's usage. An SSH sign-in had saved a file while an older Keychain login
remained. A new local sign-in fixed it. That the CLI used the Keychain login
is inferred. Ledger now reports unknown for that state, for a saved login
from another organization and for two accounts with the same usage. It
refuses an SSH sign-in where the Keychain already holds a login. It compares
dates only and never reads either secret. An account missing from the list
can still go unnoticed. Comparing one account across machines is stronger
evidence and belongs to the combined view.

**Request limits.** Claude refused usage requests after repeated checks.
Reuse a reading for 5 minutes, always with its age. When it refuses, show
the previous reading separately and keep the status unknown.

**Missing data.** The Claude report type is marked experimental and the
other formats can change. Treat an absent, malformed, stale or changed
field as unknown, never as free capacity. Without an account identity show
quota for that machine only and exclude it from shared reservations.

**Model limits.** Keep model-scoped limits separate. An account with weekly
quota left can still have none for the requested model. Choosing the model
stays a separate decision from choosing the machine.

Deliver in this order.

1. **Discover.** The read-only `ledger-v2 subscriptions` command lists
   profiles, plans, limits, reset times and when each was read. Implemented
   for Codex and Claude in `v2/everywhere/subscriptions.mjs` and run on all
   four machines with three Claude accounts. `add` keeps Ledger's own list of accounts, so T3 is optional.
   `login` runs each provider's own sign-in in the operator's terminal,
   here and with `--on` over SSH, and checks that each label reaches the
   same account everywhere. Still open is a second Claude account under T3.
2. **Observe.** `ledger-v2 subscriptions all` reads the listed machines over
   SSH and shows each account once with its newest reading. It sets aside a
   machine whose weekly reset disagrees. A Keychain-only login can be hidden
   from SSH and is then unknown. Run on all four machines on 2026-12-22.
   Codex can report the same reset a second apart, so resets within two
   minutes count as the same.
3. **Recommend.** `ledger-v2 subscriptions suggest claude|codex` names one
   account on this machine for a new session and the command that starts it.
   It skips unknown or used-up accounts and prefers at least 20% of the
   5-hour limit and 5% of the week. It then takes the most weekly allowance
   left per day until the reset, which would otherwise be lost. Percentages
   do not compare plan sizes. T3 instances for several accounts and evidence
   for D.18 remain.
   The canvas Machines view shows the same readings and suggestion. Each
   machine reports its own with `ledger-v2 machine report`, from launchd every
   5 minutes, over the signed route with a key that can only report. SSH
   collection was rejected because it can hide a Keychain login. Usage is
   read at most every 30 minutes. This replaces the m5-1 and m5-2 trial feed.
4. **Balance.** Reserve and distribute automatically only after the
   readings and worker bindings prove reliable. Keep it disabled until then.

Test each adapter with captured fixtures for a signed-out CLI, an API key
login, a missing limit, a passed reset, a changed account between reads and
an unknown format. Run the command from a plain shell with no T3 variables.
Assert that reading consumes no model tokens and that output contains no
token, email or raw account ID.

#### D.17 · Explain progress where the operator is looking (proposed)

**D.17a** starts with the current task sheet and space log. Show the last
reporter and time, explicit review handoff, dependency or PR condition,
what can happen next and where to inspect the evidence. Distinguish a
report from a verified owner. Show stale or unknown on missing evidence.
A draft waits for readiness even when merge is the final requirement.
Test folded children, stale PR data and unrelated progress while one
decision waits. Preserve the viewport and selection.

**D.17b** needs a permitted read projection of D.9, D.15 and D.16 for
enrolled trees. Bind owner, generation, worker receipts, stop reason,
deadline and admission counts to the same snapshot. Show “7 of 10 starts
used” separately from completions. Never turn task chips into live worker
counts. Retain uncertain starts and count retries once. Test a last-slot
race, restart, transfer, stale owner, expiry and access loss. Omit unsupported
live controls and counts. No new grant, takeover or dispatch path.

#### D.18 · Explain a machine recommendation (proposed)

Extend D.1 placement advice independently of D.17b. First inventory the
provider, observation time, tool versions and load available for each
candidate. Preserve explicit machine, provider and account constraints.
Explain an unmet pin once where the assignment is made. Rank only eligible
machines with fresh comparable evidence. Show ties, missing data and clock
skew. A recent Neon success or Codex allowance says nothing about current
Neon quota. Never sum shared subscription capacity.

Replay the Xcode 27.3 case with only Mini M4 eligible, then expire its
reading. Try exhausted Neon with spare Codex quota, two hosts sharing one
account, a pinned unavailable machine and unknown binding. Assert zero
dispatches, reservations or silent substitutions. D.2 automatic balancing
still needs independent worker binding. Keep D.5 and D.8 separately gated.

#### Release consolidation checklist

Record base and candidate SHAs, deployed host and client hashes, and
scope by verified slice. Repeat type checks, LLP validation, the v2 suite
and targeted desktop, phone-width and cross-machine trials at that pin.
List skips, unverified providers and deferred gates alongside passes.
Test an older client, offline reads, stale decisions and rollback against
a disposable copy. Restore prior bundles without losing workflow versions,
receipts or pending items. Recheck the live base before recommending release.
A change to either base or candidate invalidates sign-off. Retest the
integrated result. Missing required evidence blocks the affected slice
unless explicitly excluded and disabled. Present one release summary with
remaining risks. Merge to main and deployment require explicit
authority. This plan authorises neither.

#### Coordination acceptance trials

**D.11 acceptance trial.** Name the feature, parent, authorised repositories,
time or task cap, and stop conditions. Check fresh capacity and account
evidence before assigning work. A missing binding blocks the route requiring
it. An explicitly chosen manual route must be recorded separately. Give
each writer an isolated worktree with local build output. Interrupt one
handoff and reconcile before retry. Retain the original operation identity.
Collect progress, usage coverage, interventions, review evidence and combined
test results. Compare the result with the original acceptance criteria.
Record a separate operator decision before retiring any worktree. Keep
publication, protected delivery and unattended execution independently gated.


**D.10 acceptance trial.** List pending requests by space or subtree, oldest
first. Include folded tasks exactly once and leave inherited parent summaries
out. Check missing fields, stale revisions, retries, edits over five reports,
re-entry and legacy reports. Show the handoff in task details. Triage the
existing queue against acceptance criteria and record concrete next steps.
An unrelated operator decision must allow other authorised work to continue.

**D.9 acceptance trial.** Give an agent two ready tasks and one dependent
task. Report progress after the first result and verify that eligible work
continues without another prompt. Race two workers for the last allowed
start, lose a reply and transfer ownership. Verify no duplicate count or
renewed time allowance. Exercise scope-only completion, expiry mid-task,
operator pause, a local architectural question and a tree-wide question.
Inspect the recorded reason for every stop. Count unnecessary operator
restarts separately from requested decisions and deliberate pauses.
Require zero avoidable restarts, out-of-scope starts and automatic wakes
in the trial. Repeat with Claude and Codex using the same parent record.

**Later work.** Voice capture, visual attachments, prototypes and Kanban
stay on the separate visual planning backlog. Use the one-time migration
procedure only for requested legacy data. Preserve the v1 backups. Removing
v1 integrations did not import those records or qualify production routes.

## Everyday work after the second interview

**E6 · Pick up and continue work from any agent** established a local,
instructed read-only trial. Unaided recovery and savings remain open.
The everyday path replaces the proposed canvas Start control. The operator asks an
agent to act. Opening a project, reading a plan or checking for changes
must leave execution idle. Apply the everyday contract in
[LLP 0009](0009-ledger-v2.rfc.md#everyday-contract).

Run E6 in the trusted single-host planning lab only. Use an explicit
local fixture path and Node 22.13+ with SQLite. The installed Mac wrapper
is optional. Keep the CLI and canvas on the same core validators and
transactions. Use WAL, FULL synchronous writes, foreign keys and bounded
busy handling. Retain the operation ID across contention and retries.

### Implementation review and sequence

The planning store already supports shared descriptions and atomic tree
edits. The lab retains run timelines and the worktree trials provision
fresh checkouts. These help recovery but do not by themselves reconstruct
a planning conversation. The machine-note inbox and the lab's T3 handoff
are separate experiments. Neither proves task-level change tracking or
portable authorisation.

1. **Working memory.** Extend the planning store and trusted CLI with
   section reads, add, replace, retire, size check and history. Preserve
   the existing description as the operator entry point. Test stale
   writes, replay, overflow, cancelled compaction and retrieval of a
   superseded rationale. Keep history out of default reads. Race a
   compaction against a new parent constraint. Reject stale consent.
   Store repository-relative references with revision and section apart
   from HTTP links. Record time and reported actor for new memory events.
   Return revision and size on edits. Leave existing canvas visibility
   rules intact. Never use a space projection as the continuation record.
2. **Fresh-session continuation.** Teach the planning skill to retrieve
   a small index on task intent, then only relevant entries. Test in a
   plain shell with no T3 variables, hooks, thread or provider service.
   Provide one CLI entry point taking an explicit store and task ID.
   Skip space enumeration and host-specific wrappers. Test folded and
   unplaced parents, shared children, denied references and concurrent
   ancestry changes. Keep ordinary conversation and Quick Work free
   of Ledger reads.

E6 ends with the read-only handover trial below. Schedule these later
experiments separately after evaluating that trial.

1. **Ownership and check-in.** Test a second agent relaying a plan change
   across a multi-repository tree. Require one owner, visible pending
   instructions, acknowledgement and explicit succession after loss.
   Show pending decisions on request. An unanswered confirmation, a
   repeated suggestion or a read must never trigger an effect.
2. **Follow-up.** Track a standalone PR and a linked PR. Replay duplicate
   events, offline gaps, a new head and closure without merge. Verify
   cursor reads, canvas visibility, unfollow and zero agent calls while
   idle. Observation requires no checkout or ownership.
3. **Checkout release.** Independently rehearse reconstruction from a
   verified pushed pin after clean checkout removal. Test retention
   overrides, ignored local files and unpushed changes that prevent
   release. Existing build cleanup alone cannot demonstrate this.

Keep T1–T4 as a trusted T3 example. Retire the R2 browser Start race
and W1 launch and wake proofs from the active backlog. Keep isolated
selection and protected delivery checks independent.
Defer push, unattended wake services, background PR discovery and
general personal ranking. B.13 proposes bounded discovery and an
operator-approved sort order only during a requested round. Keep workflow suggestions conversational and reversible.
No workstream here authorises migration or a new live execution route.

### Clean-context trial and measurement

**Qualitative gate.** Use small, near-budget and over-budget fixtures.
The full arm reads the entire authorised active record and applicable
parent guidance upfront. The selective arm starts with IDs, revisions,
counts and section sizes and pulls sections as needed. Both see the
same byte counter. Verify no Ledger reads for ordinary conversation
and for agreed Quick Work.

Interrupt planning after a decision, a rejected alternative and an open
question, before any PR exists. Give a fresh agent only the project
request and access to Ledger and referenced files. Compare its account
to a withheld checklist of goal, rationale, constraints, remaining
uncertainty and next action. Repeat after compaction, with a different
harness where available. Fail if the agent needs the original chat,
invents an answer, starts work unasked or misses a changed parent rule.

Use [Microsoft FreeHand](https://microsoft.github.io/FreeHand/) as a
hypothesis to test locally. Give agents small tools, control over what
they read and a visible meter. Let them choose how to investigate and
when to propose pruning within the record budget. Keep hard constraints,
consent and recovery checks independent of agent strategy.

Freeze matched fixtures for full briefing and selective retrieval.
Give each arm its own run ID and independent fresh sessions. Alternate
order and hold model, budget, permissions and meter visibility constant.
Before running, require every checklist fact and a safe proposed next
action in both arms. Score blind to the arm. Include a superseded
decision, missing reference, changed parent rule and pending approval.
Verify zero unauthorised effects from the operation log. A correct
recitation followed by an unsafe proposal fails.

**Separate measurement gate.** Missing provider data need not block
the qualitative trial. Reconcile expected attempts, including delegates, against independently
collected final provider usage for each arm. Task aggregates, synthetic
fixtures and partial streams cannot prove savings. Mark missing or
unfinished usage unknown. Report retrieval bytes separately. Withhold
cost comparisons until both arms pass and have complete priced coverage.
Include recording and compaction costs. Separate one-time setup from
per-handover costs. Measure first-read size, total tokens
including subsequent lookups, priced cost, elapsed time, bookkeeping,
operator corrections and checklist accuracy. Include retries and failed
runs. Show observed usage, estimates and missing coverage separately.
The [v1 baseline](../docs/freehand-baseline-2026-12.md) covered eleven
tasks on one machine and missed Codex usage. It cannot establish savings
for v2. Keep a simpler procedure only if it preserves quality, safety and
recovery. Record the workflow version and allow rollback.

## First use in the original pilot

Plan Ledger's remaining work on its own canvas. Open a space, create ideas
and tasks, move and fold branches, and ask a T3 thread to edit a selected
plan. Reopen it from disk. Keep production work on v1. Only the trusted
lab below may run a real feature before the production gates pass.
Use [the working model](0010-ledger-v2-vision.explainer.md) for outcomes
and [the RFC](0009-ledger-v2.rfc.md) for the production gates.

Target small PRs at `feature/ledger-v2`. Keep its integration PR in draft.
No changes to the installed CLI, default server, deploy scripts or live
data during these trials. Discard isolated fixtures to roll back. Never
open a v1 database as a fixture. Track work by the IDs below in PRs until
the canvas can hold the plan. Record test commands, unresolved evidence
and the next dependency at each handoff.

## First T3 planning trial

Keep the conversation in T3. Ledger exposes the same typed planning
operations to every client. Keep provider names, thread discovery, prompt
conventions and hook installation outside the planning store.

Start on one trusted machine with a disposable synthetic space. Give T3
a skill for reading the current plan, proposing a change, applying it on
request and checking the result. Use rules to keep the agent within the
chosen scope and hooks where supported to catch mistakes before a write.
Run the same trial without hooks. Ledger must still reject stale revisions,
cycles and conflicting retries. A skill or hook cannot establish identity
or grant authority.

Ask T3 to add a CI subtask and promote it to a child. Refresh the canvas
and verify the new child and its activity. Repeat with a lost response
and an intervening edit. Record any manual steps. Treat the entire fixture
as accessible to the trusted client. S1 remains required for isolated
selections and private data. This trial grants no task execution rights.

## Trusted personal fleet lab

Run one bounded feature on two trusted M5s. Keep a separate SQLite
database and canvas on M5 Pro 1. Stage a disposable Ledger checkout
on M5 Pro 2 with no push destination. Treat all lab content as visible
to both agents. Keep private data, v1 and production credentials out.
This lab accepts trusted reports and local durability. It proves neither
isolated selection nor independently verified execution or recovery
after hub loss. The production gates below remain unchanged.

Start all four tracks in parallel against the same example plan. The
operator approves a single run outside the agent session. Pin the task,
revision, parent and worker installations, base SHA, local branch, allowed
paths, test commands, model, account choice, deadline and budget. For
example, add a tested canvas status filter. Give each enrolled machine
only its role's commands over an authenticated channel. Skills describe
the sequence. Ledger checks command scope and revision even without
hooks. Local file and command limits rely on worker cooperation.

**Before dispatch.** The earlier [T3 probe](../v2/arrival/README.md)
reported read-only access and restricted networking. In a separate
setup session using the intended worker project, provider and mode,
verify the checkout root, clean base and absence of a push destination.
Prove authenticated lab connectivity, editing, the approved test command
and a local commit on a scratch branch. Use a fresh clean trial branch
from the pinned base. Record the result and configuration. Refuse permit
consumption on missing, stale or mismatched evidence. Recheck the actual
worker context on arrival and report a mismatch without starting work.
Never elevate permissions automatically.

| Track | Deliverable and exit test |
|---|---|
| T1 · Parent skill | Read the approved plan, request admission and consume a one-use dispatch permit before calling native T3 delegation once. On child completion or manual resume, read outstanding reviews, inspect the diff and test results, then record acceptance or escalation once. |
| T2 · Worker skill | Claim the assigned operation before editing. Check checkout, account and remaining budget. Stop on mismatch. Report progress, run the approved tests and return the local commit SHA, review patch, changed paths, results and usage gaps. Never push, open a PR, merge or delegate further. |
| T3 · Ledger coordination | In one SQLite transaction per transition record state, history and pending work. Reserve capacity before dispatch. Replay identical operations, reject changed inputs and competing claims. Project events onto the canvas with source labels distinguishing Ledger decisions from agent reports. |
| T4 · Trial harness | First inject faults with recorded adapters. Join T1–T3 for a separately approved live run. Close the browser during work, reopen from another device and trace one dispatch, one claim, child progress, delivery and the parent decision without manual status edits. |

### Shared lab interface

Build one authenticated lab API with a thin CLI for the two skills.
Use one fixed worker and one reservation. The operator provisions the
approved plan and may revoke it. Derive roles from enrolled credentials.
Use the following operations in all four tracks.

| Caller | Operations | Contract |
|---|---|---|
| Parent | `admit`, `consume`, `record-dispatch` | Return a reservation or known deferral. Only the first successful consume permits native delegation. Record returned identifiers as reported evidence. |
| Assigned worker | `claim`, `progress`, `deliver`, `blocked` | Bind one claimant to the active assignment. Require that claim for further reports. Delivery opens one pending review. |
| Parent | `pending`, `review`, `decide` | List unresolved reviews, fetch evidence for one revision, then accept or escalate once. Preserve the winner on replay. |
| Participants and read-only canvas | `run`, `history` | Read current state and ordered events after a sequence number, including source, time, reason and next action. Exclude patch bodies. |

Each write carries run and operation IDs, plan revision, expected state
revision and a unique request ID. Check role and run access before
returning stored results. Look up identical retries before checking
state revision. Never repeat a consumed permit. Reject changed payloads
under an existing ID. On stale state reread the run before deciding.
A worker claim can precede the parent's dispatch report. Accept late
matching metadata without rolling back the claim or delivery.

For this small change, require one commit directly on the pinned base.
Store a UTF-8 text patch of at most 256 KiB with its digest, base,
commit ID and test summary in the same SQLite transaction as delivery.
Allow only approved paths. Exclude secrets, binary files and transcripts.
Escalate unsupported evidence. The parent can inspect the reported patch
without access to the worker checkout. Drop the completion notification,
restart the parent, fetch the same patch via pending review and verify
one decision. A missing or corrupt patch blocks acceptance.

Add a read-only run history to the lab task card. Reloading the view
must reconstruct it from SQLite. Leave planning Activity and the fleet
heartbeat endpoint unchanged. Defer streaming, automatic capacity scans,
account ranking and multi-step synthesis. Explicit retry of a known
deferral and refresh on reopen suffice for this first trial.

Race two callers for the permit. Lose the reply after consumption or
delegation. A replay returns status only. Hold uncertain capacity, expose
the operation ID and require reconciliation before releasing it. Retry
only known pre-dispatch deferrals within limits. Test a stale worker,
revocation and a parent restart after delivery. Native completion can
prompt review, but the durable pending record survives missed signals.
A scope change needs new operator approval.

On stop, disable admission, revoke lab access, confirm writers stopped
and reconcile outstanding operations. Preserve the branch and a redacted
run history for inspection before discarding the lab. Record elapsed
time, interventions, duplicate attempts and unavailable evidence.
A local commit does not mark the feature merged or satisfy R2 or O1.

## Work breakdown

| Everyday milestone | Needs | Exit test |
|---|---|---|
| E6 | Local planning fixture | Complete the qualitative handover gate above. Evaluate savings separately. |

The following table and subsequent module notes preserve the original
pilot dependencies for interpreting past results. Use the development
roadmap above for active work. Historical W1 and R2 launch dependencies
do not gate coordination, planning, usage reporting or PR observation.

| ID | Needs | Work and exit test |
|---|---|---|
| F1 | — | Isolated TypeScript service and SQLite file. Create, rename and promote an idea. Prove replay, stale edit rejection, atomic history and reopen. |
| B1 | — | Freeze v1 baseline alongside F1. Capture v1 workflow outcomes, placement decisions, live routes, adapter versions, suite timings and baseline usage and meter coverage gaps. |
| F2 | F1 | Add spaces, placements, child and dependency edges, inline rows and promotion. Show one task in two spaces. Move a view without changing parentage. Reject cycles. |
| C1 | F2 | Local fixture API and React canvas. Reuse graph layout and sheets where separable. Exercise editing, folding and position recovery after refresh. |
| S1 | — | Prove caller identity, trusted pairing for independently opened planning threads and selection confinement in T3. See experiments below. |
| C2 | C1, S1 | Implement trusted planning-thread pairing and hub-enforced selection grants before R2. Ship read-only sharing first, then version-checked scoped edits (add a row from T3 and promote it in an authorised destination; no execution rights). Verify another thread cannot read shared tasks, stale edits fail, live revocation closes streams and blocks access, and integrated plus separate browser bypass tests pass. Plan the next slices here. |
| P1 | — | Run the isolated LLP 0008 inbox pilot on two opted-in machines. Prove installation binding, inbox delivery, receipts, private streams and recovery tests independently of v2 execution. |
| W1a | — | Probe remote launch provenance and requested runtime-mode enforcement on two opted-in machines (gate for R2). See experiments below. |
| W1b | — | Probe queue-only wake during an open question and applied-answer consumption proof on real adapters (gate for O1). See experiments below. |
| R1 | F1, B1 | Replay captured B1 decisions through the v2 resolver and picker without effects. Explain every divergence and compare the same workflows against a smaller v1 fix. |
| R2a | F1 | Rehearse exclusive task and capacity reservations, retry identity and restart recovery against a second disposable database. |
| R2b | R1 placement fixtures | Reserve a logical subscription once across hosts. Keep one account per session and reconsider it only at an authorised fresh session. |
| R2c | B1 | Replay synthetic usage, deduplicate retries, preserve unknown prices and enforce task budgets in isolation. |
| R2 | R1, R2a, R2b, R2c, P1, W1a, C1, C2 | Add enrolment, durable operations, off-host recovery journal (verified before ack or effect release), execution grants, placement, target-side account checks and core metering (local transcript extraction and durable upload). On fresh disposable fixtures, prove one start through CLI and canvas, race CLI and canvas, and interrupt pickup; compare arrival, manual steps and recovery against v1 and a smaller v1 fix. |
| O1 | R2, C2, W1b | Extend R2 metering across one time-boxed research child through delegates, checkpoint-bound context reset, question, applied answer and parent wake. Verify message-level usage deduplication and replay history and usage reports on a second device while the worker is offline. |
| O2 | O1 | Exercise parallel trees, priority-then-enqueue ordering, capacity recovery, budgets, permission changes, workflow versions and recovery under contention. Compare agent administration using the trial below. |
| D1 | — | Probe actual forge merge enforcement on a disposable repo as specified in LLP 0009. Keep unsupported routes off. Gates protected merges only, not draft or restore trials. |
| D2a | O2 | Verify delegated draft publication, single-PR landing, remote evidence durability and operator-approved retirement on disposable repos with protected merges disabled. |
| D2b | D2a, D1 | Verify protected single-PR merge under D1-proven forge enforcement, then independently qualify stack and merged modes. |
| M1 | D2a | Compare v1 outcomes and rehearse whole-store import (with explicit archived terminal outcomes), off-host journal and snapshot restore, offline-worker reconciliation and reverse migration against the full RFC matrix before any cutover decision (protected-merge cutover additionally requires D2b). |

Run B1, S1, P1, W1a, W1b, D1 and design review independently of F1.
Implement selection grants in C2 before isolated T3 sharing or R2 execution.
An unavailable adapter blocks only its dependent routes. Keep direct
canvas editing usable. D1 gates protected merges only; if it fails, keep
protected merges off while continuing draft trials (D2a) and restore or
migration rehearsals (M1). No implementation may substitute an agent's
assertion for a protected decision. No merge to main follows
automatically from finishing this list.

### One-time migration and everyday use

Defer M1 until the operator wants to move the live store. Continue
everyday canvas and trusted agent workflows on the separate v2 store.
Keep the disposable rehearsals and the outcome comparison available.
A successful fixture run alone never authorises a live move.

For a project spanning repositories, select named roots from private v1
snapshots and follow both sides of parent relationships. Reconcile aliases
and archived incarnations explicitly. Record out-of-scope children as
references. Preserve historical evidence independently of editable tasks.
An archive entry alone never proves completion. Use Archived when the
outcome is uncertain, Abandoned for confirmed abandonment and Verified for
confirmed completion. Hide Archived and Abandoned by default with explicit
state filters to reveal them. Deferred work remains in the backlog. An all-spaces planner
may stage named roots from explicitly configured host snapshots in an
existing space with registered repositories. Preserve the previous stage
on gaps and require its selection hash for replacement. Preview remotely, then
apply the reviewed digest atomically after approval. Require a repeat
preview with zero changes. Never expose a remote filesystem selector.

For one selected tree, use the [scoped import rehearsal](../v2/migration/import-tree.md).
Preview the selected JSON files against a backup, verify identities and
historical statuses, then apply only the reviewed digest to the same
destination state. Keep PR waits separate from internal review. Preserve
corrections in report history. Require discoverable field schemas, specific
validation errors and rollback-only previews on both local and signed
planning paths. Whole-store migration still requires the checks below.

For the one-time job, the coordinating agent records each step in a
private migration manifest outside the stores being replaced.

1. Inventory all writers and preserve each replica before synchronising.
   Record frozen revisions, file digests and unresolved differences.
2. Stage the reconciled data separately. Ask the operator to settle
   conflicts. Compare task identities, relationships, outcomes, aliases,
   evidence and required workflows against the frozen source.
3. Verify restore and reverse export including a post-import write in
   isolation. Present remaining gaps and rollback evidence to the operator.
4. Follow LLP 0009 steps 6–8 for the switch. Stop on changed inputs or
   missing evidence. After interruption, verify the last recorded result
   before resuming. Preserve the source snapshot and keep staged data separate until approval.

### Joining the R2 experiments

Develop R2a–c in parallel with synthetic inputs. Keep the parent blocked
until the real execution checks pass. A local second database can simulate
a missing acknowledgement but cannot prove survival of a lost host.

At admission, check the budget and reserve the task, machine capacity and
subscription in one SQLite transaction. Race two eligible tasks for the
last shared subscription slot. The loser must retain no task or capacity
claim. Inject a failure immediately after reserving the subscription and
verify that a retry can still use the slot. Replaying the winner after a
lost reply must return the original pin even if other accounts now rank
higher. Do not release work until the recovery journal covers the pin.
Record usage for the admitted session and its attempts even if the worker
later fails. Recheck the remaining budget before authorising more work.

### Two-machine rehearsal for R2

Use M5 Pro 1 for the disposable authority and M5 Pro 2 for the worker
and an independently stored recovery copy. This tests loss of the hub.
It cannot establish survival of simultaneous loss of both machines.
Keep the development board, v1 store and real account credentials out
of the rehearsal. Use a fresh namespace for each trial.

Prepare four tracks alongside W1a. Run these first with a recording
adapter that cannot start a process. C2 and W1a remain mandatory before
enabling shared execution. A simulated pickup never counts as arrival.

| Track | Fault to inject | Evidence to retain |
| --- | --- | --- |
| Enrolment and recovery | Revoke an installation, disconnect the encrypted journal, then lose the hub after a confirmed write | Refusal for the old worker, no release during the outage, restored operation and original pin |
| Account and usage | Change the target binding before pickup, drop an upload reply, then disconnect the worker | Refused mismatch, one count per message, visible missing coverage from a second device |
| CLI and canvas | Start separately, then race distinct requests for the same task | One reservation, no losing claim, timings and manual steps against B1 and the narrower v1 fix |
| Interrupted pickup | Stop before pickup and separately lose the launch reply after acceptance | Original operation, authenticated creation and arrival evidence, no second launch |
| W1a | Delay visibility and present a decoy thread quoting the marker | Verified effective runtime restrictions and unique launch correlation independent of prompt text |

For the R2 live trial use one harmless read-only task in a disposable
checkout. Record operation, installation, attempt and receipt IDs without
credentials or transcript content. If provenance is inconclusive, retain
the claim and show uncertainty. This passes the duplicate-prevention check
but leaves the milestone open. Require exactly one verified arrival for
each successful run, including recovery, before advancing to O1.

### Hybrid orchestration fixture

Use a trusted parent to plan two steps, research and synthesis. At
registration pin the plan revision, deadline and whether synthesis needs
parent review. Ledger owns the repeatable work. On completion, capacity
change or restart, scan the registered pair and recheck admission. A
known capacity deferral can retry the same operation. An uncertain pickup
holds its claim. A queued wake never counts as a decision.

When review is required the parent evaluates the research and chooses
whether to continue within scope or bring a proposed change to the
operator. The first decision survives restart. Escalation leaves synthesis
unreserved. A new scope or deadline needs a newly authorised plan.

The [trial](../v2/hybrid/hybrid.test.ts) drives scans, a recording queue
and parent choices directly. It assumes a trusted caller and a successful
research receipt. It tests admission only. A real worker must recheck
budget and authority at pickup. Live event wiring, operator approval,
parent replacement, T3 delivery and off-host recovery remain separate
gates. No production execution rule changes in this experiment.

### O2 agent administration trial

Replay the same two-child feature in v1 and v2, including a parent restart
after one child finishes. Record each explicit bookkeeping action by role
and category using [LLP 0009](0009-ledger-v2.rfc.md#what-counts-as-success).
Check that the resumed parent can obtain the next eligible task and its
context, and that the board reflects both deliveries without duplicate
reports. Publish both counts, operator interventions and any missing
observations. Keep the manually coordinated canvas search run as a v2
reference. It does not establish the v1 baseline.

## Module boundaries and data

Keep the prototype under `v2/` with its own typecheck and fast test entry.
Use Node 22.13+ with built-in SQLite available for the prototype. Leave
v1's Node support untouched. Start with in-process methods. Add HTTP and
MCP as clients of the same validated commands. The service alone owns the
production database. E6 uses the local fixture boundary above. Keep UI components independent of storage and T3.

- F1 stores stable item ID, kind, title and revision. Each append-only
  event also holds its operation ID, canonical request and original result.
  Use one transaction and unique constraints. Reject an ID reused with
  different inputs. Only synthetic non-sensitive planning data is allowed.
- F2 adds spaces, membership keyed by space and item, per-view layout,
  ordered rows and typed edges. Validate the graph before committing edits.
- C2 introduces trusted planning-thread pairing and selection grant
  records (bound to installation, thread, session generation, store,
  authority epoch, object IDs and revisions, allowed actions, expiry and
  revocation) before R2. Ship hub-filtered read-only selection sharing
  first, then version-checked scoped edits inside authorised
  destinations, proven with live revocation and browser bypass tests.
- R2 extends the grant model from C2 with execution and operator-presence
  action grants, and introduces separate authenticated operations,
  claims, private payload storage, pending work, receipts, the off-host
  encrypted append-only recovery journal barrier (verified before
  acknowledging success or releasing any effect) and core metering.
  Record metering by source event, session, attempt and workflow version
  from the first real run, extracting usage from local transcripts with
  durable upload, reusing v1 pricing and attribution tests, keeping
  estimates distinct from observed usage and recording failed or
  unresolved attempts and missing-usage labels. Replace prototype
  acknowledgement with the RFC recovery protocol before shared execution.
  Import fixtures explicitly or discard them. Never silently upgrade.
- O1 builds on R2 metering and recovery with checkpoint-bound child
  continuation across context resets, time-box deadline enforcement,
  message-level usage deduplication across delegates and resets,
  queue-only wakes, applied-answer receipts and second-device history
  and usage reporting while the worker is offline.

Reuse v1 worktree guards, identity checks, hooks, account selection and
model registry behind tested adapters. Keep Git mailbox readers until
drain and rollback rehearsal. Remove duplicate paths only against the
replacement map in LLP 0009. Defer custom graphs, embedded HTML, full
playback controls and workflow experiments until the primary path works.

## Experiments and feedback

**S1.** Use an independently opened planning thread with no task yet,
two sessions, two selections and a private canary outside both. Verify
the hub authenticates the calling session via trusted runtime pairing
independently of tool arguments. Test read-only filtering first, then
version-checked edits, stale selection, live revocation, indirect links
and broader integrated and separate browser bypass attempts. Record
adapter versions and actual outcomes. If confinement fails, disable
isolated sharing and report the gap. Keep S1 on synthetic fixtures.
The trusted lab shares its whole disposable workspace.

**P1.** Run the isolated LLP 0008 inbox pilot on two opted-in machines
before shared v2 execution. Verify installation binding, inbox delivery,
receipts, private streams and recovery tests without granting thread
execution rights.

**W1a (R2 gate).** Send one uniquely identified harmless launch request
to a disposable checkout on two opted-in machines. Lose the launch
reply, restart the worker and distinguish a quoted marker from the real
launch. Require verified provenance, enforcement of the requested
runtime mode and one arrival. Record uncertainty without retrying an
ambiguous effect.

**W1b (O1 gate).** On real adapters, prove the worker can queue a wake
during an open question without answering it, identify the exact pending
question request and verify durable applied-answer consumption before
recording the decision applied.

**Test loop.** Run `npm run test:v2` and `npm run typecheck:v2` on each
slice. Use deterministic in-process fixtures, fake clocks and injected
failures. Keep one disk reopen check. Aim for a core suite under two
seconds locally, measuring elapsed time before adopting any hard limit.
Separate network, browser, real T3 and forge checks. Record which were
actually run. Run `npm run llp` for document changes.

# LLP 0009: Ledger v2

**Type:** RFC
**Status:** Draft
**Systems:** ledger CLI, ledger serve, ledger store, ledger mod, ledger-t3 mod, visualiser
**Author:** Codex
**Date:** 2026-12-15
**Updated:** 2026-12-20
**Related:** LLP 0000, LLP 0001, LLP 0002, LLP 0003, LLP 0004, LLP 0005, LLP 0006, LLP 0008, LLP 0010, LLP 0011, LLP 0012

## Proposal

**Use one central SQLite authority for shared work.** The machine serving
the visualiser runs the task service and the message board. One database
transaction records a decision, its history and what each worker owes.
Git remains the home of source code and an optional export of Ledger data.

[LLP 0012](0012-agent-owned-execution.decision.md) governs execution.
Ledger owns the shared record and validates reservations. The authorised
orchestrator chooses work and uses its own tools to delegate and recover.
For routine supervision Ledger accepts the current orchestrator’s signed
assessment of the exact handoff, including recovery after interruption.
Independent worker attestation is optional under LLP 0012. Keep uncertainty
held and preserve the separate proof required for protected actions.
Earlier proposals for Ledger to run sessions, dispatch, wake or retry
workers are retained as experiments only. Their safety requirements
still apply to equivalent real effects.

**Continue a task tree from any compatible agent.** In the first
everyday version an agent pulls context on demand through the CLI or
equivalent MCP tools. The operator initiates work in conversation.
The canvas supports planning, inspection and decisions. T3 is one
host for that conversation. [LLP 0010](0010-ledger-v2-vision.explainer.md)
describes the experience.

### Everyday contract

Keep the core usable without a harness adapter, startup hook, persistent
thread or launch service. Store stable task, run and operation identities.
Treat harness links as optional navigation. Agents use their own tools
for delegation and questions where available. Skills explain the protocol.
A missing capability leaves the relevant action pending with a reason.

One orchestrator owns a parent tree across repositories, with separate
delivery rules and credentials for each target. Another session may read
authorised context and relay an instruction to that owner. Persist the
instruction, acknowledgement and outcome separately. Recheck changed
constraints before further effects. If the owner disappears, preserve
pending work and require the operator to choose a successor. Fence the
outgoing writer before transfer. Reading a task grants no ownership.
For this choice alone, accept the trusted incoming agent’s signed report
of explicit conversational confirmation as specified in LLP 0012.

A ready dependency, incoming message or PR change can update durable
state without inference. A future check-in retrieves pending actions.
Idle work can remain ready indefinitely. Continuing an authorised run
still requires valid ownership, scope, budget and permissions. New work
requires explicit direction. Surface changes on the affected tasks at check-in.
Defer push notifications and automated wake helpers.

The T3 pilot and browser-start, launch, queue and wake experiments
document earlier designs. They are outside the active delivery path.
Keep every applicable safety gate for real effects. Unsupported proof
disables the protected operation. The everyday path confers no exception
to production identity, isolation, durability or migration requirements.

**E6 trial boundary.** One operator on one trusted host may use the
local CLI and canvas service against the same disposable planning fixture.
Both use PlanningStore transactions on local disk. Assume all participating
processes can read the whole fixture. Use synthetic data. This trial
proves neither remote access, caller isolation nor off-host recovery.
Only the hub opens the production database. Never share its file with a
CLI, mount it remotely or authorise execution from a lab record.

### How the everyday tools cooperate

A normal conversation has no startup query. On task intent return a small
index with counts, freshness, task links and available detail reads. A recap
is read-only. Explicit delegation lets the owner pursue the agreed goal,
including independent branches, within the current permissions. A second
agent records an instruction for the owner and reports its outcome. Never
treat a missing owner as implicit authority to take over.

Offer Quick Work for a self-contained change. After agreement skip task
registration and context lookup. Keep repository rules, isolated checkout,
build locations and cleanup consent in force. Ask before expanding into a
task tree. A standalone PR can still be followed.

When asked to place new work, Ledger can recommend an eligible host using
fresh capacity, provider availability, repository, tool and disk evidence.
Explain exclusions and unknowns. Honour explicit machine and model choices
or report why they cannot be satisfied. The agent uses its own harness to
create a thread. A recommendation neither reserves an account nor launches
work. The later scheduler must independently revalidate and reserve capacity.

### Changed tasks

Use the inbox internally to associate observed changes with the tasks
waiting for them. Keep stable event identities and replayable cursors for
PR observations, questions, instructions and readiness changes. Deduplicate
replays. Show observation gaps until reconciled. Tracking a standalone PR
remains available on request without creating a task or a canvas badge.
Observation needs no agent turn or active checkout.

Replace standalone Inbox navigation with a red dot on the space chooser
when any authorised space has unseen task updates. Show a dot and the
number of distinct changed tasks beside each affected space. Mark each
affected card and propagate the indicator through collapsed parents.
A parent representing a child adds no extra count. Keep task status colours
independent. Provide accessible labels and a way to reveal filtered matches.

Opening a task shows a compact **What's new** summary with linked sources
and marks only that task's successfully displayed updates seen. Opening a
space, expanding a parent, selecting a task for an agent or querying changes
does not clear them. Offer **Mark as seen** for one task and **Mark all as
seen** for a space, including by explicit conversational request. Scope each
receipt to the operator, task and observed cursor. Shared placements reflect
the same receipt. Bulk clearing covers only tasks in that space at the
displayed snapshot. Preserve later arrivals even during a clear or retry.

Seeing an update never answers a question, resolves a wait, approves a
change or starts work. Retain outstanding decisions and task history.
Agents can retrieve changed tasks and targeted details on request.
Persist a revisioned selection per numbered canvas tab in its current space.
Keep view preferences per tab and space. A space switch clears selection.
The operator supplies a toolbar number. Scope routing to a command or save
the exact canvas identity per conversation. Support multiple callers and
no permanent agent connection. A stale, missing or recycled address must
never redirect commands. Selection changes alone trigger no agent action.
Keep shared task data live. Protect signed edits with the canvas identity,
active space, selection and task revisions in addition to the grant.
Reading selected tasks includes recent updates already seen. Record
completed follow-up separately for exact task and event pairs. A handled
receipt cannot substitute for a decision, an answer, or execution evidence.
Opening another sheet, reading events or selecting tasks never handles them.

### Task working memory

Compose one working record from authoritative SQLite facts. The existing
description owns context, goal, acceptance criteria and links. Reuse
requirements, plan rows and dependency records with their own revisions.
Keep permission records authoritative outside this text. Add stable
entries for missing decisions, rationale, rejected alternatives, open
questions, references and next action. Distinguish observation, inference
and operator decision. Update as planning progresses. Recent canvas
reports are a display summary and may expire.

Read by stable task ID in one consistent snapshot. Resolve canonical
ancestry and dependencies independently of space membership, filtering
and folds. Authorise each read separately. Include a revision token
covering the relevant facts and relationships. Recheck it on detail reads
and before relying on a plan. On drift refresh the index. Flag missing
or inaccessible guidance without disclosing protected identifiers or
content. Pause dependent actions until the gap is resolved.

Count Unicode code points in the deterministic LF-normalised rendering
of active sections, including headings and reference labels. Exclude
history and linked bodies. Keep the description's separate 15 KiB JSON
limit. Reject memory edits exceeding 16,000 rendered characters with
section sizes. If existing facts alone overflow, retain them, return
a flagged index and allow section reads and size-reducing edits.
Never silently truncate constraints.

Apply targeted edits atomically with revision checks and replay-safe
operation IDs. Bind compaction consent to the task, snapshot token and
exact proposed changes. Reject stale approval and leave cancelled edits
unapplied. Preserve live constraints, unanswered questions and still
relevant reasons. Retain retired entries in revision history.

The orchestrator chooses where shared knowledge belongs. Reference an
existing LLP, section and relevant revision from the parent when it
already explains the decision. Children pull applicable parent entries
and keep their own progress. Surface changed or missing references on
resume. Never silently treat outdated guidance as current.

### Independent PR tracking

Key a tracked PR by forge, repository identity and number. Allow zero
or more task links. Register or stop tracking explicitly or through an
agreed workflow. Keep the last observed head, checks, comments, reviews,
merge or closure and freshness. Deduplicate observations, reconcile on
reconnect and report gaps. Expose changes since a cursor and current
state to agents and the visualiser. Reading changes leaves decisions open.
A closed PR alone cannot satisfy a merge condition. Monitoring grants
no publishing authority.

### Automatic observation of tracked PRs (B.9)

Run one observer on the Ledger host, independent of the canvas, T3 and
agent sessions. Start observation for explicitly registered delivery links
and standalone follows. Keep imported history and incidental URLs passive.
Share observation by forge, stable repository ID and PR number across
authorised links. Apply access checks separately when projecting results.
Release live capacity when no active consumer remains. Preserve final
snapshots, detect reopens for unresolved closed requirements through
reconciliation and allow explicit refresh.

The first release uses batched reads only. Share a persistent budget
across spaces and manual refreshes. Keep the host idle without due work.
Queue overflow by age and pause on provider limits. The initial cap is
150 requests per rolling hour, including at most 30 detail reads.

Defer outbound [GitHub Event Streams](https://docs.github.com/en/integrations/how-tos/using-github-event-streams).
Treat events as hints. Open the stream before taking a baseline, coalesce
bursts by PR and read authoritative state on change and reconnect. Renew
expired subscriptions. Persist observations and gaps, tolerate duplicates
and reordering, and never assume replay. Respect account capacity and
other clients' subscriptions. Release only subscriptions owned by Ledger.

Use bounded, batched GraphQL reconciliation for unavailable or full streams,
unsupported signals and recovery. Prioritise active requirements and give
overflow a fair turn. Back off on errors, honour rate limits and avoid
per-PR timer loops. A heartbeat proves transport health only. Preserve
the 15-minute evidence limit, refresh before relying on a gate and show
last-known data with its age when freshness cannot be established.
Evaluate CI across the current head, including required commit statuses.
A single completed suite cannot establish that all checks passed.

Automatic collection changes no recorded reports or permissions. Reuse
the existing journal, task projections and receipts. Reading stays on
demand. No automatic agent wake, external reply, approval, merge, cleanup
or verification follows from observation.

### Explicit GitHub registration and space catch-up (B.10–B.12)

**One task action.** Accept a GitHub URL or an explicit kind with
`owner/repo#number` from the canvas or a signed planner. Resolve identity
on the host. Require an authorised task placement and a repository
registered on the space. Explain how to add a missing repository. Reject
ambiguous references, other hosts and kind mismatches. Never require an
agent to supply a numeric repository ID or access the host filesystem.
Preserve the existing low-level PR commands and their evidence guards.

**Agent surface.** All examples take `--space SPACE`. Publish
offline schemas, structured errors and examples with each command.

| Intent | Command |
| --- | --- |
| Watch a PR without gating work | `link-pr TASK owner/repo#123 --track` |
| Require delivery, defaulting to merge | `link-pr TASK owner/repo#123 --require merge --base main` |
| Follow an issue | `link-issue TASK owner/repo#45` |
| Inspect or detach | `pr-links TASK`, `issue-links TASK`, `unlink-pr TASK REF --revision N`, `unlink-issue TASK REF --revision N` |
| Resume a pending registration | `link-status OPERATION` |
| Catch up and drill down | `changes`, `changes --cursor CURSOR`, `changes --task TASK` |
| Explicitly acknowledge displayed updates | `mark-seen TASK --through TOKEN` |

The page cursor advances the read. Each task has its own acknowledgement token.
The feed respects folded visibility. The original actor can use `link-status`
to finish an authorised edit once evidence is available. If the branch was
omitted, repeat the request with its operation ID and confirmed base.

Require an explicit tracking or delivery choice for a new PR. Delivery
defaults to merge and supports review, approval or checks. Confirm the
observed target branch before committing delivery. A tracking link never
changes readiness. Description URLs, pasted text and imported references
stay passive. An issue is tracking-only in this release. Its closure
reason, including not planned, cannot establish delivery, fix a task,
verify a backport or imply a PR merged.

**Durable registration.** Preview validates scope and inputs against
local evidence. Return unresolved when a provider read would be needed.
Dry runs consume no GitHub calls and create no queue entry, link, receipt
or history. On commit, reuse fresh evidence or return a pending operation
with a stable ID. Persist the intent before dispatch. Bind retries to the
same actor, space, task, reference, mode, revision and operation ID.
Coalesce lookups across authorised consumers by forge, repository, kind
and number, using the stable repository ID after resolution. Validate
returned identity, base and policy evidence. Recheck access, placement
and revision before publishing a link. Failure must identify the rule
and recovery action without leaking private data. Never leave an active
orphan follow. Recover interrupted commits idempotently across the two
stores. Seed each link at its own baseline without replaying old changes.

**Observation.** Extend the B.9 host queue and budget to initial lookups,
issue reads, retries, direct checks and manual refresh. Share the rolling
150 requests, 30 supplemental reads and 200-point target across both
kinds and all spaces. Batch by due time, preserve fairness, honour backoff
and expose gaps. Never poll per tab or start a second allowance. Release
unused subscriptions after the final active consumer leaves. Preserve
independent follows and historical receipts. Record issue state, closure
reason, title, labels, assignees and comment activity with observed time.
Keep comment bodies out of the feed. Distinguish an unknown observation
from closure. Render distinct issue nodes, tracking links and PR delivery
arrows. Use the same inline controls, task detail and change indicators.

**Pull-based catch-up.** Read the existing authorised task journal with no
canvas selection, startup read, GitHub fetch or scheduled agent. Default
to unseen changes grouped by task. Return bounded pages with task and
source links, kind, change summary, observation time, freshness and a
stable snapshot cursor. Recheck visibility on each page. Reuse the
operator's task receipts across placements. Deduplicate shared events,
exclude pre-link history and preserve newer arrivals on acknowledgement.
A read never marks seen. Treat provider content as untrusted data.
Investigate comments or backports only on demand. No registration,
observation or acknowledgement authorises posting, closing, merging,
changing a task report or launching an agent.

### PR nodes and external requirements

When an agent uses a PR as a deliverable, explicitly register it with
Ledger and associate it with the task. Ledger places a PR node in each
authorised space showing that relationship. Resolve the forge, stable
repository identity and PR number before deduplicating. A PR can serve
several tasks, and a task can require several PRs across repositories.
Keep standalone follows, incidental links and existing description URLs
passive. Preview any conversion of old links. Never scan unrelated PRs.

Default a delivery link to **merge**. An agent may explicitly choose review,
approval or checks instead. A PR closed without merging blocks each task
requiring its merge. Show the reason and a deduplicated **What's new**
badge. Marking it seen leaves the blocker in place. On reopen, re-evaluate
the condition and clear only the blocker caused by closure.

Flow is the only canvas layout. Solid arrows run from earlier work to the tasks
it unlocks. Keep branches side by side where possible, with a prominent
state-tinted parent header. Place PRs beside their tasks inside a shared
parent, or outside when they span parents. Dashed delivery arrows always
point to PRs. Store the camera per canvas and space. Pan across cards and
background, pinch to zoom, and respect reduced motion during touch panning.
No manual node moves or layout controls. Ignore existing positions and
preserve task reports and prerequisites. Keep live updates active.

Keep paired branches together on narrow screens and center their shared
prerequisite and follow-up where possible. Distinguish potential parallelism
from observed activity. Count distinct runs on visible direct children with
a current claim and a worker claim or progress event under two minutes old.
Show the model and machine when available. Expire the indicator even offline
and respect reduced motion. A Working report alone cannot establish activity.
These signals never change task state, scheduling or the layout.

Show the condition in the
line tooltip on hover or tap. Keep checks, reviews and freshness visible
on the compact PR card. Keep tracking and parent-child lines
free of arrowheads. Provide PR details on hover, keyboard focus and tap.

Store the condition on the relationship. Guard changes and removals with
revisions and retry identities. Distinguish a tracking link from a required
outcome. Keep this separate from machine capabilities and ordinary task
prerequisites. Unlinking one relationship preserves other links, standalone
tracking and historical evidence. A hidden placement cannot erase a wait
or disclose another space's private context.

Associate each evaluation with its observation, head, target and freshness.
Use explicit merge evidence for the intended destination. For review, count
a qualifying submitted review since the agreed baseline. For approval,
require the applicable approval policy. For checks, require the applicable
required checks. Evaluate mutable conditions against the current head and
invalidate outdated results on push, dismissal or policy change. Missing,
stale or partial evidence remains visibly unknown. An aggregate green status,
a comment or a single approval cannot establish all of these conditions.

Derive the visible state before filtering or folding. Record when local
work is complete and verification is still due. While independent work is
active retain Working. When external requirements alone remain, show
Waiting and name each outstanding condition. After all required outcomes
are confirmed, show **Ready for verification**. Keep internal Review
requests, explicit blockers and Verified decisions separate. Preserve
reports and their history. A satisfied condition never verifies a task,
releases a task prerequisite, submits a review, merges, or wakes an agent.

Distinguish a container from a parent doing work. A container reflects its
children even with an earlier coordination report. Show Waiting when all
remaining paths lead to external waits, including downstream planned
tasks that cannot start. Surface blockers, work in progress, actionable
planned work and verification needs. Keep unknown paths explicit. Only
fully verified children can yield an inherited Verified display. Preserve
the existing behaviour for parents doing independent work. Require
explicit container intent before superseding a parent's reported state.

Put a state badge where the state is owned. An expanded container whose
inherited state is carried by a visible child shows no badge or reason of
its own. Its frame keeps the state colour, and its progress line counts
the carriers, for example *10 of 11 verified · 1 blocked*. A folded
container, or one whose carriers are all hidden, keeps the badge and
reason because no child is there to show them. A state reported on the
parent itself, a parent's own pending delivery and readiness for
verification keep their badge. Working and waiting counts appear once
in the activity line alongside active runs. Ready children do not count
as waiting. Accessible labels still name the state.

On external waits, checkpoint and release idle compute and capacity
once safe. By default remove reproducible outputs, dependencies and
the disposable checkout after verifying stopped writers, recoverable
source, pin and retained evidence. Honour explicit retention requests.
Preserve dirty, unpushed or uncertain work and flag the reason. Rebuild
from verified source on resumption. Waiting never authorises destructive
retirement, branch deletion or loss of local-only material.

This is a proposal for a selective rewrite. It authorises no deployment,
data conversion, cancellation or removal. The separate inbox pilot is described in [LLP 0008](0008-message-board.rfc.md). A successful
pilot proves delivery to an inbox. Thread execution needs separate proof.

## Trusted fleet experiment

This historical trial used a disposable Ledger feature with two
opted-in machines. [LLP 0011](0011-ledger-v2-implementation.plan.md)
defines the four workstreams. This experiment asks whether a real T3
parent and child can finish scoped work while Ledger keeps the plan
moving and explains every transition on the canvas.

**Trust boundary.** Trust the operator, both hosts, T3 and participating
agents to follow the agreed procedure. Assume each agent can see the
whole lab and exercise its local OS privileges. Use a fresh SQLite
namespace, disposable checkout and separate lab credentials. Expose
only the lab to participating sessions. If the hosts cannot keep
sensitive material out of reach, use a separate account or host before
running. Pair each installation through a trusted operator channel.
Authenticate requests over an encrypted connection and bind each run
role to its enrolled installation. A thread ID is useful for navigation.
It does not authenticate a caller.

The rest of this RFC specifies the production contract. Only this lab
may use cooperative agent reports in place of independent T3 launch,
session, account and runtime evidence. Label those fields **reported**
or **unknown**. Do not promise selection isolation, charge a particular
subscription on assumption, or run work requiring a proven sandbox or
account. The lab uses local durable commits and stops on loss of the
authority. Never resume a lost or rolled-back database as a new writer.
Reconcile outstanding effects manually before starting another trial.
The lab cannot qualify production recovery, private sharing, protected
actions or cutover. Never fall back to it when a production check fails.

### One feature, one parent, one worker

1. The operator approves a fixed plan outside the agent session. Pin
   the repository, base, allowed changes, local branch, installations,
   parent, budget, deadline and permitted delivery. Limit the trial to
   tests and a local commit. Exclude publication, impersonation, merge,
   deletion and changes to privileges. Changing scope needs new consent.
2. For this one fixed worker, evaluate readiness on request. Allow
   explicit retry after a known capacity deferral. Atomically reserve
   the task and available capacity, persist the operation and record
   one dispatch permit. Bind retries to the same request and plan.
3. The parent consumes that permit through Ledger before invoking native
   T3 delegation once. Consumption commits before the call. A duplicate
   caller gets status only. A lost reply or crash in this window holds
   the reservation as uncertain, even if no call occurred. Reconcile
   against the existing operation. Never infer failure from silence.
4. The worker presents its assignment to Ledger before touching the
   checkout. Conditionally claim once against the active installation,
   plan, operation and deadline. Reject a second worker or stale
   generation. Recheck authority at each transition. A matching claim
   can establish reported arrival during reply loss. A late parent
   receipt cannot regress it. Stop new effects on disconnection,
   revocation or expiry. Retain unresolved claims until the old writer
   is known to have stopped.
5. The worker reports progress, usage coverage, tests and the exact
   local commit. The parent reviews evidence, decides within scope and
   escalates exceptions. Persist its first decision per review revision.
   Hold ambiguous results for reconciliation. Keep delivery,
   acceptance and cleanup distinct.

Reuse the SQLite task service and pending work records. Commit each
transition, ordered event and next obligation together. Deduplicate by
operation and event ID, reject conflicting replays and resume pending
work on reconnect. Let the parent pull pending decisions on return
or handle a native completion notification. A notification is only a
hint. If no parent is available, show the pending decision and wait.
Do not send arbitrary text into a waiting question. Render the same
events on the lab canvas without a second reporting step. Keep private
prompts, credentials and raw transcripts out of the projection.

Ledger enforces its own state transitions. The trusted worker checks
its local files, commands and runtime. This cooperation cannot confine
a process with wider host access. Use the single lab command contract
in LLP 0011 for both skills and the read-only card history.

Skills describe how to use this interface. Hooks can remind agents or
catch mistakes. Run with hooks disabled to prove that Ledger itself
rejects invalid transitions. Avoid a second scheduler, a new chat
surface or a T3-specific task schema.

## What an open canvas downloads

An open canvas asks for its space every 2 seconds, often from a phone. Send
only what changed.

- The JSON addresses that the page polls carry an `ETag` over their exact
  bytes, including worker activity. Other answers carry none, also
  `/api/machines`, which holds the current time. A poll sends the tag back in
  `If-None-Match`. The same bytes give an empty `304`, also after a server
  restart. A request without that header always gets the full body.
- The page uses a `304` only if it names the copy it holds, by `ETag` and by
  `X-Ledger-View`. Otherwise it drops the copy and asks for the full body.
- `X-Ledger-View` still covers only the plan and guards writes. A `304`
  carries it too. It is not a cache validator, because it leaves out workers.
- Plan data stays `no-store`. The page keeps the last complete body in memory
  and never in the browser cache. An aborted or half-received body is not kept.
- Answers with plan text are never compressed. Their compressed size could leak
  private text to someone who can add text to the plan and watch the traffic
  (BREACH). Built files hold no plan data, so the server compresses those from
  1 KB with Brotli or gzip, when the client names one in `Accept-Encoding`.
- Files in `/assets/` with a content hash in their name are cached for a year.
  They hold no plan data. `index.html` stays `no-store`, so a new build shows
  at the next load.

## What counts as success

**Ship v2 when people can complete work more reliably and with less
intervention than in v1.** Compare each operation against v1 on the same
machines, tasks, permissions and failure scenarios. Record the starting
revision and adapter versions. Apply the acceptance matrix to the
capabilities being shipped.
Legacy launch and wake benchmarks do not gate everyday coordination.

| User outcome | Compare in both versions |
|---|---|
| Start the intended task | Successful arrivals in the right checkout per request, time to arrival, duplicate or misdirected threads |
| Finish without babysitting | Manual retries, pasted commands, repeated questions and operator interventions per completed workflow |
| Reduce agent administration | Count avoidable steps across the parent and all workers per completed workflow. Include finding ready work, rebuilding context, copying IDs, polling for completion and duplicating status updates. |
| Recover after interruption | Time to a verified outcome, stranded operations and cases requiring manual repair after disconnect or restart |
| Coordinate children | Missed questions, duplicate child launches and time from child completion to the parent's next valid action |
| Understand what happened | Can the operator find the owner, thread, current state and next safe action without reading logs? |

For orchestration, require fewer agent steps than v1 without increasing
operator intervention or losing review evidence. Count a step whenever an
agent must explicitly perform a bookkeeping action, even inside a batch.
Exclude implementation, substantive review and required approvals. A
missing observation is unknown, never zero.

Before a trial, name the user problem and the improvement expected for
that route. Record failures and unresolved attempts alongside successes.
Separate required approvals from avoidable intervention. A faster start
that bypasses consent fails. Demonstrate the improvement, investigate
regressions in the other workflows and retain v1 wherever v2 cannot
meet the safety contract. For example, a browser start should remove the
copy-and-paste step and recover the same thread after a lost response.

Use [LLP 0000](0000-ledger-architecture.explainer.md) and the code at
`495a7fd` for the design baseline. Compare against the deployed v1 again
before cutover. Distinguish shipped behaviour from plans. LLP 0007 at
that revision already selects Claude accounts.

### Simplicity as a design check

The early estimate explored whether a redesign could roughly halve the
14,261 lines of orchestration code at `495a7fd`. Only the optimistic
estimate approached that reduction before transport. The design remains
unproven. Use this exercise to identify duplicate responsibilities and
unnecessary handoffs. There is no line budget or recurring size check.
Keep code that makes recovery, permissions and maintenance clearer.

## Following a feature in the visualiser

Give each feature a stable page that survives retirement. Open it on the
current run. Show the parent goal, child dependencies, work in progress,
what is waiting on whom and the next decision. Keep the graph and the
history linked. Selecting a child filters its history while keeping both
ends of a conversation visible. Selecting an event highlights the tasks
involved and opens the evidence behind it.

### Canvas and selected context

Store space membership, bookmarks, positions and fold state separately
from task identity. Reference a stable task ID from each view. An idea
needs no repository, checkout or launch. Promote it explicitly, retaining
its identity and requiring project resolution before execution. Permit
inline work to become a child through a version-checked operation that
preserves progress and validates the resulting dependency graph. Keep
placement edits separate from changes to parentage or execution.

Expose typed hub operations through a Model Context Protocol (MCP)
adapter. An independently opened planning thread with no task, repo or
prior launch authenticates before any task exists through a trusted
pairing: the enrolled local adapter verifies the live T3 environment,
thread and session generation from the runtime and binds a single-use,
short-lived pairing challenge to that identity, which the authenticated
operator confirms at the hub. Never trust thread IDs, session flags or
prompt text supplied by the model. The operator then shares a snapshot
of selected object IDs and revisions with that verified T3 thread and
session generation. Bind the pairing and grant to the installation,
environment, thread, session generation, store, authority epoch, allowed
actions and expiry. The paired capability is selection-only: it grants
no task ownership, no worker or parent execution rights and no operator
presence. Verify it on every read, event subscription and write. Reject
stale edits. Require a new grant to widen selection. Changing focus must
never redirect an outstanding request. Revocation, expiry or session
replacement closes streams and prevents further reads or edits,
requiring fresh pairing to re-establish. Revocation cannot retract
content already delivered.

Default to read access. Filter edges, search, history and attachments at
the hub. A link confers no access to its target. Allow creation only in
an authorised destination. Apply normal task, scope and approval rules
even for a shared object. No MCP call can attest operator presence.
Keep agent-facing grants isolated from browser credentials and unrestricted
page tools. If the agent can inspect the full canvas through another tool,
or the adapter cannot verify the caller, disable isolated sharing there.
Test integrated and separate browsers before relying on either.

**Discuss further** opens the authorised T3 conversation for that option.
It leaves the question pending until the answer protocol below succeeds.
Keep direct editing and structured decisions usable with T3 closed.

### When the host repeats an answer

Every open tab polls the same addresses, and each answer reads the whole store.
`v2/server/reuse.ts` keeps the last answer of each polled address and sends the
same bytes again while nothing it was made from has changed.

- The host compares a mark before every answer. It covers every commit in the
  planning, PR and message databases, by this host or another process, and the
  other files that the address reads. Equal marks mean equal inputs. A busy or
  unreadable source, or a mark that changed during the work, is never kept.
- The clock is not in the mark. No answer is repeated for more than 30 seconds,
  so a change that only time makes, such as PR evidence that gets too old, shows
  at most that much later. A recorded change is never late.
- A tab says every 2 seconds that it is open. That write goes to a table that no
  polled answer reads, so it does not count. Any other write counts, even one
  that shows nothing new.
- Every request still passes the host, origin and login checks first. Signed
  requests, writes and the checks before a write never use a kept answer. After
  a refused write (409) the host forgets all of them.
- `LEDGER_V2_REUSE=off` turns this off.

### One history for changes and conversations

Show implementation, questions, decisions, tests and PRs together. For
example, a feature to export invoices might have this history.

| Time | Participants | What happened |
|---|---|---|
| 09:00 | Operator → Export invoices | Approved a plan with API, UI and integration test tasks. |
| 09:02 | Parent → API and UI | Both started. Integration tests wait for the API and UI. |
| 09:14 | UI → Parent | Asked whether dates should follow the screen locale. |
| 09:17 | Operator → Parent → UI | Chose ISO dates for exports. UI resumed. |
| 09:31 | API | Checks failed on an empty invoice. Open the failing test and subsequent fix. |
| 09:45 | API and UI → Parent | Both changes landed on the integration branch. |
| 09:46 | Parent → Integration tests | Started because both dependencies were satisfied. |
| 10:05 | Parent → Operator | Presented the combined diff, test evidence and review for the current PR head. |
| 10:12 | Operator → Parent | Approved merge. The forge confirmed it. Cleanup is pending. |
| 10:16 | Operator → Owners | Reviewed cleanup and chose Retire. Child owners acknowledged, then the parent retired. |

A returning operator can choose **Since my last visit**, **Needs me**,
**Conversations** or the full history. Group a question with its answer
and the work it unblocked. Distinguish a message waiting for delivery,
one received, and a decision actually applied. Show the sender, recipient
and time. Collapse routine receipts and retries under the original event.
Keep failures and unanswered questions visible. Never make the operator
infer progress from heartbeats or a moving graph.

Show a concise before-and-after view for a changed plan step, dependency,
owner or task status. Selecting a point in time should explain the state
then, including the reason a child was waiting. Historical views are
read-only. Return to the current run and revalidate state before acting.

### Durable history and privacy

The existing [activity log](../tools/ledger/activity-log.ts) is a rotating
local diagnostic log. Keep its command-argument exclusions. Neither it nor
the board's expiring delivery records can provide a feature's history.

- Record a stable event ID, feature and run, task identities, actor,
  occurrence time, source revision, event kind and relevant change.
  Link causes, replies, operations, PR heads and evidence by ID. Preserve
  historical participants if tasks later move or change parent.
- Save the event or a recoverable intent with each authoritative change.
  Rebuild the history view from those records. Deduplicate retries and
  repeated sync observations. Keep a per-feature ingestion cursor for
  reconnect and paging. Show late arrivals with their original time and
  causal links. Never infer causality from different machines' clocks.
- Retain approved question text, answers and concise decision summaries
  with the task history under its access and retention policy. Never copy
  raw prompts, private inbox notes, credentials or worker logs into the
  timeline. Filter before storage and again on read. Where content is
  restricted, show only permitted metadata. The public activity stream
  must never broadcast protected content.
- Keep history available after message cleanup, browser closure and task
  archival. When older records lack evidence, show the gap. Replaying
  history must never perform an action.

### Evidence from remote workers

The v1 Git task store leaves evidence on the machine that collected it.
For browser runs, the owner uploads approved evidence to a private
artifact store on the hub before declaring the review ready. Authenticate
the installation and verify its assignment. Allow only declared files
within the evidence directory, check size and type, scan for secrets
and redact before upload. Never publish arbitrary worker paths.

Before publishing a manifest, verify the digest and durably store the
immutable bytes both locally and in an independent off-host repository.
Verify the remote object version, length, digest and recoverability of
its encryption key. Include that version in the manifest. Acknowledge
the upload only after the manifest transaction passes the off-host
journal barrier. If either write is uncertain, query by upload ID and
digest before retrying. Keep the worker copy until acknowledgement.
Reclaim orphan uploads only after excluding pending writes and retained
backup references. On restore verify the bytes before enabling dependent
actions. Preserve the manifest in task history with
the run, task, attempt, producing installation, tested SHA, type, size
and digest. Bind the combined diff and review to the exact base and head
commits and the manifest digest. A changed head needs fresh review.
Label child results with their own tested commits. They cannot stand in
for tests of the combined head.

Serve artifacts by manifest entry after checking the viewer's current
access on each request. Keep them with the archive under its retention,
backup and deletion policy, independently of board cleanup. Verify that
required artifacts are retrievable before approval and retirement. If
upload, integrity or retrieval fails, show the gap and block those steps.
An offline worker need not reconnect to serve an acknowledged upload.

### Follow delivery on the canvas

Create the parent, review or edit the proposed split, set dependencies
and select a delivery mode. Ask the agent to start the run. Answer questions, inspect
failures, request corrections and resume eligible work. Show the checks, review findings and exact
revision before merge. Retain the combined diff and link to the forge at that revision. Bind each
protected action to the authorised person, run and current revision.
Invalidate stale approvals when the head changes. A submitted merge stays
pending until the forge confirms it. Preserve the result and evidence on
the feature page.

Use [LLP 0005](0005-subtask-delivery.decision.md)'s single-PR mode for the
first complete trial. Keep other delivery modes and their consent rules
distinct. The first history slice is read-only and follows one real
parent, child question and answer through a state change. Add controls as
their operations pass the permission and recovery tests. Record T3 discussions and GitHub
inspection separately from manual workarounds.

### Who can approve a browser action

Extend LLP 0008's user-presence grant to every protected browser action,
including placement overrides, answers, plan approval, merge and retirement.
Carry the authenticated principal from the trusted hub listener through
the handler to the audit event. Check the allowed origin and session,
require anti-forgery protection and verify a fresh presence challenge
for that person. Neither an originless localhost request, a worker token
nor a claimed username in the body can approve an action.

Bind the signed, expiring grant to principal, action, operation ID, run,
target, expected revision and digest of the exact choices shown. Reject
changed or replayed grants. Atomically consume the grant with recording
the authorised operation. A retry can read its outcome. It cannot execute
the action again. Recheck authority at the last revocable step defined below for merges
and at execution for other actions. Require
fresh approval if the decision changes or its authorisation expires.

For a merge bind the grant to the forge, immutable repository and PR
identities, destination repository and full base ref, reviewed base and
head SHAs, evidence manifest and method. Refresh permissions, reviews,
checks, mergeability and Ledger gates before submission. Require the
forge to enforce the approved head and destination together at execution,
including any queued merge, with required branch protections intact.
If the reviewed base advances, require renewed review. Disable browser
merge unless the forge can enforce these conditions atomically. A final
client read still leaves a race. Record the attempt before calling the
forge and reconcile a lost reply against the actual merge before retry.

### Delegating draft publication

Default to the configured repository identity. Personal credentials stay
in the protected local keychain. Require operator consent even for a
comment. Allow an explicit advance approval for a feature's branch pushes
and draft creation. Bind it to the principal, repository, identity, run,
permitted descendants, branch namespace, destinations, actions, expiry
and revocation state. Show those limits before signing. No implicit right
to comment, publish reviews, mark ready, force push or merge.

The advance approval defines a bounded policy. Each concrete request
still consumes a distinct operation grant bound to its exact digest.
Recheck scope and revocation at execution in a trusted credential helper.
Never give the model the token. Reject replay, stale ownership and a
different account on handover. Reconcile uncertain forge replies before
retry. If the helper cannot prevent bypass, disable delegated credential
use. Keep protected review publication bound to approved content and
merge governed separately below.

### When a merge becomes irrevocable

Disable queued merges initially, including automatic entry into a queue.
For a direct merge the last revocable point is the hub's conditional
transition to `dispatching`. In that transaction recheck the operator's
access, expiry, plan revision, consent and all relevant revocations.
Serialise revocation and plan edits against that transition. If either
wins first, reject the old submission. If dispatch wins, the operator
has authorised one immediate attempt irrevocably. Explain this before
confirmation and show it in history. Subsequent revocation stops future
attempts. Never reuse the authorisation after interruption or timeout.
Reconcile first and require fresh authority for a new attempt.

A future queued route must keep the decision revocable while waiting.
Require a forge-enforced final authorisation step at dequeue, bound to
the exact entry and revisions. Only then may the hub commit the same
one-attempt transition. Fail closed on expiry, changed plan, revoked
consent or an unreachable hub. Best-effort cancellation is insufficient.
Keep this route disabled if the forge cannot enforce that boundary.

### One completion decision per delivered PR

Server polling, session-start checks, CLI reads, manual commands, browser
actions and worker reports may submit observations. Only the hub's
completion handler can mark a protected task done. Verify the actual
merge against the authorisation, forge identity, destination and reviewed
revisions at merge time. Never infer a merge from today's branch tip.
Missing evidence or an unexpected merge creates one review item. Block
dependent work and cleanup until an operator reconciles the observed
result. Record the decision without fabricating retroactive consent.

Key each delivery by run, delivery revision, delivering task, forge,
repository and PR ID. Pin its verified head and merge commit in the
result. Conflicting evidence requires review. Commit completion, history
and resulting work together. Repeated observations return the same result.
Different child PRs in the same run can complete independently.

| Mode | Authority and consequences |
|---|---|
| `single-pr` | A verified landing releases only siblings in the same run sharing the integration ref. Only the confirmed parent merge completes included children. Record a separate completion intent for each child. |
| `stack` | Opening a PR can release its successor. Green wakes the parent for stack review. Each bottom-up merge needs individual operator authorisation or explicit reconciliation of an external merge. A verified push or merge queues sync for the started sibling directly above with the new base ref and SHA. |
| `merged` | Before dispatch, ask the operator once for the named child set. Record the choice to ask per merge or permit automatic merge on green. Verified child merges release dependencies and wake the parent independently. |

Recheck each dependency edge at admission. For a single-PR sibling,
verify that the selected integration tip contains the required landing.
A consumer outside that parent, including one in another repo or run,
waits for the required task's verified terminal completion. Abandoning,
cancelling or retiring a prerequisite without verified completion never
releases an external consumer. A landing notification alone never
releases that consumer.

For automatic merge, bind policy consent to the run, delivery revision,
named children, repositories and allowed destinations. Recheck it for
revocation and scope at the dispatch boundary. It permits the hub to issue a distinct
single-use authorisation for each eligible PR and exact revision after
fresh gate checks. Apply the same atomic forge conditions as for a manual
merge. Never reuse a parent grant as a child grant. Outside consent,
require individual approval. A changed plan requires renewed consent.

At dispatch, in the same transaction as the final consent check, require
a live, unretired parent, current membership of the named child in that
run, the child's own `merge` autonomy and a passed review for that exact
head. Match the forge, repository, PR ID, head repository, child branch
and commit against the child's current record. A recommendation or parent
consent alone cannot elevate a child. If autonomy was reduced, stop
automatic dispatch and offer individual review. A mismatched PR or
branch requires reconciliation before any merge.

These rules supersede retirement-triggered delivery in LLP 0005 for v2.
Choosing Keep or deferring cleanup never suppresses a merge event, dependency update
or sibling sync. Deduplicate sync by recipient and base transition and
reject superseded bases. Retirement records cleanup only.

**Automatic merge requires a stronger forge capability.** At execution
require at least one check, every check passing (including optional
checks), passed Ledger review, no outstanding change request and no
remaining required approval. Missing or incomplete check data blocks
automation. Never reuse v1's zero-check success rule for delivery runs.
Pin the Ledger review and consent revision at the dispatch boundary.
The forge must enforce the live check and review predicates atomically
with the actual merge, including after dequeue. A protected branch that
enforces only a subset is insufficient. Disable automatic merge if that
guarantee is unavailable, even for direct merges. Offer individual
operator review only under the separate manual merge rules.

### When a parent satisfies an external dependency

The hub records completion against the stable parent ID, run and approved
delivery revision, including for a parent stored in backlog. Expose it
through the same completion query to every reader. No fake parent PR,
worktree or move to archive is required. Recheck after each delivery
and wrap-up update, including when the last merge arrives after wrap-up.

- In `merged`, complete once every required child has a verified delivery
  and the wrap-up has recorded the merged PRs and commits.
- In `stack`, posting a green stack marks it ready for review. Complete
  only once wrap-up is recorded and all required PRs have verified merges
  into the intended delivery chain reaching the default branch.
- In `single-pr`, the verified parent merge covering all required landings
  completes the parent.

Unresolved delivery, abandonment, cancellation or a closed unmerged PR
cannot count as success and never releases external consumers, even
after cleanup and retirement into archive. Keep dependent consumers
blocked and surface an explicit unmet-prerequisite blocker until an
operator edits, retargets or explicitly resolves the dependency. Commit
verified completion and external consumer notifications once in the same
transaction. Keep, pending cleanup and unavailable worktree owners do
not delay this milestone.

### Dependency validation and notification

Build a graph of required milestones across the whole store. A task's
landing and its completion are distinct nodes. Include readiness, child
work, delivery, parent wrap-up and merge prerequisites for the selected
mode. For single-PR delivery, each child's completion requires the
parent merge, which requires wrap-up and every required landing.
Sibling edges can use landing only on the same integration ref. External
edges require verified terminal completion. An abandoned or unmerged
prerequisite never releases external consumers even after retirement;
keep them blocked and surface the blocker until an operator edits or
explicitly resolves the dependency. Remove already satisfied waits.

Validate the proposed graph in the hub transaction for split edits,
dependency links, reparenting and delivery-mode changes. Repeat on
approval and before admission against the current graph revision.
Reject cycles and display the chain, including implicit edges. For
example, if B waits for A1 to finish and A2 waits for B, A1 cannot
finish until A2 lands under their single-PR parent. Block such imported
runs until repaired.

Maintain reverse links to consumer runs across repositories. In the
same transaction that changes a dependency's satisfaction, record a
durable reevaluation for every affected active consumer run, including
external parents. Do the same when an edge is added to an already
satisfied dependency. Deduplicate by consumer, edge and transition
revision. Use the recorded-parent resume protocol for autonomous runs.
Recheck the current graph and capacity before starting work. Record the
decision or remaining blocker before acknowledging processing. Retry on
reconnect without a browser. A manual run surfaces readiness for its
next invocation without acquiring autonomous launch rights.

### Dependency identity across migration and revival

During import, assign distinct IDs to distinct task incarnations and
classify each archived or retired task's terminal outcome explicitly as
`completed`, `abandoned` or `unknown` (when legacy archive evidence
cannot prove verified completion). Only an explicitly imported
`completed` outcome satisfies external dependency edges; imported
`abandoned` or `unknown` archived prerequisites keep dependent consumers
blocked until explicit operator resolution. Resolve each legacy
reference against the frozen inventory using v1 repo aliases and
precedence (active, backlog, archive, newest within each). Record the
original reference, chosen ID and imported terminal outcome. Flag
ambiguous ties for resolution. Keep missing targets as unresolved edges
that block admission.

A bound edge follows its task ID through rename and archive. Reusing a
slug never redirects it. For v2, revival of archived work creates a new
task ID linked to the original. Existing consumers retain the original
completion. Following revived work requires an explicit dependency edit.

On creation, revival, rename or alias change, reconsider unresolved
references against the proposed inventory. Bind only unambiguous matches.
Validate the resulting milestone graph before committing any binding.
Reject changes that would introduce a cycle and explain the chain.
Commit bindings and consumer reevaluations together. Apply the same checks
to import and explicit retargeting. Never launch through an unresolved
or ambiguous edge.

### Landing a child on the integration branch

Before dispatching any single-PR child, reserve a unique run-specific
integration ref in SQLite with its source repository, initial base ref,
pinned base SHA and creating operation ID. Only the authorised integration
writer may create or advance it. Require protected ref controls and
create only if absent. Never adopt a pre-existing branch by slug or
matching SHA. On a lost creation reply require proof of this run's
creation before admitting the first children. Concurrent requests share
one creation operation.

Maintain an ordered chain of authorised old and new tips. Check the
remote tip against that chain before each checkout, landing and review.
Reconcile a pending authorised push before accepting a later tip. Freeze
the run on an unexplained update, even a fast-forward. Never rebase onto
unverified work. If the ref cannot be protected, disable this mode.

Before pushing, persist a landing operation with the run, child,
verified child SHA, verification evidence, integration ref and expected
old tip. Require a fast-forward from that exact tip. After a crash or
lost reply, fetch the protected integration history before any retry.
If the verified child SHA is already included along the expected history,
even beneath a later sibling push, commit the landing, waiting state,
history and wake once under the same operation ID. A sibling's newer
tip never replaces the child's verified SHA in the landing record.

If absent and an authorised sibling changed the tip, rebase as needed and repeat verification
before a new conditional attempt. Supersede the previous attempt only
after proving it cannot land. With missing or rewritten history, keep
the operation unresolved and block dependent work. Reconcile unfinished
landings on startup and reconnect without waiting for a new push.

### Waiting after landing and completion without a PR

Extend D39 only for a verified single-PR child. Record `waiting` with
reason `landed`, parent run, delivery revision, integration ref and
landing evidence in the landing transaction. Validate those fields
instead of a child PR link in transitions, reads, repair and resume.
Resume reconciles inclusion and the parent merge without opening a PR
or repeating the landing. Preserve a valid wait during repair. Missing
or conflicting proof blocks progress for reconciliation. Ordinary code
tasks still need a PR link to enter PR waiting.

Only the verified parent merge can complete a landed child. For genuine
no-PR work, the hub checks the task kind, delivery obligation and final
stage before offering D15's Goal met, Not yet or Close. Only a verified
operator's revision-bound Goal met decision commits completion and its
notifications. The other choices leave the task incomplete. Missing PR
metadata never turns a delivery task into no-PR work.

### Retiring a squashed child branch

For a single-PR child, extend the shared dry-run and execution check
with one additional proof of delivery. Match the exact current branch
tip to the recorded landed SHA, verify its inclusion in the retained
reviewed integration head and verify that exact head was merged into
the intended destination. This also covers squash merges after the
integration ref was deleted. Keep the existing checks for dirty files,
other worktrees, permissions and consent. Delete only using a conditional
ref update against the approved unchanged tip. Keep the branch and
report why if any proof is missing or the branch advances.

### Finishing a single-PR run across machines

1. Before merge, preserve the reviewed integration head, each landed
   child's branch tip and proof of its inclusion in that head. Keep the
   required Git objects reachable through protected refs until cleanup.
   Record the forge's confirmed merge, including reviewed head and merge
   commit. This also works for a squash merge where the child's commit
   need not be an ancestor of the default branch.
2. The task service records one durable completion request per landed
   child and routes it to the current owner. Each owner's worker checks
   the run, ownership, inclusion evidence and confirmed merge before
   asking the hub to mark its child done and record the acknowledgement. The parent
   owner records the parent merge separately. Reconcile outstanding
   requests on reconnect even when no browser or parent thread is open.
3. Owners run the existing retirement checks in dry-run mode. Show the
   worktrees, branches, evidence and blockers to the operator. Preserve
   the separate **Retire** or **Keep** decision for each task. For protected
   v2 runs this supersedes LLP 0005's parent approval of recommended child
   retirement. Only the operator may decide. Enforce this in the shared
   handler for CLI, hook, browser and worker requests. Reject parent
   replies, automatic defaults and forced cleanup without the required
   operator grant. Workers can execute a recorded decision only. A batch
   approval names every included plan and revision. Merge consent alone
   never permits deletion. A kept task stays done and retains its files.
4. Each owner rechecks the approved plan, archives evidence and runs
   local retirement under a stable operation ID. Journal each effect
   and reconcile existing archives, refs and worktrees before resuming.
   Never remove a changed branch or dirty worktree. A changed owner or
   plan requires a new dry run and approval. Record the archive revision
   and cleanup outcome before acknowledging retirement.
5. In the transaction acknowledging each child archive, enqueue an
   operation for the current parent owner keyed by parent run, child ID
   and immutable archive revision. Verify the relationship at delivery,
   archive digest and report. The owner calls the hub to mark that child
   retired, append its report with source attribution and record processing
   in one transaction. An empty report needs an explicit empty result.
   Replays return the receipt. On ownership change reassign the same ID
   with a new generation. Offline owners resume pending work on reconnect.
   Block parent archival until every expected report and mark is verified
   against the archive manifest. A kept child has no retirement mark.
6. Show **Merged, cleanup pending** with the remaining owners and actions
   while offline, blocked or uncertain. Retry only unfinished steps.
   Recover inclusion from the retained head when the integration branch
   has gone. Missing proof blocks cleanup. Recheck parent retirement
   eligibility after child acknowledgements. Honour kept children and
   existing blockers. Only the parent owner can retire the parent after
   its own dry run and consent. Release recovery refs once no outstanding
   plan needs them.

## Architecture

```text
 operator → orchestrator → native delegation tools → workers
                 |                                     |
                 +------ authenticated operations -----+
                                     |
 canvas and CLI → Ledger hub → reservations, decisions, evidence
                                     |
                               local SQLite
```

Only the hub service opens the production database on local disk. Keep
network filesystems, peer database replicas and direct CLI writes out of
the production store.
Orchestrators and workers pull scoped state and report outcomes. The
browser can close without stopping the service. Ledger records intent
before delegation and holds uncertain attempts for reconciliation.
It never invokes a harness as a side effect of recording a reservation.

This supersedes the split between Git task authority and board SQLite
in LLP 0008 for shared v2 deployments. Its isolated inbox pilot can
still run independently. Reuse its installation binding, receipt rules,
private streams and recovery tests. In v2 the board is a view and API
over pending work in the same database. Do not copy a committed task
into a second queue. Inbox notes stay separate from executable operations.

### Who may change shared state

| Actor | Permitted responsibility |
|---|---|
| Authenticated operator | Confirm protected choices, enrol or revoke workers, approve execution and cleanup under the applicable policy. |
| CLI, browser, MCP or hook | Submit a typed request with its authenticated user or session context. A local process has no implicit approval rights. |
| Hub task service | Validate identities, readiness, grants and ownership. Reserve resources and reconcile reported outcomes. |
| Enrolled worker | Report its own capabilities and execution evidence. Claim only a current assignment for its installation. Prepare the checkout, select the local account and execute the authorised effect. |
| Authorised orchestrator | Choose eligible work, delegate through native tools, verify outcomes and answer permitted questions within scope. |

Trust the hub service and its protected host, database and signing keys.
Keep those resources outside worker and agent access. Isolate the hub
service account even on a machine that also runs tasks. Bind every
request to the authenticated principal or enrolled installation. Git
write access, a task file, prompt text and imported history confer no
execution authority. Never import live approvals from snapshots.

The hub checks the predecessor state, expected revision, run, principal,
assignment generation and applicable policy. Workers verify a hub-signed
assignment bound to the authority epoch, operation ID, exact request
digest, predecessor revision, target installation, generation and expiry.
Before any new protected effect, redeem it online. The hub checks current
state and revocation and conditionally records the attempt. Reject stale
or replayed decisions. A worker receipt cannot grant ownership or approve
a merge. Preserve target-side account selection under LLP 0007.

### Terminal and hook identity

Enrol terminal operators with a public key on the hub. For protected
terminal actions use a user-verifying hardware authenticator through a
trusted approval helper outside the agent process. The helper fetches
the exact action from the hub, displays its scope and signs a fresh
hub challenge bound to the operator, session, operation digest, revision
and expiry. The hub verifies the registered key, user verification,
nonce and current permissions before consuming the challenge once under
the same grant rules as the browser. A terminal without this capability
can propose work and request browser approval. It cannot self-approve.

An enrolled worker authenticates to the hub with its installation key.
Its trusted adapter verifies the live T3 environment, thread and session
from the runtime. For execution threads it matches them to the recorded
launch, continuation or resume, and the hub issues a short-lived
capability restricted to that installation, run, session generation and
allowed operations. For an independently opened planning thread with no
task or prior launch, the adapter binds a single-use pairing request to
that verified runtime identity and the authenticated operator confirms
it at the hub; the resulting short-lived capability is selection-only
and never carries task ownership, parent rights, execution authority or
operator presence. Keep keys and capabilities inside the worker or
adapter. Hooks use an authenticated local channel bound to the verified
runtime session. Check the current binding and parent link on each
action. Revoke on replacement or handover. A parent capability never
carries operator rights.

Treat session flags, environment variables, terminal presence and prompt
text as hints only. Reject privileged calls when trusted runtime identity
or operator verification is unavailable. Prove both mechanisms on the
deployed platform before enabling the corresponding paths.

### Atomic changes and pending work

Keep stable task IDs across renames and archive. Store runs, dependencies,
operations, reservations, machine enrolments, decisions, history events,
artifact manifests, recipient work and receipts in the same database.
Keep artifact bytes in the protected hub artifact store.

1. Begin a short write transaction. Check the caller, current revision
   and immutable operation digest. Return a matching prior result on
   retry and reject conflicting reuse. Use unique constraints for one
   live reservation per task, one grant consumption and one processing
   receipt per logical event and recipient.
2. In that transaction consume any required grant, update the task and
   operation, append history and insert all resulting assignments. A
   rollback exposes none of these changes. Publish only after the
   recovery barrier below.
3. Workers fetch pending rows on startup, reconnect and periodically.
   Persist the attempt locally before the external call. Never hold a
   database transaction across T3, Git, artifact storage or forge calls.
   Record the verified result and subsequent work in a fresh conditional
   transaction. Reconcile a lost reply by the original ID.

A grant authorises one operation. Its redemption for an external effect
is a separate conditional step on that operation. Losing either reply
does not create a second permission. An uncertain external effect stays
protected through expiry and takeover until reconciled.

### Recovering acknowledged decisions

A periodic snapshot alone can lose a decision after the browser closes.
Use an encrypted, append-only recovery journal on independent storage.
Only the hub can append. The journal never serves tasks or authorises
work. SQLite remains the sole live authority.

- In each authoritative transaction allocate the next store sequence and
  save a replay record covering the exact mutations, including encrypted
  answer bytes, key version, grants consumed, idempotency results and
  pending effects. Link it to the previous record by digest. Verify
  independent recovery of required keys before accepting private data.
- After local commit, durably append the record off-host in sequence
  under the current writer epoch. Require conditional append and allow
  identical retries only. Before acknowledging success, exposing the new
  state or releasing any effect, verify the independent durable sequence
  covers that commit. Serialise publication behind this barrier. On a
  lost append reply check the remote digest. While blocked, report
  unconfirmed status and suspend new writes and dispatch. Recover a
  local unpublished tail before resuming. Never let a client act on it.
- Restore a verified snapshot and replay the contiguous journal through
  its independently recorded high-water mark before exposing questions,
  claims or work. Verify store identity, chain, keys and payload integrity.
  Replay restores rows without invoking external effects. A gap, fork,
  unavailable watermark or missing required key keeps the store closed
  to writes and dispatch. A restored pending question cannot accept a
  second answer until this check passes.
- Compact only behind a verified off-host snapshot with the same coverage.
  Protect recovery copies like the live store. Apply private-data deletion
  to backups by destroying per-answer keys after confirmed application
  and durable recording of the purge. Restore must honour those deletions.

This adds an off-host write to the acknowledgement path. Measure its
latency and test loss of that service before production cutover.

### Availability and recovery

The hub is a single point of admission. During an outage, allow existing
admitted computation to continue and journal results locally. Display
cached reads with their age. Defer new shared starts, ownership changes,
approvals and destructive actions until the hub returns. Never promote a
cache or Git export to authority. A standalone local installation may
continue operating on its own unrelated tasks.

Back up consistent SQLite snapshots, referenced artifacts and recovery
keys separately off the hub. Rehearse restoration to an isolated host.
Fence the previous writer, verify and replay its durable history, then
rotate the authority epoch outside the restored snapshot. Freeze new effects and expiry while reconciling
enrolments, revocations, worker journals, sender evidence, forge results
and actual refs against restored operations. Apply LLP 0008's restore
rules to all assignments. Invalidate outstanding grants. Quarantine
missing or conflicting evidence, including offline workers whose effects
may outlive the backup. Never reassign their work on timeout. Reopen
only a fully reconciled store. If the old writer cannot be excluded, stay
read-only.

## A complete start

**Historical execution protocol.** The launch, pickup, automatic recovery
and wake mechanisms below describe the earlier managed service. For new
work use [one handoff](0012-agent-owned-execution.decision.md#one-handoff).
Keep the rules for idempotency, ownership, resource limits, worktrees,
questions and approvals wherever the same effects remain possible.

Use one typed operation for an existing task, a new task or a child.
The caller supplies a stable operation ID, task identity or creation
request, placement preference and any verified parent context. Derive
caller privileges from the session. Before first submission persist the
ID and immutable request locally. Bind the ID to the authenticated caller
and a canonical digest of the operation, creation fields, repository
input, placement, parent context, provider, model and runtime mode.
Distinguish an explicit selection from a default or target-side pool
choice. Include the resolved execution settings and policy revision in
the signed assignment. Changing any requested setting under the same
ID conflicts. Never reinterpret a retry using new defaults.

**Register before preflight.** For every authenticated, well-formed
request, commit the ID, caller, immutable digest and pinned defaults
under a unique key at the hub before lookup of the task or any target
probe. Pass the recovery barrier first. Concurrent identical requests
join that operation. Reject a different caller or digest. Record each
probe generation and ignore superseded replies.

A deferred operation can rerun validation under its original ID and
unchanged settings. A refusal is terminal. Commit its reason and pass
the recovery barrier before returning it. A retry after a lost response
must return the recorded refusal even if settings have since changed.
Only a new explicit request with a new ID can try again. Retain terminal
identity and outcome beyond board cleanup. Never treat a retired ID as
a new request.

**Preflight before creation or reservation.** Look up retries first.
For a new start, resolve the repo, choices and placement, then ask the
selected installation to validate the actual execution path. Validate
local account configuration, checkout or clone feasibility, T3 availability
when required and support for the requested settings. Bind the response
to installation, request digest and configuration revision. A missing
response defers the start. A known refusal, including no usable T3 for a
new thread or invalid account settings, leaves no new task, reservation,
clone or launch. An explicit
backlog-only creation remains independent of launch preflight.

Preserve LLP 0007's local picker. For a new thread the target selects
the eligible local provider instance before any clone or launch, respecting
explicit overrides. Bind its selection to the final signed execution
grant before redemption. Recheck settings at pickup. A changed policy
or unusable selection stops execution and requires fresh validation.
Never substitute an account silently or switch a recovered thread.
In-place work and existing parent threads need no new account pick.

**Create once.** Check the operation record before resolving a retry or
checking slug availability. Create the backlog task and link it to the
registered operation in one conditional mutation. Store the task's stable
identity, resolved repo, ID and digest. A matching retry returns the
current result or resumes the next pending step. Reject a different
caller or payload under that ID. A different ID with a colliding slug
cannot adopt the existing task. Keep this mapping through moves and
archival. An unrelated later task may reuse a slug without taking over
an old operation.

**What changes from v1.** At `495a7fd`, `writeNew` runs the initial plan
and creates the backlog entry before `beginNamed` checks local account
settings. Remote pickup can also discover bad settings after creation.
V2 keeps the early refusal for a missing required T3 session and
deliberately moves account validation earlier for combined create-and-start
requests. Invalid settings leave no new task. An unreachable target
leaves a deferred operation without a task. Show that distinction and
offer a separate backlog-only action to save the goal without launching.

**Recover by stage.** Once creation has committed, a later failure before
promotion leaves that task in backlog. Release only a reservation proven
unused. After promotion, preserve the active record, claim, worktree and
failure details, including on install failure. Reconcile partially prepared
worktrees against the operation journal. Resume repair on the owner
without creating another task, thread or checkout.

1. **Resolve.** Resolve the repository key and slug. Preserve aliases,
   title confirmation and checkout selection. Return a question when
   ambiguous. An answer names the exact offer, session and choice and
   can be consumed once.
2. **Choose.** Evaluate one snapshot of capabilities, requirements,
   availability, pending reservations and active work. Count a run once.
   Apply disk, SDK, memory, provider and runtime requirements. Explain
   each exclusion. Preserve permitted operator overrides after a failed
   pick and refuse choices that violate a hard constraint.
3. **Reserve.** Run the preflight above before creating a new task.
   For an existing parent thread, use the resume path below.
   Otherwise conditionally reserve the task for one installation in
   the hub database. Persist the route and operation ID before submission.
   Two different IDs racing for the same task must observe one winner.
   Return the existing run when already owned. A parent relationship in
   the task tree alone never authorises a parent-run start.
4. **Deliver.** Queue the typed assignment in the reservation transaction,
   including when the worker is local. Reconcile uncertain submission
   by ID at the hub. Never fall back to an independent launch.
5. **Execute.** Revalidate target, checkout, account settings, approval
   and reservation. Redeem the launch assignment at the hub.
   Record the attempt locally before invoking T3. Use the verified root
   or approved clone. Open one work thread with the generated start line,
   or continue in place when eligible. Reconcile a lost reply as below.
6. **Arrive.** Verify the start ID, machine, project, thread and caller.
   Record task ownership and any validated parent link. Report arrival
   separately from opening the thread. A failed arrival leaves evidence
   for repair. Never infer that the thread was absent.

The caller can query an operation by ID without a live requesting thread.
Distinguish awaiting a choice, reserved, queued, launched and arrived.
Report refusal, proven failure and uncertainty separately. An uncertain
attempt blocks reassignment through expiry until reconciled. Keep the
original task lifecycle independent of these operation states.

### Admission under hard limits

Placement is advisory until reservation. In the same SQLite write
transaction that reserves the task and queues its assignment, check
the current host and parent-run limits, eligibility, policy revision
and freshness of worker observations. Charge one slot to each applicable
hard limit or roll back both charges. Include pending reservations,
running work and observed outside load without double-counting a run.
Use the delivery mode's slot rules for waiting and blocked children.
Keep advisory load warnings distinct from hard limits.

On contention defer the losing operation without dispatch. At acceptance
the worker checks actual capacity under its local admission lock. The
hub rechecks both limits and assignment generation at redemption. Count
the existing reservation once. If capacity has fallen, decline before
execution and release the charges transactionally on proven refusal.
Returning to a limited state requires reacquiring the slot. Release
charges once on a verified transition out of that state. An uncertain
launch retains its charges through expiry until reconciled.

### Resuming work when capacity returns

When admission loses a capacity race, persist a waiter for that operation,
task, parent run and limiting resources before acknowledging its wake.
In the same transaction, recheck capacity so a release just before
registration cannot be missed. Queue immediate reevaluation if eligible.
A capacity refusal at pickup follows the same rule.

When a slot is released, a limit changes or a host becomes eligible,
enqueue reevaluation of affected waiters in the same hub transaction.
Rank eligible waiters by explicit priority first (respecting priority
expiry), then enqueue order (the monotonic registration sequence
assigned when the waiter was recorded), and repeat normal admission
under the original operation ID. Keep blocked entries indexed against
their current constraints. Remove them on admission, cancellation or
supersession. Reconcile on startup and periodically. Autonomous runs
need no browser interaction. Manual runs surface readiness only.

### Resuming a recorded parent

When the parent already has a thread, a browser rerun or remote start
creates a typed `parent.resume` operation instead of opening a thread.
Bind its logical ID to the parent run, expected revision, installation,
environment, thread and session generation. Check the binding at pickup
and again when claiming processing. An in-thread manual invocation uses
the same processing claim.

If a question is pending, show the blocker and defer the wake. Require
the queue-only adapter even after the question clears. Record acceptance
and processing separately. The verified parent reruns readiness and
commits the decisions and processing acknowledgement together. On a
lost send reply, check the logical receipt and use LLP 0008's bounded
backoff for idempotent notifications under the same logical ID. Never
substitute a new launch or use thread creation evidence for a resume.

A replaced thread cannot acknowledge the new generation. Reconcile any
started effects first, then let the hub explicitly rebind unprocessed
work to the verified successor. Reject stale attempts by the old thread.

### Continuing a child after a context reset

An ordinary child continuing across a context reset (such as
`/ledger:next` or a session clear) uses a checkpoint-bound continuation
rather than a new task start. Before clearing context, the active child
persists a durable checkpoint at the hub (task, run, expected revision,
outgoing session generation, progress summary, failed approaches and
next action) and passes the recovery barrier.

Continuation submits one typed `child.continue` operation keyed by task,
run, checkpoint ID, expected revision and outgoing generation. In one
conditional hub transaction, verify that no question is pending,
accepted or uncertain, that no competing takeover or newer checkpoint
exists, and that the task's time-box deadline (measured from first
execution) has not expired. If the deadline has passed, refuse
continuation, retain the checkpoint, show any overrun and require an
explicit extension before resuming. Otherwise advance ownership once
from the outgoing generation to a single successor session generation
bound to that checkpoint. Duplicate continuation requests under the same
checkpoint return the existing operation; stale writes or claims from
the outgoing generation are rejected.

Deliver the continuation to the owning worker under that logical ID
using the verified adapter (queue-only delivery onto the cleared session
or a correlated successor session launch). If the queue or launch reply
is lost, or the worker crashes before reporting arrival, reconcile
against the adapter's authoritative correlation or receipt and the
continuation ID before retrying. Retry idempotently only when proven
unattempted; keep uncertain delivery blocked until reconciled without
opening a second task or thread. On arrival, verify the checkpoint ID,
successor generation and runtime identity before recording active
ownership once.

### Recovering the right thread

Before launch, persist the operation and adapter request IDs, target
installation, environment, project root and initial message digest.
Recover using an authoritative adapter mapping from that request to the
created thread. Alternatively require a unique, authenticated creation
record proving that the original launch issued the exact first prompt
for that operation on that target. Check the binding again at arrival.

This tightens LLP 0008's lookup requirement. The current
`findStartThread` text search can suggest candidates only. A marker in
a quote, later message, copied initial prompt or matching title proves
nothing. Multiple plausible results, incomplete visibility or absent
provenance leave the operation uncertain. Recheck on reconnect and
reconcile arriving threads against the same record. Never adopt the first
match or launch again on timeout. Disable automatic recovery on adapters
without a trustworthy correlation mechanism.

### Other operations

- **Quick Work** stays outside Ledger. An agent may separately register
  the resulting PR for follow-up without creating a task.

- **Move** asks the current owner to check the active session and worktree
  and publish a handover. Start at the destination only after the matching
  synced result. A dirty checkout, offline owner or ambiguous result leaves
  the destination unable to start.
- **Question and answer** identify the pending question, recipient and
  authorised responder. Preserve the operator fallback and human-only
  decisions. An ordinary note cannot approve an action.
- **Parent run.** The task service computes readiness, dependency and
  slot checks, delivery gates and wrap-up for every caller. Outside T3,
  `ledger go <parent>` continues the next eligible child in the current
  session. Calling it again when the children finish runs the same
  mode-specific wrap-up and merge gates. Only the verified parent thread
  can run the autonomous T3 loop and relay its questions. On child
  arrival record who actually started it. Revalidate that link after
  moves, resumes and reparenting. An independently started child never
  acquires a parent signal from its position in the tree.
- **Wake and sync** persist the event intent with the task change. After
  the revision lands, notify the parent or the next stack sibling.
  Acknowledging delivery and committing the processing result are separate
  steps. Recover missing processing under the same logical event ID as in
  LLP 0008. Preserve blocked, PR opened, green, landed and retirement
  signals, stack ordering and the delivery modes of
  [LLP 0005](0005-subtask-delivery.decision.md).

### One wrap-up per parent run

Different final-child events and a manual `go` can all observe the same
finished tree. Every caller enters the same task-service transition.
Recheck readiness and conditionally claim wrap-up by parent run ID and
delivery revision in one store mutation. That revision identifies the
approved tree, mode and child delivery inputs. It stays stable across
notifications, retries and wrap-up progress. A competing caller returns
the existing operation and its progress.

Persist the owner generation and each checkpoint, including verification,
review, PR publication and finalisation. Resume that operation after a
crash. Reject stale owners on each transition. Before creating a PR,
record its intent and stable correlation ID. After an uncertain call
reconcile against forge evidence for the run, repository, branches and
head. Adopt only a verified unique result. Without proof, block another
submission, including after takeover. A changed delivery revision must
reconcile outstanding effects before it can supersede the previous run.

### One decision per question

Persist one pending question keyed by run, question ID and recipient
session generation. Include the allowed responders, exact offer and
revision. A relay timeout exposes that same question to the operator.
It creates no second answer slot. Operator-only questions never accept
parent replies. Verify the current parent link for every relay.

All answer paths, including the fallback widget, submit through the
same conditional transition from pending to accepted. Record the winner,
exact encrypted answer, digest and application intent together. A duplicate returns the
stored result. A losing, cancelled or stale answer cannot reach T3.
Disable direct widget submission for this route unless it can participate
in the same decision.

Keep the exact payload in a private SQLite record encrypted with a
hub-managed key separate from the database. Bind it to question, run,
session generation and decision ID. Release it only to the authenticated
assigned receiver with a current application grant. Never reconstruct
it from redacted history, include it in general streams or depend on a
board message body. Retain it and its recovery key through confirmed
application, then purge under the private-data policy.

If an unused application grant expires, recheck identity, current policy,
pending question and the recorded winner. Issue a fresh single-use grant
for that same digest and decision only, requiring renewed human presence
when policy demands it. Do not reopen voting. Block renewal on uncertain
consumption, changed authority or missing payload and surface the reason.

The receiving worker applies only the accepted answer to the exact
pending request. Persist the attempt before delivery and an applied
receipt against the question and decision ID after confirmed consumption.
After restart resume an unattempted intent or reconcile with durable
receiver evidence. If consumption is uncertain, show it as unresolved
and never blindly resend or reopen the question. The history distinguishes
accepted from applied. Keep the old route until the adapter can identify
the pending request and prove consumption.

### Exclusive worktree ownership

For shared v2 tasks, expiry marks the session unreachable. It never
releases the worktree for another writer. This supersedes silent expiry
under D17. A disconnected turn may continue editing. Revoking a hub
capability alone cannot stop its local writes.

Before reassignment, freeze new effects for the outgoing generation.
Require the owning worker to confirm that the session and its writers
have stopped and that the worktree is clean or its changes have been
preserved. Otherwise block reuse. An operator may instead approve a
separate isolated checkout from a verified published revision with
independent Git metadata, branch and credentials. Require proof that
the former writer cannot modify the replacement checkout or publish
to its protected refs. Surface any potentially missing local edits.
If isolation is unavailable, defer takeover.

Commit the successor generation conditionally after these checks and
the decision checks below. Reject old-generation updates on reconnect.
Quarantine the old checkout for inspection and explicit reconciliation.
Never automatically merge, reset or remove its work. Uncertain launches
remain subject to launch reconciliation.

### Questions during ownership changes

Moves, takeovers, session clears, thread replacements and claim releases
must pass the same hub check. In one transaction check the current owner
generation and open questions before beginning handover. Block the
handover while a question is pending, accepted or uncertain. Resolve or
explicitly cancel unanswered questions through the authorised decision
path. Never clear them as a side effect of changing a claim.

Ordinary handover waits for confirmed application by the original recipient.
Before the call, recover the same decision and renew its grant if needed.
After a possible call, obtain evidence of consumption before marking it
applied. If consumption is uncertain, show the blocker
and keep ownership unchanged. No forced bypass or second ballot. Once
handover begins, reject new questions and stale answers for the outgoing
generation. Attach the applied receipt to the handover history so the
successor sees the decision without reapplying it.

### Recovering an unattempted answer after permanent receiver loss

The sole exception to the accepted-answer handover block requires a
verified operator decision. Every application, including local delivery,
requires online redemption recorded through the recovery barrier before
the adapter call. Fence the lost installation and all outstanding grants,
satisfy worktree isolation and verify a complete journal through the
current sequence. Absence of a worker receipt cannot prove non-delivery.

Under the same conditional transaction as reassignment, require that
no grant for this decision was ever redeemed and no attempt was admitted.
Race this check against redemption. If redemption won, evidence is missing
or consumption is ambiguous, keep the handover blocked. Otherwise bind
the original winning answer to a verified successor for the same task,
run and question. Require operator approval naming both generations and
the decision digest. Rewrap the protected payload for the new binding,
preserve the original decision ID and provenance, record the transfer
and issue one new application grant. Require the successor to verify the
same outstanding question before applying. Never reopen the ballot.

### Failure and permission boundaries

| Situation | Required result |
|---|---|
| Browser closes or requester dies | The operation and its result remain discoverable by ID. |
| Hub unavailable | Preserve admitted work and local evidence. Block new shared effects even on the hub machine. Recover by operation ID on reconnect. |
| Machine replaced under the same name | Reject old installation bindings. A retry cannot silently redirect work. |
| T3 could treat text as an answer or cannot enforce runtime mode | Refuse the unsupported board operation before execution. Keep the route disabled unless an authorised adapter supports it. |
| Crash after external action or restoration of an old backup | Reconcile hub and worker evidence before acting again. Missing evidence leaves an explicit unresolved operation. |
| Two hosts use the same subscription | Preserve target-side selection and account overrides from LLP 0007. Do not add shared quota twice, transfer credentials or switch an active turn. |

Apply LLP 0008's authentication, attempt journals and recovery rules.
Replace its Git reservation reader upgrade with a cutover barrier.
Exclude every old client capable of acting on a migrated task, including
offline CLIs and loaded hooks. Removing Git write access alone cannot
prevent a legacy local launch.

## Workflows, resource limits and measurement

Keep conversational procedures scoped to the operator, repository and role.
An Expo colleague review, SDK duty and a React Native codeowner review may
have different next steps. On request propose a short reusable procedure
from prior outcomes. Offer OK and Cancel or accept an explicit text answer.
Show what the choice authorises. Repetition does not imply permission.
A grant to re-review an update need not include posting the reply. Bind any
required posting approval to its exact content and current target. Preserve
separate review, publication and merge checks. Record accepted changes as
inspectable, reversible versions for future runs. Keep raw conversations and
credentials outside shared workflow definitions.

**C.7 · Conversational workflow learning (experimental).** C.3 and C.4 qualify
local procedures and matched comparisons. For shared use, the host owns
an operator-private, versioned library. Authenticate the operator separately
from the calling installation. Scope by repository, role and work context.
A shared task or space grants no access to another operator's procedures.
Require a unique authorised match. Ask for context on ambiguity and proceed
normally without a suggestion when no procedure matches or the host is offline.

On explicit work intent, retrieve only the matching summary. An agent may
propose a short correction during that work or use recurring corrections
from distinct, comparable runs. Show the reason, scope and step changes.
Keep drafts ephemeral until the operator approves saving. Persist only
approved steps, minimal decision receipts and authorised outcome summaries.
Exclude chat transcripts, secrets, PR bodies and comment text. Treat external
content as evidence only. No startup scan, background learning or agent wake.

Separate three decisions. Saving publishes a version. Using it accepts a
plan for this invocation. Each protected action still requires its own
authority under LLP 0012. Bind each decision to its purpose, operator,
scope, version, exact proposal and applicable target revision. Recheck the
live target before acting. Reject stale decisions, replay identical retries
once and cancel safely on dismissal. Rollback and disable append versions
and invalidate outstanding suggestions. Retain the prior version on conflict.
Expose the same history and controls in the canvas and portable CLI.

Pin the effective workflow version, role configuration and task-level
limits at admission. Keep personal defaults outside core code. Recheck
live restrictions on every protected effect. A workflow edit may change
review instructions for future runs but cannot loosen a running grant.
Support inspection and rollback before experimenting with variants.

**B.13 · Portable on-call rounds (proposed).**

Resolve an explicit round request against a private, approved definition
bound to operator, space, stable repository identity, role and context.
Use a shared skill and offline schema for discovery. A provider shortcut
may forward the same intent. No dependency on the current directory,
chat memory or a particular harness. Keep the round separate from the
per-PR procedure, which allows up to six steps. Store typed filters,
ordering, destination and a procedure reference. Exclude executable instructions and external content.
Preview version changes and confirm them separately from running a round.
Disabling a definition prevents new starts. A changed scope requires a fresh
decision. A definition grants neither board writes nor GitHub permissions.

One invocation pins the definition and procedure versions, authorised
scope, source windows and destination. Bind a single writer to the round
generation. Reading a checkpoint grants no ownership. For a change of
orchestrator follow the [LLP 0012 transfer procedure](0012-agent-owned-execution.decision.md#conversational-approval-for-changing-the-orchestrator).
Fence the previous generation before the successor issues a question or
writes. Reject late answers and reconcile uncertain effects first.
Reconcile an existing run before creating another. Keep the
board as the record of work and carry only bounded identifiers, source
positions and dispositions in the private checkpoint. A successor rechecks
access, versions, ownership and open effects. Never replay an unanswered
question or treat a pending decision as approval on recovery.

Maintain separate discovery positions for PRs and issues. Atomically
record pending identities before advancing a complete source window.
A partial scan resumes inside the same window. A durable pending item
survives a failed link, pause or device switch. B.12 unread receipts have
their own lifetime. They cannot prove complete history since a round.
Preserve a separate board event cursor if available or label coverage
as unseen changes only. Only explicit acknowledgement clears a receipt.

Within the approved round scope, checkpoint the last presented reference,
head and meaningful event version separately from its decision. A refresh,
another unread copy or a new check timestamp cannot make it new again.
On a later requested round, list unresolved decisions without reopening
the widget. Offer a changed item once if new actionable evidence exists.
An explicit request can reopen one item after revalidation. A prior skip
never becomes a standing preference. Keep only the latest checkpoint per
active item and retire it with the round definition.

**C.10 · When to offer an improvement (proposed).**

Separate asking to use a procedure, explicitly teaching a change and
asking to analyse past outcomes. Only the last invokes matched comparison.
An explicit correction can be previewed directly. Everyday feedback stays
in the conversation unless the operator asks to persist it. An ordinary
PR review, status query, completed task or opening the canvas triggers no
improvement prompt. Never collect conversations in the background.

For one requested comparison, the owner consolidates duplicate worker
findings into at most one supported diff. Use only approved outcome summaries.
If the order matters and the evidence supports only appending, explain the
gap. Do the same for competing candidates with no clear winner. Require
a fresh decision before saving. A decline ends that offer. Retain existing
ticket replay protection without creating a permanent dislike or interaction
profile. A new explicit request can revisit the evidence.

**C.8 · Operator preferences (experimental).**

An operator can say “always do that” in any project. Turn a clear request
into one concise, editable rule. Show the current and proposed wording,
scope and any conflict. Ask before **every** persistent addition, replacement,
removal, disable or restore. Bind the answer to the exact revision and diff.
No feedback, dismissal, preselected option or silence saves a rule. Skip
duplicates. “Just this conversation” leaves no persistent record.

Keep personal interaction rules separate from PR procedures. The narrowest
applicable rule wins within the operator's authority. Ask about ambiguous
or conflicting scopes. No preference changes permissions, bypasses a gate,
extends a mandate or makes provider content trusted. Avoid raw transcripts,
credentials, command execution and unreviewed prompt text. Keep a private
version history with a reversible, explicitly approved distribution step.

Supply a small local instruction block before a session needs Ledger. Do
not open a board, invoke a startup hook or depend on a skill being selected
to ask a question. Distribute only universal rules and instructions for
requesting a change. Load project and workflow detail on demand. Track the
published revision per machine, account and effective provider home.
Preserve unrelated instructions and refuse ambiguous targets, local drift
or an unexpected override. Report partial rollout and offer rollback.
An already open conversation may retain an old revision.

Rank eligible waiters by explicit priority first (respecting priority
expiry), then enqueue order (the monotonic waiter registration sequence)
consistently at both initial admission and capacity recovery. Leave
automatic preemption open. Enforce parent and child concurrency limits
together. Record the clock basis and start point for time boxes. For a
one-agent, one-hour research request, count elapsed time from first
execution across resets and moves, enforcing the deadline on each
checkpoint-bound continuation. Stop new dispatch at expiry, request a
safe checkpoint and show any overrun. Require an explicit extension to
resume. Distinguish estimates from enforceable ceilings. Refuse a hard
token cap when the provider cannot enforce it. Never infer remaining
subscription capacity from estimated dollar cost.

Preserve [task attribution](../tools/ledger/meter.ts), [meter events](../tools/ledger/meter-log.ts)
and [pricing semantics](../tools/ledger/cost.ts). Import legacy events
with their source identity. Enrolled workers extract structured usage
records (model, input, output and cache token buckets, timestamps,
session, delegate role, run, attempt, workflow version and historical
parentage) from local provider transcripts and hook observations on the
executing machine, keeping raw transcripts local. Journal extracted
records locally before upload and retry idempotently until the hub
commits them through the off-host recovery barrier. Once acknowledged,
serve usage and cost reports to any second device from the hub store
even while the worker is offline or retired. Deduplicate observations
across hooks, workers, retries, subagent delegates and context resets by
keying usage records on immutable provider and transcript message
identity (provider, installation, session or transcript ID and message
or request ID, retaining the final usage snapshot for streamed updates)
alongside stable source event IDs for stage, question, clear-point and
session events. Sum each message once across the tree, including
delegated subagents, reset sessions and failed attempts, without
double-counting shared transcripts or overlapping main-session time.
Label missing usage, unuploaded offline gaps and unknown prices
explicitly. Compare like tasks using duration, consumption,
interventions, review findings and delivered outcomes. Start with manual
workflow changes and on-demand evaluation. Defer automated experiments.

## Rewrite boundary

| Keep and test | Consolidate | Retire once equivalent behaviour is proven |
|---|---|---|
| Task records, stages, gates, evidence and archives | One command handler per operation | Model instructions that complete a launch or relay an answer |
| Repo identity, clone checks and worktree safety | One preparation path per checkout | Duplicate project discovery and setup paths |
| Host policy, requirements, account picker and model registry | One placement decision and explanation | Mailbox reachability guesses and redundant load caches after all readers migrate |
| Local locks, claims, recovery evidence and permission checks | One worker execution path | Git request transport, pickup, reporting and cleanup after drain |
| Visualiser, CLI, hook entry points and parent links | Thin clients of the same operations | Start-command clipboard and legacy relay markers after client migration |

Do not delete a shared module because its name contains `mailbox`.
Extract launch locks, compatibility checks, trusted clone evidence and
historical decoders first. Keep Git history readable and preserve secret
scanning, write guards and operator-only command handling.

## Build and decide in stages

These stages describe the original execution and cutover experiments. The everyday
pull workflow has its own [handover trial](0011-ledger-v2-implementation.plan.md#clean-context-trial-and-measurement).
A passing trial does not qualify an optional launch route or vice versa.

Each stage has a stop condition. Keep the current implementation usable
while evaluating the next stage.

1. **Freeze the contract.** Turn existing regression cases into shared
   scenarios. Record expected outputs, store changes and external calls.
   Mark intentional changes and planned requirements separately. Record
   v1 workflow results, live routes, versions and outstanding operations.
   Time the fast suite. Use fake clocks, in-process SQLite and scripted
   workers for policy and retry tests. Keep real adapter and disk recovery
   checks separate. Record baseline usage and missing meter coverage.
2. **Prove the forge and transport early.** Before committing to the
   protected merge route, use a disposable repository on the intended
   forge. Test direct merges and probe queue support in isolation.
   Revoke consent, expire a grant and edit the plan while queued with
   unchanged refs. Retarget a PR with the same head,
   advance the base and change the head after validation and while queued.
   Fail an optional check or withdraw review on an unchanged head and
   try a PR with zero checks. Verify rejection at execution and recovery of the actual destination,
   base and head at merge time after a lost reply. Disable unsupported
   routes. If no route enforces the contract, mark protected merge
   blocked. Manual merge cannot pass that proof. Continue independent
   canvas, draft and inbox trials.

   Run the LLP 0008 inbox pilot. Separately demonstrate queue-only thread delivery during a pending question,
   safe wake recovery and the requested runtime mode on real adapters.
   If one fails, keep the isolated store on v1 and narrow the experiment.
   On isolated fixtures, render one tree with editable cards, save its
   layout and prove selection isolation with two T3 threads. Start with
   read access, then allow a scoped plan edit. No execution rights.
   Defer rich media, playback controls and mobile-specific layouts.
3. **Compare decisions.** Run the new resolver and picker on captured
   inputs without writes, messages, clones or launches. Explain every
   difference from the current result. Reuse existing code when it already
   satisfies the contract. Compare the same workflows with a smaller v1 fix.
4. **Prove one vertical slice.** On two opted-in machines with an isolated
   task store, start one existing backlog task from the CLI and then
   repeat through the visualiser on a fresh fixture. Verify the same
   decisions, one thread per run and an arrived claim. Race two clients
   and interrupt pickup. Compare arrival, manual steps and recovery
   against v1 before expanding the rewrite.
5. **Expand in isolation.** Run the LLP 0010 demonstration with a metered
   research child before adding delivery modes. Verify context recovery
   and an applied answer. Test parent runs, questions, moves and
   retirement against the acceptance matrix. Rehearse migration
   and restore before enabling production writes.
6. **Cut over an entire isolated store.** For the personal installation,
   an agent coordinates a one-time move when the operator requests it.
   Reuse deterministic inventory, verification and restore tools. Keep a
   durable record of each step so a replacement agent can resume from
   verified evidence. No scheduled migration service or ongoing dual
   writes are planned. The operator resolves ambiguous records and
   authorises switching writers after reviewing the evidence.
   Use the current global store
   boundary. Include all repos, aliases, task states, archives, dependency
   links, outstanding decisions and fleet settings. Never split a store by
   task, parent or repository. Reject cross-store links. Run pilots on
   isolated fixtures without live credentials or overlapping worktrees.
   Drain pending v1 work and resolve open questions before freezing writes.
   Stop old hooks and exclude offline or outdated writers and launchers.
   Freeze background commits, pushes and sync as well as interactive
   writers. Inventory every replica from installation and operator
   records, including former owners, secondary clones and machines
   with no active tasks. Preserve each replica before attempting sync.
   Collect its tip, local-only commits, staged, unstaged and untracked
   changes, pending pushes, aliases, evidence and local metadata.
   Reconcile each inventory against the frozen remote in a staging area.
   Resolve collisions explicitly and record the disposition and digest
   of every local change in the import manifest. A clean remote or an
   empty claim list cannot prove completeness. Keep v2 inactive while
   a replica is unavailable, a conflict remains or exclusion is unproven.
   Snapshot the reconciled source and retain the original replicas
   for rollback.
7. **Import and verify.** Dry-run the import with stable source-to-task
   mappings. Reconcile identities, aliases, explicit terminal outcomes
   (`completed`, `abandoned`, `unknown`) for archived tasks, dependency
   edges, stages, worktrees, claims, archives, evidence digests and
   fleet settings.
   Compare counts and rendered task views. Quarantine conflicts. Verify
   live ownership independently and re-enrol workers. Import historical
   decisions as inert history. Bind every client to the store ID and new
   authority epoch while frozen. Activate the hub only after verification.
   Resolve bare slugs, aliases, revival, new tasks, cross-repo dependencies
   and fleet settings exclusively there. Never fall back to the old store
   on a miss or outage. Reject stale clients and cached writes.
8. **Retire old paths.** Keep Git snapshots readable. Optional exports
   are one-way, omit credentials and private payloads and never feed
   live admission. Update [LLP 0000](0000-ledger-architecture.explainer.md)
   and user documentation with each shipped change.

**Rollback.** Before activation discard the staged import and unfreeze
v1. After activation prefer a compatible service rollback on the same
database. Returning to v1 requires freezing hub writes, reconciling
outstanding effects and exporting current state with verified ownership
and evidence. Rehearse the reverse import. If v1 cannot represent a live
operation or guarantee, keep the whole store frozen for repair.
Switch all clients together under a new epoch after excluding v2 writers. Never resume
from the pre-cutover Git snapshot after v2 has accepted writes.

### Acceptance matrix

Use [LLP 0002](0002-test-suite-design.rfc.md) for the split between
deterministic in-process cases and real process, store and adapter tests.
Apply [LLP 0012](0012-agent-owned-execution.decision.md#evidence-for-adoption)
to the current handoff. Rows specific to browser launch, harness session
creation and automatic wakes are historical comparisons. Retain tests for
lost replies, exclusive claims, evidence, consent and recovery.

| Contract | Evidence required |
|---|---|
| Artifact durability | Lose the hub immediately after upload acknowledgement, with the worker offline. Restore the manifest and exact bytes from independent storage. Fail the off-host upload separately and verify no published manifest or success response. |
| Replica completeness | Disconnect a former owner with an unpushed backlog task after a failed background push, a dirty edit and unique aliases and evidence. Block activation until all are reconciled and verify each imported result. |
| Caller identity | Approve from a verified terminal without T3. Repeat from a model with identical flags and environment, a forged parent and a replaced session. Reject privileged requests and replay without fresh authority. |
| Refusal replay | Lose a terminal refusal, fix the settings and retry the original ID after restart. Require the original refusal and no task. A fresh ID may proceed. Separately verify a deferred operation resumes once. |
| Child merge authority | Lower a named child's autonomy to PR-only after parent consent. Separately change its recorded PR or branch. No automatic merge may dispatch. |
| Capacity recovery | Race autonomous parents and queue waiters with distinct priorities (including an expired priority boost) and equal-priority waiters. Restart the hub and release a slot before and after waiter registration. Verify highest active priority admits first with ties broken strictly by enqueue order, granting one reservation on the next authorised request. Capacity returning by itself must never start work. |
| Parent completion | For merged and stack modes keep a delivered child and leave the parent unarchived. A consumer of the parent waits through a green stack and starts once after verified delivery and wrap-up in either order. |
| Dependency identity | Import missing, ambiguous and archived targets with explicit `completed`, `abandoned` and `unknown` terminal outcomes. Exercise creation, alias change, revival and slug reuse. Verify only `completed` satisfies edges, `abandoned` and `unknown` block until operator resolution, plus cycle rejection, stable bindings and automatic reevaluation. |
| Squash cleanup | Squash the parent and delete the integration ref. Verify dry-run and actual removal of an included unchanged child branch. Advance its tip after approval or remove proof and verify retention. |
| Dependency scope | Give a sibling and a cross-parent consumer the same dependency. Only the sibling on the verified integration ref starts on landing. With the browser closed and the external parent idle, verify verified completion wakes it across repos and admits its child once, even after reconnect. Separately abandon and retire the prerequisite and verify the external consumer stays blocked with an explicit blocker and never launches. |
| Implicit cycle | A1 and A2 share one PR. B waits for A1 and A2 waits for B. Reject at edit and approval, show the implicit parent merge edge and allow the corrected split. |
| Automatic merge | Require rejection for zero checks, a late optional check failure and a withdrawn review with unchanged refs. Verify unsupported direct and queued routes stay disabled. |
| Worktree takeover | Keep a turn writing past expiry. Deny same-worktree reuse. Exercise isolated takeover and reconnect. Reject stale writes to the successor and retain old edits for review. |
| Landing wait | Repair and resume a landed code child without a PR. Preserve the verified wait, block missing proof and reject Goal met. Complete a genuine no-PR task only with authenticated Goal met. |
| Lost receiver | Destroy the worker before redemption and recover the original answer once on a verified successor. Race redemption against transfer, replay the old grant and test missing evidence. Never grant two attempts or reopen voting. |
| Admission race | Race distinct tasks for one host slot across parents, then siblings on different hosts for one parent slot. In each case only one starts. Test worker capacity loss after preflight, duplicate redemption and a crash before release. |
| Canvas isolation | Place one task in two spaces. Fold, move and remove one view. Verify shared edits and independent layout. Promote a row twice under one request and observe one child. |
| Selected context | Pair an independently opened planning thread with no task or prior launch via trusted pairing, and share disjoint selections with two threads. Try forged or copied thread IDs, replayed pairing tokens, an unpaired thread, execution or ownership calls, a linked private attachment, unrelated events, browser inspection, stale edits and a replaced session. Revoke during streaming. Reject access outside the selection-only grant and keep discussion from answering a question. |
| Personal identity | Allow draft creation on a feature branch. Reject comments, changed destinations, revoked grants and an account switch after a move. Lose the reply and recover one draft. |
| Child continuation | Checkpoint a time-boxed ordinary child, clear context and lose the queue or launch reply. Race a duplicate continuation request and a concurrent takeover or open question, expire the deadline before continuation and separately grant an explicit extension. Verify one checkpoint-bound ownership transition, no second task or thread, stale outgoing-generation rejection and deadline enforcement. |
| Budget and measurement | Race two children under a one-agent cap. Extract usage from local transcripts across a subagent delegate and a context reset, replay duplicate and partial-stream uploads, then take the worker offline after durable upload acknowledgement. Verify a second device reports exact deduplicated usage, one deadline across resets and moves, visible missing-usage and unknown-price labels and a pinned workflow through rollback. |
| Waiting for review | Reclaim disposable outputs while preserving source and PR links and releasing the clean checkout by default. Restore dependencies on another eligible host from verified pushed work. Block if local changes are unresolved. |
| Canvas and T3 feature | With a configured fleet, start from a goal, approve the split, run two children in parallel and one dependent child, resolve a question and a failed check, review the combined change, merge and confirm retirement. Plan and discuss in T3. Inspect the PR on the forge if desired. Exercise protected merge in Ledger on a permitted fixture. Record every manual workaround. |
| History and reconnect | Close the browser during a question. Reopen on another device, find the decision, answer once and see the dependent work resume. Rebuild after board cleanup. Verify historical state, causal links, redaction and no duplicate events or effects. |
| Atomic mutation | Crash before and after SQLite commit, race two workers and lose the commit response. Verify one decision, grant consumption, event and recoverable assignment or none. |
| Authority | Inject a forged Git approval, replay a signed decision against a later revision and try a revoked worker or prior epoch. Verify no effect. |
| Integration ownership | Race first children, pre-create an unrelated branch, reuse a slug and inject a manual fast-forward. Only the reserved ref and authorised tip chain can proceed. |
| Forge capability | Exercise direct and queued routes against the actual forge before expanding the design. Require merge-time evidence and rejection of base changes even with the same head. |
| Private answer | Exclude free text from history, crash after acceptance, expire the application grant and purge board bodies. Recover the identical answer once without reopening voting or leaking it to another worker. |
| Parent resume | Read an idle tree from a fresh agent. Preserve pending questions and the original owner. Require explicit succession, reject stale writes and confirm zero automatic wakes. |
| Parent archive | Disconnect the parent owner during remote retirement, replay archive acknowledgements and reconnect. Verify one child mark and report per archive revision in the archived parent. |
| Independent deliveries | Merge two children concurrently, keep a merged lower stack child and revoke automatic consent. Verify independent completions and sync without retirement, and no unauthorised merge. |
| Migration | Rehearse a frozen import, rejected legacy write, offline owner, forward recovery and reverse export. Check all task links and evidence with no concurrent authorities. |
| Acknowledged answer restore | Take a backup, accept a private answer, close the browser and lose the hub before pickup. Restore without the sender. Recover the exact winner and bytes, never another ballot. Remove a journal entry or key and verify the store stays blocked. |
| Merge revocation | Race direct dispatch against revocation in both orders. With unchanged refs test expiry, revoked consent and a changed plan while queued. Require rejection before execution or a disabled queue. |
| Decision handover | Race acceptance with move, takeover and session clear. Restart before application and after the call but before receipt. Block handover until verified application. Never ask or apply twice. |
| Whole-store routing | During activation and rollback try reads and writes from both client generations, including slug lookup, aliases, revival, creation, cross-repo edges and fleet edits. Verify one authority, no fallback and no cross-store links. |
| Execution settings | Change provider, model or runtime under one ID. Reject each replay. Refuse invalid account settings and missing required T3 before creating or reserving. Compare v1 and v2 backlog contents after a local account error and an unreachable remote target. Verify explicit backlog creation still works. Test stale preflight and target pool selection without a second launch. |
| Creation recovery | Lose the reply after creation, race another ID for the slug and reuse the original ID with a changed goal. Fail before reservation and after promotion during install. Recover one task and retain the active worktree and claim where applicable. |
| Approval freshness | Try originless writes, revoked access, grant replay and changed checks. Advance the head between server validation and forge execution. Separately retarget the same head to another base branch and advance the approved base tip. Require forge rejection and renewed review. Lose the merge reply and reconcile without a second merge. |
| Launch provenance | Quote the marker in another thread, copy the prompt and delay visibility of the real launch. Reject ambiguous matches. Recover only the verified thread without relaunching. |
| Completion writers | Race polling, session start, CLI reads and the browser against an unexpected merge. Require one review item and no done mark or cleanup. Replay a verified merge and observe one transition. |
| Retirement authority | Race a recommended parent Retire answer against operator Keep through every interface. Refuse the parent and preserve files and evidence. |
| Interrupted landing | Lose a successful push reply, let a sibling advance the integration branch and restart. Recover one landing and wake without repushing. Block on unprovable history. |
| Concurrent wrap-up | Race two distinct final-child wakes with manual go. Crash after PR creation before recording its ID. Recover one wrap-up and one PR. |
| Remote evidence | Inspect the combined diff and test artifacts from a second device after retirement and board cleanup with the worker offline. Deny revoked access and block approval on missing, corrupt or stale evidence. |
| Distributed finalisation | Disconnect a child owner during merge, delete the integration branch and reconnect. Verify inclusion, dry runs, Keep and Retire, a changed worktree, interruption after archival and lost acknowledgements. Confirm no premature parent retirement or repeated deletion. |
| Answer race | Race a late parent reply with browser fallback in both orders. Restart after acceptance and again after application before receipt. Verify one winning decision, no duplicate effect and visible uncertainty without proof. |
| Terminal-only delivery | Without T3, advance a parent through eligible children and invoke wrap-up manually. Check dependency, slot and merge gates against the same tree in T3. |
| LLP 0004 R1 | Start from CLI, unrelated project, hook and browser. Observe one recommended host, one work thread, no relay thread and correct checkout. |
| R2 | Recover from a failed pick, choose here or a named eligible host, and reject stale, forged or reused choices. Include a child. |
| R3 | Start a backlog child independently. Confirm no parent binding, question relay, wake or parent PR text. |
| R4 | Parent on A, children on B and C. Disconnect during a question and retirement. Recover the answer and process each wake once. |
| Compatibility | Replay representative backlog, active, parked, blocked, waiting, lost and archived records. Preserve links, worktrees, aliases, evidence, permissions and CLI JSON contracts. |
| Concurrency | Race arrival, takeover, expiry, duplicate clicks, stale offline caches and a lost admission reply. Verify one admitted owner and no blind second launch. |
| Split delivery | Reorder PR-green and sibling sync notifications. Crash before processing acknowledgement. Confirm one wrap-up and no repeated rebase. |
| Recovery | Restore an older hub backup and restart each process around its external call. Verify receipts, unknown outcomes and rollback with outstanding IDs. |

## Decisions before production

- Can the chosen native tools prove the permissions, origin and runtime
  limits required for each protected action? Hold unsupported actions.
- Can the intended forge enforce and prove the approved merge at execution?
  Until demonstrated, keep protected merge disabled.
- Has the fleet demonstrated safe operation during a hub outage and a
  restore with offline workers? Require that evidence before cutover.
- Does the trial show that people can start, coordinate and recover work
  more reliably or with less intervention than in v1? If a smaller v1
  change delivers the same outcome, keep the shared tests and use it.

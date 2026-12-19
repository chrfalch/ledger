# LLP 0008: A message board for Ledger machines and threads

**Type:** RFC
**Status:** Draft
**Systems:** ledger serve, ledger CLI, ledger store, ledger mod, ledger-t3 mod, visualiser
**Author:** Codex
**Date:** 2026-12-15
**Related:** LLP 0000, LLP 0003, LLP 0004, LLP 0005, LLP 0006

## Summary

Run one durable message board on the machine that serves the visualiser.
Each machine's existing `ledger serve` connects out to it. A sender needs a
host ID and, for a thread, its T3 thread ID. The machines need no direct
connection to each other. Closing the browser changes nothing.

**First release.** Send a note to another machine's inbox and find out
whether it was saved. Only `machine.note` is enabled. Test disconnects
and restarts on two machines. Leave threads, scheduling, task launches,
the dashboard and Git storage unchanged.

**Decision after the pilot.** Preserve the behaviour promised in
[LLP 0004](0004-task-start.decision.md). Before pausing Git mailbox work
for a given route, demonstrate its replacement on the deployed T3 adapter.
For sends that includes queueing during a pending question and waking an
idle parent safely. For launches it includes enforcing the requested
runtime mode. Keep existing routes operational until their retirement
tests pass. This proposal changes no running task.

## What moves and what stays

The board owns addressed messages, receipts and, later, recent machine
reports. Its SQLite database lives on the hub's local disk, separate from
the configured Ledger store. Only the hub opens it. The visualiser is a
client. The board does not evaluate task dependencies or execute prompts.

The Ledger store stays authoritative for tasks, reservations, claims,
parent links, fleet settings, evidence and history. Keep Git sync for
machines sharing that store. Keep local starts and in-place work local.
Ledger code still decides where to run, verifies ownership and prepares
the checkout. T3 on the target runs the work. A board receipt grants no
right to change a task.

Today a Git mailbox claim can check the request and reservation on one Git
tip. A board transaction cannot do that. Keep the **right to start** in
the task store. Before launch, the target must conditionally claim the
same live reservation there. A competing takeover must see that claim.
Prove this race before routing starts through the board.

## First release — addressed notes

Proposed CLI, with the sender derived from the local installation and
session. The examples use a host label from the shared host records.

```sh
ledger message send --to mini-m4 "The build is ready"
ledger message inbox
ledger message show <id>
```

The recipient reads plain text locally. No automatic forwarding to a
prompt, interpretation of commands or invocation of hooks. Reject a
thread address in the pilot. The sender can inspect the outcome by ID.

### One round trip

1. A resolves B, saves the ID and bound request locally, then posts it. The hub
   commits the message before returning its ID.
2. B fetches the note, journals its ID and asks the hub for an attempt.
   Fetching alone never grants that permission.
3. B saves the inbox row and its receipt in one local SQLite transaction.
   The inbox remains readable after acknowledgement.
4. B reports the receipt. After reconnect it flushes unsent receipts
   independently of the pending list, then fetches outstanding messages.
   A can read the outcome without a requesting thread.

### Envelope and addresses

```json
{
  "version": 1,
  "id": "53ddf9f8-2d3c-4690-b29b-462253f86a50",
  "type": "machine.note",
  "createdAt": "2026-12-15T10:30:00Z",
  "from": { "host": "macbook" },
  "to": { "host": "mini-m4", "installation": "b7e1c439-416f-4933-929d-fc604f05bb79" },
  "payload": { "text": "Please check the build" }
}
```

Before the first POST, resolve the registered host label through the
authenticated board directory. Each enrolment receives a unique, never
reused installation ID. The Git host record alone cannot supply it.
Persist the label and installation together in the immutable request and
include both in its digest. If resolution fails, leave the note unsent.

The hub checks the binding against its current directory in the acceptance
transaction and again before granting delivery. Reject stale bindings.
An accepted message remains attached to its original installation. A
retry keeps the ID and body, even after a lost response. Addressing a
replacement needs a new explicit send. Test dropping the first POST before
acceptance, replacing B under the same label and retrying. The replacement
receives nothing. Repeat with replacement after acceptance.

The hub stamps acceptance time and expiry. Reject unsupported versions,
kinds and destinations. Later messages can carry task, run and reply IDs.
Resolve legacy `thread@environment` links through the host record before
binding the installation. Stop on ambiguous or missing identities.

### Hub and listener

Extend the hub listener in [serve.ts](../tools/ledger/serve.ts) from
[LLP 0003](0003-task-server.decision.md). Reuse its Tailscale HTTPS
deployment and event stream implementation. Give workers a separate,
authenticated stream. The visualiser's existing broadcast stream must
never carry private messages.

| Proposed operation | Contract |
|---|---|
| `GET /board/hosts/<label>` | Return the current installation ID for an authorised destination. |
| `POST /board/messages` | Commit once per ID. Identical replay returns the original status. Different sender or body under that ID conflicts. |
| `GET /board/messages` | Page through deliveries or list unresolved attempts for this installation, including past-deadline IDs. |
| `GET /board/messages/<id>` | Return status only to the sender, recipient or authorised operator. |
| `POST /board/messages/<id>/ack` | Only the addressed installation can mark an attempt or record its outcome. Repeating the same outcome is safe. |
| `GET /board/events` | Server-sent events tell this installation to fetch. No message bodies. |

Connect the stream before fetching, then fetch on notifications, reconnect
and a periodic check. Serialize pickup per installation. Use a unique ID
in the hub database and the receiver's durable log. Page by 100. Keep a
24-hour delivery window from acceptance and 30 days of terminal status.
Purge terminal bodies, keeping a digest of the immutable envelope for
replay checks. Keep unresolved attempts until reconciled. Check known
IDs before age checks. Reject unseen IDs created over 24 hours ago or
more than five minutes ahead. Never retimestamp a retry.

**Request sizes.** Keep the existing 16 KiB HTTP limit on other routes.
For board message posts use a separate bounded reader. Limit the complete
encoded JSON body to 100 KiB (102400 bytes) and decoded text to 16 KiB
(16384 UTF-8 bytes). Both limits apply. Allow 4 KiB for envelope overhead
above the worst case of six encoded bytes per text byte. Reject compressed
requests, count streamed bytes even without Content-Length and reject
oversize input with 413 before storing it. Test exact limits and one byte
over each independently, including escaped controls and multibyte text.

### Attempts and receipts

Use this contract for both inbox and subsequent thread delivery. Each
transition on the hub is a conditional SQLite transaction.

| Current state | Input | Result |
|---|---|---|
| `queued` | Addressed receiver posts `attempt` before expiry | Bind one attempt token to the ID, body digest and installation. Return it after committing `attempting`. |
| `queued` | Deadline wins the race | Mark `expired` and refuse delivery. |
| `attempting` | Repeated attempt request before expiry | Return the existing token. Serialise local work under the ID lock. |
| `attempting` | Deadline without a receipt | Mark `unknown`. Permit reconciliation only. |
| `attempting` or `unknown` | Matching final receipt, even after expiry | Record `delivered`, `denied` or proven `failed` and expose the correction to the sender. |
| Terminal | Repeated receipt | Return the same result. Reject conflicting receipts and mismatched tokens. |

Before requesting an attempt, B durably journals the ID, digest, target
and pending grant lookup. If that write fails, request nothing. After a
restart scan the journal and the hub's unresolved attempts, including
`unknown`, independently of the pending queue. Only the addressed worker
can retrieve a grant via the status endpoint. Match it to the journal.
After expiry use it solely to submit evidence. Test killing B after the
hub commits the grant but before B receives the reply, then restarting
after expiry with an empty pending queue.

Use the ack endpoint for attempts and receipts. Never act without a
confirmed grant. Expiry closes admission to new attempts. Let an admitted
operation finish, but never start fresh work from an expired grant.
Before acting, persist the grant locally. In the inbox transaction use
a unique message ID, store the token and receipt, and mark the receipt
pending upload. Repeat uploads until confirmed. Reopening a saved ID only
replays its receipt. On restart after expiry, an intact inbox database
under the lock can prove no insertion occurred. Return a failed receipt
in that case. If the attempt response was lost, let the original receiver
retrieve its token for reconciliation through the status endpoint.
Missing local history leaves the result unknown. Never guess non-delivery.

**Pilot test.** Save the note, disconnect before ack, restart both sides
and pass the deadline. Observe `unknown`, then `delivered` on reconnect,
one inbox row and one final receipt. Repeat with a crash before the local
commit, a lost grant response, a lost final response and a deadline racing
the first attempt. Only untouched mail can become `expired`.

### Restoring the hub

A backup can predate a successful delivery. Restore into recovery mode
before starting listeners or expiry jobs. Fence the previous hub, rotate
the hub generation outside the restored database and verify current
enrolments and revocations independently. Reject old-generation delivery
requests. If the old hub could still grant attempts, stay offline.

Keep sender requests until acceptance is confirmed, then retain acceptance
evidence (ID, digest, parties, original timestamps and outcome if known).
Receivers retain attempt journals and receipts even after upload. Keep
both histories for at least 30 days after resolution and never prune
unresolved entries. Use backups less than 30 days old. Missing coverage
requires manual reconciliation.

1. Freeze grants, expiry and ordinary submissions. Have enrolled workers
   stop new effects, finish or account for in-flight effects and upload
   authenticated evidence since the backup, including IDs missing from it.
   Reconcile by ID, digest and original installations. Mark unreconciled
   rows `unknown` even if the snapshot says queued or expired.
2. Restore a proven outcome with its original grant and receipt, even if
   the snapshot predates that grant. Never issue a conflicting token.
   Reconstruct missing accepted rows from matching evidence. For a lost
   acceptance reply with no proof of acceptance, keep submission uncertain.
   Missing bodies cannot be recreated by substituting new text.
3. Only reopen or expire queued mail after establishing its original
   deadline and proving no outstanding attempt or effect from intact
   receiver history. Keep conflicting or missing evidence quarantined,
   including retries for absent IDs. Resume normal traffic only after
   reconciliation, or isolate affected installations and block their old
   requests until reconciled. Never replay a launch to discover its state.

Restore snapshots from before acceptance, after acceptance, after grant
and after acknowledgement. Include a delivered note restored as queued
after deadline, a disconnected receiver and a revoked installation.
Assert one inbox row, no fresh grant for a delivered ID, no false expiry
and no delivery to a replacement.

### Who can send

Bind a revocable installation credential to each host in addition to the
hub's tailnet user allowlist. Derive the sender from the credential.
Scope reads and acknowledgements to the enrolled parties. Keep credentials
out of Git, prompts and logs. An installation credential permits inbox
traffic only in the pilot. It conveys no human intent.

### Later gate — thread delivery

Every `thread.send` can start an agent turn. Disable it at both ends until
all of these conditions hold.

- Initially only a person in an authenticated visualiser session can
  approve an exact send. Require a separate user-presence confirmation
  bound to the message ID, text digest, target installation, thread and
  deadline. The hub issues a signed, single-use grant. A worker token,
  model tool call, CLI flag or claimed sender thread cannot mint one.
  Verify the grant at pickup, bind its consumption to the attempt ID and
  reject changed text, replay to another target and expired approval.
- Recheck the destination against [send-request.ts](../tools/ledger/send-request.ts).
  The T3 adapter must atomically queue text without answering a waiting
  question and preserve board origin through every receiving hook.
  Treat that origin as ineligible for **all** typed-only operations,
  including root, park, forced retirement, starts, moves, wakes, syncs,
  approvals and clear-point answers. Reject control syntax after normal
  prompt parsing, including T3 prefixes. A string denylist or a prior
  thread status check alone cannot establish either guarantee.
- Log the T3 attempt before the call. A local receipt proves acceptance,
  never task completion. After an ambiguous call, recover a receipt or
  report `unknown`. Never inject text again on missing evidence.
- Test model-originated submissions, altered approvals, cross-thread
  replay, typed-only prompts and a question opening during delivery.
  An adapter lacking either guarantee must refuse before calling T3.
  Automated orchestration later uses separately authorised typed events
  validated against the task store. It cannot borrow operator authority.

### Later gate — quick work

`thread.start` runs an arbitrary first prompt. Keep it disabled until the
receiver enforces the same operator confirmation and prompt-origin rules
as thread delivery plus a single-use launch authorisation. Bind the
request ID, initiating session, exact first message and title, target
installation and environment, verified project and checkout, model,
provider, runtime permissions and expiry. Validate the resolved project
and effective settings again immediately before launch. Consume the pass
atomically in the local attempt log before invoking T3. Reject unsupported
settings or any mismatch. Recover a lost result by looking up the thread.
An uncertain launch never gets a second pass.

Test an altered prompt, wrong project or installation, elevated runtime
mode, simultaneous replay and a crash after launch. Reject task commands
through quick work. `/ledger:go <slug> --new-thread` starts an existing
task and must pass through task reservation, launch and arrival.

## Replacement map

Baseline is `origin/main` at `495a7fd`, including LLP 0007 (account pool).
Machines may run earlier versions
or have mailbox writers disabled. Before rollout record each machine's
version, enabled routes and pending work. The following tables separate
existing code from unfinished design. Each row is a retirement test.

### Paths already in the codebase

| Current path | Board replacement | Proof required before removal |
|---|---|---|
| Direct T3 sends, Git `send` requests and prompt receipts | `thread.send` plus a local receipt and a typed answer for questions | Same-host and remote delivery, missing thread, pending question and lost acknowledgement all produce the correct outcome once. |
| Git `start` via `ledger task start --on` | `task.start` references the existing start ID. `task.status` returns launch and arrival separately. | A terminal on A starts one thread on B without a T3 link. B verifies the repo key, checkout or clone and deadline. The generated start line reaches `arriveTask` and claims the task without a model step. |
| Automatic T3 hook launch over MCP | Same request with explicit provider, model and runtime mode | The target demonstrably applies all requested settings. The current local T3 CLI cannot set runtime mode. Keep MCP for this case until a capable adapter exists. Never silently change permissions. |
| Child and moved-task `relayedGo` launches | `task.start` with verified parent or handover context | Preserve the return address, claim and launch guards across an interrupted start. No second launch after a timeout. |
| Git `move` and in-session handover | `task.move` to the current owner, followed by a correlated outcome | Only the owner moves work. A conflicting live session refuses. Only a matching, synced move allows the destination to start. `unsynced` waits. An offline owner keeps ownership. |
| Git pickup, republish, requester reports, corrections and tidy | Pending reads, stable IDs, durable outcomes and retention | A requester with no thread can recover the result. A late proven launch corrects an uncertain report. Preserve task-note or operator-inbox fallback when the requesting thread disappears. |
| Host records, live T3 readings and cached load | `machine.status` supplies fresh observations to the existing picker | Compare selections against the same fleet fixtures. Keep configured checkout, host policy and task claims in the store. |
| Parent reservations and links (#336, #339) | Carry the reserved child ID and verified parent identity. | Race a direct start against a parent offer. One starts. Honour ancestor launch notes. Validate repo and slug, read legacy links, resolve questions to the current parent with recorded fallback and require a valid link for retire. |
| Project titles (#337) | Keep local repo resolution before submission. | Exact keys win. A title from incomplete live coverage still needs confirmation. |
| Claude account pool (LLP 0007) | Keep selection on the target for starts and moves. | Compare provider, model and failure behaviour to the existing pickup for identical target settings and readings. |
| Existing task via `/ledger:go <slug> --new-thread` | `task.start` with the existing task identity | Verify one reservation and arrival. Reject routing as taskless work. |
| Taskless quick work | `thread.start` with project and execution options | Return the thread ID without creating a Ledger task. Enforce the same project and launch guards. |

### Work to carry forward if LLP 0004 stops here

| Remaining behaviour | How to preserve it |
|---|---|
| Repo selection and starting from anywhere | Keep repo aliases, title confirmation, new backlog creation, explicit host choice and one checkout per key. CLI, hook and visualiser call the same start code. Show queued, launched, arrived, refused and uncertain outcomes. Retire Copy only once the visualiser can start work. |
| Failed picks and operator choices | `question` and `answer` carry the offer ID and choices. Preserve “Start here” and “Start on X” after a failed check where LLP 0004 permits an override. Consume one authenticated operator answer per offer, reject stale or forged answers and report each child's result. |
| Parent signal and child starts | Bind `started by` on arrival only for a parent-run start. Read legacy addresses. Preserve the link across moves and resumes, clear it on reparenting and resolve the current parent thread at send time. Starting a backlog child independently creates no link. |
| Questions, clear points and replies | Address a question to the parent. Match the answer to the pending question, session and authorised responder. Keep operator-only questions with the operator. Fall back to the operator when the relay cannot complete. |
| Retire wake and waiting parent | Replace the printed instruction to call T3 with durable `task.status` carrying the child revision. Wake an idle parent, wait until it sees that revision, rerun the tree and acknowledge processing. Duplicate wakes cannot start a child twice. Show pending wakes and what the parent waits for. |
| Move then start, recovery and visualiser controls | Preserve the owner's final result, current ten-minute move deadline and three-minute reporting grace. Reconcile late results before takeover. A missing reply never authorises another launch. |
| Split delivery in [LLP 0005](0005-subtask-delivery.decision.md) | Wake the parent on blocked, PR opened, PR green, landed and retirement. Deliver stack sync directly to the sibling above. The tree runner still enforces dependencies, concurrency, delivery mode, approvals and final wrap-up. |

These are behaviour requirements. There is no need to implement an
intermediate Git protocol for an unfinished feature solely to replace it.

## Later messages and scheduling

Add a type when its first caller is ready. The receiver advertises the
versions and operations it supports. A machine that can take notes may
still be unable to start tasks.

| Type | Meaning |
|---|---|
| `machine.status` | Replace the previous observation for this installation. Include capabilities, freshness and workload. |
| `thread.start` | Open quick work in a verified project and return the thread ID. |
| `task.start`, `task.move` | Request an operation against a reservation or owner. Task creation remains a Ledger store operation. |
| `task.status` | Report accepted, launched, arrived, progress, blocked, moved, completed, retired or failed, with run ID and revision where applicable. |
| `stack.sync` | Tell the next stack child its base branch and commit changed. |
| `question`, `answer` | Correlate a decision and exactly one authorised response. |

A machine report replaces a snapshot. It does not wake an agent on every
heartbeat. A child's completion is a task status addressed to its parent.
No separate child protocol, general remote shell or central scheduler is
needed.

Feed [dispatch.ts](../tools/ledger/dispatch.ts) recent reports. First
filter by host policy, reachability, repository, disk, task requirements,
SDKs, provider and runtime support. Require a working return route for a
remote child. Preserve heavy-task memory rules, operator choices and the
distinction between advice and hard requirements. Show why each machine
was chosen or skipped.

Compare active claims and pending reservations against capacity. Count
each run once. Keep busy T3 threads visible without counting a claimed
thread twice. Expire stale observations and ignore reports from an older
installation or sequence. A missing report is unknown load, never zero.
Recheck capacity at acceptance. If two concurrent picks compete for one
hard slot, the worker accepts one and gives the other an explicit refusal
before launch. Only a confirmed refusal permits a new placement.

### Preserve account selection

Machine choice precedes account choice. Preserve LLP 0007 at `495a7fd`.
Provider instance IDs belong to the target. Before cloning, logging an
execution attempt or claiming a start or move, validate the target's
settings and run its existing picker with its host override and local
usage file. Bad settings leave the request pending, even for a move to
an existing thread. Apply the pick only when opening a new thread. Keep
explicit provider overrides, the configured model, no-pool defaults and
the existing MCP fallback. Never switch an active turn or a recovered
thread. Test stale and missing readings, different instance IDs on A and
B, and all accounts blocked (earliest applicable reset, `all limited`).

Future fleet reports may carry coarse availability. Never infer shared
account identity from a provider ID, add shared quota across hosts or
send credentials or usage files. Keep subagent limits separate from
machine slots. The hub cannot override the local account decision.

## Crossing the store boundary

### Reliable parent and sibling signals

Give each logical event a stable ID, source revision, run and recipient
task. Save the intent with the source change in the shared store. Publish
only once that revision lands. Persist the delivery ID before posting.
A hub receipt means delivery only. Keep the intent pending until the
recipient commits a **processed** record for that event to the store.

1. Resolve the current thread from the verified task link. If offline or
   without a thread, keep the event pending. The receiver's service scans
   unprocessed intents on startup, reconnect and periodically. The hook
   checks them on go or resume too. Never depend on a new user prompt to
   wake a reachable idle parent.
2. After T3 acceptance, a crash before processing leaves the intent live.
   Reconcile against the task store even when the hub has discarded the
   message. Reconcile an uncertain POST by its original delivery ID.
   For an expired, delivered or `unknown` notification (including an
   ambiguous T3 call), the publisher rechecks the shared store after
   30 seconds, doubling the delay up to five minutes. If still pending
   with no live processing claim, conditionally advance the notification
   generation and persist one new delivery ID under the **same event ID**.
   Recheck before sending. Stop on processing acknowledgement. Delayed
   notifications from either generation meet the same event claim.
   Only idempotent wakes and syncs permit this. Never repeat arbitrary
   text, an answer or a launch on uncertain evidence.
3. Under a conditional per-event claim in the task store, the current
   recipient verifies the source revision and relationship, then runs
   the tree or applies the sync. Fence stale owners by claim generation.
   On crash, recover from recorded progress and existing child reservations
   before resuming. Persist resulting decisions and the processed record
   before clearing the intent. A duplicate reads that record and stops.
   Surface unresolved events to the operator until reconciled.

For a stack, wake the parent when checks and review pass (`pr.green`).
Recheck the current PR head before wrap-up. Separately, after each lower
child push or merged retirement, send `stack.sync` to the started child
directly above, including the new base branch and commit. Validate the
current stack order and latest base revision. Ignore superseded updates.
On resume reconcile the worktree and recorded base before rebasing.
Record the new base, return to verify or review and follow LLP 0005's
push and link rules. A conflict blocks the child and alerts the parent.
Keep sync pending without T3 until go or resume. Guard `#sync:` like start
markers and require compatible hooks before starting a stack.

Test both signals with duplicate and out-of-order notifications, an
outage beyond delivery and retention, a crash after T3 acceptance and a
crash after the effect before processing acknowledgement. Verify one
logical wrap-up, no duplicate child launch and no repeated rebase.
Kill the worker after the T3 call but before saving its receipt. Exercise
both a lost wake and a late original wake. Verify that an idle parent
recovers without operator input and commits one processing result.

### Reader compatibility before launches

Current reservation parsers reject extra fields and takeover checks read
Git mailbox results. Require a fleet-wide reader upgrade before the first
board start. Deploy readers for the new reservation route, operation ID
and durable claim first, with board writers disabled. Every CLI, service
and long-lived hook able to reserve, take over or launch must understand
them. Inventory offline clients too. Upgrade and restart them or revoke
their write and launch access. If exclusion cannot be enforced, leave
board starts disabled. A heartbeat alone cannot establish compatibility.

Test a legacy client competing with pickup before and after expiry and
through rollback. With an old writer present the feature stays off. An
excluded writer cannot take over. Upgraded clients must honour a claimed
start past expiry until its outcome is reconciled. Rollback disables new
board starts first. Retain compatible readers and takeover protection
until every reservation and uncertain outcome is drained and the stored
format is readable by the intended downgrade.

### Offline admission for shared tasks

Proposed change to LLP 0004's offline exception, effective only when
enabling board starts for a shared store. Every new shared task start
requires a confirmed conditional write to the authoritative store,
including local in-place starts, explicit overrides, child launches,
takeovers and legacy routes. Install this rule on every participating
client before enabling the first board writer. It applies even when the
client cannot read a fresh feature setting. An unpushed reservation in a
local clone cannot authorise arrival. If a push reply is lost, confirm
the same live reservation and owner on the remote before acting. If
unreachable, defer and reconcile on reconnect. Do not publish stale
offline reservations as fresh starts.

Existing admitted work can continue offline. A purely local store with
no shared authority retains local starts. The pilot changes neither.
If offline starts for shared work must remain available, leave board
starts disabled. Keep the admission rule through rollback and drain.

Test an upgraded, disconnected client with a stale clone starting in
place while another host takes the board claim. Try again after expiry
and reconnect. Only the admitted owner runs. Repeat with an ambiguous
push and with the hub reachable but the task store offline.

### Starts and moves

For starts, record the chosen route and operation ID with the reservation
before publishing. The worker fetches the authoritative task, claims the
matching reservation, logs its local attempt and uses the existing thread
lookup on recovery. Reconcile the launch result against that same ID.
A delivered request, an opened thread and a claimed task are three
different facts. For moves, wait for the owner to publish the handover
before starting. Board availability cannot make a stale store safe.

## Rollout and rollback

1. **Pilot notes.** Opt in two installations. Leave every existing route
   alone. Run the inbox crash, restore, identity and size tests. Check
   duplicate POST, offline catch-up,
   wrong-host access and credential revocation with the browser closed.
   Verify thread sends are disabled and inbox text cannot invoke hooks.
2. **Replace sends.** Pass the thread delivery gate first. Add typed
   questions and replies. Exercise local, remote and operator fallback
   paths. Move one caller at a time. Publish
   machine observations in parallel and compare picks without launching.
3. **Replace launches.** Pass the reader and offline admission gates.
   Start with explicit terminal starts between two supported hosts. Test reservation takeover racing pickup, a clone,
   an existing checkout, simulated lost T3 replies and a real two-host
   arrival. Require the quick-work gate for taskless launches.
4. **Finish orchestration.** Test a parent on A with children on B and C.
   Disconnect A during a question and again during retirement. Recover the
   answer and wake once, start only newly ready children, then exercise
   move, failed-pick recovery and visualiser starts. Verify LLP 0004 R1–R4.
5. **Retire by operation.** Inventory all deployed versions, long-lived
   hook sessions, pending IDs and unresolved outcomes. Stop new writes on
   each replaced path, drain its requests, reports and corrections, then
   remove its writers and finally its readers. Keep historical records
   readable. Remove the Git mailbox rollout switch only after its last
   user is gone. Git task storage remains.

Select one route per operation before the first attempt. Existing clients
can keep their old route. A new client may choose a compatible legacy
route before submission. After a possible submission never fall through
to Git or MCP. Rollback changes routing for **new IDs only**. Continue
servicing old IDs on their original route after restore reconciliation.
Back up the board and test restoration with receiver logs intact. Quarantine
uncertain in-flight operations if the log or installation identity is lost.

The board can replace a route only after the corresponding tests pass on
the adapters actually deployed. Until then, keep the route and document
the gap. A green inbox pilot alone is insufficient to retire the mailbox.

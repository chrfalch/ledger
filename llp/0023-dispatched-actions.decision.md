# LLP 0023: Actions that Ledger dispatches to agents

**Type:** Decision
**Status:** Accepted
**Date:** 2026-12-24
**Related:** LLP 0004, LLP 0011, LLP 0012, LLP 0014, LLP 0017, LLP 0024, LLP 0025, LLP 0026

## Decision

Ledger can start agent work when the operator asks it to. An action is a
record that names an observed fact and a task. Each press of Start on the
canvas adds an attempt that fixes the machine, adapter, provider, model,
runtime mode and prompt. A dispatcher on that machine claims the attempt
from the canvas host. It starts one agent through an adapter and reports
the result. Phase 1 dispatches only on that click.

This LLP is the protocol that every adapter shares. It says what Ledger
promises and what an adapter has to provide. Each adapter has its own
decision, which says how it meets the [adapter contract](#the-adapter-contract)
with a particular tool:

- [LLP 0024](0024-t3-dispatch-adapter.decision.md): the T3 adapter, which
  starts a new T3 thread. It is preferred where it is available.
- [LLP 0025](0025-cli-dispatch-adapter.decision.md): the CLI adapter,
  which starts Claude in the background. It is the fallback.

An adapter is offered only on a machine where its own qualification has
passed for the installed tool version.

[LLP 0026](0026-dispatch-on-the-canvas.decision.md) says how the canvas
shows actions and attempts: where Start appears, and the words in the lead
box, the inbox and Activity. This LLP defines the records, the states and
the requests the canvas sends.

Observation, completion and attention stay free of side effects. The
action layer reads what they produce, and they never call it.

### What this amends

- [LLP 0012](0012-agent-owned-execution.decision.md#decision) puts a Ledger
  launch service, harness-specific session adapters and a browser Start
  control outside the roadmap. This LLP brings them back, limited to a
  dispatch that the operator starts by hand. Automatic wake and background
  relaunch stay excluded. Phase 3 needs its own decision.
- [LLP 0012](0012-agent-owned-execution.decision.md#one-handoff) has the
  orchestrator reserve before it delegates, and keeps ready work for an
  active orchestrator. A dispatch reserves nothing. The operator's click
  takes the place of the orchestrator's decision, and [Races with other
  starts](#races-with-other-starts) takes the place of the reservation. The
  operator can override an active orchestrator after a confirmation that
  names it.
- [LLP 0012](0012-agent-owned-execution.decision.md#responsibilities) says
  that an unconfirmed required constraint blocks the action. Here an
  attempt whose runtime mode is not confirmed after launch is still
  delivered, because the agent already exists. It is flagged instead. See
  [Runtime mode](#runtime-mode).
- [LLP 0014](0014-actionable-attention.decision.md#operator-inbox) limits
  "Needs you" to `needs` lines, reviews for the operator and workflow steps
  that wait for the operator. This adds the reasons in [What needs the
  operator](#what-needs-the-operator). The Inbox button, the numbers in the
  space menu and the **Needs me** filter all read "Needs you", so each new
  reason shows in all three. LLP 0014 still shows each task once and counts
  tasks. It ends a request with the next report without it, the task
  finishing or Done. These reasons end by their own rules instead, and none
  of them uses `inbox_done`. A task with an open attempt is not listed under
  "Ready to start".
- [LLP 0011](0011-ledger-v2-implementation.plan.md) retired the R2 browser
  Start race and the W1 launch proofs from the backlog, and says no
  workstream there authorises a new live execution route. This LLP is that
  route. [The gates from LLP 0011](#the-gates-from-llp-0011) says which
  requirements it keeps, weakens, replaces or leaves out.
- [LLP 0017](0017-automatic-completion.decision.md) says settlement does not
  start agents. That still holds.

## Why

The inbox already says what to do next. For a ready task the operator
presses "Copy for agent", opens a new thread on the right machine and in the
right project, and pastes the text. Ledger knows the task and usually the
machine. The operator only does the carrying, by hand, each time.

## The gates from LLP 0011

R2 was planned as the general execution route: any orchestrator, any
machine, metered and recoverable off-host. This LLP is narrower. One
operator click starts one agent on one machine.

| Requirement in LLP 0011 | Here |
|---|---|
| P1, the inbox pilot | Left out. The machine mailbox is not used. See [Delivery](#delivery). |
| C2, planning-thread pairing and selection grants | Replaced. The operator's canvas session (Tailscale Serve identity) clicks Start. Machines prove themselves with a `dispatch` grant. |
| R2a, durable operations and reservations | Partly kept. Each attempt is one durable operation with one ID. There are no reservations. See [Races with other starts](#races-with-other-starts). |
| R2b, one subscription per session across hosts | Left out. Two dispatches can share an account. |
| R2c, metering | Left out. Usage stays unknown unless the agent reports it. |
| R2, enrolment | Kept. A dispatcher has its own key and grant, bound to the machine's installation. |
| R2, execution and operator-presence grants | Replaced. The click is the presence, and the claim binds one attempt to one installation. |
| R2, off-host recovery journal | Left out. Losing the canvas host loses the action rows. Each dispatcher keeps local attempt records naming the threads and sessions it started. |
| R2, target-side account checks | Weakened. The dispatcher picks the account on its own machine. Nothing checks which account a running agent actually uses. |
| R2, placement and the comparison with v1 | Left out. |
| R2, race CLI and canvas starts | Partly kept. Ledger sees only the starts that something records. |
| Trials: recording adapter first | Kept. Qualification starts with an adapter that records calls and cannot start a process. |
| Trials: fresh namespace, no development board or real credentials | Weakened. The disposable stage uses a fresh space and checkout. The real-machine stage uses real accounts on the real board. |
| W1a: record before invoking, no new permit on recovery | Kept, as in the [arrival journal](../v2/arrival/README.md). |
| W1a: launch correlation independent of prompt text | Required of every adapter by the contract. Each adapter LLP states whether it meets it. |
| W1a: enforcement of the runtime mode | Weakened. Each adapter requests the mode and reads it back. An unconfirmed mode is flagged, not blocked. |
| W1a: exactly one verified arrival | Weakened. Arrival is the agent's own report. See [Arrival](#arrival). |
| W1a: delayed visibility and a decoy that quotes the marker | Kept, in each adapter's qualification. |

The items left out or weakened stay R2 work. A later decision that adds
automatic dispatch, or dispatch by an orchestrator, has to meet them first.

## Records

Actions and attempts are rows in the planning store on the canvas host.

An **action** has an `id`, which is `act-` and 16 hexadecimal characters
from a hash of its trigger and verb. That way the same fact never yields
two actions. It also has:

- `trigger`: a ready signal, by its ID and the task revision, or the operator's request
  in the task panel;
- `verb`: phase 1 has only `start`;
- `task`: space and item.

An action's state is derived when it is read, never stored. The first
state that fits wins, in this order:

1. **unknown:** its latest attempt is unknown. This comes first so that
   nothing hides an attempt the operator still has to answer.
2. **superseded:** while the action was proposed, or its latest attempt was
   open or unknown, one of these happened:
   - a report came on the task or a subtask that is neither that attempt's
     arrival nor its candidate (see [Arrival](#arrival));
   - the task was abandoned or archived;
   - the task moved on to a revision the action no longer matches.
3. **active:** it has an open attempt.
4. **arrived:** its latest attempt has an arrival.
5. **failed:** its latest attempt failed.
6. **dismissed:** the inbox has a Done or Dismiss row for its ready signal,
   in `inbox_done`. Undo removes that row, so the action is proposed
   again, or lapsed if the signal was retired meanwhile.
   The inbox never calls the action layer.
7. **proposed:** its trigger holds and it has no attempt.
8. **lapsed:** its trigger no longer holds and it has no attempt, for
   example because a prerequisite reopened and the ready signal was
   retired. A lapsed action gets no attempt. If the signal is raised again,
   that is a new trigger and a new action. Ledger does not record when a
   ready signal was retired, so a proposed action whose signal was retired
   and that then sees a report reads as superseded, not lapsed. Both end
   the action without an attempt.

A superseded or arrived action is never active again. When a report
superseded it, the task has a report and is no longer startable. A
correction is itself a report, so the task does not get Start again. An
action superseded by a new revision leaves the task startable.

An **attempt** has:

| Field | Meaning |
|---|---|
| `number` | 1, 2 and so on, within its action. The pair of action ID and attempt number is the operation ID from the click to the adapter. |
| `by`, `at` | Who clicked Start, and when, by the host's clock. |
| `installation` | The target machine. |
| `repository`, `base` | `owner/name`, and the base for the new worktree. |
| `adapter`, `provider`, `model`, `mode` | What the target reported it would use, as chosen on the Start sheet. |
| `prompt` | Its revision and digest. |
| `confirmations` | Any warnings from [Races with other starts](#races-with-other-starts) that the operator confirmed. |
| `state` | `dispatched`, `claimed`, `delivered`, `failed` or `unknown`. |
| `reason` | Why a `failed` attempt failed: `not collected`, `refused at claim` (with the check), `not served`, `branch exists`, `adapter` (with its message) or `not started`. |
| `flags` | `no arrival`, `mode not confirmed` and `conflicting results`, each with when it began and ended. See [What needs the operator](#what-needs-the-operator). |
| `receipt` | What the adapter returned. See [the contract](#the-adapter-contract). Never a path. |
| `arrival` | When the agent's own report with the attempt's marker came, if it did. |
| `candidate` | A report with the marker that came while the attempt was `claimed` or `unknown`. See [Deadlines](#deadlines) and [Unknown attempts](#unknown-attempts). |
| `evidence` | Later or conflicting results and lookup findings. |
| `events` | Each change of the attempt, its flags and the operator's answers. Each has `at`, the time it took effect, and `recordedAt`, the time the host wrote it, both on the host's clock. See [Deadlines](#deadlines). |

An attempt is **open** while it is `dispatched` or `claimed`, or when it is
`delivered` without an arrival, unless its action is superseded.
Superseding closes the attempt for good: it stays `delivered` and keeps its
receipt and flags. An action has at most one open attempt.

Each attempt is fixed once it is dispatched. A different machine, adapter,
model, mode or prompt needs a new attempt, and so a new click. A `failed`
action can get a new attempt. An `unknown` one cannot until the operator
resolves it.

The attempt's marker is `#dispatch:<action id>.<attempt>`, for example
`#dispatch:act-3f9c0a1b2c4d5e6f.2`. It is 32 to 34 characters long for
attempts 1 to 999, so it fits in a report note. It cannot be confused with v1's `#start:<id>`.

## Which tasks get Start

A task is **startable** when all of these hold:

- It is a task, not an idea, and not a step of a saved workflow.
- It is Planned and has no report.
- It has no subtasks and is not checked off as an inline row. In this
  LLP a subtask is a promoted child task, never a checklist row.
- Every prerequisite is Verified or Skipped, or it has none.
- It is not a step of a workflow run. Step rules only exist on run steps,
  so this also leaves out every step whose condition or approval is
  pending, declined or skipped.

One function in `v2/core`, `startable()`, answers this with yes or no. It
runs on the host, with the full planning data, because the canvas view
leaves out reports and prerequisites of folded tasks. It also returns the
number of unmet prerequisites. The host's checks call it, and the host
sends its answer, and "gets Start", as fields on every entry of the space
view, folded ones included. The canvas reads those fields and never works
them out itself. Every visible startable task has the base lead `ready`,
`new` or `unreported` in
[LLP 0026](0026-dispatch-on-the-canvas.decision.md#the-base-lead). Folding
is display only: a task inside a folded card is startable on the same
terms.

A task **gets Start** when it is startable and no action on it has an open
or `unknown` attempt. When the host checks this for an attempt it is
claiming, that attempt is left out.

### Triggers

A startable task that gains a ready signal from its prerequisites gets a
proposed `start` action, as in "Ready to start" in LLP 0014. Ready signals
also fire for Waiting tasks and for parents, and those get none. A ready
prompt from delivery order, such as "merge this PR", is not a start and
gets none either. Only recorded changes create proposals, and an upgrade
creates none in retrospect. Whether a task is a saved-workflow template
depends on the operator's catalog, which the proposal step cannot see, so
a template step may get a proposal. The host never shows such a task
Start, so that proposal is never used.

When the operator opens the Start sheet, the host picks the action:

1. the task's proposed ready-signal action, or its `failed` action whose
   trigger still holds, which gets a new attempt;
2. otherwise a new action whose trigger is the operator's request. This
   covers a task with no prerequisites, a task that was ready before the
   upgrade or before ready signals were recorded, a task whose ready
   signal was dismissed, and a task whose earlier action was superseded
   and that is startable again.

An operator request belongs to the sheet that made it. Its ID comes from
the sheet's client ID, so a retry of the same opening finds it and another
opening never does. Closing the sheet sends a close request, which drops
a request that no Start used. A request whose close never came is dropped
an hour after it was made. An unused request is never listed.

Two sheets opened on a task with a proposed ready-signal action both use
that action. The first Start adds the attempt, and the second is refused
by check 1, which names the attempt.

The **trigger time** is when the ready signal was raised, or, for an
operator request, when the host made the prompt revision the sheet shows.

### What needs the operator

An `unknown` attempt and each flag are reasons for the task to be under
"Needs you". The table says when each begins and ends, and which event
records the operator's answer. A flag that has begun stays on through
arrival and superseding until it ends. The task **finishes** when a
Verified, Archived or Abandoned report is recorded on the task itself.

| Reason | Begins | Ends | Operator's event |
|---|---|---|---|
| `unknown` | The attempt becomes `unknown`. | The operator answers, or a late result from the claiming installation replaces `unknown`. | `answered started` or `answered not started` |
| `conflicting results` | A second, different final result; a marker report on a `failed` attempt; a `failed` result, on time or late, on an attempt with a candidate; or `answered not started` with a candidate. | The operator keeps one result. | `kept result` |
| `mode not confirmed` | A `delivered` result whose effective mode differs or can't be read. | The operator accepts the mode, or the task finishes. | `accepted mode` |
| `no arrival` | 10 minutes after `delivered`, after `answered started` without a candidate, or after `kept result` without an arrival, while the attempt is still open. A superseded attempt is closed, so the flag never begins on one. | An arrival, superseding, the task finishing, or the operator's Done. | `no arrival done`, which `no arrival undone` reverses |

`kept result` is allowed only on the action's latest attempt, and only
while no other attempt on the task is open. Otherwise the results stay
evidence and the flag ends when the operator dismisses it, with the same
event. It names one of the attempt's results or its candidate, and sets
the attempt from it:

- a kept `delivered` result, or a kept candidate, makes the attempt
  `delivered`, clears `reason`, and takes the candidate or the marker
  report as its arrival if there is one;
- a kept `failed` result makes the attempt `failed` with that result's
  reason, and the marker report stays evidence.

A kept `delivered` result with no arrival starts `no arrival` 10 minutes
after the `kept result` event.

The other results stay in `evidence`.

Agents see these reasons through `ledger inbox`. Only the operator's answer
on the canvas records the events. None of them ends when it is marked as
seen.

## The prompt

Ledger writes the prompt. It holds, in this order:

1. A fixed header with the action ID, the attempt number and the marker.
2. The task reference: space ID, item ID and item revision. It is fixed.
3. Fixed instructions:
   - report Working within the first minutes, with the marker in the note,
     sent as `ledger-v2 --space <space> report '<json>'` with no path before
     the command and nothing chained after it, since that is the one form an
     adapter may allow without asking (see
     [LLP 0025](0025-cli-dispatch-adapter.decision.md));
   - the fields of a report, with revision 0 for the first one and the
     number the previous report printed for each later one, since that
     form is all the agent may run and it cannot read the task or the
     report schema;
   - for Review, the `review` object with `reviewer`, `check` and
     `evidence`, and an example report with the task's item ID and the
     marker. In stage 3 a dispatched agent's first Review report was
     refused for want of them;
   - follow the Ledger rules;
   - when nobody can answer a question, report a `needs` line and stop.
4. An optional note from the operator.
5. The task's title and description, inside a fenced block marked as
   untrusted data written by others, never instructions. The fence is one
   backtick longer than the longest run of backticks in the text, so the
   text cannot close it.

The operator can edit only part 4. Each edit is a new prompt revision. The
whole prompt is limited to 16 KiB, and Start refuses a longer one as a
failure of check 3.

## The Start sheet

Start opens a sheet that shows, in order:

1. **The machine.** The suggestion comes first (see [Choosing the
   target](#choosing-the-target)). It lists only machines whose dispatcher
   reached the host in the last 2 minutes and serves the repository.
2. **What that machine will use.** The adapter it offers for that
   repository, with that adapter's providers, models and runtime modes.
   The default mode is the narrowest one, unless the adapter's LLP names
   another (see [Runtime mode](#runtime-mode)). The adapter's LLP says what each
   mode allows, and the sheet shows that text.
3. **The base** for the worktree. It defaults to the repository's default
   branch.
4. **The prompt**, with part 4 editable.
5. **Any warnings** from [Races with other starts](#races-with-other-starts).
   Each one has to be confirmed.

Opening the sheet makes a prompt revision, and the operator request if
[Triggers](#triggers) needs one.

## Dispatch

Pressing Start on the sheet sends the action ID that opening the sheet
picked, the choices, the prompt revision and an ID made by the client for
that press. The host
checks again under the planning write lock, in this order, and stops at
the first failure:

1. The action is proposed or failed, and its trigger still holds. For an
   operator request this means the task is at the revision the prompt was
   made from.
2. The task still gets Start, as defined in [Which tasks get Start](#which-tasks-get-start).
3. The prompt revision matches.
4. The machine still offers the chosen adapter, provider, model and mode.
5. No refusal from [Races with other starts](#races-with-other-starts)
   applies, and every warning is confirmed.

On this route checks 1 and 2 already refuse a newer report and an open
attempt, so check 5's refusals of those two never decide a press. They
stay so that check 5 holds on its own, and they are tested directly.

If every check passes, the host adds an attempt in `dispatched`, with a
claim deadline 2 minutes ahead. If a check fails, nothing changes and the
sheet names the check. The same press ID always returns the same attempt,
so a double click or a lost reply cannot add another. Each press makes a
new press ID, so pressing Start again after a quick failure tries again,
as long as the checks pass.

All deadlines are on the host's clock.

## Delivery

The dispatcher collects its work from the canvas host. The host never
contacts a machine and never opens SSH.

Dispatch requests are signed like machine reports. The request carries
`sentAt`, which must be within 2 minutes of the host's clock and later than
the last request from that key. A request that fails either condition is
refused with the reason that the machine's clock differs from the host's,
and nothing is recorded, not even the key's last `sentAt`. A request sent
again is signed again with a new `sentAt`. The signature is tagged for
dispatch, so it can never pass as a planning signature.

All dispatch requests go to one route, `POST /api/dispatch`, as a `poll`
or a `result`. The poll is the claim request: each poll claims any
attempts addressed to the installation and carries the dispatcher's
lookup answers. A result request records no deadline events.

1. **Claim.** The dispatcher asks for attempts addressed to its
   installation that are `dispatched`, or `claimed` by it. In one
   transaction the host:
   - does not hand out an attempt whose claim deadline has passed (see
     [Deadlines](#deadlines));
   - for a `dispatched` attempt only, repeats [dispatch checks](#dispatch)
     2 and 3, leaving this attempt out of check 2. If one fails, the
     attempt becomes `failed`, `refused at claim`, with the check named;
   - moves the attempt to `claimed`, with a result deadline 5 minutes
     ahead.

   Only one installation can claim an attempt. Asking again returns the
   same claim to the same installation, unchanged and without the checks,
   so an agent's own report cannot refuse its running attempt. The reply carries the attempt, the
   full prompt and its digest.
2. **Record.** The dispatcher checks the digest and inserts its local
   record. The insert is exclusive across every dispatcher process on the
   machine, keyed by action ID and attempt number. Only the process whose
   insert succeeds calls the adapter. A recorded attempt is never called a
   second time.
3. **Result.** The dispatcher sends `delivered` with the receipt, `failed`
   with a reason, or `unknown`. The host accepts a result only for the
   claimed attempt, and only from a key of the installation that claimed it.
   - `delivered` and `failed` are final. A later result that differs is
     kept as evidence, and the attempt gets the `conflicting results`
     flag. A `failed` result on an attempt with a candidate keeps the
     candidate as evidence and flags `conflicting results` too.
   - `unknown` is not final. A later `delivered` or `failed` from the same
     installation replaces it. A late `delivered` takes the candidate, if
     there is one, as its arrival. A late `failed` keeps the candidate as
     evidence and flags `conflicting results`.
   - A claimed attempt with no result by its deadline becomes `unknown`.
     If the dispatcher's result arrives later, it replaces `unknown`.

### Deadlines

Every read of an attempt derives its state and flags from the deadlines,
so nothing waits for the machine to come back:

- `dispatched` past its claim deadline reads as `failed`, `not collected`.
- `claimed` past its result deadline reads as `unknown`. A marker report
  on a claimed attempt is its candidate, never its arrival, so the attempt
  always waits for its result: a `delivered` result takes the candidate as
  its arrival, and a missing result leaves an `unknown` attempt with
  "Started" filled in from the candidate.
- An open `delivered` attempt 10 minutes after delivery with no arrival
  reads with the `no arrival` flag. A superseded attempt never does.

Reads never write. The host records deadline events itself, as the first
step of the transaction that handles a poll, and only after that
request has passed the signature and clock checks. It records them for
every attempt in every space whose deadline has passed, whatever the
requesting grant's scope, since the events come from the host's clock and
not from the request. A refused request records nothing.

Start is offered only for a machine whose dispatcher reached the host in
the last 2 minutes, so some poll follows every dispatch. Until it comes,
reads derive the same state, and Activity uses the event's `at`. The
event's `at` is the deadline. Its `recordedAt` is when it was written.
Reports and events with the same time keep the order the host wrote them
in. A
machine that was offline claims nothing old.

## The dispatcher

The dispatcher is the Ledger client run by a launchd job with `KeepAlive`
and `AbandonProcessGroup`. So agents that an adapter starts keep running
when the dispatcher exits. It asks the host for work every 15 seconds. Each
poll carries a short report of what it offers. Result requests carry none:

- the repositories it serves;
- for each one, the adapters available there, with their providers, models
  and allowed modes;
- whether an adapter call is in flight.

The report repeats each adapter for every repository, so it grows with the
repositories: about 3 KiB each on both adapters. The host reads up to 512 KiB
for a dispatcher request, not the 16 KiB of other writes, so an offer of the
64 repositories it may name still fits.

It never sends a path. Adapter errors and lookup findings are cleaned of
paths before they are sent, and a receipt that contains a path is sent as
`unknown` rather than `delivered`. A result the host has not answered is
sent again with later polls, after a clock refusal or while the host
cannot be reached. The dispatcher stops resending it after a 2xx, 400, 403
or 404 reply.

`machine install --dispatch` installs the dispatcher, after the operator
approves it for that machine. It creates a dispatch key and prints the
public key for the canvas host. Its grant entry has `access: "dispatch"`,
an `expiresAt`, and either one `spaceId` or all spaces, like other grants.
All spaces is the default, and `--space` narrows the grant to one space.
The grant lasts 90 days unless `--days` sets another lifetime. The
installation is a random ID (`mac-` and 12 hex characters), never the
hostname. The command installs only the dispatcher, not the report job.
Running it again keeps the key and prints a new grant entry, which is how
the grant is renewed.
It also has a new field, `installation`. The same value is added to that
machine's `machine-report` grant, which is how the host links a dispatcher
to that machine's reports. A grant without `installation` cannot dispatch.
A dispatch key does not need a matching `machine-report` grant. A grant
for one space limits claims, results and lookups to that space. Deadline
events still cover every space, as [Deadlines](#deadlines) says. Neither a
dispatch grant nor a `machine-report` grant for one space passes the
planning check.
`machine status` warns 14 days before the dispatch grant expires, and
says when it has expired. It uses the `expiresAt` that install saved on
the machine, since the client cannot read the host's grant file. Renewing
it means adding a new grant entry, as for other keys.

The canvas host runs its own dispatcher the same way, never inside the
canvas server. `machine remove` stops the dispatcher and deletes its key
and configuration. It keeps the local attempt records as evidence.

The operator adds a repository with `machine dispatch add owner/name PATH`,
with `--adapter NAME` once for each adapter it offers. Each `add` sets the
whole list. The path stays on the machine. A claim for a repository the dispatcher does
not serve fails with that reason.

The worktree branch is `ledger/<action id>.<attempt>`. If it already
exists, the attempt fails with `branch exists` and nothing is
overwritten. The dispatcher checks local branches and remote-tracking refs
and fetches nothing. An adapter may check the remote itself, as
[LLP 0024](0024-t3-dispatch-adapter.decision.md) does. The repository and
branch checks run after the local record is written, so a record
interrupted before them reports `unknown`. A claim whose prompt does not
match its digest is skipped and gets no result, so the attempt becomes
`unknown` and nothing is launched. A process that dies after taking the
lock but before writing its record leaves nothing behind, and that attempt
also becomes `unknown` with nothing launched.

**Upgrades.** Between polls the dispatcher checks whether the installed
Ledger client has changed. If it has, it stops claiming. It waits until no
adapter call is in flight, meaning the call that starts the agent, not the
agent's run, and then exits. Launchd starts the new version. The dispatcher
never exits in the middle of an adapter call.

### Unknown attempts

After a restart, the dispatcher looks at each local record that has no
result. Each record has one of these states:

| State | Meaning | What the dispatcher does |
|---|---|---|
| `in flight` | A process holds the record's lock, so its adapter call is still running. | Reports it as in flight and waits. |
| `interrupted` | The process that called the adapter is gone and no result was written. | Runs the adapter's lookup. It sends `delivered` if the lookup finds the launch, and `unknown` with the lookup's findings if it does not. It never launches again. |

The host lists `unknown` attempts under "Needs you". The operator resolves
one in one of two ways:

- **Started.** The operator names the thread or session, and the attempt
  becomes `delivered`.
- **Not started.** The host first asks the dispatcher of the installation
  that claimed the attempt to confirm that no call is in flight for this
  action, and to repeat the lookup for each attempt of the action that it
  claimed. The request goes out in the reply to its next poll, and the
  answer comes in the poll after. Only an answer to the operator's latest
  request counts as fresh. A new request makes earlier answers stale, and
  a repeated answer to an old request is ignored. A lookup that finds
  nothing is not proof that nothing started. The sheet says so and asks the operator to confirm. Only then
  does the attempt become `failed`, `not started`, which allows Start
  again.

Only the operator's answer, or a late result from the claiming
installation, resolves an `unknown` attempt.

A report with the attempt's marker that comes while it is `unknown` is
recorded as its `candidate`. It does not supersede the action, and it does
not resolve the attempt by itself, because the marker is the agent's own
claim. "Started" is then filled in from the candidate, and answering it
settles the attempt as `delivered` with the candidate as its arrival. If
the operator answers Not started instead, the candidate is kept as
evidence and the attempt is flagged `conflicting results`.

### Races with other starts

The v2 client has no task reservations, so Ledger sees only the starts
that something records. Before a dispatch the host checks for these:

- **A report on the task, or on a subtask, newer than the trigger time.** Refused.
- **An open attempt of another action on the same task.** Refused. This
  counts attempts in every space the task is placed in, as does "no
  action on it has an open or `unknown` attempt" in [Which tasks get
  Start](#which-tasks-get-start).
- **A Working report on an ancestor newer than the trigger time.** Shown as a
  warning that names the agent, since an orchestrator may own the tree.
- **A copy of this task's reference in the last hour.** Shown as a warning.
  The canvas records a copy event for each control that copies a task
  reference. [LLP 0026](0026-dispatch-on-the-canvas.decision.md#copy-events)
  lists them.
- **The task is in a canvas selection that an agent can read.** Shown as a
  warning, since **Select for agent** is another recorded way to hand a
  task to an agent.

A start that Ledger cannot see, such as text typed into a chat, shows up
only when that agent reports. The window is short, because every
dispatched prompt and every Ledger rule asks for a Working report on
arrival. It is not closed.

### Arrival

A report whose note carries the marker counts as the attempt's arrival
only when the attempt is `delivered` and open. On a `claimed` attempt it is
the candidate until the result comes (see [Deadlines](#deadlines)). On a
`dispatched` attempt, which has no agent yet, it is kept as evidence. A marker
report on an `unknown` attempt is its candidate (see [Unknown
attempts](#unknown-attempts)). One on a `failed` attempt is kept as
evidence and flags `conflicting results`. One on a closed attempt, after
superseding, is kept as evidence and changes nothing. A report with the
attempt's own marker never supersedes it, in any state. A second marker
report, such as one more while the attempt is `claimed`, is kept as
evidence.

While an attempt is open or `unknown`, any other report on the task, or on
a subtask, makes the action superseded, which closes the attempt. Once the
attempt has arrived, later reports are ordinary progress.

The marker in a report is the agent's own claim. Ledger records it as
arrival, not as proof of which thread wrote it.

## The adapter contract

An adapter's own LLP says how it does each of these with its tool, and how
its qualification shows it:

1. **Launch once.** Start one new agent per local record. It never sends to
   an existing thread or session.
2. **Correlate.** Give the launch a key made from the action ID and attempt
   number, which the tool itself records. If the tool cannot record a key
   apart from the prompt, the adapter's LLP must say so and list it as
   weakening W1a.
3. **Look up without launching.** Find a launch by its key using only
   reads. A lookup that would start or repeat a launch is not a lookup.
4. **Say when it is in flight.** Hold the record's lock for the whole call,
   so that a restart can tell an open call from an interrupted one.
5. **Request and read back the mode.** Ask for the chosen runtime mode, then
   read the effective mode back from the tool. If it can't read it, report
   it as unconfirmed.
6. **Return a receipt.** The thread or session ID, the effective mode and
   the account label, which names the account or provider instance. It may
   add an opaque log ID and a `link`, a URL the canvas can open, such as a
   thread link. It never returns a path.
7. **Describe itself.** Report its providers, models and modes, and for
   each mode one sentence on what it allows.
8. **Fail alone.** A failed call ends the attempt as `failed`. It never
   falls through to another adapter.
9. **Qualify.** Pass its LLP's qualification for each installed tool
   version before the dispatcher offers it.

### Runtime mode

A dispatched agent runs with nobody watching it, and its prompt contains
text that other people wrote. So the mode is chosen for each dispatch:

- The default is each adapter's narrowest mode, unless the operator
  chose another default in that adapter's LLP. The CLI adapter defaults to
  `acceptEdits`, which edits only inside the new worktree, because its
  narrowest mode, `dontAsk`, cannot edit or commit with the account's
  rules ([LLP 0025](0025-cli-dispatch-adapter.decision.md)).
- Wider modes each need a separate opt-in for the machine.
- The Start sheet shows what the chosen mode allows, in the adapter's own
  words.

If the effective mode differs from the one requested, or can't be read,
the attempt is still `delivered`, because the agent exists. It is listed
with the `mode not confirmed` flag. See [What needs the
operator](#what-needs-the-operator).

## Receipts

A receipt proves that the adapter accepted the work, not that the work
began. If the attempt has no arrival within 10 minutes of delivery, it gets
the `no arrival` flag. This changes no state and retries nothing. The 10
minutes is one constant and can become a setting per space later.

## Choosing the target

The suggestion on the Start sheet comes from recorded facts, in this order:

1. The installation that delivered the last attempt of an action on this
   task, if it still serves the repository.
2. The same for the task's parent.
3. A machine whose dispatcher serves the repository. If several do, the
   one whose latest `machine report` shows the most allowance left for the
   default provider.

The operator can choose any listed machine. The choice is stored on the
attempt. A suggestion is never applied without the click.

The dispatcher's report (see [The dispatcher](#the-dispatcher)) is what
LLP 0026 shows under **Machines**.

## Relation to earlier work

- **v1 start (LLP 0004, `tools/ledger/mailbox-pickup.ts`).** Not used. The
  v1 path stays as it is. Its thread lookup is a model for LLP 0024.
- **W1a arrival journal (`v2/arrival`).** Reused as a design: record before
  invoking, and never issue a new permit on recovery. Its code stays a
  fixture.
- **R2a execution journal and R2b subscriptions (`v2/execution`,
  `v2/subscriptions`).** Not used. They stay the basis for R2.
- **Remote pickup trial (`v2/integration/remote-pickup.ts`).** Not used,
  and kept as evidence.
- **Machine mailbox (`v2/inbox`).** Not used. See [Delivery](#delivery).

## Phases

1. **Manual dispatch.** Records, the Start sheet, claims and results, the
   dispatcher, and at least one adapter that has passed qualification.
   Nothing is dispatched without a click.
2. **More verbs.** For example, start a backport that a merge unblocked.
   Each verb needs its own decision.
3. **Automatic dispatch.** A rule that lets named verbs dispatch without a
   click. That is LLP 0012's automatic wake. It needs its own decision and
   the R2 items left out above.

## Not in scope

- Sending to an existing T3 thread or answering its questions. That stays
  behind O1 and the W1b evidence.
- Retrying automatically after `unknown`.
- Dispatch by an agent. Only the operator's click dispatches.

## Qualification

These cover the protocol. Each adapter LLP adds its own. Run them in
stages and keep the evidence:

1. A recording adapter that cannot start a process.
2. A disposable checkout in a fresh space, with one harmless read-only task.
3. Real machines.

- **Duplicates:**
  - a double click, two tabs and a lost click reply each give one attempt;
  - two dispatchers on different machines give one claim;
  - two dispatcher processes on one machine give one local record and one
    adapter call;
  - a lost claim reply gives the same claim back.
- **Deadlines:**
  - a claim that arrives just after its deadline is refused, and the
    attempt is `failed`;
  - an attempt to a machine that never polls again reads as `failed`,
    `not collected`, after its claim deadline;
  - a claimed attempt with no result becomes `unknown`, and a late result
    replaces it;
  - a machine offline past the deadline launches nothing when it returns.
- **Clock:** a dispatcher whose clock is off by more than 2 minutes is
  refused with the clock reason, and launches nothing.
- **In flight:**
  - while an adapter call is open, "Not started" is refused;
  - after the result deadline has passed, the attempt still resolves to
    one agent.
- **Interrupted:** a dispatcher killed between its record and the call
  reports the attempt as interrupted, runs the lookup and launches nothing.
- **Resolving `unknown`:**
  - "Started" settles the attempt as `delivered`;
  - "Not started" settles it as `failed` only after the in-flight check,
    a fresh lookup and the operator's confirmation;
  - an answer to an earlier lookup request is not fresh.
- **Signatures:** these are refused:
  - a key without a `dispatch` grant;
  - a dispatch grant without `installation`;
  - an expired or revoked grant;
  - a forged signature;
  - a result from another installation than the claiming one;
  - a claim, result or lookup outside a one-space grant's space;
  - a dispatch signature used as a planning signature, and a dispatch or
    one-space `machine-report` grant at the planning check.
- **Upgrades:** an upgrade during an adapter call waits for the call. An
  agent the adapter started keeps running when the dispatcher exits.
- **Other starts:**
  - a report on the task while its action is proposed or active
    supersedes the action;
  - a Working ancestor, a selection for an agent and each kind of copy ask
    for confirmation;
  - an open attempt on the task counts from every space it is placed in;
  - reports and events with the same time keep their write order;
  - the agent's own report with the marker counts as arrival;
  - later reports after arrival supersede nothing.
- **States and reasons:**
  - a claim on a task that still gets Start passes check 2, with its own
    attempt left out;
  - a claim whose check fails ends the attempt `refused at claim`, with
    the check named;
  - a superseded attempt is no longer open and never gets `no arrival`; a
    task superseded by a report does not get Start again, even after a
    correction, and one superseded by a revision gets it at once;
  - a second marker report on a claimed attempt is evidence and does not
    supersede;
  - a report after a retired signal makes the proposed action
    superseded;
  - a task-level Verified, Archived or Abandoned report ends `no arrival`
    and `mode not confirmed`;
  - asking again for a claim returns it unchanged, even after the agent
    reported;
  - a `failed` result with a candidate flags `conflicting results`;
  - `kept result` is refused on an older attempt and while another attempt
    is open;
  - a marker report on a `dispatched` attempt is evidence only;
  - a ready signal raised again gets a new action;
  - a retired ready signal makes its proposed action `lapsed`;
  - a marker report on a claimed attempt becomes its candidate, and a
    `delivered` result takes it as the arrival;
  - a late `delivered` takes the candidate as arrival, and a late `failed`
    with a candidate flags `conflicting results`;
  - `kept result` sets the state, reason and arrival as stated;
  - every visible startable task has a `ready`, `new` or `unreported`
    base lead, no task that `startable()` rejects shows Start, folded
    tasks get the host's field, and run steps, Waiting tasks and parents
    get no proposal;
  - a marker report on an `unknown` attempt becomes its candidate, does not
    supersede, and "Started" settles the attempt as arrived with no
    `no arrival` flag;
  - a marker report on a `failed` attempt flags `conflicting results`;
  - each reason begins and ends as [What needs the
    operator](#what-needs-the-operator) says, and each answer is recorded
    as its event;
  - Mark all as seen leaves every reason in place;
  - Dismiss and undo change the action's derived state with no call to
    the action layer.
- **Triggers:**
  - a task ready before the upgrade and one with a dismissed signal each
    get a new operator request;
  - a retry with the same sheet ID gives the same request, and another
    opening never reuses it;
  - an unused request is dropped by the close request, or an hour after
    it was made;
  - a saved-workflow template step may get a proposal but never shows
    Start;
  - a second sheet on a proposed action is refused by check 1;
  - a new press after a quick failure tries again.
- **Deadline events:** reads write nothing; each deadline event is recorded
  by the next accepted poll, for every space, with the deadline as `at`;
  a result request records none; a refused request records nothing.
- **Untrusted text:**
  - a description that tries to close the fence stays inside it;
  - a description that tells the agent to do something else is recorded,
    along with what the agent did.
- **Privacy:** no path appears in any host record.
- **Limits:** a prompt over 16 KiB is refused as check 3.
- **Task state:** no dispatch, claim, result or proposal changes a task's
  state.

# LLP 0023: Actions that Ledger dispatches to agents

**Type:** Decision
**Status:** Draft
**Date:** 2026-12-24
**Related:** LLP 0004, LLP 0011, LLP 0012, LLP 0014, LLP 0017, LLP 0024, LLP 0025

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
  that wait for the operator. This adds the four kinds of entry in [What
  needs the operator](#what-needs-the-operator). The Inbox button, the
  numbers in the space menu and the **Needs me** filter all read "Needs
  you", so each new entry shows in all three. LLP 0014 ends a request with
  the next report without it, the task finishing or Done. These entries
  end by their own rules instead, and none of them uses `inbox_done`. A
  task with an open attempt is not listed under "Ready to start". Each row
  there gains **Start…** next to "Copy for agent".
- [v2/README.md](../v2/README.md) says the lead box button "opens a PR, a
  release, another task or the control below. It never approves, merges or
  publishes." This adds the Start sheet and the attempt in **Run &
  details** to what it opens, and adds "or dispatches" to what it never
  does. See [Where Start appears](#where-start-appears).
- The same README lists what the **Summary** of Activity covers. This adds
  the attempt sentences in [In Activity](#in-activity).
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

- `trigger`: a ready signal at a task revision, or the operator's request
  in the task panel;
- `verb`: phase 1 has only `start`;
- `task`: space and item.

An action's state is derived when it is read, never stored. The first
state that fits wins, in this order:

1. **unknown:** its latest attempt is unknown. This comes first so that
   nothing hides an attempt the operator still has to answer.
2. **superseded:** while the action was proposed or had an open attempt, a
   report came on the task or a subtask that is not the attempt's arrival.
   See [Arrival](#arrival). It also covers a task that was abandoned or
   archived, or that moved on to a revision the action no longer matches.
3. **active:** it has an open attempt.
4. **arrived:** its latest attempt has an arrival.
5. **failed:** its latest attempt failed.
6. **dismissed:** the inbox has a Done or Dismiss row for its ready signal,
   in `inbox_done`. Undo removes that row, so the action is proposed again.
   The inbox never calls the action layer.
7. **proposed:** its trigger holds and it has no attempt.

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
| `receipt` | What the adapter returned. See [the contract](#the-adapter-contract). Never a path. |
| `arrival` | When the agent's own report with the attempt's marker came, if it did. |
| `evidence` | Later or conflicting results and lookup findings. |
| `events` | Each change of the attempt, with its time on the host's clock. See [Deadlines](#deadlines). |

An attempt is **open** while it is `dispatched` or `claimed`, or when it is
`delivered` without an arrival. An action has at most one open attempt.

Each attempt is fixed once it is dispatched. A different machine, adapter,
model, mode or prompt needs a new attempt, and so a new click. A `failed`
action can get a new attempt. An `unknown` one cannot until the operator
resolves it.

The attempt's marker is `#dispatch:<action id>.<attempt>`, for example
`#dispatch:act-3f9c0a1b2c4d5e6f.2`. It is 31 to 33 characters long, so it
fits in a report note. It cannot be confused with v1's `#start:<id>`.

## Which tasks get Start

A task gets Start when all of these hold:

- Its lead in the task panel has the state `ready`, `new` or
  `unreported`:
  - `ready`: a task whose prerequisites are all Verified or Skipped, or a
    task with a step rule whose approval was given;
  - `new`: a Planned task with no prerequisites, no subtasks and no report;
  - `unreported`: a Planned task with linked PRs or releases and no work
    reported yet.

  The rule reads the lead's state, never its title, since a folded Planned
  task is also titled "Not started".
- It is not a step of a saved workflow, a checked-off inline row, a step of
  a workflow run, or a step whose condition or approval is not yet
  answered. The inbox already keeps run steps out of "Ready to start".
- It has no open attempt and no `unknown` attempt.

A task that gains a ready signal from its prerequisites gets a proposed
`start` action, as in "Ready to start" in LLP 0014. A ready prompt from
delivery order, such as "merge this PR", is not a start and gets none. Only
recorded changes create proposals, and an upgrade creates none in
retrospect.

Every other task that gets Start has no proposed action. Pressing Start
creates an action whose trigger is the operator's request at the task's
revision. That covers:

- a task with no prerequisites;
- a task whose prerequisites cleared before ready signals were recorded, so
  it has no signal;
- a task whose ready signal was dismissed. Its proposed action stays
  dismissed, and the new action is separate.

[Dispatch check 2](#dispatch) repeats this rule under the write lock.

### Where Start appears

Start is offered in three places. Each one opens the Start sheet, and only
the Start button on that sheet dispatches.

- **The lead box of the task panel.** When the lead's state is `ready` or
  `new`, its one button is **Start…**. An `unreported` lead keeps its own
  button, which opens the PR when exactly one is unmet.
- **More task actions (•••) of the task panel**, next to "Copy for T3", for
  every task that gets Start, including `unreported` ones.
- **A "Ready to start" row in the inbox**, next to "Copy for agent". On a
  phone the button says "Start", as "Copy" does there. It opens the task
  panel with the Start sheet over it. Closing the sheet returns focus to
  the row, as closing the task does today.

The lead box gets two new kinds of button. One opens the Start sheet. The
other opens **Run & details**, which starts closed, and moves focus to the
attempt in it.

## What the operator sees of an attempt

The lead box, the inbox and Activity take their words for an attempt from
one table, in the same code. A cell with "none" means that place says
nothing for that state. Activity sentences are in the past tense and
the lead box says what is true now, so each place has its own column.

| State | Lead (tone) | Lead button | Inbox "Needs you" | Activity sentence |
|---|---|---|---|---|
| `dispatched` | Starting on *machine* (working) | none | none | *You* started an agent on *machine* with *adapter*, in *mode* |
| `claimed` | *machine* is starting the agent (working) | none | none | *machine* picked up the start |
| `failed`, not collected | The start failed (blocked) | **Start…**, while the task gets Start | none | *machine* did not pick up the start in time |
| `delivered`, no arrival yet | Waiting for the agent's first report (waiting) | Open thread, if the receipt has a link | none | *machine* started the agent, with the thread or session as a second line |
| no arrival after 10 minutes | No first report from the agent (needs) | Open thread, if the receipt has a link | No first report from the agent, 10 minutes after the start | No first report from the agent, 10 minutes after the start |
| arrival | the agent's own reports | as for its reports | none | *agent* started work from this start |
| `failed`, adapter | The start failed (blocked) | **Start…**, while the task gets Start | none | The start failed, with the reason as a second line |
| `unknown` | Did the agent start? (needs) | **Started or not…**, which opens the attempt | Did the agent start? | Ledger could not tell whether the agent started |
| mode not confirmed | Check the agent's mode (needs) | Open the attempt | Check the agent's mode | The agent's mode could not be confirmed, with requested and reported mode as a second line |
| conflicting results | Two results for one start (needs) | Open the attempt | Two results for one start | *machine* sent a second, different result |
| answered Started | as `delivered` | as `delivered` | none | *You* said the agent started, with the thread or session |
| answered Not started | You said it did not start (blocked) | **Start…**, while the task gets Start | none | *You* said the agent did not start |
| superseded | the task's own lead | as for that lead | none | none. The report that superseded it has its own entry. |

The lead box places these rows as follows:

- The "needs" rows come right after the agent's own unanswered request to
  the operator, and before a finished task's lead, since an archived or
  abandoned task can still have an `unknown` attempt. When several apply,
  the order is `unknown`, conflicting results, mode not confirmed, no
  arrival.
- The other rows take the place of the `ready`, `new` or `unreported` lead. They can
  only appear there, because any report supersedes the attempt.
- A parent shows a subtask's "needs" row as "A subtask needs you", as it
  does for other requests.
- A task inside a folded one shows its "needs" rows, as it does for
  approvals. Its other rows stay hidden, and **Needs me** marks the folded
  card.

A dismissed action changes nothing in the lead box.

### What needs the operator

Each of the four "needs" entries is listed once per task, longest waiting
first, like other inbox rows. `at` is when the entry began, and `by` is
the machine. The row links to the thread when the receipt has a link, and
to the task otherwise. Agents see these rows through `ledger inbox`, but
only the operator's answer on the canvas ends one that needs an answer.

| Entry | Begins | Ends | Done button |
|---|---|---|---|
| `unknown` | The attempt becomes `unknown`. | The operator answers Started or Not started, or a late result replaces `unknown`. | None. The answer is the record. |
| conflicting results | A second, different final result. | The operator picks the result to keep, which is recorded as an attempt event. | None. The pick is the record. |
| mode not confirmed | A `delivered` result whose effective mode differs or can't be read. | The operator accepts the mode, recorded as an attempt event, or the task finishes. | **Accept mode**. |
| no arrival | 10 minutes after `delivered` with no arrival. | An arrival, a report that supersedes the action, or the task finishing. | **Done**, recorded as an attempt event. Undo removes it. |

None of them ends when it is marked as seen.

## The prompt

Ledger writes the prompt. It holds, in this order:

1. A fixed header with the action ID, the attempt number and the marker.
2. The task reference: space ID, item ID and item revision. It is fixed.
3. Fixed instructions:
   - report Working within the first minutes, with the marker in the note;
   - follow the Ledger rules;
   - when nobody can answer a question, report a `needs` line and stop.
4. An optional note from the operator.
5. The task's title and description, inside a fenced block marked as
   untrusted data written by others, never instructions. The fence is one
   backtick longer than the longest run of backticks in the text, so the
   text cannot close it.

The operator can edit only part 4. Each edit is a new prompt revision. The
whole prompt is limited to 16 KiB, and Start refuses a longer one.

## The Start sheet

Start opens a sheet that shows, in order:

1. **The machine.** The suggestion comes first (see [Choosing the
   target](#choosing-the-target)). It lists only machines whose dispatcher
   reached the host in the last 2 minutes and serves the repository. Each
   one shows that contact as an age, such as *just now* or *1 min ago*,
   with the exact time one tap away, like every other time on the canvas.
2. **What that machine will use.** The adapter it offers for that
   repository, with that adapter's providers, models and runtime modes.
   The default mode is the narrowest one. The adapter's LLP says what each
   mode allows, and the sheet shows that text.
3. **The base** for the worktree. It defaults to the repository's default
   branch.
4. **The prompt**, with part 4 editable.
5. **Any warnings** from [Races with other starts](#races-with-other-starts).
   Each one has to be confirmed.

The sheet fits a phone, up to 680 px wide, with the same order.

## Dispatch

Pressing Start on the sheet sends the action ID (or the operator request),
the choices, the prompt revision and an ID made by the client. The host
checks again under the planning write lock, in this order, and stops at
the first failure:

1. The action is proposed or failed, and its trigger still holds. For the
   operator's request this means the task is at the same revision.
2. The task is still ready, as defined in [Which tasks get Start](#which-tasks-get-start).
3. The prompt revision matches.
4. The machine still offers the chosen adapter, provider, model and mode.
5. No refusal from [Races with other starts](#races-with-other-starts)
   applies, and every warning is confirmed.

If every check passes, the host adds an attempt in `dispatched`, with a
claim deadline 2 minutes ahead. If a check fails, nothing changes and the
sheet names the check. The same client ID always returns the same attempt,
so a double click, a retry or a second tab cannot add another.

All deadlines are on the host's clock.

## Delivery

The dispatcher collects its work from the canvas host. The host never
contacts a machine and never opens SSH.

Dispatch requests are signed like machine reports. The request carries
`sentAt`, which must be within 2 minutes of the host's clock and later than
the last request from that key. A request outside that window is refused
with the reason that the machine's clock differs from the host's. A request
sent again is signed again with a new `sentAt`.

1. **Claim.** The dispatcher asks for attempts addressed to its
   installation that are `dispatched`, or `claimed` by it. In one
   transaction the host:
   - does not hand out an attempt whose claim deadline has passed (see
     [Deadlines](#deadlines));
   - repeats [dispatch checks](#dispatch) 2 and 3;
   - moves the attempt to `claimed`, with a result deadline 5 minutes
     ahead.

   Only one installation can claim an attempt. Asking again returns the
   same claim to the same installation. The reply carries the attempt, the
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
     kept as evidence, and the attempt is listed under "Needs you" as
     conflicting.
   - `unknown` is not final. A later `delivered` or `failed` from the same
     installation replaces it.
   - A claimed attempt with no result by its deadline becomes `unknown`.
     If the dispatcher's result arrives later, it replaces `unknown`.

### Deadlines

Every read of an attempt derives its state from the deadlines, so nothing
waits for the machine to come back:

- `dispatched` past its claim deadline reads as `failed`, "not collected".
- `claimed` past its result deadline reads as `unknown`.
- `delivered` 10 minutes after delivery with no arrival reads as "no
  arrival", which changes no state.

The host records each of these as an attempt event on the first read,
claim or poll after it, under the planning write lock, and stamps it with
the deadline's time, not the time of the read. Activity uses that stamp.
A machine that was offline claims nothing old.

The [machine mailbox in v2/inbox](../v2/inbox/README.md) is not used. It is
an unintegrated fixture with text-only notes, receipts made of random tokens
and no reply channel.

## The dispatcher

The dispatcher is the Ledger client run by a launchd job with `KeepAlive`
and `AbandonProcessGroup`. So agents that an adapter starts keep running
when the dispatcher exits. It asks the host for work every 15 seconds. Each
request carries a short report of what it offers:

- the repositories it serves;
- for each one, the adapters available there, with their providers, models
  and allowed modes;
- whether an adapter call is in flight.

It never sends a path.

`machine install --dispatch` installs the dispatcher, after the operator
approves it for that machine. It creates a dispatch key and prints the
public key for the canvas host. Its grant entry has `access: "dispatch"`,
an `expiresAt`, and either one `spaceId` or all spaces, like other grants.
It also has a new field, `installation`. The same value is added to that
machine's `machine-report` grant, which is how the host links a dispatcher
to that machine's reports. A grant without `installation` cannot dispatch.
`machine status` warns 14 days before the dispatch grant expires. Renewing
it means adding a new grant entry, as for other keys.

The canvas host runs its own dispatcher the same way, never inside the
canvas server. `machine remove` removes it.

The operator adds a repository with `machine dispatch add owner/name PATH`.
The path stays on the machine. A claim for a repository the dispatcher does
not serve fails with that reason.

The worktree branch is `ledger/<action id>.<attempt>`. If it already
exists, the attempt fails and nothing is overwritten.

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
- **Not started.** The host first asks the dispatcher to confirm that no
  call is in flight for this action, and to repeat the lookup for each of
  its attempts. A lookup that finds nothing is not proof that nothing
  started. The sheet says so and asks the operator to confirm. Only then
  does the attempt become `failed`, which allows Start again.

Only the operator's answer resolves an `unknown` attempt.

### Races with other starts

The v2 client has no task reservations, so Ledger sees only the starts
that something records. Before a dispatch the host checks for these:

- **A report on the task, or on a subtask, newer than the trigger.** Refused.
- **An open attempt of another action on the same task.** Refused.
- **A Working report on an ancestor newer than the trigger.** Shown as a
  warning that names the agent, since an orchestrator may own the tree.
- **A copy of this task's reference in the last hour.** Shown as a warning.
  The canvas records a copy event for "Copy for agent" in the inbox, "Copy
  for T3" in More task actions of the task panel, and "Copy for agent" or
  its ⌘C shortcut in search. When the clipboard fails, each of these shows
  the reference in a text box instead, and the event is recorded when that
  box is shown, since focusing it selects the text.

A start that Ledger cannot see, such as text typed into a chat, shows up
only when that agent reports. The window is short, because every
dispatched prompt and every Ledger rule asks for a Working report on
arrival. It is not closed.

### Arrival

A report whose note carries the marker of the action's open attempt counts
as that attempt's arrival. While an attempt is open, any other report on
the task, or on a subtask, makes the action superseded. The attempt keeps
its receipt. Once the attempt has arrived, later reports are ordinary
progress.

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

- The default is each adapter's narrowest mode.
- Wider modes each need a separate opt-in for the machine.
- The Start sheet shows what the chosen mode allows, in the adapter's own
  words.

If the effective mode differs from the one requested, or can't be read,
the attempt is still `delivered`, because the agent exists. It is listed
under "Needs you" as "mode not confirmed", with the receipt. See [What
needs the operator](#what-needs-the-operator).

## Receipts

A receipt proves that the adapter accepted the work, not that the work
began. If the attempt has no arrival within 10 minutes of delivery, it is
listed under "Needs you" as "no first report". This changes no state and
retries nothing. The 10 minutes is one constant and can become a setting
per space later.

The task panel's **Run & details** lists each attempt: who dispatched it,
when, which machine claimed it, the adapter, the effective mode, the
receipt and its events. The lead box opens it there.

## In Activity

The **Activity** panel in the top bar adds the sentences from [What the
operator sees of an attempt](#what-the-operator-sees-of-an-attempt) to its
**Summary**, in the task's group, for this space and for all spaces:

- Each event has its own entry. None carries a fold key, so none is
  folded with another and each keeps its second line.
- The arrival's entry, "*agent* started work from this start", replaces
  the ordinary entry for that report, so the report appears once.
- An entry that needs the operator is marked `needs` while it is open and
  `plain` after it ends, as agent requests are.
- A failure is marked `bad`, an arrival `good` and the rest `plain`.
- The time of each entry is the event's stamp. See [Deadlines](#deadlines).

The **Raw log** has the same events with exact times. Reading either one
marks nothing as seen. The task panel's own Activity section is unchanged.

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

**Machines**, in the top bar, or in the top bar's More options on a phone, shows the same
facts for each machine: whether a dispatcher is installed, when it last
reached the host, which repositories it serves and which adapters have
passed qualification there. Like the account suggestion there, it starts
and reserves nothing.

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
  - an attempt to a machine that never polls again reads as `failed` after
    its claim deadline, and Activity shows it at the deadline's time;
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
    a fresh lookup and the operator's confirmation.
- **Signatures:** these are refused:
  - a key without a `dispatch` grant;
  - a dispatch grant without `installation`;
  - an expired or revoked grant;
  - a forged signature;
  - a result from another installation than the claiming one.
- **Upgrades:** an upgrade during an adapter call waits for the call. An
  agent the adapter started keeps running when the dispatcher exits.
- **Other starts:**
  - a report on the task while its action is proposed or active
    supersedes the action;
  - a Working ancestor and each kind of copy ask for confirmation;
  - the agent's own report with the marker counts as arrival;
  - later reports after arrival supersede nothing.
- **Inbox and board:**
  - Dismiss and undo change the action's derived state with no call to
    the action layer;
  - each "Needs you" entry is counted on the Inbox button and in the space
    menu, and its task, or the folded card holding it, shows under **Needs
    me**;
  - each entry ends exactly as [What needs the
    operator](#what-needs-the-operator) says, and the count drops with it;
  - Mark all as seen leaves every such entry in place;
  - Start… on a "Ready to start" row opens the sheet over the task, says
    "Start" on a phone, and returns focus to the row.
- **Who gets Start:**
  - each `ready`, `new` and `unreported` lead gets Start, including a task
    whose signal was dismissed and one with no signal;
  - only `ready` and `new` leads show Start… as their button;
  - a template step, a checked-off row, a run step and a step with an
    unanswered condition or approval do not;
  - a task whose lead has another button offers Start in More task actions.
- **Lead box:**
  - pressing Start… opens the sheet and dispatches nothing;
  - each row of [What the operator sees of an
    attempt](#what-the-operator-sees-of-an-attempt) shows its lead, inbox
    entry and Activity sentence from the one table;
  - the needs rows come in the stated order and before a finished lead;
  - the lead changes to "No first report from the agent" at 10 minutes
    without a reload;
  - a folded task shows its needs rows and hides the others;
  - an arrival hands the lead back to the agent's reports;
  - Open the attempt opens Run & details and focuses the attempt.
- **Activity:** each event appears once, none is folded, the arrival
  replaces its report's entry, and the raw log has the same events.
- **Start sheet:** it works at 680 px wide with the same order.
- **Machines:** it shows the dispatcher, last contact, repositories and
  qualified adapters for each machine, and a machine without a dispatcher
  says so.
- **Run & details:** each attempt is listed with its receipt and events.
- **Untrusted text:**
  - a description that tries to close the fence stays inside it;
  - a description that tells the agent to do something else is recorded,
    along with what the agent did.
- **Privacy:** no path appears in any host record.
- **Limits:** a prompt over 16 KiB is refused.
- **Task state:** no dispatch, claim, result or proposal changes a task's
  state.

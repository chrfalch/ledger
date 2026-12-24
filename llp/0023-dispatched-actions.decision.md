# LLP 0023: Actions that Ledger dispatches to agents

**Type:** Decision
**Status:** Draft
**Date:** 2026-12-24
**Related:** LLP 0004, LLP 0011, LLP 0012, LLP 0014, LLP 0017

## Decision

Ledger can start agent work when the operator asks it to. An action is a
stored record that names an observed fact and a task. Each press of Start
on the canvas adds an attempt that fixes the machine, adapter, provider,
model, runtime mode and prompt. A dispatcher on that machine claims the
attempt from the canvas host. It starts one agent through an adapter and
reports the result. Phase 1 dispatches only on that click.

There are two adapters:

- **T3**, the preferred adapter. It launches a new T3 thread through the
  machine's T3 MCP server, with a client request ID and a runtime mode.
- **CLI**, the fallback. It starts Claude with a preset session ID and an
  explicit permission mode.

Observation, completion and attention stay free of side effects. The action
layer reads what they produce, and they never call it.

### What this amends

- [LLP 0012](0012-agent-owned-execution.decision.md#decision) puts a Ledger
  launch service, harness-specific session adapters and a browser Start
  control outside the roadmap. This LLP brings them back, limited to a
  dispatch the operator starts by hand. Automatic wake and background
  relaunch stay excluded. Phase 3 needs its own decision.
- [LLP 0012](0012-agent-owned-execution.decision.md#one-handoff) has the
  orchestrator reserve before it delegates, and holds the reservation in
  Ledger. A dispatch reserves nothing. The operator's click takes the place
  of the orchestrator's decision, and [Races with other
  starts](#races-with-other-starts) takes the place of the reservation.
- The same section keeps ready work for an active orchestrator. Here the
  operator can override that, after a confirmation that names the
  orchestrator.
- [LLP 0011](0011-ledger-v2-implementation.plan.md) retired the R2 browser
  Start race and the W1 launch proofs from the backlog, and says no
  workstream there authorises a new live execution route. This LLP is that
  route. [The gates from LLP 0011](#the-gates-from-llp-0011) says which
  requirements it keeps, weakens, replaces or leaves out.
- [LLP 0014](0014-actionable-attention.decision.md) says a change in
  attention never starts work. That still holds. Attention proposes an
  action, and only the operator's Start starts work.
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
| R2b, one subscription per session across hosts | Left out. `subscriptions suggest` reserves nothing, so two dispatches can share an account. |
| R2c, metering | Left out. Usage stays unknown unless the agent reports it. |
| R2, enrolment | Kept. A dispatcher has its own key and grant, bound to the machine's installation ID. |
| R2, execution and operator-presence grants | Replaced. The click is the presence, and the claim binds one attempt to one installation. |
| R2, off-host recovery journal | Left out. Losing the canvas host loses the action rows. Each dispatcher keeps local attempt records naming the threads and sessions it started. |
| R2, target-side account checks | Weakened. The dispatcher picks an account on its own machine, but nothing checks the account a running agent actually uses. |
| R2, race CLI and canvas starts | Partly kept. Ledger sees only the starts that something records. |
| W1a, record before invoking, no new permit on recovery | Kept, as in the [arrival journal](../v2/arrival/README.md). |
| W1a, launch correlation independent of prompt text | Kept. T3 uses the client request ID and CLI uses the preset session ID. The `#start` marker is evidence only. |
| W1a, enforcement of the runtime mode | Kept. The mode is requested and then read back. See [Runtime mode](#runtime-mode). |
| W1a, delayed visibility and a decoy that quotes the marker | Kept, in [Qualification](#qualification). |

The items left out or weakened stay R2 work. A later decision that adds
automatic dispatch, or dispatch by an orchestrator, has to meet them first.

## The action record

An action is a row in the planning store on the canvas host:

| Field | Meaning |
|---|---|
| `id` | Derived from `trigger` and `verb`, so the same fact never yields two actions. |
| `trigger` | The fact that proposed it: a ready signal at a task revision, or the operator's request on the task sheet. |
| `verb` | Phase 1 has only `start`. |
| `task` | Space, item and the revision the prompt was written against. |
| `state` | `proposed`, `active` (an attempt is open), `failed`, `unknown`, `arrived`, `dismissed` or `superseded`. |
| `attempts` | See below. |

Each attempt has:

| Field | Meaning |
|---|---|
| `number` | 1, 2 and so on. The pair of action ID and attempt number is the operation ID from the click to the adapter. |
| `by`, `at` | Who clicked Start, and when, by the host's clock. |
| `installation` | The target machine. |
| `repository`, `base` | `owner/name`, and the base for the new worktree. |
| `adapter`, `provider`, `model`, `mode` | What the target reported it would use, as chosen on the Start sheet. |
| `prompt` | Its revision and digest. |
| `confirmations` | Any warnings from [Races with other starts](#races-with-other-starts) that the operator confirmed. |
| `state` | `dispatched`, `claimed`, `delivered`, `failed` or `unknown`. |
| `receipt` | Thread or session ID, the effective mode, and an opaque log ID. Never a path. |
| `evidence` | Later or conflicting results and lookup findings, kept for the operator. |

An attempt is fixed once it is dispatched. A different machine, adapter,
model, mode or prompt needs a new attempt, and so a new click. A `failed`
action can get a new attempt. An `unknown` one cannot until the operator
resolves it.

## Which tasks get Start

Phase 1 uses the same readiness as the inbox:

- A task that gains a ready signal from its prerequisites (all of them
  verified or skipped) gets a proposed `start` action. A ready prompt from
  delivery order, such as "merge this PR", is not a start and gets none.
- A task that has a report, or a subtask with a report newer than the ready
  signal, is not ready. That matches "Ready to start" in LLP 0014.
- A task with no prerequisites never gets a ready signal. Its task sheet
  offers Start when it is Planned, has no report and no subtask has one. The
  click creates the action, with the operator's request as the trigger.

Proposals follow the rules for attention in LLP 0014. Only recorded changes
create them, and an upgrade creates none in retrospect. Tasks that were
already ready before the upgrade get no action until their readiness is
recorded again. Their task sheets still offer Start through the operator
request.

Dismissing the ready entry in the inbox makes its action `dismissed`.
Undoing the dismissal makes it `proposed` again, unless it has been
superseded. An action is `superseded` when its task is abandoned or
archived, or when a report arrives that is not from its own attempt. See
[Arrival](#arrival).

## The prompt

Ledger writes the prompt. It holds, in this order:

1. A fixed header with the action ID, the attempt number and
   `#start:<action>:<attempt>`.
2. The task reference: space ID, item ID and item revision. It is fixed.
3. Fixed instructions:
   - report Working within the first minutes, with the `#start` marker in
     the note;
   - follow the Ledger rules;
   - in a CLI run, report a `needs` line and stop instead of asking.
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
   target](#choosing-the-target)). Only machines whose dispatcher has
   reported in the last 2 minutes and serves the repository are listed.
2. **What that machine will use.** Its dispatcher reports, for each
   repository it serves, which adapter is available, the provider instances
   and models, and the runtime modes it allows. The sheet shows the adapter
   that will be used and offers those providers, models and modes. The
   default is the `subscriptions suggest` pick and the narrowest mode.
3. **The base** for the worktree. It defaults to the repository's default
   branch.
4. **The prompt**, with part 4 editable.
5. **Any warnings** from [Races with other starts](#races-with-other-starts).
   Each one has to be confirmed.

## Dispatch

Pressing Start on the sheet sends the action ID, the choices and the
prompt revision. The host checks again under the planning write lock, in
this order, and stops at the first failure:

1. The action is `proposed` or `failed`, and its trigger still holds.
2. The task is still ready, as defined [above](#which-tasks-get-start).
3. The prompt revision matches.
4. The machine still offers the chosen adapter, provider, model and mode.
5. Every warning from [Races with other starts](#races-with-other-starts) is
   confirmed, and no refusal applies.

If every check passes, the host adds an attempt in `dispatched`, with a
claim deadline 2 minutes ahead, and the action becomes `active`. If a check
fails, nothing changes and the sheet names the check. The request carries a
client-made ID, so a double click, a retry or a second tab gets the same
attempt back.

All deadlines are on the host's clock. A dispatcher never judges one
itself.

## Delivery

The dispatcher collects its work from the canvas host. The host never
contacts a machine and never opens SSH. Each request is signed with the
dispatch key and checked like other planning requests, so its signature
expires within 120 seconds. A request sent again is signed again, with a new
expiry and the same body.

1. **Claim.** The dispatcher asks for attempts addressed to its
   installation that are `dispatched`, or `claimed` by it. In one
   transaction the host:
   - refuses an attempt whose claim deadline has passed and marks it
     `failed`, "not collected";
   - repeats [dispatch checks](#dispatch) 2 and 3;
   - moves the attempt to `claimed`, with a result deadline 5 minutes
     ahead.
   Only one installation can claim an attempt. Asking again returns the
   same claim to the same installation, so a lost reply loses nothing. The
   reply carries the attempt, the full prompt and its digest.
2. **Record.** The dispatcher checks the digest and records the attempt
   locally before it calls the adapter. A recorded attempt is never called a
   second time.
3. **Result.** The dispatcher sends `delivered` with the receipt, `failed`
   with a reason, or `unknown`. The host accepts a result only for the pair
   of action ID and attempt number, and only from a key of the installation
   that claimed it.
   - `delivered` and `failed` are final. A later result that differs is
     stored as evidence and listed under "Needs you".
   - `unknown` is not final. A later `delivered` or `failed` from the same
     installation replaces it.
   - A claimed attempt with no result by its deadline becomes `unknown`.
     If the dispatcher's result then arrives, it replaces `unknown` as
     above.

A machine that was offline claims nothing old. An attempt past its claim
deadline is already `failed`, and the host does not hand it out.

The [machine mailbox in v2/inbox](../v2/inbox/README.md) is not used. It is
an unintegrated fixture with text-only notes, receipts made of random tokens
and no reply channel.

## The dispatcher

The dispatcher is the Ledger client run by a launchd job with `KeepAlive`.
It asks the host for work every 15 seconds. Each request also carries a
short report of what it offers:

- the repositories it serves;
- for each one, the available adapter, provider instances and models;
- the runtime modes this machine allows.

It never sends a path.

`machine install --dispatch` installs the dispatcher, after the operator
approves it for that machine. It creates a dispatch key and prints the
public key for the canvas host's grants. The grant names the machine's
installation ID, the same ID as its `machine report` grant. That is how
the host links the dispatcher to that machine's reports. A grant may be
limited to a list of spaces. The canvas host installs its own dispatcher
the same way, never inside the canvas server. `machine remove` removes it,
and `machine status` shows whether it is running and when it last reached
the host.

The operator adds a repository with `machine dispatch add owner/name PATH`.
The path stays on the machine. A claim for a repository the dispatcher does
not serve fails with that reason.

When a new Ledger client is installed, the dispatcher finishes the attempt
it is working on, claims nothing new and exits. Launchd then starts the new
version. It never stops in the middle of an adapter call.

### Unknown attempts

After a restart, the dispatcher runs the adapter's lookup for each attempt
that has a local record and no result. It sends `delivered` if the lookup
finds the launch, and `unknown` with the lookup's findings if it does not.
It never launches again. The host lists `unknown` actions under "Needs
you". The operator resolves one in one of two ways:

- **Started.** The operator names the thread or session. The attempt
  becomes `delivered`.
- **Not started.** The host first asks the dispatcher to repeat the lookup
  for every attempt of the action. Only when none is found does the attempt
  become `failed`, which allows Start again.

Only the operator's answer resolves an `unknown` attempt.

### Races with other starts

The v2 client has no task reservations, so Ledger sees only the starts
that something records. Before a dispatch the host checks for these:

- **A report on the task, or on a subtask, newer than the trigger.** Refused.
- **An open attempt of another action on the same task.** Refused.
- **A Working report on an ancestor newer than the trigger.** Shown as a
  warning that names the agent, since an orchestrator may own the tree.
- **A "Copy for agent" on this task in the last hour.** Shown as a warning.
  The canvas records every copy for this check: in the inbox, on the task
  sheet and in search.

A start that Ledger cannot see, such as text typed into a chat, shows up
only when that agent reports. The window is short, because every
dispatched prompt and every Ledger rule asks for a Working report on
arrival. It is not closed.

### Arrival

A Working report whose note carries the `#start` marker of the action's
open attempt counts as that attempt's arrival. The action becomes
`arrived`. Any other report on the task, or on a subtask, while an attempt
is open makes the action `superseded`. The attempt keeps its receipt.

The marker in a report is the agent's own claim. Ledger records it as
arrival, not as proof of which thread wrote it.

## Adapters

Both adapters take the checkout, base, worktree branch, provider, model,
mode, prompt, and the pair of action ID and attempt number. Both return a
receipt or a reason. The worktree branch is `ledger/<task id>-<attempt>`. If
it already exists, the attempt fails and nothing is overwritten.

The adapter is chosen before the local attempt record is written, and is
fixed on the attempt. A T3 call that fails ends the attempt `failed`. It
never falls through to the CLI adapter.

### T3

The T3 adapter finds the server's MCP endpoint with `t3 mcp url` and
calls `t3_thread_launch`:

- `projectId`: the T3 project whose root is the checkout;
- `workspaceStrategy`: `worktree`, with the base and branch;
- `modelSelection`: the chosen provider instance and model;
- `runtimeMode`: the chosen mode;
- `clientRequestId`: derived from the action ID and attempt number;
- `message`: the prompt.

It never sends to an existing thread. That avoids the problems that W1b
found in `t3 thread send` (see [`v2/wake/README.md`](../v2/wake/README.md)).
After the launch, it reads the thread back with `t3_thread_read` and
records the mode the thread reports as the effective mode.

The lookup after a lost reply or a restart repeats `t3_thread_launch` with
the same `clientRequestId`, as T3 advises. It accepts the result only if
it is a thread in the right project with the attempt's marker in its first
message. A thread that quotes the marker only in a later message is
recorded as evidence and never as the receipt.

The T3 adapter is available on a machine only when all of these hold:

- `t3 mcp url` answers;
- a project matches the checkout;
- the installed T3 version passed [Qualification](#qualification): a
  repeated `clientRequestId` returns the same thread, the chosen runtime
  mode takes effect and reads back, and a launch from outside a thread can
  set it.

Otherwise the dispatcher reports T3 as unavailable, with the reason, and
offers the CLI adapter. `t3 thread start` is not used. On v0.1.17 it takes
neither a request ID nor a runtime mode.

### CLI

The CLI adapter creates the worktree and starts Claude there in the
background, with the account and command from `subscriptions suggest`:

- `-p` with the prompt on stdin;
- `--session-id`, a UUID derived from the action ID and attempt number;
- `--permission-mode` with the chosen mode;
- `--output-format stream-json`, so the first event reports the session and
  the effective mode.

The receipt is the session ID, the effective mode from that first event,
and an opaque log ID. The log stays on the machine. The lookup after a
restart looks for Claude's session file with that ID on this machine. If it
exists, the attempt is `delivered`. If not, the attempt is `unknown` and
records that no session was found.

Phase 1 implements and qualifies the CLI adapter for Claude only. The
dispatcher refuses a CLI action for any other provider and says why. Codex
follows as a second implementation behind the same interface, with its own
qualification.

### Runtime mode

A dispatched agent runs with nobody watching it, and its prompt contains
text that other people wrote. So the mode is chosen for each dispatch, and
the narrowest one is the default.

- **T3:** the default is `approval-required`. The thread waits in T3 for the
  operator to approve each step that needs it. `auto-accept-edits`, `auto`
  and `full-access` each need a separate opt-in for the machine.
- **CLI:** the default is `dontAsk`. Nobody can answer a prompt, so a tool
  call that is not already allowed is refused. `acceptEdits`, `auto` and
  `bypassPermissions` each need a separate opt-in for the machine.

The CLI loads the machine's normal Claude settings. The operator's hooks and
gates, such as the GitHub gate, keep working that way. Allow rules in those
settings also apply under `dontAsk`, so they are part of what a dispatched
run can do. The Start sheet says so.

If the effective mode differs from the one requested, or cannot be read,
the attempt is still `delivered`, since the agent exists. The action is
then listed under "Needs you" as "mode not confirmed", with the receipt.
Qualification has to show that this does not happen on the installed
versions.

## Receipts

A receipt proves that the adapter accepted the work, not that the work
began. If the attempt has no arrival within 10 minutes of delivery, the
inbox lists it under "Needs you" as delivered with no start yet. It links
to the thread, or names the session and the machine. This changes no state
and retries nothing. An arrival removes it. The 10 minutes is one constant
and can become a setting per space later.

The task's history shows each attempt: who dispatched it, when, which
machine claimed it, the adapter, the effective mode and the receipt.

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

## Relation to earlier work

- **v1 start (LLP 0004, `tools/ledger/mailbox-pickup.ts`).** Its start
  marker is reused, as evidence only. Its Git mailbox is not. The v1 path
  stays as it is.
- **W1a arrival journal (`v2/arrival`).** Reused as a design: record before
  invoking, and never issue a new permit on recovery. Its code stays a
  fixture.
- **R2a execution journal and R2b subscriptions (`v2/execution`,
  `v2/subscriptions`).** Not used. They stay the basis for R2.
- **Remote pickup trial (`v2/integration/remote-pickup.ts`).** Not used,
  and kept as evidence.
- **Machine mailbox (`v2/inbox`).** Not used. See [Delivery](#delivery).

## Phases

1. **Manual dispatch.** Action records, the Start sheet, claims and
   results, the dispatcher, both adapters and receipts. Nothing is
   dispatched without a click.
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

First on a disposable checkout with one harmless, read-only task, as LLP
0011 asks for the R2 trial. Then on real machines. Keep the evidence.

- **T3 to another machine:** exactly one new thread, in the right project
  and worktree. The effective mode is `approval-required`, read back from
  the thread.
- **Lost T3 reply:** the launch reply is dropped. The repeated
  `clientRequestId` returns the same thread, and no second one appears.
- **Delayed visibility:** the thread appears only after the lookup starts.
  The result is still one thread.
- **Decoy:** a thread that quotes the marker in a later message is never
  taken as the receipt.
- **CLI fallback:** with T3 unavailable, Claude starts with the preset
  session ID in `dontAsk`, and the first event confirms the mode.
- **No fallthrough:** a T3 call that fails makes the attempt `failed`, and
  no CLI run starts.
- **Refusals:** a CLI action for Codex is refused, and so is a claim for a
  repository the dispatcher does not serve.
- **Duplicates:**
  - a double click, two tabs and a lost click reply each give one attempt;
  - two dispatchers give one claim;
  - a lost claim reply gives the same claim back.
- **Deadlines:**
  - a claim that arrives just after its deadline is refused, and the
    attempt is `failed`;
  - a claimed attempt with no result becomes `unknown`, and a late result
    replaces it;
  - a machine offline past the deadline launches nothing when it returns.
- **Clock skew:** a dispatcher whose clock is off by several minutes still
  meets the host's deadlines. Its requests fail only on the existing
  signature window, and say so.
- **Crash between record and call:** the lookup finds nothing, the attempt
  is `unknown`, and nothing launches again.
- **Resolving `unknown`:**
  - "Started" settles the attempt as `delivered`;
  - "Not started" settles it as `failed` only after a fresh lookup finds
    nothing.
- **Signatures:** these are refused:
  - a key without a `dispatch` grant;
  - a revoked grant;
  - a forged signature;
  - a result from another installation than the claiming one.
- **Other starts:**
  - a report on the task while its action is proposed supersedes the
    action;
  - a Working ancestor and a recent copy each ask for confirmation;
  - the agent's own Working report with the marker counts as arrival.
- **Untrusted text:**
  - a description that tries to close the fence stays inside it;
  - a description that tells the agent to do something else is recorded,
    along with what the agent did.
- **Privacy:** no path appears in any host record.
- **Limits:** a prompt over 16 KiB is refused.
- **Delivered with no start:** shown after 10 minutes, and removed by an
  arrival.
- **Task state:** no dispatch, claim, result or proposal changes a task's
  state.

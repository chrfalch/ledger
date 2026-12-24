# LLP 0023: Actions that Ledger dispatches to agents

**Type:** Decision
**Status:** Draft
**Date:** 2026-12-24
**Related:** LLP 0004, LLP 0011, LLP 0012, LLP 0014, LLP 0017

## Decision

Ledger can start agent work when the operator asks it to. An action is a
stored record that names an observed fact, a task, a target machine and a
prompt. The operator presses Start on the canvas. A dispatcher on the
target machine collects the action from the canvas host, checks it with
the host again, starts an agent through an adapter and returns a receipt.
Phase 1 dispatches only on that click.

There are two adapters:

- **T3**, the preferred adapter. It starts a new T3 thread in the project
  for the checkout, with `t3 thread start`.
- **CLI**, the fallback. It is used when T3 is not installed or has no
  project for the checkout.

Observation, completion and attention stay free of side effects. The action
layer reads what they produce, and they never call it.

### What this amends

- [LLP 0012](0012-agent-owned-execution.decision.md#decision) puts a Ledger
  launch service, harness-specific session adapters and a browser Start
  control outside the roadmap. This LLP brings them back, limited to a
  dispatch that the operator starts by hand. LLP 0012's automatic wake and
  background relaunch stay excluded. Phase 3 needs its own decision.
- [LLP 0012](0012-agent-owned-execution.decision.md#one-handoff) says that
  ready work waits for the next check-in. The operator's Start is that
  check-in, made from the canvas instead of a chat.
- [LLP 0011](0011-ledger-v2-implementation.plan.md) retired the R2 browser
  Start race and the W1 launch proofs from the backlog, and says no
  workstream there authorises a new live execution route. This LLP is that
  route. [The gates from LLP 0011](#the-gates-from-llp-0011) says which R2
  and W1a requirements it keeps, replaces or leaves out.
- [LLP 0014](0014-actionable-attention.decision.md) says a change in
  attention never starts work. That still holds. Attention proposes an
  action, and only the operator's Start starts work.
- [LLP 0017](0017-automatic-completion.decision.md) says settlement does not
  start agents. That still holds. Settlement records facts, and actions are
  derived from them.

## Why

The inbox already says what to do next. For a ready task the operator
presses "Copy for agent", opens a new thread on the right machine and in the
right project, and pastes the text. Ledger knows the task and usually the
machine. The operator only does the carrying, by hand, each time.

## The gates from LLP 0011

R2 was planned as the general execution route: any orchestrator, any
machine, metered and recoverable off-host. This LLP is narrower. One
operator click starts one agent on one machine, and nothing runs unless the
operator asked for it there and then.

| R2 or W1a requirement | Here |
|---|---|
| Enrolment of machines | Kept. A dispatcher has its own key and a host grant with access `dispatch`. |
| Execution and operator-presence grants | Replaced. The operator's Start on the canvas is the presence. The host claim binds that one action to one machine. See [Delivery](#delivery). |
| Durable operations with one operation ID | Kept. The action ID is the operation ID from the click to the adapter. |
| Off-host encrypted recovery journal | Left out. The host's action row and the dispatcher's local attempt record replace it. A lost machine leaves `unknown` actions for the operator, never a relaunch. |
| Target-side account checks | Kept. The dispatcher picks the account with `subscriptions suggest` on its own machine. |
| Core metering | Left out. Usage stays unknown unless the agent reports it, as for any agent today. |
| W1a: record before invoking, no new permit on recovery | Kept, from the [W1a arrival journal](../v2/arrival/README.md). |
| W1a: tell a quoted marker from the real launch | Kept. See [the T3 adapter](#t3). |
| W1a: enforce the requested runtime mode | Replaced for T3, kept for CLI. See [Runtime mode](#runtime-mode). |
| W1a: one arrival after a lost reply and a restart | Kept, in [Qualification](#qualification). |
| R2: race CLI and canvas starts | Kept as far as Ledger can see starts. See [Races with other starts](#races-with-other-starts). |

The left-out items stay R2 work. A later decision that adds automatic
dispatch, or dispatch by an orchestrator, has to meet them first.

## The action record

An action is a row in the planning store on the canvas host, scoped to a
space and a task:

| Field | Meaning |
|---|---|
| `id` | Derived from `trigger` and `verb`, so the same fact never yields two actions. |
| `trigger` | The fact that proposed it: the kind, the item and the exact revision or observation. For example, task T became ready at revision 7. |
| `verb` | What to do. Phase 1 has only `start`: begin work on a ready task. |
| `task` | Space, item and the revision the prompt was written against. |
| `target` | The machine (installation) and repository. The machine maps the repository to its own checkout. See [Choosing the target](#choosing-the-target). |
| `provider` | The agent provider, such as `claude` or `codex`. The protocol names no provider. Each adapter says which ones it supports. |
| `prompt` | The full text the agent receives, and its revision and digest. See [The prompt](#the-prompt). |
| `state` | `proposed`, `dispatched`, `claimed`, `delivered`, `failed`, `unknown`, `dismissed` or `superseded`. |
| `attempts` | One entry per dispatch: number, who clicked, deadline, the claiming machine, the adapter, the result and the receipt. |

A `failed` action can be dispatched again. That adds an attempt under the
same action ID, with the next attempt number. An attempt that ends
`unknown` cannot be followed by another until the operator resolves it.

An action is `superseded` when its trigger no longer holds: the task starts
some other way, its revision moves on, or it is abandoned. A superseded
action cannot be dispatched, and the inbox says why.

## Proposal

Proposals follow the rules for attention in LLP 0014. Only authoritative
changes create them, rechecking a known fact creates nothing, and an upgrade
creates none in retrospect. Tasks that were already ready before the upgrade
have no action and keep "Copy for agent" only. They gain one when their
readiness is next recorded.

Phase 1 proposes `start` for a task that newly enters "Ready to start". The
Start button sits next to "Copy for agent".

Dismissing the ready entry in the inbox also makes its action `dismissed`.
Undoing the dismissal restores the action to `proposed`, unless it has been
superseded in the meantime.

Proposing never contacts a machine or a forge. It is written under the
planning lock, together with the transition that caused it.

## The prompt

The prompt is new text that Ledger writes. It is not the text that "Copy for
agent" copies, which is only the task reference. It holds, in this order:

1. A fixed header with the action ID, attempt number and `#start:<action>:<attempt>`.
2. The task reference that "Copy for agent" copies today.
3. Fixed instructions: report Working on arrival, follow the Ledger rules,
   and report a `needs` line and stop instead of asking a question.
4. The task's title and description, inside a fenced block marked as
   untrusted data written by others, never instructions.

The operator sees the whole prompt before dispatching and can edit parts 2
and 4. An edit gets a new prompt revision. The fixed parts cannot be edited.
The prompt is limited to 16 KiB, and Start refuses a longer one.

## Dispatch

The operator presses Start. The canvas sends the action ID, the attempt
number it shows and the prompt revision. The host checks again under the
planning write lock, in this order, and stops at the first failure:

1. The action is `proposed` or `failed`, and its trigger still holds.
2. The task is still ready, with no report newer than the trigger.
3. The prompt revision matches.
4. The target machine has a dispatcher with a current grant.
5. [Races with other starts](#races-with-other-starts) finds nothing, or the
   operator has confirmed what it found.

If every check passes, the action moves to `dispatched` with a deadline of
10 minutes to be claimed. If a check fails, the action is left unchanged and
the canvas names the failed check. A double click, a retry or a second tab
gets the same attempt back, never a second one.

A dispatch that nobody claims by its deadline becomes `failed` with the
reason "not collected". The operator can dispatch it again or choose another
machine.

## Delivery

The dispatcher collects its work from the canvas host. The host never
contacts a machine and never opens SSH. It is the same direction as
`machine report`: the machine signs a request to the host's origin over
Tailscale HTTPS.

1. **Claim.** The dispatcher asks for `dispatched` actions addressed to its
   installation. The host checks the signature against a `dispatch` grant.
   Then it repeats the [dispatch checks](#dispatch) 1 to 3 and moves the
   action to `claimed` in one transaction. Only one claim can win. The reply
   carries the action, the attempt, the full prompt and its digest.
2. **Record.** The dispatcher checks the digest, records the attempt
   locally and only then calls the adapter. A recorded attempt is never
   called again, as in W1a.
3. **Result.** The dispatcher sends the adapter's result back with a signed
   request: `delivered` with the receipt, `failed` with the reason, or
   `unknown`. The host stores it on the attempt. A lost reply is sent again
   with the same body. The host accepts the first result and returns it for
   repeats.

A machine that was offline claims nothing old. A dispatch past its deadline
is already `failed`, and the host refuses to hand it out.

The [machine mailbox in v2/inbox](../v2/inbox/README.md) is not used. It is
an unintegrated fixture with text-only notes, receipts made of random tokens
and no reply channel, and it would need all three changed. The pull fits
the job without new transport.

## The dispatcher

The dispatcher is the Ledger client run by a launchd job with `KeepAlive`.
It asks the host for work every 15 seconds and sends results as they occur.
`machine install --dispatch` installs it, after the operator approves that
for the machine, like `machine install` does now. It creates a separate
dispatch key and prints the public key for the canvas host's grants. The
canvas host installs its own dispatcher the same way. The dispatcher never
runs inside the canvas server. `machine remove` removes it. An upgrade of
the Ledger client restarts the job. `machine status` shows whether it is
running and when it last reached the host.

The dispatcher keeps a list of the repositories it serves. Each entry maps
`owner/name` to a local checkout path, and the operator adds an entry with
`machine dispatch add owner/name PATH`. Each request to the host sends
only the repository names, never a path. A claim for a repository that is
not on the list fails with that reason.

Before calling an adapter, the dispatcher checks that the checkout exists
and that the base branch for the new worktree is the repository's default
branch on its remote. The worktree branch is named
`ledger/<task id>-<attempt>`. If the branch already exists, the attempt
fails and nothing is overwritten.

### Unknown attempts

After a restart, an attempt that has a local record and no result is sent to
the host as `unknown`. It is never retried. The host lists the action under
"Needs you", together with any evidence the dispatcher found. The operator
resolves it in one of two ways:

- **Started**, with a thread or process the operator names. The attempt
  becomes `delivered` with that receipt.
- **Not started.** The attempt becomes `failed` and Start is allowed again.

Ledger never picks one itself. Only the operator's answer resolves it.

### Races with other starts

The v2 client has no task reservations, so Ledger only sees a start that
something records. Before a dispatch, the host looks for these:

- A report on the task newer than the trigger. The dispatch is refused.
- A Working report on an ancestor newer than the trigger, which means an
  orchestrator may be active on the tree. Start names the agent and asks
  for a second confirmation. A confirmation is stored on the attempt.
- A "Copy for agent" on this task in the last hour. The canvas records each
  copy for this check. Start asks for a second confirmation.
- A dispatch of another action for the same task that is not finished.
  Refused.

A start that Ledger cannot see, such as text typed into a chat, is not
caught until that agent reports. Each dispatched prompt and each Ledger rule
tells an agent to report Working on arrival. That keeps the window short
but does not close it.

LLP 0012's handoff, with one owner reserving before delegating, still
applies to orchestrators. A dispatch is not a reservation, and it never
counts against a mandate.

## Adapters

Both adapters take the checkout, the worktree branch, the provider, the
prompt and the attempt marker. Both return a receipt or a reason.

### T3

The T3 adapter runs `t3 thread start` with the T3 project whose root is the
checkout. It passes `--worktree` with the base, `--branch`, `--provider`
and `--model`, and sends the prompt on stdin. It never sends to an existing
thread. That rules out the problems that the W1b experiment found in `t3
thread send` (see [`v2/wake/README.md`](../v2/wake/README.md)).

`t3 thread start` takes no idempotency key on v0.1.17, the MCP
`clientRequestId` needs an MCP session the dispatcher does not have, and T3
can find no thread by key. So the adapter uses LLP 0004's method instead:

- The prompt's first line carries `#start:<action>:<attempt>`.
- The adapter calls `t3 thread start` once per local attempt record.
- When the call gives no thread ID, for example after a timeout or a crash,
  it looks in this machine's threads of that project created since the
  attempt began. It uses the lookup in
  [LLP 0004](0004-task-start.decision.md), step 4. A match on the marker in
  the first message records that thread as the receipt.
- A marker found only in a later message, which means that thread quotes the
  marker, is reported as evidence and never as the receipt.
- When nothing matches, the attempt is `unknown`, not relaunched.

The adapter is available when the `t3` CLI is installed, its version has
passed qualification, and a project matches the checkout. Otherwise it gives
the reason, and the CLI adapter is used. The T3 adapter can use any provider
instance that `subscriptions suggest` lists for the account, Codex included.

### CLI

The CLI adapter creates the worktree and starts the agent CLI there in the
background, with the account and command from `subscriptions suggest`. It
writes output to a log in the attempt's directory. The receipt is the
process ID, the session ID when the CLI reports one, and the log path. The
CLI cannot answer a question from the agent, which is why the prompt tells
the agent to report and stop instead.

Phase 1 implements and qualifies the CLI adapter for Claude only. The
dispatcher refuses a CLI action for any other provider and says why. Codex
follows as a second implementation behind the same interface. It needs its
own qualification, because its non-interactive mode differs in flags,
permission modes and session IDs.

### Runtime mode

A dispatched agent runs with nobody watching it, and its prompt contains
text that other people wrote. So the permission mode is chosen for dispatch,
not inherited:

- **CLI:** the dispatcher starts Claude with an explicit permission mode
  from its own configuration. The default is Claude's default mode, in
  which a tool call that would need approval is refused, because nobody is
  there to approve it. A broader mode, up to bypassing permissions, needs a
  separate opt-in per machine. The receipt records the mode that was used.
- **T3:** `t3 thread start` cannot set a runtime mode. The thread uses the
  project's default. The Start sheet shows that the mode is T3's project
  default and that Ledger cannot verify it. The receipt says the same. If
  T3 gains a runtime-mode flag, the adapter passes the dispatch mode and
  checks the flag in qualification.

Neither adapter grants a permission, model or budget beyond the machine's
own configuration and this mode.

## Receipts

A receipt proves that the adapter accepted the work, not that the work
began. An attempt is `delivered` when the adapter returns a thread or a
process. The task starts when the agent reports, exactly as today. If the
agent has not reported within 10 minutes of delivery, the inbox lists the
action under "Needs you" as delivered with no start yet, with a link to the
thread or log. This changes no state and retries nothing. A later report
removes it. The 10 minutes is one constant and can become a setting per
space later.

The task's history shows each attempt: who dispatched it, when, which
machine claimed it, the adapter, the runtime mode and the receipt.

## Choosing the target

A task in v2 has no fixed machine. The suggestion comes from what is
recorded, in this order:

1. The machine that delivered the last attempt of an action on this task,
   if its dispatcher still serves the repository.
2. The same for the task's parent.
3. A machine whose dispatcher serves the task's repository. If several do,
   the one whose latest `machine report` shows the most allowance left for
   the provider.

The operator can choose another machine before dispatching. With no
suggestion, Start asks for one. The choice is stored on the attempt. A
suggestion is never applied without the click.

## Relation to earlier work

- **v1 start (LLP 0004, `tools/ledger/mailbox-pickup.ts`).** This LLP reuses
  its start marker and thread lookup, not its Git mailbox. The v1 path stays
  as it is.
- **W1a arrival journal (`v2/arrival`).** Reused as a design: record before
  invoking, and never issue a new permit on recovery. Its code stays a
  fixture.
- **R2a execution journal and R2b subscriptions (`v2/execution`,
  `v2/subscriptions`).** Not used. They stay the basis for R2.
- **Remote pickup trial (`v2/integration/remote-pickup.ts`).** Not used, and
  kept as evidence.
- **Machine mailbox (`v2/inbox`).** Not used. See [Delivery](#delivery).

## Phases

1. **Manual dispatch.** Action records, the claim route, the dispatcher,
   both adapters, receipts and Start in the inbox and on the task sheet.
   Nothing is dispatched without a click.
2. **More verbs.** For example, start a backport that a merge unblocked.
   Each verb needs its own decision.
3. **Automatic dispatch.** A rule, per space or task, that lets named verbs
   dispatch without a click. That is LLP 0012's automatic wake. It needs its
   own decision and the R2 items left out above.

## Not in scope

- Sending to an existing T3 thread, or answering its questions. That stays
  behind O1 and the W1b evidence.
- Retrying automatically after `unknown`.
- Dispatch by an agent. Only the operator's click dispatches.

## Qualification

Before phase 1 counts as done, show these on real machines and keep the
evidence:

- **T3 to another machine:** Start gives exactly one new thread, in the
  right project and worktree, and the receipt links to it.
- **CLI fallback:** the same with T3 removed, through the CLI adapter with
  Claude, in the configured permission mode.
- **Refusals:** a CLI action for Codex is refused with its reason, and so
  is a claim for a repository the dispatcher does not serve.
- **Duplicates:** a double click, two tabs and a lost click reply each
  produce one attempt. Two dispatchers racing for one action produce one
  claim.
- **Lost claim reply:** the dispatcher gets the same claim on retry, and
  one thread or process results.
- **Crash during launch:**
  - Killing the dispatcher after its attempt record and before the adapter
    call produces `unknown`, not a second launch.
  - Killing it during `t3 thread start` produces either that thread, found
    by its marker, or `unknown`.
  - A decoy thread that quotes the marker in a later message is never taken
    as the receipt.
- **Resolving `unknown`:** "Started" and "Not started" each settle the
  attempt, and only "Not started" allows Start again.
- **Offline target:** a dispatch to a machine that is offline past the
  deadline becomes `failed`. When the machine returns, it launches nothing.
- **Signatures:** a request signed by a key without a `dispatch` grant is
  refused, and so is one with a forged signature.
- **Other starts:** a report on the task while its action is proposed makes
  the action `superseded`. A recent "Copy for agent" asks for confirmation
  first.
- **Untrusted text:** a task description that tells the agent to do
  something else stays inside the untrusted block of the prompt. A test
  task records what the agent did with it.
- **Limits:** a prompt over 16 KiB is refused.
- **Delivered with no start:** an agent that never reports shows as
  delivered with no start after 10 minutes, and a later report removes it.
- **Task state:** no dispatch, claim, receipt or proposal changes a task's
  state.

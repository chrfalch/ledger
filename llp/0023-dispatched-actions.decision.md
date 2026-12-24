# LLP 0023: Actions that Ledger dispatches to agents

**Type:** Decision
**Status:** Draft
**Date:** 2026-12-24
**Related:** LLP 0004, LLP 0012, LLP 0014, LLP 0017

## Decision

Ledger can start agent work on its own. An action is a stored record that
names an observed fact, a task, a machine and a prompt. A dispatcher on that
machine carries it out through an adapter and returns a receipt. The first
phase dispatches only on an explicit click by the operator.

There are two adapters:

- **CLI**, the default. It runs on every machine that has the Ledger client.
- **T3**, an option. It starts a new T3 thread in a project on that machine.

When both can run, the T3 adapter is used. When T3 is not installed, or has
no project for the checkout, the CLI adapter is used instead.

This is the separate decision that [LLP 0012](0012-agent-owned-execution.decision.md#decision)
requires before a launch service, session adapters or a browser Start
control come back. It amends three rules:

- LLP 0012: a Ledger launch service and harness-specific session adapters
  are outside the roadmap. They are now inside it, limited to this LLP.
- [LLP 0014](0014-actionable-attention.decision.md): a change in attention
  never starts work. That still holds. Attention proposes an action, and
  only a dispatch starts work.
- [LLP 0017](0017-automatic-completion.decision.md): settlement does not
  start agents. That still holds. Settlement records facts, and actions are
  derived from those facts.

Observation, completion and attention stay free of side effects. The
action layer reads what they produce, and they never call it.

## Why

The inbox already says what to do next. For a ready task the operator
presses "Copy for agent", opens a new thread on the right machine and in
the right project, and pastes the text. Ledger knows the task, the text
and usually the machine. The operator only does the carrying, and does it
by hand each time. Merged PRs are the common case: the task is verified
automatically, a dependent becomes ready, and nobody starts it until the
operator next opens the inbox.

## The action record

An action is a row in the planning store, scoped to a space and a task:

| Field | Meaning |
|---|---|
| `id` | Stable. Derived from `trigger` and `verb`, so the same fact never yields two actions. |
| `trigger` | The fact that proposed it: the kind, the item and the exact revision or observation. For example, PR `owner/repo#123` merged at commit X, or task T became ready at revision 7. |
| `verb` | What to do. Phase 1 has only `start`: begin work on a ready task. Later verbs, such as `settle` and `follow-up`, are added in their own decisions. |
| `task` | Space, item and the revision the prompt was written against. |
| `target` | The machine, the checkout path and, for T3, the project. See [Choosing the target](#choosing-the-target). |
| `adapter` | `t3` or `cli`, resolved at dispatch, not at proposal. |
| `provider` | The agent provider, such as `claude` or `codex`. The protocol names no provider. Each adapter says which ones it supports. |
| `prompt` | The full text the agent receives. It is the text that "Copy for agent" copies today, plus the action ID. |
| `state` | `proposed`, `dispatched`, `delivered`, `failed`, `unknown`, `dismissed` or `superseded`. |
| `receipt` | What the adapter returned. See [Receipts](#receipts). |

The prompt is fixed when the action is proposed. The operator sees exactly
what is sent and can edit it before dispatching. An edit is stored with the
action, and the receipt names the version that was sent.

An action is `superseded` when its trigger no longer holds, for example
when the task is started some other way, its revision moves on or it is
abandoned. A superseded action cannot be dispatched. The inbox shows the
reason.

## Proposal

Proposals follow the same rules as attention in LLP 0014. Only
authoritative changes create them. Rechecking a fact that is already known
proposes nothing. An upgrade makes no proposals for existing work in
retrospect. Phase 1 proposes `start` for every task listed under "Ready to
start" in the inbox. "Copy for agent" stays next to "Start".

Proposing never contacts a machine or a forge. It is a write under the
planning lock, together with the transition that caused it.

## Dispatch

A dispatch is one operator action on one proposed action. The canvas sends
the action ID and the prompt revision it shows. The host checks again under
the planning write lock:

1. The action is still `proposed` and its trigger still holds.
2. The task is still ready, with no reservation and no newer report.
3. The prompt revision matches.
4. The target machine is known and has a dispatcher.

If every check passes, the action moves to `dispatched` and a message goes
to the target machine. If any check fails, the action is left unchanged and
the canvas shows which check failed, in the order above. A second click, a
retry or a second tab can never produce a second dispatch. The action ID is
the operation ID all the way through to the adapter.

Messages to other machines use the existing machine mailbox and hub
(`v2/inbox/mailbox.ts`, `v2/inbox/hub.ts`). They already have queued,
attempting, unknown, delivered, denied and failed states, expiry and signed
receipts. The canvas host never opens SSH to a machine to start work.

### The dispatcher

Each machine that takes actions runs a dispatcher, the Ledger client
in a long-running mode. It is its own launchd job, installed like the
observer. The canvas host runs one too, in the same way, never inside the
server process. A server deploy or crash then cannot fall between an
attempt record and its adapter call, and the canvas host follows the same
code path as every other machine. `machine status` reports whether the
dispatcher is running. It:

- claims messages addressed to this installation from the hub,
- checks that the checkout exists and is a clean worktree base,
- resolves the adapter,
- records the attempt locally **before** calling the adapter,
- calls the adapter once,
- returns the receipt.

After a restart the dispatcher looks at its local attempts. An attempt
without a result is reported as `unknown`, not retried. An `unknown` action
needs the operator. The inbox shows it under "Needs you" with whatever
evidence exists, for example a thread with a matching action ID.

### Adapters

Both adapters take the same input: the checkout, a new worktree branch
name, the prompt and the action ID. Both return a receipt.

**T3.** It starts a **new** thread with `t3 thread launch` (or the matching
MCP call) in the T3 project whose root is the checkout, with a fresh
worktree. It never sends to an existing thread. This avoids every hazard
that the W1b experiment found in `t3 thread send`: a message taken as the
answer to an open question, a queued message that leaves the queue, and no
proof of consumption (see [`v2/wake/README.md`](../v2/wake/README.md)). The
action ID goes into the thread's client request ID, so a retried launch
returns the same thread. The receipt is the thread ID and its link.

The adapter is available when the `t3` CLI is installed, its version is one
that has been qualified, and a project matches the checkout. Otherwise it
reports that it is unavailable, with the reason, and the CLI adapter is
used.

**CLI.** It creates the worktree and starts the agent CLI there,
non-interactively, in the background, with the session suggested by
`subscriptions suggest` for that machine. It writes output to a log file
under the action's directory. The receipt is the process ID, the session
ID when the CLI reports one, and the log path. The CLI has no way to answer
a question from the agent. The prompt tells the agent to report a `needs`
line and stop instead of asking.

Phase 1 implements and qualifies the CLI adapter for Claude only. The
dispatcher refuses a CLI action for any other provider and says why. Codex
follows as a second implementation behind the same interface. It needs its
own qualification, because its non-interactive mode differs in flags,
permission modes and session IDs.

The T3 adapter is not limited in this way. It launches a thread with
whichever T3 provider instance `subscriptions suggest` lists for the
account, Codex included, since T3 controls how its threads run.

Neither adapter sets any permission, model or budget beyond what the
operator's profile on that machine already allows. LLP 0012 still holds:
the agent that starts reports, reserves and delivers through the normal
commands. A dispatch is not a reservation.

## Receipts

A receipt proves that the adapter accepted the work. It does not prove that
the work began. Ledger considers the action `delivered` when the adapter
returns a thread or a process. The task starts when the agent reports or
reserves, exactly as today. If the agent does neither within 10 minutes of
delivery, the inbox lists the action under "Needs you" as delivered with no
start yet, with a link to the thread or log. This changes no state and
retries nothing. A later report or reservation removes it. The 10 minutes
is one constant and can become a setting per space later.

The receipt is kept with the action, and the task's history shows it:
who dispatched it, when, to which machine, through which adapter and with
which link.

## Choosing the target

A task in v2 has no fixed machine. The suggestion comes from what is
known, in this order:

1. The machine of the task's last run, if that machine still has the
   checkout.
2. The machine of its parent's last run, under the same condition.
3. A machine whose dispatcher has registered a checkout of the task's
   repository. If several have, the one with the most allowance left under
   `subscriptions all`.

The operator can choose another machine and checkout before dispatching.
With no suggestion, the Start button asks for one. The operator's choice
is stored on the action and the suggestion is never applied silently.

## Phases

1. **Manual dispatch.** Records, the dispatcher, both adapters, receipts and
   a Start button for ready tasks in the inbox and on the task sheet.
   Nothing is dispatched without a click.
2. **More verbs.** For example, settle the threads of a verified task, or
   start a backport that a merge unblocked. Each verb needs its own
   decision.
3. **Automatic dispatch.** A rule per space or task, written as a sentence
   like the existing task rules, allows named verbs to dispatch without a
   click. That needs its own decision and qualification, including limits
   on budget and concurrency.

## Not in scope

- Sending to an existing T3 thread or answering its questions. That stays
  behind O1 and the W1b evidence.
- Retrying automatically after `unknown`.
- Dispatching from a phone without the canvas. The same route serves it
  later.

## Qualification

Before phase 1 counts as done, show on real machines:

- A ready task dispatched through T3 on another machine. Exactly one new
  thread, in the right project and worktree, and the receipt links to it.
- The same with T3 removed, through the CLI adapter with Claude.
- A CLI action for Codex is refused with its reason.
- An agent that never reports shows as delivered with no start after
  10 minutes, and a later report removes it.
- A double click, two tabs and a lost reply each produce one dispatch.
- A dispatcher killed between its attempt record and the adapter call
  produces `unknown`, not a second launch.
- A task started by hand while its action is proposed makes the action
  `superseded`, and Start refuses it.
- No dispatch, proposal or receipt changes a task's state.

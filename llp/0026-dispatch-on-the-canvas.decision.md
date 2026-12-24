# LLP 0026: Dispatched actions on the canvas

**Type:** Decision
**Status:** Draft
**Date:** 2026-12-24
**Related:** LLP 0014, LLP 0020, LLP 0023

## Decision

[LLP 0023](0023-dispatched-actions.decision.md) defines actions, attempts,
their states, flags and events, and who gets Start. This LLP says how the
canvas shows them: where Start appears, the words in the lead box, the
inbox and Activity, the Start sheet's layout, Machines and **Run &
details**.

The canvas only reads what LLP 0023 records, except for the operator's own
answers, which it sends as the events LLP 0023 names. Every label here can
change without changing LLP 0023.

### What this amends

- [v2/README.md](../v2/README.md) says the lead box button "opens a PR, a
  release, another task or the control below. It never approves, merges or
  publishes." This adds the Start sheet and the attempt in **Run &
  details** to what it opens, and adds "or dispatches" to what it never
  does.
- The same README lists what the **Summary** of Activity covers. This adds
  the attempt sentences in [Activity](#activity).
- [LLP 0014](0014-actionable-attention.decision.md#operator-inbox) shows
  each task once in the inbox. A task with several reasons keeps that rule.
  See [The inbox](#the-inbox).

## The base lead

The lead box computes a task's lead without any attempt first. That is the
**base lead**. The attempt rows below are laid over it. Anything that asks
for a lead's state, such as "can start now" on a parent, reads the base
lead, so an attempt on a subtask never changes its parent's wording.

A task's base lead has the state `ready`, `new` or `unreported` exactly
when LLP 0023 calls it [startable](0023-dispatched-actions.decision.md#which-tasks-get-start),
apart from the attempt rules. The lead code and the host's check share one
function, so the two cannot disagree.

## Where Start appears

Start is offered only for a task that gets Start under LLP 0023. Each place
opens the Start sheet, and only the Start button on that sheet dispatches.

- **The lead box.** When the base lead's state is `ready` or `new` and no
  attempt row covers it, its one button is **Start…**. An `unreported` lead
  keeps its own button, which opens the PR when exactly one is unmet.
- **More task actions (•••) of the task panel**, next to "Copy for T3", for
  every task that gets Start, including `unreported` ones.
- **A "Ready to start" row in the inbox**, next to "Copy for agent", only
  when that task gets Start. Ready rows also exist for some run steps, for
  parents and for tasks inside a folded card, and those get no Start. On a
  phone the button says "Start", as "Copy" does there.

From the inbox, Start… opens the task panel with the sheet over it.
Cancelling the sheet closes both and returns focus to the row. After a
successful Start the task panel stays open on the new attempt row, and
Back returns to the inbox.

The lead box gets two new kinds of button. One opens the Start sheet. The
other opens **Run & details**, which starts closed, and moves focus to the
attempt in it.

## What the operator sees of an attempt

The lead box, the inbox and Activity take their words from the tables
below, in one module. "none" means that place says nothing.

### States

One row applies at a time, from the attempt's state in LLP 0023.

| State | Lead (tone) | Lead button | Activity sentence |
|---|---|---|---|
| `dispatched` | Starting on *machine* (working) | none | *You* asked *machine* to start an agent with *adapter*, in *mode* |
| `claimed` | *machine* is starting the agent (working) | none | *machine* picked up the start |
| `delivered`, no arrival | Waiting for the agent's first report (waiting) | Open thread, if the receipt has a link | *machine* started the agent, with the thread or session as a second line |
| arrived | the agent's own reports | as for its reports | see [Activity](#activity) |
| `unknown` | Did the agent start? (needs) | **Started or not…**, which opens the attempt | Ledger could not tell whether the agent started |
| `unknown`, the agent reported | The agent reported. Confirm it started (needs) | **Started or not…**, with Started filled in | *agent* reported with this start's marker |
| `failed` | The start failed (blocked) | **Start…**, while the task gets Start | The start failed: *reason* |
| superseded | the task's own lead | as for that lead | none. The report that superseded it has its own entry. |

The failed reasons from LLP 0023 read:

| Reason | Words |
|---|---|
| not collected | *machine* did not pick up the start in time |
| refused at claim | the task changed before *machine* picked it up: *check* |
| not served | *machine* no longer serves *repository* |
| branch exists | the branch for this start already exists on *machine* |
| adapter | the adapter's own message |
| not started | *You* said it did not start |

When the reason is "not started", the lead reads "You said it did not
start" instead of "The start failed".

The failed row's **Start…** wins over an `unreported` lead's own button,
since the attempt row covers that lead.

### Flags

A flag can apply on top of any state, including arrived and superseded. It
shows in the lead and the inbox whatever the state is.

| Flag | Lead (tone) | Lead button | Inbox text | Activity sentence |
|---|---|---|---|---|
| no arrival | No first report from the agent (needs) | Open thread, if there is one | No first report from the agent, 10 minutes after the start | No first report from the agent, 10 minutes after the start |
| mode not confirmed | Check the agent's mode (needs) | Open the attempt | Check the agent's mode | The agent's mode could not be confirmed, with the requested and reported mode as a second line |
| conflicting results | Two results for one start (needs) | Open the attempt | Two results for one start | *machine* sent a second, different result |

The inbox text for an `unknown` attempt is "Did the agent start?", or "The
agent reported. Confirm it started" when there is a candidate.

### The operator's answers

| Event | Activity sentence | Lead afterwards |
|---|---|---|
| answered Started | *You* said the agent started, with the thread or session | the `delivered` row, or arrived if there was a candidate |
| answered Not started | *You* said the agent did not start | the `failed` row |
| accepted mode | *You* accepted the agent's mode | the state row |
| kept result | *You* kept the result from *time* | the kept result's state row |
| no arrival done | *You* marked the missing report as done | the state row |
| no arrival undone | none. The done entry is removed. | the no arrival flag |

### Order in the lead box

- The rows that need the operator come right after the agent's own
  unanswered request to the operator, and before a finished task's lead,
  since an archived or abandoned task can still have an `unknown` attempt.
  The order is `unknown`, conflicting results, mode not confirmed, no
  arrival.
- The other state rows cover the base lead.
- A parent shows a subtask's needs row as "A subtask needs you", as it does
  for other requests.
- A task inside a folded one shows its needs rows after a pending approval,
  and hides its other rows. **Needs me** marks the folded card.

A dismissed action changes nothing in the lead box.

## The inbox

An `unknown` attempt and each flag are reasons for a task to be under
"Needs you". LLP 0014 shows each task once, with its oldest reason, and the
Inbox button counts tasks. That stays. The row says "and *n* more" when the
task has other reasons, and the lead box lists them in its order.

Each attempt row has:

- `why`: the inbox text above;
- `by`: the machine, shown as "*machine* · *age*", without "asked";
- `at`: when the reason began, from LLP 0023's event stamp;
- `link`: the thread link when the receipt has one;
- `attempt`: the action ID, the attempt number and the reason.

The inbox sends the operator's answers as new inbox actions: `accept-mode`,
`keep-result`, `attempt-done` and `undo-attempt-done`, each with the
`attempt` key. The host records them as the LLP 0023 events. Answering
`unknown` opens the attempt in the task panel, since it needs a choice.

## The Start sheet

The sheet keeps the order of [LLP 0023](0023-dispatched-actions.decision.md#the-start-sheet).
Each machine shows its last contact as an age, such as *just now* or *1 min
ago*, with the exact time one tap away, like every other time on the
canvas. The sheet fits a phone, up to 680 px wide, with the same order.

## Activity

The **Activity** panel in the top bar adds the sentences above to its
**Summary**, in the task's group, for this space and for all spaces.

- Each event has its own entry. None carries a fold key, so none is folded
  with another and each keeps its second line.
- The arrival's entry, "*agent* started work from this start", replaces the
  ordinary entry for that report only when the report is a plain Working
  report. A report that also asks the operator keeps its own entry and
  mark, and the arrival gets a separate entry.
- An entry that needs the operator is marked `needs` while its reason is
  open and `plain` after it ends, as agent requests are.
- A failure is marked `bad`, an arrival `good` and the rest `plain`.
- The time of each entry is the event's stamp. **Show new activity** finds
  new entries by when the host recorded them, so an event stamped at a past
  deadline still shows as new.

The feed reads attempt events only. It never records anything. The **Raw
log** has the same events with exact times. Reading either one marks
nothing as seen. The task panel's own Activity section is unchanged.

## Machines and Run & details

**Machines**, in the top bar, or in the top bar's More options on a phone,
shows for each machine: whether a dispatcher is installed, when it last
reached the host, which repositories it serves and which adapters have
passed qualification there. A machine without a dispatcher says so. Like
the account suggestion there, it starts and reserves nothing.

**Run & details** in the task panel lists each attempt: who dispatched it,
when, which machine claimed it, the adapter, the effective mode, the
receipt and its events.

## Qualification

- **Who gets Start:**
  - each `ready`, `new` and `unreported` base lead of a startable task gets
    Start, including a task whose signal was dismissed and one with no
    signal;
  - only `ready` and `new` leads show Start… as their button;
  - a ready inbox row for a run step, a parent or a folded task has no
    Start;
  - a task whose lead has another button offers Start in More task actions.
- **Lead box:**
  - pressing Start… opens the sheet and dispatches nothing;
  - each state, flag and answer shows the words from these tables;
  - the needs rows come in the stated order and before a finished lead;
  - the lead changes to "No first report from the agent" at 10 minutes
    without a reload;
  - a folded task shows its needs rows after a pending approval and hides
    the others;
  - a parent's "can start now" reads the base lead;
  - Open the attempt opens Run & details and focuses the attempt.
- **Inbox:**
  - a task with an attempt reason is listed once and counted once, with
    "and *n* more" when it has others;
  - each answer action records its LLP 0023 event, and undo removes the
    done event;
  - Start… on a ready row opens the sheet over the task, says "Start" on a
    phone, and returns focus to the row on cancel.
- **Activity:**
  - each event appears once and none is folded;
  - the arrival replaces a plain Working report's entry and leaves a
    request's entry and mark alone;
  - an event stamped at a past deadline shows under Show new activity;
  - the feed writes nothing, and the raw log has the same events.
- **Start sheet:** it works at 680 px wide with the same order.
- **Machines:** it shows the dispatcher facts, and a machine without a
  dispatcher says so.
- **Run & details:** each attempt is listed with its receipt and events.

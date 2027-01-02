# LLP 0026: Dispatched actions on the canvas

**Type:** Decision
**Status:** Accepted
**Date:** 2026-12-24
**Related:** LLP 0014, LLP 0023

## Decision

[LLP 0023](0023-dispatched-actions.decision.md) defines actions, attempts,
their states, flags and events, and who gets Start. This LLP says how the
canvas shows them: where Start appears, the words in the lead box, the
inbox and Activity, the Start sheet's layout, Machines and **Run &
details**.

The canvas reads what LLP 0023 records. It writes only through LLP 0023's
requests: opening the Start sheet, which makes a prompt revision and an
operator request; closing it, which drops an unused request; pressing
Start; the operator's answers, sent as the
events LLP 0023 names; and [copy events](#copy-events). Every label here
can change without changing LLP 0023.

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
- Activity finds new entries and pages by each event's `at` today
  (`v2/canvas/Activity.tsx`, `v2/server/activity.ts`). This moves both to
  the time the host recorded the event. See [Activity](#activity).

## The base lead

The lead box computes a task's lead without any attempt first. That is the
**base lead**. The attempt rows below are laid over it. Anything that asks
for a lead's state, such as "can start now" on a parent, reads the base
lead, so an attempt on a subtask never changes its parent's wording.

The lead code reads the host's `startable` and `getsStart` fields from
LLP 0023 on each entry, made by the same function as the host's check, so
the two cannot disagree about Start. It never works them out itself. The
attempt rows come the same way: the host adds `start` to each entry that has
an attempt, with the attempt whose state row applies and every open reason
in the order below (`v2/server/dispatch.ts`, `startStates`). For an open
`delivered` attempt that nobody answered it also sends `noArrivalAt`, the
time the `no arrival` flag begins, so the lead changes at 10 minutes by the
page clock without a new read.
Every visible [startable](0023-dispatched-actions.decision.md#which-tasks-get-start)
task has the base lead `ready`, `new` or `unreported`. A step of a workflow
run can also have such a lead, for example "You approved it", and shows no
Start, because `startable()` says no.

A startable task inside a folded card keeps its folded lead, which has no
Start button. It still offers Start in More task actions, and in its inbox
row if it has one.

## Where Start appears

Start is offered only for a task that gets Start under LLP 0023. Each place
opens the Start sheet, and only the Start button on that sheet dispatches.

- **The lead box.** When the base lead's state is `ready` or `new` and no
  attempt row covers it, its one button is **Start…**. An `unreported` lead
  keeps its own button, which opens the PR when exactly one is unmet.
- **More task actions (•••) of the task panel**, next to "Copy for T3", for
  every task that gets Start, including `unreported` ones.
- **A "Ready to start" row in the inbox**, next to "Copy for agent", only
  when that task gets Start. The host marks such a row with `start`, from
  the same check as the Start sheet. Ready rows also exist for some run steps, for
  parents and for Waiting tasks, and those get no Start. On a phone the
  button says "Start", as "Copy" does there.

From the inbox, Start… opens the task panel with the sheet over it.
Cancelling the sheet closes both and returns focus to the row. After a
successful Start the task panel stays open on the new attempt row, and
Back returns to the inbox.

The lead box gets two new kinds of button. One opens the Start sheet. The
other opens **Run & details**, which starts closed, and moves focus to the
attempt in it.

## What the operator sees of an attempt

The lead box, the inbox and Activity take their words from the tables
below, in one module, `v2/core/dispatch-text.ts`. Run & details uses it
too. "none" means that place says nothing.

### States

One row applies at a time, from the attempt's state in LLP 0023.

| State | Lead (tone) | Lead button | Activity sentence |
|---|---|---|---|
| `dispatched` | Starting on *machine* (working) | none | *You* asked *machine* to start an agent with *adapter*, in *mode* |
| `claimed` | *machine* is starting the agent (working) | none | *machine* picked up the start |
| `claimed`, the agent reported | The agent reported. Waiting for *machine* to confirm the start (working) | none | *agent* reported with this start's marker |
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

A flag that has begun stays on through arrival and superseding until it
ends, as LLP 0023 says. It shows in the lead and the inbox whatever the
state is.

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
| `answered started` | *You* said the agent started, with the thread or session | the `delivered` row, or arrived if there was a candidate |
| `lookup requested` | *You* asked *machine* whether the start is still running | the `unknown` row |
| `lookup` | *machine* answered that the start is still running, or that nothing is still running, with its findings as a second line | the `unknown` row |
| `answered not started` | *You* said the agent did not start | the `failed` row |
| `accepted mode` | *You* accepted the agent's mode | the state row |
| `kept result` | *You* kept the result from *time* | the row of the state that `kept result` sets in LLP 0023 |
| `no arrival done` | *You* marked the missing report as done | the state row |
| `no arrival undone` | none. The done entry is removed. | the no arrival flag |

### Order in the lead box

- The rows that need the operator come right after the agent's own
  unanswered request to the operator, and before a finished task's lead,
  since an archived or abandoned task can still have an `unknown` attempt.
  The order is `unknown`, conflicting results, mode not confirmed, no
  arrival.
- The other state rows cover the base lead.
- A parent shows a subtask's needs row as "A subtask needs you", as it does
  for other requests.
- When a task has several needs rows, the lead shows the first and lists
  the titles of the others after "Also:".
- A task inside a folded one shows its needs rows after a pending approval,
  and hides its other rows. **Needs me** marks the folded card.

A dismissed or lapsed action changes nothing in the lead box.

## The inbox

An `unknown` attempt and each flag are reasons for a task to be under
"Needs you". They share one row for the task, with the oldest first. That row
stays apart from what an agent asked on the same task, and from other cards of
the same pull request, because only it has the buttons that answer a start.
The Inbox button counts it too. The row says "and *n* more" when the task's
starts have other reasons, and the lead box lists them in its order.

Each attempt row has:

- `why`: the inbox text above;
- `by`: the machine, shown as "*machine* · *age*", without "asked";
- `at`: when the reason began, from LLP 0023's event stamp;
- `thread`: the receipt's link, when it has one. The existing `link` field
  in `ledger inbox` stays the task's canvas link;
- `attempt`: the action ID, the attempt number and the reason;
- `more`: how many other reasons the task's starts have, when they have some.

A row with `thread` offers **Open thread**. A row without one offers **Open
the attempt**, which opens the task panel on the attempt in Run & details.

The inbox sends the answers that need no choice as new inbox actions named
after their LLP 0023 events: `accepted-mode` and `no-arrival-done`, each
with the `attempt` key. As for every inbox change, `no-arrival-done`
returns the request that undoes it, `undo-no-arrival-done`, which records
`no arrival undone`. Answering `unknown` and
keeping a result both need a choice, so their rows open the attempt in the
task panel instead.

An `unknown` row keeps its text while Not started waits for the machine,
and still opens the attempt, where the operator sees how far the question
got. The inbox never sends the lookup request or Not started itself.

## The Start sheet

The sheet keeps the order of [LLP 0023](0023-dispatched-actions.decision.md#the-start-sheet).
Each machine shows its last contact as an age, such as *just now* or *1 min
ago*, with the exact time one tap away, like every other time on the
canvas. The sheet fits a phone, up to 680 px wide, with the same order.

- The machines and the suggestion come with the reply to opening the sheet,
  as `targets`: the space's repositories, the dispatchers that reached the
  host in the last 2 minutes with only their qualified adapters, and the
  suggestion for each repository. Check 4 reads the same dispatcher facts,
  so the sheet never lists a choice that check 4 would refuse at that
  moment.
- The suggestion is chosen without a click, and only Start uses it. Without
  one, no machine is chosen, and Start says "Choose a machine first."
- When no machine is listed, the sheet says why: no dispatcher reached the
  host in the last 2 minutes and serves the repository. A space without a
  repository says that instead.
- The base defaults to the default branch that the dispatcher reports for
  the repository, or `main` when it reports none.
- Editing the note makes a new prompt revision after a short pause, one save
  at a time. Start waits until it is saved, and is refused while the box
  differs from the saved note. After a failed save the sheet opens again with
  the same sheet ID and takes the host's latest revision, since the host may
  have saved it and only the answer was lost. The whole prompt is one tap away.
- A refusal says "Nothing was started", the number of the check that failed
  and what that check makes sure of, then the host's message, for example
  "Nothing was started. Check 4 failed, the machine still offers this
  choice: The machine no longer offers this choice."
- Until a dispatcher reports, no machine is listed, so no Start reaches
  check 4 from the canvas; a machine that goes quiet between opening and
  pressing is refused at check 4.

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
- The time shown on each entry is the event's `at`.
- The feed pages by `recordedAt`, and **Show new activity** finds new
  entries by `recordedAt` too. An event whose `at` is a past deadline is
  still on the first page and still shows as new. Other events get
  `recordedAt` equal to their time, so their order does not change.

The feed reads attempt events only. It never records anything. A deadline
event that the host has not recorded yet shows at its `at`, with
`recordedAt` equal to it. The **Raw log** has the same events with exact
times, under the source **Start**, and says which ones are not recorded
yet.

Entries that come from a flag or a report rather than one event, such as
"The agent's mode could not be confirmed", "*machine* sent a second,
different result", "*agent* reported with this start's marker" and the
arrival, take the time the flag began or the report came. Reading either one marks
nothing as seen. The task panel's own Activity section is unchanged.

## Copy events

The canvas records a copy event, with the task and the control, for each
control that copies a task reference. LLP 0023 warns about these on the
Start sheet. The controls are:

- "Copy for agent" in the inbox;
- "Copy for T3" in More task actions of the task panel;
- "Copy for agent" in search, and its ⌘C shortcut.

When the clipboard fails, each of these shows the reference in a text box
instead. The event is recorded when that box is shown, since focusing it
selects the text. In practice each control records its event when it is
used, before the clipboard answers, so both paths record exactly one. The
control names, which the Start sheet's warning shows, are `copy for agent in
the inbox`, `copy for t3`, `copy for agent in search` and `search shortcut`.

## Machines and Run & details

**Machines**, in the top bar, or in the top bar's More options on a phone,
shows for each machine: whether a dispatcher is installed, when it last
reached the host, which repositories it serves and which adapters have
passed qualification there. A machine without a dispatcher says so. Like
the account suggestion there, it starts and reserves nothing.

The facts come from what each dispatcher reports, which the dispatcher's own
routes record (LLP 0023). The canvas host reads them through one seam and
adds them to the Machines view as `dispatchers`. A machine is matched to
its dispatcher by name. A dispatcher with no machine report is listed on
its own.

**Run & details** in the task panel lists each attempt: who dispatched it,
when, which machine claimed it, the adapter, the effective mode, the
receipt and its events. It also holds the answers that need a choice:

- **Started or not…** for an `unknown` attempt. Started asks for the
  thread or session, and is filled in when the agent reported with the
  marker. Not started is filled in when a question to the machine is
  already open, and goes in steps, from the attempt's latest lookup:
  1. **Ask.** "Ledger first asks *machine* whether the start is still
     running, and to look for the agent again", with **Ask *machine***,
     which sends `step: 'lookup'`. Nothing is recorded as an answer.
  2. **Waiting.** "Waiting for *machine* to answer", with the age of the
     question. The machine gets it with its next poll and answers in the
     one after.
  3. **No answer.** After 2 minutes without one: "*machine* has not
     answered in 2 minutes. It may be asleep or offline. You can ask
     again", with **Ask again**.
  4. **In flight.** "*machine* is still starting the agent, so Not started
     cannot be recorded", with **Ask again**. Nothing else is offered.
  5. **Confirm.** When nothing is in flight, the canvas shows when the
     machine answered and its findings, one line per attempt ("found
     nothing" when a lookup found nothing), then LLP 0023's warning: "A
     lookup that finds nothing is not proof that nothing started. Check
     the machine yourself if you can." **Record Not started** stays off
     until the operator ticks "I checked, and the agent did not start".
     It sends `answered not started` with `confirmed: true` and the
     `request` whose answer it showed.

  A newer question, sent from another place, makes the shown answer
  stale. The canvas says "A newer question was sent to the machine, so
  this answer is out of date. Wait for the answer to the newer one",
  clears the tick and waits again. The host refuses an answer whose
  `request` is not the latest with the same words, so a confirmation never
  applies to an answer the operator did not see. The host's other
  refusals are shown in plain words too. All of these words come from
  `v2/core/dispatch-text.ts`.
- **Keep one result** for conflicting results, which lists the results and
  the candidate, or **Dismiss** when the attempt is not the latest.
- **Accept the mode**, **Mark as done** and its undo, as in the inbox.

## Qualification

- **Who gets Start:**
  - each `ready`, `new` and `unreported` base lead of a startable task gets
    Start, including a task whose signal was dismissed and one with no
    signal;
  - only `ready` and `new` leads show Start… as their button;
  - a ready inbox row for a run step, a parent or a Waiting task has no
    Start;
  - a run step with a `ready` lead shows no Start;
  - a startable task inside a folded card offers Start in More task actions
    and in its inbox row if it has one, from the host's fields, and its
    folded lead has no Start button;
  - closing the sheet without Start sends the close request;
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
  - `unknown` and conflicting rows open the attempt instead of answering;
  - `ledger inbox` gives `thread` and keeps `link` as the task link;
  - Start… on a ready row opens the sheet over the task, says "Start" on a
    phone, and returns focus to the row on cancel.
- **Activity:**
  - each event appears once and none is folded;
  - the arrival replaces a plain Working report's entry and leaves a
    request's entry and mark alone;
  - an event stamped at a past deadline shows under Show new activity;
  - the feed writes nothing, and the raw log has the same events.
- **Copy events:** each listed control, and its fallback text box, records
  one event that the Start sheet warns about.
- **Start sheet:** it works at 680 px wide with the same order.
- **Machines:** it shows the dispatcher facts, and a machine without a
  dispatcher says so.
- **Run & details:** each attempt is listed with its receipt and events.
- **Not started:** asking sends the lookup request and records no answer;
  the canvas shows waiting, then no answer after 2 minutes with Ask again;
  an in-flight answer is refused with Ask again and no Record; an answer
  with nothing in flight shows its findings and the warning, and Record
  waits for the tick; a newer request makes the shown answer stale, clears
  the tick, and the host refuses a stale confirmation; the confirmed
  answer records `answered not started` and the lead reads "You said it
  did not start". Each step fits at 390 px without sideways scrolling.

`v2/canvas/start-smoke.ts` runs these on the canvas against a fixture host,
with dispatchers, attempts and the dispatcher's lookup answers seeded
through the store and never a real machine. `v2/canvas/leadText.test.ts`,
`v2/core/dispatch-text.test.ts` and `v2/server/dispatch.test.ts` cover the
words, the order, the inbox actions, paging by `recordedAt`, the arrival
rule and the steps of Not started. `v2/core/dispatch.test.ts` covers the
stale `request`.

## Open questions

- **Several machines and no earlier attempt.** LLP 0023 picks the machine
  with the most allowance left for the default provider. The dispatcher
  facts do not carry the provider's allowance yet, so the sheet suggests
  nothing in that case and asks for a machine.

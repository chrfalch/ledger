# LLP 0005: How a split task ships

**Type:** Decision
**Status:** Draft
**Systems:** ledger CLI, ledger mod, ledger-t3 mod, ledger serve, viewer
**Author:** Christian Falch / Claude
**Date:** 2026-12-12
**Related:** LLP 0001, LLP 0003, LLP 0004

## Summary

A big task can be split into child tasks under a parent task. In T3, the
parent then runs its children by itself. But every child still ships as its
own PR. The next child waits until the one before it is merged, and every
merge waits for the operator. There is no way to say how the whole split
should ship.

Three more things get in the way. Making a child takes two commands, and on
the page two writes that can fail halfway. When the last child is done, the
parent stops, and nothing wraps up. The graph draws each child as its own
card, even when the children are a plain list.

This LLP gives a parent an optional `delivery` field with three modes:

- **`single-pr`**: the children land on one integration branch, and the
  parent opens one PR.
- **`stack`**: each child's PR builds on the one before it. The run ends
  with a stack of PRs ready for review.
- **`merged`**: each child merges once its checks and review pass. The
  operator says yes once, at the start.

A parent with no delivery works as today. The rules for starting a child,
and the wrap-up, live in the CLI, so they hold everywhere. In T3,
`/ledger:go <parent>` also runs the whole tree by itself. The parent wakes
when a child is blocked, opens a PR or lands. It wraps up when every child
is finished.

`ledger task new --parent --after` makes a child in one step. The viewer
shows and sets delivery, splits a task in one form, runs a tree, and draws a
plain list of children as rows inside the parent's card.

## Where we start

At ed72d35. This document names functions, not lines. Every item is
[observed].

- **Kinds set stages.** A kind is the list of stages a task runs (`STAGES`,
  kinds.ts). A docs task has no red or verify stage. An investigation has no
  pr stage.
- **Readiness.** `startable` (write.ts) starts a child only when every
  dependency `isDone`: done or retired (tasks.ts). A child with an open PR
  is `waiting`, so the next child waits for its merge. An abandon is a
  retire with no merge (retire.ts), so an abandoned child counts as done.
- **Slots.** `treeRun` counts every started child that is not done against
  `fleetParallel` (2 by default), waiting and blocked children too.
- **Wakes.** Only a retire wakes the parent (`handBack`, retire.ts). LLP 0004
  turns that wake into a message record.
- **No wrap-up.** When no child can start and none runs, `runParent` stops
  with `nothingToStartMessage` (mods/ledger-t3/hooks/dispatch.ts).
- **Two routes to a merge.** The PR watch (`prWatchInstruction`,
  instructions.ts) and the session-start PR check (pr-check.ts) both ask
  `ledger task gate merge`. The watch sends a conflict back to build.
  `prOutcome` counts a PR with no checks as passed. A merge question goes to
  the operator even with a "(Recommended)" option (`parentRunInstructions`;
  LLP 0001 §11). The autonomy levels end at `pr` (autonomy.ts).
- **Done.** A task with no PR becomes done only on the operator's *Goal met*
  (LLP 0001 D15). A code task becomes waiting only with a PR link
  (`checkPrLink`, states.ts).
- **Blocked.** Only an active task can become blocked. A waiting task can
  become only active or done (`NEXT`, states.ts).
- **Two steps per child.** `ledger task new` has no `--parent` or `--after`,
  though LLP 0001 §7 names them. The page's `addNewChild` makes the task,
  then adds it, and a failed add leaves a task with no parent (treewrite.ts).
- **Retire** counts a branch as merged only against `origin/<default
  branch>` (`isMerged`, retire.ts).
- **The failure gate** (rules/10-operating-model.md) asks the operator after
  a failed subagent run or an exit 6. Nothing marks the task blocked.
- **Graph nests.** `nestsOf` (web/src/taskgraph.ts) nests a parent with 2 to
  30 shown children. A nest is open, with child cards inside the parent's
  box (`NestBox`), or collapsed into one "N inside" card that takes the
  children's waits (`hiddenInto`). Collapsing is page state.
- **Board data.** `BoardTask` has no stage or delivery. A child of another
  repo carries only slug, status and repo (board.ts).

## Decisions

### What this adds to LLP 0004

It amends LLP 0004's "Parent run" and "Where the work runs", where a
parent's own start only runs its tree. Once every child of a `single-pr`
parent has landed, `go <parent>` starts the parent itself, at verify, in
place in its thread (see `single-pr`). Other starts are unchanged.

It extends four more sections:

- **"Parent run".** Which children are due depends on delivery. The tree run
  says when the tree is finished, and gives the wrap-up.
- **"Messages to the parent".** Three new kinds of message record, beside
  the retire `wake`: `blocked` and `pr` go to the parent, and `sync` to a
  stack child. They are sent, acknowledged and retried the same way.
- **"Who the operator is".** Merge consent is a new operator choice, through
  the same choice records. The send guard also denies the `#sync:` marker.
- **"The visualiser".** Run tree is its start route, called for a parent.

### Delivery is a field of the parent

There is no new task kind. A kind says which stages a task runs; delivery
says how a group ships, so it belongs to the parent.

The field is a Location bullet, `- delivery: stack`. It reads into
`delivery?: 'single-pr' | 'stack' | 'merged'` on `TaskRecord`. Validation
accepts these three values only. No `delivery` means today's behaviour.

**Setting it.** `ledger task new <slug> --delivery <mode>`, or `ledger task
edit <slug> --delivery <mode>`, where `none` removes the line. Only a backlog
task takes it.

**Eligibility.** An investigation parent takes no delivery. A `single-pr`
parent must be code, since its wrap-up runs verify. Every child of a
delivery parent must:

- be in the parent's repo, since it shares the parent's base branch or
  integration branch;
- be code or docs; under `single-pr`, code only, since only code verifies;
- have no children of its own, since a parent has no worktree to deliver
  from.

`task edit --delivery`, `tree add` and `task new --parent` refuse anything
else, and name the task and the rule it breaks. So do `task edit --kind` on
the parent or a child and `tree add` onto the child, when the change would
break a rule.

**No change after a start.** Once any child has left the backlog,
`--delivery` is refused, naming the started children. A started child
already has a base and a PR target from the old mode.

**A stack is a chain.** In the parent's order, each child after the first
waits for the child before it. Any other wait is refused, and `--delivery
stack` on children that are not a chain names the first child that breaks
it. `task new --parent <stack parent>` without `--after` goes after the
last child. `tree order` rewrites the waits to the new order. `tree remove`
of a middle child makes the child after it wait for the one before it.
Once any child has started, both are refused.

### Making a child in one step

```
ledger task new <slug> --goal "<goal>" --parent <parent> [--after <sibling>]
```

- It writes the backlog task and adds it as the last child of `<parent>`.
  With `--after`, which needs `--parent` and must name a child of it, the
  new task waits for `<sibling>`.
- Names read as `tree add` reads them. The repo is `--repo`, else the
  parent's.
- It is all or nothing: when the add or the wait fails, no task is left.

`POST /tasks/<repo>` takes optional `parent` and `after` fields and passes
them to the CLI as these flags (LLP 0003: writes go through the CLI). The
page's `addNewChild` becomes one write.

### Delivered and finished

A child is **delivered** only on evidence: under `stack` and `merged`, its
PR merged; under `single-pr`, its land is recorded. It is **finished** when
delivered or abandoned. An abandoned child is never delivered, whatever its
status says. The due rules use "delivered", the wrap-up "finished".

When any child was abandoned, the wrap-up stops and asks the operator what
to do, before it posts a stack or opens a PR. A child that waits for an
abandoned sibling is never due, so the run stops and asks the same way.

### Starting a child

These rules live in the CLI's start path, `ledger go` and `startTask`. They
hold in T3 and outside it.

| delivery | a child is due when | its base branch |
|---|---|---|
| none | as today | its `- base:`, else the default branch |
| `merged` | every sibling it waits for is delivered | the default branch |
| `stack` | the child before it is delivered, or has its PR open, and no child below it is blocked | the branch of the child before it; the default branch for the first child, and for a child whose predecessor is delivered |
| `single-pr` | every sibling it waits for is delivered | the parent's integration branch |

A wait on a task outside the parent, which `merged` and `single-pr` allow,
is met as today: done or retired.

- **The base** is written on the child as `- base: <branch> @ <commit>` when
  it starts, after a fetch. `promote` already starts from it (write.ts)
  [observed]. The first child of a `single-pr` parent also creates the
  integration branch.
- **`gh stack`.** A stack child refuses to start on a machine without the
  `gh stack` extension (operator decision). The refusal reads:
  "`<child>` is part of a PR stack, which needs the gh stack extension on
  `<host>`. Install it there, then start it again. Nothing was started."
- **Eligibility** is checked again here, since tree edits can change it.

### The autonomous run

**Only the loop is T3-only.** The loop relays questions and wakes the
parent. The wrap-up is a step of `ledger go <parent>` (`startTask`), so it
runs in T3 and outside it. Outside T3, `/ledger:go <parent>` switches this
session into the next due child, as today. Once every child is finished,
the operator types `/ledger:go <parent>` once more, and the wrap-up runs.
Merges go through the merge gate. `ledger tree run` outside T3 says this in
one line, for a parent with a delivery.

In T3, `/ledger:go <parent>` runs the tree in the parent's own thread (LLP
0004, "Parent run"). Each due child starts through `startTask` and runs its
kind's stages in its own thread. Its questions go to the parent, as today.

**Slots.** Under a delivery, a child counts against `fleetParallel` only
while it works. A waiting or blocked child does not.

**Who answers what.** Each mode below names its recommended plan approval.

| question | who answers |
|---|---|
| a child's plan approval | the parent, with the option its mode recommends |
| retire a finished child | the parent, with the recommended option |
| any other question with a "(Recommended)" option | the parent, as today |
| a machine, a failed subagent, an exit 6, a conflict, a third failed review, an abandoned child | the operator |
| a merge | the operator; under `merged` with consent, no question is asked |
| merge consent | the operator only, once per parent |

**Waking the parent.** Two of the new kinds of message record join the
retire wake. Each wakes the parent, which runs the tree again:

- **`blocked`.** A child that becomes blocked writes it, with the reason.
  The parent reports the block, even when no question comes.
- **`pr`**, with one of three states:
  - `opened` (stack): the child's PR opened;
  - `green` (stack): its checks and review passed;
  - `landed` (single-pr): the child landed on the integration branch.

A message delivered twice is harmless, as in LLP 0004.

**The wrap-up.** When the tree is finished, `ledger go <parent>` gives the
mode's wrap-up. In T3, the hook gives it to the parent's session in place of
`nothingToStartMessage`. A parent with no delivery gets today's message.

| delivery | finished when | the wrap-up |
|---|---|---|
| `stack` | every child is finished, or has its PR open and green | post the stack |
| `merged` | every child is finished | report the merged PRs, then the parent's finalize |
| `single-pr` | every child is finished | start the parent at verify; it reviews and opens one PR |

### `stack`

**A child.**

- **Recommended plan approval:** "Approve, open the PR", which sets autonomy
  `pr`, as today.
- **PR.** It opens its PR against its base branch. The description names the
  PR below it. Then it runs `gh stack link`.
- **PR watch.** It fixes failed checks and requested changes by going back
  to build, as today. When checks and review pass, it writes `pr green` and
  goes on watching. It never offers a merge, and nor does the session-start
  PR check: both say the merge is the operator's, bottom up, on GitHub.
  Once merged, the child becomes done and is retired, as today.

**Sync.** When the child below pushes or merges, the child above must
rebase. Its PR watch cannot tell it. T3 0.1.15 wakes a watch on checks,
comments, reviews, a conflict, a required rebase, and a merge or close
[observed]. A clean push to the branch below is none of these [inferred].
So a third kind of message record, `sync`, tells it:

- **Sent** by the CLI to the child directly above, once that child has
  started: by `ledger task pushed`, which a stack child runs after each push
  to its open PR, and by the retire of a merged stack child. It holds the
  new base branch and commit.
- **Address:** that child's `- thread:` and `- environment:` at send time,
  as `go <child>@<key> #sync:<id>`.
- **Outside T3,** or for a child with no thread, the `sync` stays pending
  in the store. The child applies it at its next `ledger go` or resume.
- **Guard:** `#sync:` joins LLP 0004's start markers, so no model sends one.
  The hook acts only on an id the store holds. A hook that does not know
  `#sync:` would read a plain resume, so the stack start check refuses it.
- **On arrival,** the child runs `git rebase --onto <new base> <old base
  commit>` in its own worktree, and records the new `- base:`. A code child
  goes back to verify, a docs child to review. Its pr stage then pushes with
  `--force-with-lease`, and runs `gh stack link` and `ledger task pushed`.
  So a move climbs the stack one child at a time.

A sync conflict blocks the child (see "Failures"). Each machine that runs a
stack child needs gh stack. The parent only posts the stack, and needs none.

**End state.** Once the stack is finished, the wrap-up checks every open
PR again, since a sync reruns CI. It also checks that each open PR's base
is the head of the branch below it, and sends a `sync` where it is not.
When every open PR is green and on its base, it posts the stack: the
PRs bottom up, each with its link, base and state, and that merging, bottom
up, is the operator's. Otherwise it waits for the next `green`.

### `merged`

**A new autonomy level: `merge`.** It comes after `pr`: commit, push, open
the PR, then merge once checks and review pass.

**Consent, once per parent.** The first `/ledger:go` of a `merged` parent
asks the operator one question, before any child starts:

> Merge each child of `<parent>` on its own, once its checks and review
> pass? It covers `a`, `b` and `c`.

- **"Merge on green":** each child named merges by itself.
- **"Ask for each merge":** the run goes on, and each merge asks the
  operator, as today.

It has no recommended option, so no agent answers it. Only LLP 0004's
typed, widget and clicked sources count, never a relayed answer. So a
`merged` parent that is itself a child gets consent only by a click.

`startTask` writes the answer on the parent, from the operator's choice
record. The model has no command that writes it:

```
- merge consent: <date> <child>@<key>, <child>@<key>, …
- merge consent: declined <date>
```

A declined consent is kept, so the question is asked once.

**The check is at merge time.** `ledger task gate merge` reads the parent's
current consent every time. It runs the merge without a question only when:

- the child's autonomy is `merge`;
- the consent names this child, with its repo, and the PR is the one the
  child recorded, in that repo, with the child's branch as its head;
- the parent is not retired;
- the child's review stage passed, and no review on GitHub asks for changes;
- the PR has at least one check, and all passed;
- GitHub requires no further review before the merge.

Otherwise it asks the operator, as today. Nothing trusts a stored autonomy
alone. The session-start PR check reaches a merge only through this gate.
Under any delivery, a PR with no checks has not passed. A child added after
the consent is not named, so its merge asks the operator.

**The merge rule** stays word for word: a merge question goes to the
operator. Under consent, none is asked: the operator answered at the start.

**A child.** A child the consent names is recommended "Approve, merge when
green", which sets autonomy `merge`; others, "Approve, open the PR". The PR
watch merges through the gate.

**End state.** When every child is finished, the wrap-up reports the
merged PRs: number, title and merge commit. Then the parent asks its own
finalize question: to the operator, or up the tree under a `started by`.

### `single-pr`

**The integration branch** is named after the parent. Whoever starts the
first child, in or out of T3, creates it from `origin/<default branch>` and
pushes it when missing. The parent records it as its `- branch:` and
`- base:`, gets no worktree yet, and stays in the backlog.

**A child.**

- **Recommended plan approval:** "Approve, land on `<parent>`", which sets
  autonomy `pr`.
- **Base:** `origin/<integration branch>`, as it is when the child starts.
- **Its pr stage lands instead of opening a PR.** `ledger task gate pr`
  never offers a PR of the child's own. Below autonomy `pr`, it asks before
  it lands. At `pr`, it gives the action `ledger task land`:
  1. It fetches. When the child's branch does not hold the integration
     branch, it rebases onto it.
  2. A rebase that moved the branch sends the child back to verify. Nothing
     lands that was not verified on top of the integration branch as it is.
  3. It pushes the child's head to the integration branch as a fast-forward.
     A rejected push means a sibling landed first, so it goes back to step 1.
  4. It records the landing on the child, `- landed: <branch> @ <commit>`,
     sets the child waiting, as an open PR would, and sends `pr landed`.

  Children may run in parallel. Step 3 keeps their landings in order. A
  landed child is delivered, so its dependents are due.

**Done comes from the merge (D15).** `land` never marks a child done. An
agent cannot make a task done, and D15 holds. When the parent's one PR
merges, every landed child becomes done, by the same rule as a merged PR.
Each retire then counts the branch as merged against the integration
branch, so the branch is deleted.

**The wrap-up.** When every child has landed, `go <parent>` starts the
parent itself as a work task. This is the amendment to LLP 0004:

1. It starts in place: in T3, in the parent's own thread; outside T3, in
   the session that typed it, as LLP 0004 "Where the work runs" allows. Its
   worktree is on the integration branch, and the parent claims it.
2. Plan, red and build count as done by the children. It starts at verify.
3. A review covers the whole diff against the default branch.
4. The pr stage opens one PR, at the parent's autonomy. Its PR watch works
   as for any task, and the operator merges.

**End state.** One PR, green, for the operator to merge.

**Two rules change, in the single-pr child:**

- **"A parent has no worktree"** (LLP 0001 §5, and task.md's "Never promote
  the parent task"). A single-pr parent has one from its wrap-up on.
- **"A parent only for work that ships as two or more PRs"**
  (notes/parent-tasks.md) gains "or as one PR, from the children of a
  `single-pr` parent". This is an operator rule, so the child proposes the
  text in its PR, and the operator approves it there.

### Failures

These rules hold for every child of a delivery parent, in a run or not.

| failure | what happens |
|---|---|
| a review fails | back to build, as today; after the third, blocked, and the operator is asked (LLP 0001 D22) |
| a subagent fails, times out or comes back empty; a command exits 6 | `ledger task block`, then the operator is asked |
| a conflict: in `land`, in a stack sync, or on a PR | `ledger task block`, then the conflict question |
| `gh pr merge` is refused | the operator is asked |

**Blocked first.** For a child of a delivery parent, the failure gate first
runs `ledger task block` with the reason, which writes the `blocked`
message. A conflict can reach a child with an open PR, so the state rules
let a waiting child of a delivery parent become blocked. No other can.

**The conflict question** follows the block. It has two options and no
recommended one, so the parent passes it on:

- **"Back to build":** the child resolves the conflict, then verify and
  review run again; a docs child, which has no verify, goes to review.
- **"Leave blocked":** nothing changes.

For these children, it replaces LLP 0001 D24's automatic return to build.

**Rule text.** Blocked first and the conflict question change the failure
gate in rules/10-operating-model.md and the conflict line of
`prWatchInstruction` (instructions.ts). These are operator rules, so the
child proposes the text in its PR, and the operator approves it there.

**The rest of the tree.** The parent's next tree run starts every child
that does not wait for the blocked one. In a stack, no child above it is
due. In `single-pr` and `merged`, the wrap-up waits too.

### The visualiser

**Delivery on the parent.**

- `BoardTask` gains `delivery` and `stage`, and `ledger list --json` and
  `ledger show` give both.
- A backlog task's panel shows a Delivery choice: None, One PR, PR stack,
  Auto-merge. It writes through the edit route. Once a child has started,
  it is disabled and says why.
- A parent's card, nest header, rows card and tree row show the mode as a
  pill: "One PR", "PR stack" or "Auto-merge".

**Split into sub-tasks.** A form in the Children section of a backlog
task's panel:

- It starts with 3 rows and takes up to 5, each a slug and a goal. Empty
  rows are skipped.
- Under a parent with no delivery, it offers a Delivery choice and a
  checkbox, "Each waits for the one above", and writes the delivery first.
  Under a parent with a delivery, it writes none, and its rows go after the
  last child, chained when the mode is stack.
- Each row is one create, in order, with `parent`, and with `after` when
  chained. A failed row stops the rest. The rows sent stay children, and
  the form keeps the rows not sent.

**Run tree.** A parent's run controls show "Run tree" in place of Start,
which copies `--on <machine>`; with `--on`, the hook skips the tree run
(runcontrol.ts, dispatch.ts) [observed]. Run tree calls LLP 0004's start
route, `POST /tasks/<repo>/<slug>/start`, for the parent. Until that route
ships, it copies `/ledger:go <parent>@<key>` with no `--on`.

For a `merged` parent with no consent, the start route returns `asks` with
the consent offer. The page shows it, and the click goes to LLP 0004's
`POST /offers/<id>`. With the copy fallback, the thread asks it.

**Compact child rows.** A nest's shape comes from the waits among its shown
children:

- **Parallel:** no child waits for another child of the nest.
- **Sequence:** in the parent's order, each child after the first waits for
  exactly the one before it, and for no other child of the nest.
- **Mixed:** anything else, and any nest with a child that is a nest.

Waits to or from tasks outside the parent do not change the shape. Rows
apply only when every child is in the parent's repo, since only those carry
a stage, a PR and a question. Otherwise the nest is drawn as today.

A parallel or sequence nest is one card with a row per child, in the
parent's order:

- **Header:** as `NestBox`'s, plus the delivery pill and a shape line, "3 in
  sequence" or "3 in parallel".
- **Row:** a number in a sequence, a bullet in a parallel set; a state mark
  in the card-state colour; the short name; the stage while the child works,
  else its status; its PR tag; and a "?" while a question is open.
- **Opening a task.** A click on a row selects that child, as a click on
  its card does. The selected child's row is marked.
- **Back to cards.** The toggle, "Show as cards", opens today's open nest,
  whose toggle then reads "Show as rows". The choice is page state.
- **Layout.** A rows card is a collapsed nest that still shows its
  children: their outside waits go to the card (`hiddenInto`).
- **Board.** A parent's board card shows the rows in place of its progress
  bar. The children keep their cards in the columns.

## Child tasks and build order

1. task-new-parent-after.
2. delivery-field.
3. compact-child-rows and parent-wrapup, in parallel.
4. delivery-merged, delivery-stack and delivery-single-pr, in any order.

Some wait for children of LLP 0004:

- **parent-wrapup** waits for parent-signal: its wakes are message records.
- **delivery-merged** waits for pick-failed-here-loop for consent through
  choice records, and for start-anywhere for the consent click.
- **Run tree's start route** waits for start-anywhere. Until then it copies.

Each child updates the parts of LLP 0000 it changes, and the LLP 0001
entries it replaces: §7's "Create" line, §5's parent without a worktree,
D24, and the §11 merge text.

**task-new-parent-after.** The flags on `task new` and `POST /tasks/<repo>`;
`addNewChild` as one write; task.md's tree step with the flags.

- `task new c --parent p` lists `c` last under `p`, with the next order.
- With `--after s`, `tree ready p` does not list `c` until `s` is done.
- `--after` without `--parent`, or naming a non-child, is refused. It, and
  a failed add or wait, leave no task `c`.
- The route gives the same results, and the page shows a refusal.

**delivery-field.** The field and `--delivery`; eligibility and the chain in
`task new`, `task edit` and every `tree` command; "delivered" and
"finished"; the start-path rules; `BoardTask`'s fields; the Delivery choice
and pill, the Split form and Run tree.

- `task edit p --delivery stack` writes the line, which reads back the
  same. `none` removes it, and any other value is refused. So is a task
  outside the backlog, or a parent with a started child.
- Each of the three commands refuses a child of another repo, an
  investigation or a nested parent under a delivery parent, and `single-pr`
  with a docs child or parent. So do `task edit --kind` and `tree add` when
  they would make one. Any delivery on an investigation is refused. `tree
  add` of a child that has left the backlog to a delivery parent is refused.
- Under a stack parent, a wait on a non-predecessor is refused, and `task
  new --parent` without `--after` goes after the last child. `tree order`
  rewrites the chain, and `tree remove` of a middle child links its
  neighbours. Once a child has started, both are refused.
- A stack child is not due while any child below it is blocked, even when
  its predecessor has an open PR.
- An abandoned child is finished, not delivered. Its dependents are not due.
- Each row of the due table, with its base, holds for `ledger go` outside
  T3.
- The Split form writes delivery only when the parent has none, and under a
  stack parent chains its rows after the last child.
- Run tree copies `/ledger:go <parent>@<key>` with no `--on`.
- With no delivery, every existing test passes unchanged.

**compact-child-rows.** The shape, the rows card and the toggle.

- The shape is right for fixtures with outside waits and a nested child.
- A parallel or sequence nest is one node with rows. A mixed nest, or one
  with a child of another repo, is drawn as today.
- The header shows the shape line and pill. Rows lead with a number or a
  bullet, and show stage, PR number and "?".
- A click on a row selects that child. The toggle works both ways. A
  child's outside wait is drawn to the card.
- On the board, the rows replace the progress bar; the children keep cards.

**parent-wrapup.** The slot rule; the finished result; the wrap-up step in
`ledger go <parent>`, and its stop for an abandon; the `blocked` and `pr`
messages; waiting to blocked; blocked first; the conflict question; the
T3-only line; the text of rules/10-operating-model.md and
`prWatchInstruction`.

- With `fleetParallel` 1 and one child waiting, the next due child starts.
- A child's failed subagent run, or an exit 6, blocks it and asks the
  operator. The `blocked` message reaches the parent, whose next run starts
  an independent child and not a dependent one.
- A waiting child of a delivery parent can become blocked, then gets the
  conflict question. Any other waiting task still cannot become blocked.
- The conflict question has the two options and no recommended one. After
  "Back to build", verify and review run again, or review alone for a docs
  child.
- In T3, the parent gets the mode's wrap-up in place of
  `nothingToStartMessage`. Outside T3, `ledger go p` with every child
  finished runs the same wrap-up, and `tree run` prints the T3-only line.
- With an abandoned child, the wrap-up asks the operator, and posts and
  opens nothing. A dependent of an abandoned child makes the run ask too.
- rules/10-operating-model.md, notes/review-verdicts.md and
  `prWatchInstruction` change, with the operator's approval in the PR.

**delivery-stack.** The start check; the plan approval; the PR base; no
merge offer; `gh stack link` in each child; `sync`, `ledger task pushed`,
the marker and the rebase; the stack wrap-up.

- A stack child refuses to start without `gh stack`, or where the hooks do
  not know `#sync:`, in and out of T3.
- A child's plan question recommends "Approve, open the PR". Neither the
  PR watch nor the session-start check offers a merge.
- Child 2 is due once child 1 is waiting. Its PR targets child 1's branch.
  After child 1 merges, child 2's base is the default branch.
- `ledger task pushed` by child 1, or its retire, sends child 2 a `sync`.
  A model's `#sync:` line is denied, and an id the store lacks does nothing.
- A real fixture with two worktrees: child 1 pushes, and child 2 rebases
  with `git rebase --onto` in its own worktree, verifies again, and pushes
  with `--force-with-lease`. A docs child goes back to review instead.
- A child runs `gh stack link` after it opens its PR and after a rebase. A
  fake `gh` records it. The parent runs no `gh stack`.
- The wrap-up posts only once every open PR is green after the last sync;
  a merged PR needs no `green`. A PR whose base is not the head below it
  gets a `sync` first.
- Outside T3, a pending `sync` is applied at the child's next `ledger go`.
- notes/stacked-prs.md says that a stack child rebases itself in place of
  the parent's `gh stack sync`, with the operator's approval in the PR.
- A sync conflict blocks the child and asks the conflict question.

**delivery-merged.** The `merge` level; consent, its line and its decline;
the merge-time check, used by the session-start check; no-check PRs; the
plan approval; the consent click through `POST /offers/<id>`; the wrap-up.

- The first run asks for consent before any child starts, and a declined
  consent is not asked again.
- A top-level `merged` parent takes a widget answer or a click. A `merged`
  parent that is itself a child takes only the click: a widget answer in
  the thread its question relays to is refused, and the refusal tells the
  operator to click Run tree on that parent.
- `gate merge` merges without a question only under all five conditions. A
  review stage not passed, a GitHub review that asks for changes, a removed
  consent, a retired parent, a PR other than the child's recorded one, or
  a review GitHub still requires each make it ask.
- The session-start check of a ready PR goes through the same gate. Under
  any delivery, a PR with no checks is not passed.
- The plan question recommends "Approve, merge when green" only to a child
  the consent names. A merge question sent to the parent goes to the
  operator.
- The wrap-up lists the merged PRs, then asks the parent's finalize.

**delivery-single-pr.** The integration branch; the child base; the plan
approval; `gate pr` at every autonomy; `ledger task land`, its record and
`pr landed`; done on the parent's merge; retire against the integration
branch; the parent's start at verify (the LLP 0004 amendment); the rules.

- `ledger go` of the first child, outside T3, creates and pushes the
  integration branch. The parent stays in the backlog.
- The plan question recommends "Approve, land on `<parent>`". `gate pr`
  never offers a PR of the child's own. Below autonomy `pr`, it asks before
  it lands. At `pr`, it gives `ledger task land`.
- `land` does not push a branch that a rebase moved until verify passes
  again. It records the landing, and the child is waiting, not done:
  `checkPrLink` (states.ts) takes the land record in place of a PR link. Its
  `pr landed` wakes the parent, whose next run starts the dependents.
- Of two children landing at once, the second rebases, verifies again, and
  lands.
- When the parent's PR merges, every landed child becomes done, and its
  retire deletes its branch.
- With every child landed, `go p`, in p's thread or outside T3, starts p in
  place at verify, on the integration branch. Its PR targets the default
  branch.
- notes/parent-tasks.md, task.md and LLP 0001 §5 change, with the
  operator's approval in the PR.

### Left to the children

Each of these is an acceptance criterion of its child, not a decision here.

- **delivery-field:** mixed versions. `validateRecord` refuses unknown
  fields (record.ts) [observed], so every machine must run the new ledger
  before a task sets `delivery`.
- **delivery-merged:** the same for `- merge consent:` and autonomy `merge`,
  since `autonomyOf` (gates.ts) fails on an unknown level [observed]. Two
  children merging at once. Consent read from a store that is behind. A
  consent offer that expires while the run waits.
- **delivery-single-pr:** the same for `- landed:`. Two lands racing. A
  crash between push and land record. A wrap-up that stops halfway. An
  integration branch changed by hand, or deleted when the parent's PR
  merges, before the children retire.
- **parent-wrapup:** mixed versions for `blocked`, `pr` and waiting to
  blocked. A message twice or out of order. A child blocked and unblocked
  before the parent runs. A parent thread that is gone.
- **delivery-stack:** how the start check knows the hooks and the CLI read
  `#sync:`, the `sync` record and `ledger task pushed`. A
  stale `green` after a sync reruns CI. A `sync` that reaches a child
  mid-build, or races its push. A crash before `ledger task pushed`.
- **task-new-parent-after:** a crash between the writes of one create, and a
  parent on another machine.
- **compact-child-rows:** a child that moves in or out of the nest while
  selected, and the height of 30 rows.
- **Each child** names a check, run before and after, for each part of
  today's behaviour that it keeps for a parent with no delivery.

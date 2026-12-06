---
description: Work through the child tasks of a parent task in T3. Each child task that can start runs in its own T3 thread, up to a limit at a time. Questions in those threads that have a recommended option are answered with it and logged in the parent ledger; the others come to the operator. The agent runs it when the operator asks for a fleet on a parent task, or does a `/ledger:go` of a parent task with several child tasks ready, and when its thread is woken because a child task was retired.
argument-hint: <parent>
---

The parent task: `$ARGUMENTS`. With no argument, ask
`❓ Which parent task should /ledger-t3:fleet run?` and stop.

This command needs the T3 tools `t3_thread_launch`, `t3_thread_wait`,
`t3_thread_read` and `t3_pending_request`. Load them with ToolSearch. When
one is missing, say in one line that `/ledger-t3:fleet` runs only in T3, and
stop.

The limit is `fleetParallel` in `~/.claude/ledger-settings.json`: a whole
number of at least 1. When the file or the key is missing, or the value is
anything else, the limit is 2; say so once when the value is invalid.

Run every `ledger` command in this file one at a time, never in parallel:
they write the shared task list. Never run one again on your own after it
fails, and never add `--force` or `--take-over` to one.

When one exits 6, a person must act first: ask the operator with
AskUserQuestion, with the command and its error in the question, and two
options, none marked "(Recommended)":
- "I fixed it": the operator did what the error asks. Run the command again.
- "Stop": start no more children. Report as section 5 says, then stop this
  run of the command. A later run picks up the threads already started.

Steps 2 and 3 of section 2 ask their own questions.

## 1. Find the threads

The parent ledger also records the thread that runs this command, as a note
`fleet thread <thread id>`, which may end with `environment <environment id>`;
the latest such note counts. This thread's id
is in `$T3CODE_THREAD_ID`. Read the notes with `ledger show <parent>`. When
the latest one names another thread, call `t3_thread_read` with that thread
id and `limit` 1. When its `activeRunId` is not null, that thread runs this
command already: tell the operator its link in one line, and stop. When the
latest note does not name this thread, call `t3_environment_links` and take
its `environmentId`, the id of this machine, then record the thread:
`ledger notes note --task <parent> "fleet thread $T3CODE_THREAD_ID environment <environment id>"`.
When that call fails, record `"fleet thread $T3CODE_THREAD_ID"` instead.
Retiring a child task then prints a line that wakes this thread, and a
child that asks a question wakes it too, even from another machine.

The parent ledger records each thread this command started, as a note
`fleet started <child> in thread <thread id>`. Read them with
`ledger show <parent>` and make a list: child slug, its repo's main
checkout, thread id. Leave out each child whose `children[].status` in
`ledger tree show <parent> --json` is `retired`. A later run of this command
picks the same threads up this way.

Notes `fleet dispatched <child>@<key> to <host> in thread <thread id>`
name threads on other machines. Leave them out of the list, as this command
does not watch them. Keep each such child that is not retired in a second
list, the dispatched list, with the repo `<key>` its note names. It still runs,
so section 2 checks new children against it for overlap. A note
`fleet dispatched <child> to <host> in thread <thread id>`, with no
`@<key>`, as an earlier version of this command wrote it, counts as
dispatched too for that child of this parent; its overlap check reads the
child in the `main` that `ledger tree show <parent> --json` gives it.

`ledger tree show <parent> --json` lists only the parent's own children, not
theirs, and no `ledger tree` command lists those. A note can name a
grandchild, as a chain in section 2 can end below a child. For a child of a
note that `children[]` does not list, this section cannot tell whether it is
retired, or read its `main`: keep it in its list, and tell the operator once
which children those are, and that this run does not check them.

A note `fleet dispatching <child>@<key> to <host>` is written just before
the launch. When `fleet dispatching <child>@<key> to <host>` is the latest
note for that child, put that child in the dispatched list, and never
launch it again on your own. A thread may have started on `<host>` or not,
so tell the operator once that its launch result is unknown, with the
child and `<host>`. When they say it does not run there, record
`ledger notes note --task <parent> 'fleet dispatch failed <child>@<key> on <host>'`,
so that a later run starts it.

## 2. Start what can start

Run `ledger tree ready <parent> --json`. Each chain in `ready` runs from the
parent down to one child task that can start now; its last entry is the
child, with `slug` and `main`. Each chain in `running` names a child task
already started. `blocked` names each child task that waits for another.

Before you choose what to start, count toward the limit each chain in
`running`, and each child in the dispatched list that no chain in `running`
names: that child runs or is starting on another machine. Then, while that
count plus the children started or dispatched in this step is below the
limit, take the next chain in `ready`, in order. Skip a chain whose child is
in the dispatched list: do not start it again.

1. Read the goal of the new child task with `ledger show <slug>`, run in its
   `main`, and the goal of each child task in the list the same way. Read
   the goal of each child in the dispatched list with
   `ledger show <slug> --repo <key>`, with the key its note names. When the new one names the same files or
   the same part of the code as one of them, do not start it. Tell the
   operator both slugs and what they share, once per run of this command,
   and go to the next chain.
2. Run `ledger dispatch pick <slug> --repo <main> --json` on its own, not
   in a pipe: the plugin hook reads its output. It picks the machine to
   start the child on.
   - When it exits non-zero, `pick` is null, or `pick.here` is true, go on
     with step 3 here.
   - When `ask` is false, start the child on `pick.host`, as the next
     paragraph says.
   - Otherwise, ask the operator with AskUserQuestion, with the slug in the
     question, as the hook takes only an answer to a question that names it:
     `Start <slug> on <host>? Running threads: <n> there, <m> here.` `<n>`
     is `busy` of the entry in `candidates` whose `host` is `pick.host`.
     `<m>` is `busy` of the entry whose `here` is true. Offer three options:
     - "Start on <host> (Recommended)": start the child on `pick.host`, as
       the next paragraph says.
     - "Start here": go on with step 3 here.
     - "Skip <slug>": start nothing for it in this run of the command. Go to
       the next chain.

   To start the child on `pick.host`, do not run `ledger go` or
   `ledger task release`. Here `<slug>` and `<key>` are `task.slug` and
   `task.key` of the pick: the task it picked the machine for, and the key
   of its repo, which names the repo on every machine. First record
   the launch on one line:
   `ledger notes note --task <parent> 'fleet dispatching <slug>@<key> to <host>'`
   When that fails, launch nothing for this child, and go to the next chain.
   Then call `t3_thread_launch` with these arguments, from the pick:
   `{environmentId: pick.environmentId, projectId: pick.projectId,
   title: <slug>, modelSelection: {instanceId: pick.provider, model:
   pick.model}, runtimeMode: pick.runtimeMode,
   message: "/ledger:go <slug>@<key> --here"}`. The `--here` keeps that
   machine from picking a machine again, and `@<key>` makes it start the
   task of this repo, not one of another repo with the same slug. The plugin
   hook refuses this launch unless the operator picked "Start on <host>" for
   this pick, or `ask` was false, so launch right after that answer, or
   right after the note.
   When the plugin hook refuses the launch, no thread started: record
   `ledger notes note --task <parent> 'fleet dispatch failed <slug>@<key> on <host>'`,
   tell the operator the slug, the host and the refusal, and go to the next
   chain. When `t3_thread_launch` returns any other error, such as a timeout
   or a lost connection, write no note: a thread may have started there.
   The `fleet dispatching` note stays the latest, so the child is in the
   dispatched list and is never launched again on its own. Tell the
   operator the slug, the host, the error and "launch result unknown", and
   go to the next chain. When the launch succeeds, record it on one line:
   `ledger notes note --task <parent> 'fleet dispatched <slug>@<key> to <host> in thread <thread id>'`
   It counts toward the limit. Add it to the dispatched list, not to the
   list: this command does not watch threads on other machines, but the
   child still runs, so step 1 checks later children against it. Go to the
   next chain.
3. Run `ledger go <slug> --repo <main> --json`. Never pass `--take-over` or
   `--force`, and never run it again on your own.
   When it exits non-zero, start nothing for this child. Exit 6 means a
   person must act first: ask the operator with AskUserQuestion, with the
   slug and the error in the question, and three options, none marked
   "(Recommended)":
   - "I fixed it": the operator did what the error asks. Run this step
     again for this child.
   - "Skip <slug>": start nothing for it in this run of the command. Go to
     the next chain.
   - "Stop": start no more children in this run of the command. Go on
     with section 3 for the threads already in the list.

   For any other exit, tell the operator the slug and the error, and go to
   the next chain.
4. Read `worktree` from its output. Run
   `ledger task release <slug>@<main> --session $CLAUDE_CODE_SESSION_ID`, so
   the new thread can claim the task itself.
5. Call `t3_thread_launch` with `title` the slug, `message` `go <slug>`, and
   `workspaceStrategy` `{type: "existing_worktree", worktreePath: <worktree>}`.
6. Add the thread to the list, and record it on one line:
   `ledger notes note --task <parent> 'fleet started <slug> in thread <thread id>'`

A running child task with no thread in the list, and not in the dispatched
list, was started by hand. Do not watch it; name it once in the first report.

## 3. Wait in rounds

While any child thread runs, keep one scheduled wake for this thread, in
case no other wake comes. Read the parent ledger's latest note
`fleet wake <scheduled task id> thread <thread id>`. When its thread is this
thread, `$T3CODE_THREAD_ID`, call `schedule_task` with that
`scheduledTaskId` and `enabled: true`. When it names another thread, or has
no thread, call `schedule_task` with its `scheduledTaskId` and
`enabled: false`, as that wake would run in the other thread. Then make a new
one. To make one, call `schedule_task` with
`schedule: {type: "interval", everyMs: 1200000}`, `bindToCurrentThread: true`
and the prompt `/ledger-t3:fleet <parent>`, then record the id it returns:
`ledger notes note --task <parent> "fleet wake <scheduled task id> thread $T3CODE_THREAD_ID"`.

`t3_thread_wait` returns when a run ends, not when a thread asks a question.
So wait in rounds. A thread set aside for a permission prompt may still be
working, so each round treats it as in steps 1 to 3 below: answer what it
asks, and take it back when it asks or its newest item moves. For each
other thread in the list that is not set aside:

1. Call `t3_thread_wait` with `timeoutMs` 60000.
2. Call `t3_pending_request` with `action: "list"` and the thread id. For
   each request id, call it with `action: "read"`, then answer it as
   section 4 says.
3. Call `t3_thread_read` with `limit` 1, and note the position of its newest
   item.
4. When the run has ended and no question is pending: if this child's
   `children[].status` in `ledger tree show <parent> --json` is `retired`, drop the
   thread from the list, run section 2 again, as a child task that waited
   for it may start now, and go on with the rounds. Otherwise the thread waits for a
   person, such as a review or a merge: set it aside and tell the operator,
   in two lines, what it waits for.
5. When the run has not ended, no question is pending, and the newest item
   has not moved for three rounds in a row, the thread may wait on a
   permission prompt, which `t3_pending_request` cannot answer, or still be
   in a long command. Set it aside and tell the operator the thread's link.

Go to section 5 when every thread in the list is set aside, and either none
is set aside for a permission prompt or ten rounds in a row changed nothing.

## 4. Answer or ask

A request holds one or more questions. `read` gives each question its
`id`, its options and whether it is multi-select.

A wake whose message says a child "asks a question" names that child: find
its thread in the list, read its pending question with `t3_pending_request`,
and answer it as below. For a child in the dispatched list, use the thread
its `fleet dispatched` note names, and pass the `environmentId` that
`t3_environment_links` gives that note's `<host>` to each T3 call for it.

- First read that thread's newest items with `t3_thread_read`, back to the
  last answer you gave it. When one shows a command that exited 6, or says a
  person must act first, ask the operator, as the third point says, even
  when every question has a recommended option. Do the same for a question
  with an option "Start here", or one whose label starts with "Start on ":
  it asks where to start a task, and the hook in that thread takes any
  answer to it as the operator's pick of the machine, so never answer it
  yourself.
- Otherwise, answer by yourself only when each question has a recommended
  option: one whose label ends with "(Recommended)". A single-select
  question takes that one label. A multi-select question takes every recommended label,
  joined with ", ". Call `t3_pending_request` with `action: "respond"` and
  `answers` mapping each question's `id` to its value.
- Otherwise, ask the operator with AskUserQuestion. Put the child slug and
  a one-line summary of what that thread is doing in the question text, and
  offer the same options. Answer the thread with the operator's pick, or
  with the operator's own text when they typed one.
- Never type your own text as an answer. Never answer a question the
  thread did not ask.
- Log each answer on one line, with the question cut to its first sentence,
  ending ` (operator)` when the operator chose:
  `ledger notes note --task <parent> 'fleet answered <child>: <question> -> <value>'`
  Write each single quote in the question or the value as `'\''`.

## 5. Report and stop

After each round in which something changed, and before you stop, write the
operator one short report: for each child task, one line with its status
and thread link. Mark a finished child with 🟢, a child that waits for the
operator with 🟡, and a child whose thread failed with 🔴. A child still
working gets the word `running` and no mark. A dispatched child gets one
line in each report, with `dispatched on <host>`, its thread link and no
mark. A child whose latest note is `fleet dispatching` gets 🟡 and
`launch result unknown on <host>`.

Stop when no thread is left to watch, or every thread waits for a person.
When no child thread runs any more, pause the scheduled wake first:
`schedule_task` with the `scheduledTaskId` of the latest `fleet wake` note
and `enabled: false`.
When children are still waiting, say which, and what for: a set-aside
thread, a task in `blocked`, or a child held back because it overlaps
another that runs, here or on another machine. End with
one line: retiring a child task, or a child asking a question, wakes this
thread, and so does a scheduled wake every 20 minutes while a child runs;
this thread then answers or starts what can start next.

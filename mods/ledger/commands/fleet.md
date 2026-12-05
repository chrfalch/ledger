---
description: Work through the child tasks of a parent task in T3. Each child task that can start runs in its own T3 thread, up to a limit at a time. Questions in those threads that have a recommended option are answered with it and logged in the parent ledger; the others come to the operator. The agent runs it when the operator asks for a fleet on a parent task, or does a `/ledger:go` of a parent task with several child tasks ready, and when its thread is woken because a child task was retired.
argument-hint: <parent>
---

The parent task: `$ARGUMENTS`. With no argument, ask
`❓ Which parent task should /ledger:fleet run?` and stop.

This command needs the T3 tools `t3_thread_launch`, `t3_thread_wait`,
`t3_thread_read` and `t3_pending_request`. Load them with ToolSearch. When
one is missing, say in one line that `/ledger:fleet` runs only in T3, and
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
`fleet thread <thread id>`; the latest such note counts. This thread's id
is in `$T3CODE_THREAD_ID`. Read the notes with `ledger show <parent>`. When
the latest one names another thread, call `t3_thread_read` with that thread
id and `limit` 1. When its `activeRunId` is not null, that thread runs this
command already: tell the operator its link in one line, and stop. When the
latest note does not name this thread, record it:
`ledger notes note --task <parent> "fleet thread $T3CODE_THREAD_ID"`.
Retiring a child task then prints a line that wakes this thread.

The parent ledger records each thread this command started, as a note
`fleet started <child> in thread <thread id>`. Read them with
`ledger show <parent>` and make a list: child slug, its repo's main
checkout, thread id. Leave out each child whose `mark.kind` in
`ledger tree show <parent> --json` is `retired`. A later run of this command
picks the same threads up this way. Notes `fleet dispatched <child> ...`
name threads on other machines. Leave them out of the list.

## 2. Start what can start

Run `ledger tree ready <parent> --json`. Each chain in `ready` runs from the
parent down to one child task that can start now; its last entry is the
child, with `slug` and `main`. Each chain in `running` names a child task
already started. `blocked` names each child task that waits for another.

While the number of chains in `running` plus the children started or
dispatched in this step is below the limit, take the next chain in `ready`, in order:

1. Read the goal of the new child task with `ledger show <slug>`, run in its
   `main`, and the goal of each child task in the list the same way. When
   the new one names the same files or the same part of the code as one in
   the list, do not start it. Tell the operator both slugs and what they
   share, once per run of this command, and go to the next chain.
2. Run `ledger dispatch pick <slug> --repo <main> --json`, which picks the
   machine to start the child on.
   - When it exits non-zero, `pick` is null, or `pick.here` is true, go on
     with step 3 here.
   - When `ask` is false, start the child on `pick.host`, as the next
     paragraph says.
   - When `ask` is true, ask the operator with AskUserQuestion:
     `Start <slug> on <host>? Running threads: <n> there, <m> here.` `<n>`
     is `busy` of the entry in `candidates` whose `host` is `pick.host`.
     `<m>` is `busy` of the entry whose `here` is true. Offer three options:
     - "Start on <host> (Recommended)": start the child on `pick.host`, as
       the next paragraph says.
     - "Start here": go on with step 3 here.
     - "Skip <slug>": start nothing for it in this run of the command. Go to
       the next chain.

   To start the child on `pick.host`, do not run `ledger go` or
   `ledger task release`. Call `t3_thread_launch` with these arguments, from
   the pick:
   `{environmentId: pick.environmentId, projectId: pick.projectId,
   title: <slug>, modelSelection: {instanceId: pick.provider, model:
   pick.model}, runtimeMode: pick.runtimeMode, message: "go <slug>"}`.
   When the launch fails, tell the operator the slug, the host and the
   error, start nothing for it, and go to the next chain. Otherwise record
   it on one line:
   `ledger notes note --task <parent> "fleet dispatched <slug> to <host> in thread <thread id>"`
   It counts toward the limit, but do not add it to the list: this command
   does not watch threads on other machines. Go to the next chain.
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
   `ledger notes note --task <parent> "fleet started <slug> in thread <thread id>"`

A running child task with no thread in the list and no `fleet dispatched`
note was started by hand. Do not watch it; name it once in the first report.

## 3. Wait in rounds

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
   `mark.kind` in `ledger tree show <parent> --json` is `retired`, drop the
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

- First read that thread's newest items with `t3_thread_read`, back to the
  last answer you gave it. When one shows a command that exited 6, or says a
  person must act first, ask the operator, as the third point says, even
  when every question has a recommended option.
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
  `ledger notes note --task <parent> "fleet answered <child>: <question> -> <value>"`

## 5. Report and stop

After each round in which something changed, and before you stop, write the
operator one short report: for each child task, one line with its status
and thread link. Mark a finished child with 🟢, a child that waits for the
operator with 🟡, and a child whose thread failed with 🔴. A child still
working gets the word `running` and no mark. A dispatched child gets one
line in each report, with `dispatched on <host>`, its thread link and no
mark.

Stop when no thread is left to watch, or every thread waits for a person.
When children are still waiting, say which, and what for: a set-aside
thread, a task in `blocked`, or a child held back because it overlaps
another. End with
one line: retiring a child task wakes this thread, which then starts what
can start next.

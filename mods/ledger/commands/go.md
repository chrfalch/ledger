---
description: Write the latest results to this task's ledger, clear the session, and continue in the task named <slug>. When no task has that name, it first makes a new task with a goal from this conversation. A backlog task of this repository first gets its own git worktree and branch, with its packages installed. A parent task continues in its first child task not yet started. A child task in another repository is promoted there, and the session stays here.
argument-hint: <slug>
---

The ledger hook replaces the argument with two or more lines:

```
$ARGUMENTS
```

- `task:` is the slug of the task to switch to. Do not start that
  task in this session: the next session does.
- `ledger:` is this session's task as `ledger notes --task` takes it, or
  `none`.
- `held:`, when present, means another session holds a live claim on that
  task: `session <id> since <time>, active <time>`. Nothing was started, and
  the session does not clear.
- `needs-operator:`, when present, is why `ledger go` stopped until a person
  acts; it exited 6. Nothing was started, and the session does not clear.
- `retry:`, when present, is the exact command that runs this `/ledger:go`
  again after a `needs-operator:` stop.
- `dispatch:`, when present, names another machine that suits the backlog
  task better than this one, with how many threads run there and here:
  `<machine> (running threads: <n> there, <n> here)`. Nothing was started,
  and the session does not clear.
- `new:`, when present, means no task has the `task:` slug yet. Make it first,
  as the next section says.
- `parked:`, when present, is the date and reason the task was parked. The
  hook has already removed the marker from that task's ledger.
- `parent:`, when present, is the slug of that task's parent task.
- `children:`, when present, lists that task's child tasks, each with its
  status.
- `promoted:`, when present, is the absolute path of the worktree the hook
  just made for a backlog task. That task's ledger is already in it.
- `picked:`, when present, means the argument named a parent task. The hook
  picked its first child task not yet started; the line runs from that parent
  task down to the `task:` value.
- `marked:`, when present, names the ledger in which the hook just marked the
  task started under `## Children`.
- Each `warning:` line says what the hook could not do.
- `continue: typed`, when present, means the new session cannot start by
  itself. The line under it is the hook's instruction for queuing the new
  session. Follow it as ledger step 4 below says: the step that ends your
  reply.

If there is a `held:` line, change no files and skip the rest of this command.
Ask the operator with AskUserQuestion what to do. Name the task, the session
that holds it, when it claimed the task and when it was last active. Give
three options:

1. "Take over", described as ending the other session's claim. If picked, run
   `/ledger:go <task> --take-over`, where `<task>` is the `task:` value.
2. "Pick another task". If picked, list this repo's tasks, ask which one to
   continue, and run `/ledger:go` with the slug the operator picks.
3. "Stop", described as changing nothing. If picked, say that nothing changed.

Offer "Stop", not "Close": /ledger:close would write a ledger that the other
session owns.

If there is a `needs-operator:` line, change no files and skip the rest of
this command. Do not run `/ledger:go` or `ledger go` again, and do not add
`--force`, `--revive` or `--take-over`: only a person can clear the cause.
Put the line's text in your reply, and ask the operator with
AskUserQuestion what to do. Name the task and the cause. Give three options,
none of them marked "(Recommended)", so that no one answers in the
operator's place:

1. "I fixed it", described as the operator having done what the text asks.
   If picked, run the `retry:` command once. With no `retry:` line, run
   `/ledger:go <task>` once, where `<task>` is the `task:` value.
2. "Pick another task". If picked, list this repo's tasks, ask which one to
   continue, and run `/ledger:go` with the slug the operator picks.
3. "Stop", described as changing nothing. If picked, say that nothing
   changed.

A clone that failed is such a cause. When this machine has no checkout of the
task's repo, `ledger go` clones it, and exits 6 when git cannot clone. The
line then holds the end of git's error. Do not clone it yourself, and do not
retry: ask the operator as above. When the repo cannot be cloned at all, the
exit is 3, not 6: the repo has no remote, or the folder to clone into holds
something else. Its message says what to do.

If there is a `dispatch:` line, change no files and skip the rest of this
command. Ask the operator with AskUserQuestion where to start the task. Name
the task, the machine, and the running threads there and here. Give three
options, where `<machine>` is the machine the line names and `<task>` is the
`task:` value:

1. "Start on <machine> (Recommended)", described as starting the task in a
   new T3 thread on that machine, while this session stays as it is. If
   picked, run `/ledger:go <task> --dispatch`, and give the reply's link to
   the new thread.
2. "Start here", described as starting the task in this session as usual. If
   picked, run `/ledger:go <task> --here`.
3. "Close", described as starting nothing. If picked, say that nothing
   changed, and stop.

Run `--dispatch` or `--here` only for the option the operator picked: the
hook refuses any other.

If there is a `new:` line, make the task in this turn with these new-task
steps, before anything else. Its ledger is not this session's ledger, so the
ledger steps below still apply.

1. If this conversation does not show what the task is, make nothing and
   write nothing. Ask the operator in one line what the task is, say that the
   session was not cleared, and stop.
2. Write a one-paragraph goal from this conversation. State the problem first,
   then what done looks like.
3. Check the task repo for `llp/`. If it exists, read its file names and
   `llp/current/` if present; `llp/current/` is background only. Read the
   titles of the likely documents. Pick the LLPs the task touches. Each number
   must name a file directly in `llp/`, as `llp/<number>-*.md`. If none match,
   pick nothing.
4. Run `bin/ledger` from the ledger repo. The repo is two directories above
   the real path of `~/.claude/rules/10-operating-model.md`. `<slug>` is the
   `task:` value. Put the goal in single quotes, and write each `'` inside it
   as `'\''`:

   ```bash
   f=~/.claude/rules/10-operating-model.md
   while [ -L "$f" ]; do
     l=$(readlink "$f")
     case "$l" in /*) f="$l" ;; *) f="$(dirname "$f")/$l" ;; esac
   done
   "$(cd -P "$(dirname "$f")/.." && pwd)/bin/ledger" task new <slug> --kind <kind> --goal '<goal>'
   ```

   If new-task step 3 picked LLPs, add `--design-refs` with their numbers,
   comma-separated, such as `--design-refs 3,12`. The script writes them on
   the `- design refs:` line of the new ledger.

   Pick the kind of task from the goal, and always add `--kind` with it.
   Use `docs` when the work changes only documentation. Use `investigation`
   when the result is a report or an answer, with no code change. Use `code`
   for anything else. The kind sets the stages the task goes through.
5. Run the same `bin/ledger` as `bin/ledger go <slug>`, with nothing else. It
   makes the worktree and branch, installs the packages when the repo has a
   lockfile, and claims the task for this session. Do not move this session
   into the worktree: the next session does.
6. If `ledger task new` fails, nothing was made. Reply with its error and stop:
   the session does not clear. If only `ledger go` fails with an exit other
   than 6, the backlog ledger exists, so the session still clears, and the
   next session tries to start it again. Then still do the ledger steps, and
   put the error in your reply.
   If `ledger go` exits 5, only the package install failed: the worktree and
   its ledger exist. Put the error in your reply, and say that running
   `/ledger:go <slug>` again installs the packages.
   If `ledger task new` or `ledger go` exits 6, a person must act first: stop
   the new-task steps there. Do not run either command again in this turn,
   and do not add `--force`, `--revive` or `--take-over`. Put its message in
   your reply, and ask the operator what to do with AskUserQuestion before
   the ledger steps. Offer the three options of the `needs-operator:` line
   above, with the labels "I fixed it", "Pick another task" and "Stop", none
   marked "(Recommended)". That question keeps the session from clearing, so
   nothing starts the task before the operator answers.
7. If `ledger:` is not `none` and `ledger task new` printed no `noted` line,
   add one decision that names the new task to that ledger, with
   `ledger notes decide`, together with the ledger steps below. A `noted`
   line means the script already wrote that decision.

If `ledger:` is `none`, this session has no task ledger. Write nothing, do not
create one, and only do ledger step 4. Otherwise, update the ledger of that
task with these ledger steps. `<task>` in them is the `ledger:` value:

1. Read the ledger with `ledger show` in this session's folder. Change it with
   `ledger notes <command> --task <task>`, one item per command;
   `ledger notes --help` lists the commands. Never edit the files of the
   ledger store. The examples below leave out
   `--task <task>`; add it to each.
2. Write facts, not narrative:
   - the status of each plan step: `ledger notes step <n> --status <status>`;
   - each subagent's structured report, not its transcript: save it under
     `.claude/evidence/` in the worktree, then
     `ledger notes report --step <n> --file <path>`;
   - each decision, with its reason:
     `ledger notes decide "<decision>" --because "<reason>" --tag <tag>`;
   - the exact next step: `ledger notes next "<one action>"`. A later
     session starts from it, so make it something a fresh session can act
     on without this conversation.
   Add plan steps, constraints, questions and notes with
   `ledger notes plan add`, `constraint`, `question` and `note`.
3. Roll each finished step into one line:
   `ledger notes step <n> --note "<one line>"`. Keep the ledger under about 4k
   tokens.
4. After an exit 6 in new-task step 6, queue nothing, and end your reply with
   one line saying whether the ledger is updated (or that there is none), and
   that the session was not cleared, so that the operator can act first.

   Otherwise, if the argument block holds a `continue: typed` line, follow its
   instruction: queue the new session. Call `mcp__t3-code__t3_thread_list`
   and take its `currentThreadId`. As the last tool call of this turn, call
   `mcp__t3-code__t3_thread_send` with that `threadId`, `message` exactly
   `go ` followed by the `task:` value, `mode` `queue` and `freshContext`
   `true`. Then end your reply with one line saying whether the ledger is
   updated (or that there is none), and that the task continues in a fresh
   session of this thread by itself, so the operator types nothing. If
   either tool is missing, or either call fails, the last line instead says
   the session clears after this turn, and that the operator then types `go`
   followed by the `task:` value, to continue.

   Otherwise, end your reply with one line saying whether the ledger is
   updated (or that there is none), that the session clears automatically
   after this turn, and that the new session then continues by itself in the
   task that the `task:` value names, so the operator types nothing. Do not
   show `go <task>` or any other command for the operator to type.

   In each case, do not ask the operator to run `/clear`. If
   there is a `new:` line, add one line
   before that last line: the task was made, and its worktree is at the path on the
   `worktree` line that `ledger go` printed. If `ledger go` failed with any
   exit but 5, say instead that the task is in the backlog. After exit 6, also
   say that the operator must act before it can start. If there is a `parked:` line, add
   one line before it: the task was parked on that date, the reason, and that it is no
   longer parked. If there is a `parent:` line, add one line before it that
   names the parent task. If there is a `children:` line, add one line before
   it that lists the child tasks with their status, as given. If there is a
   `promoted:` line, add one line before the final line: the backlog task was
   promoted, and its worktree is at that path. If there is a `picked:` line,
   add one line before the final line that names the picked task and the
   parent task the argument named. Add each `warning:` line before the final
   line, as given.

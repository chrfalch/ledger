---
description: Write this task's ledger, clear the session and continue in task <slug>, first making it from this conversation if no task has that name. A backlog task first gets its worktree, branch and packages; a parent continues in its next unstarted child; a child in another repo is promoted there, and this session stays.
argument-hint: <slug> [--new-thread]
---

`--new-thread` asks for the task to start in a new session, on the machine
best suited to it. Another plugin does that, and then this text does not run.
When the pick is this machine, that plugin runs `ledger task start`. It opens
the task's work thread itself, or goes on in this session when this session
already sits in the task's checkout and holds no task. When the pick is
another machine, the plugin starts a new session there. Without such a
plugin, the switch goes on here, as below.

`--on <machine>`, which only the operator types, asks another plugin to
start the task in a new session on that machine. For an active task on this
machine, that plugin first moves it there with `ledger task move`. Its
message then starts with `Moved <task> from <this machine> to <machine>`, or
says the task was moved there already. The plugin shows that message
itself, and this text does not run. A new session can be reported as
started and still never run. If the operator says no session for the task
showed up on that machine, tell them to open one there and type
`/ledger:go <task>`. The task's record already names that machine, so that
does the same.

The ledger hook replaces the argument with two or more lines:

```
$ARGUMENTS
```

The lines in the hook's code block are the instructions to follow and win
over the raw command arguments.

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
- `new:`, when present, means no task has the `task:` slug yet. Make and
  start it first, as the next section says.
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
- `continue: typed`, when present, means nothing clears the session or
  sends `go` by itself. An instruction under that line may start the new
  session; otherwise the operator runs `/clear`, then types `go` followed by
  the `task:` value. Each line under it is an instruction for the end of
  your reply.
  Follow them as ledger step 4 below says: the step that ends your reply.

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

A requirement this machine fails is such a cause too: the task's
`- requires:` line names an Xcode this machine lacks. The line names the
hosts that meet it. So is a `- requires:` line that does not read. Do not
change or remove the `- requires:` line to get past it: ask the operator as
above.

If there is a `new:` line, make and start the task in this turn with these
new-task steps, before anything else. Its ledger is not this session's
ledger, so the ledger steps below still apply.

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
   "$(cd -P "$(dirname "$f")/.." && pwd)/bin/ledger" task start --new --slug <slug> --kind <kind> --goal '<goal>'
   ```

   If new-task step 3 picked LLPs, add `--design-refs` with their numbers,
   comma-separated, such as `--design-refs 3,12`. The script writes them on
   the `- design refs:` line of the new ledger.

   Add `--repo` only when the operator named the task's project, with the
   name they used, such as `--repo api` or `--repo github.com/acme/api`.
   Never pass a path: the repo goes by its name, not by this session's
   folder. Add `--label` once for each label the operator gave the task.

   Pick the kind of task from the goal, and always add `--kind` with it.
   Use `docs` when the work changes only documentation. Use `investigation`
   when the result is a report or an answer, with no code change. Use `code`
   for anything else. The kind sets the stages the task goes through.
5. The script writes the task, reserves it and starts it on this machine.
   Follow the status on its first line:
   - `started`: it opened the task's work thread on that host, which runs
     the task. This session stays as it is: do not enter the task's
     worktree.
   - `in place`: this session holds the task now. Do not move this session
     into the worktree: the next session does.
   - `starting`: another start of the task is under way. Put the line in
     your reply.
   - `refused`: nothing started. Put the reason in your reply.
   - A question with `- ` option lines: nothing was written yet. Ask it with
     AskUserQuestion, word for word, with those options. Then run the same
     command again with `--repo <the chosen option>`. When the question has
     one option, add a second option "None of these", which starts nothing.
     On it, ask the operator in one line which repo is meant, and stop.
6. If `ledger task start` fails with an exit other than 5 or 6, put its
   error in your reply, then still do the ledger steps.
   If it exits 5, only the package install failed: the worktree and its
   ledger exist. Put the error in your reply, and say that running
   `/ledger:go <slug>` again installs the packages.
   If it exits 6, a person must act first: stop the new-task steps there.
   Do not run it again in this turn, and do not add `--force`, `--revive` or
   `--take-over`. Put its message in your reply, and ask the operator what
   to do with AskUserQuestion before the ledger steps. Offer the three
   options of the `needs-operator:` line above, with the labels "I fixed
   it", "Pick another task" and "Stop", none marked "(Recommended)". That
   question keeps the session from clearing, so nothing starts the task
   before the operator answers.
7. If `ledger:` is not `none`, `ledger task start` gave `started`,
   `in place` or `starting`, and it printed no `noted` line, add one
   decision that names the new task to that ledger, with
   `ledger notes decide`, together with the ledger steps below. A `noted`
   line means the script already wrote that decision.

If `ledger:` is `none`, this session has no task ledger. Write nothing, do not
create one, and only do ledger step 4. Otherwise, update the ledger of that
task with these ledger steps. `<task>` in them is the `ledger:` value:

1. Read the ledger with `ledger show` in this session's folder. Change it with
   one `ledger notes batch --task <task>` call that holds every item, given
   as a JSON array on stdin in a `<<'EOF'` heredoc. Each item is the words of
   one notes command after `ledger notes`, such as
   `["step", "2", "--status", "green"]`, without `--task`. Run
   `ledger notes stage` and `ledger notes label` on their own, with
   `--task <task>`: a batch cannot hold them. `ledger notes --help` lists
   the commands. Never edit the files of the ledger store.
2. Write facts, not narrative. Each fact is an item of the batch, shown here
   as its command:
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
4. After an exit 6 in new-task step 6, follow no instruction under a
   `continue: typed` line, and end your reply with
   one line saying whether the ledger is updated (or that there is none), and
   that the session was not cleared, so that the operator can act first. Do
   not ask the operator to run `/clear`.

   Otherwise, if there is a `new:` line and the last `ledger task start` did
   not give `in place`, nothing clears: a work thread runs the task, or it
   did not start. Follow no instruction under a `continue: typed` line. End
   your reply with one line saying whether the ledger is updated (or that
   there is none), and that this session stays as it is.

   Otherwise, if the argument block holds a `continue: typed` line, nothing
   clears the session by itself. Follow the instructions under that line, in
   order. The first one that starts the new session decides your last line.
   Unless one does, end your reply with one line saying whether the ledger is
   updated (or that there is none), and that the operator runs `/clear`, then
   types `go` followed by the `task:` value, to continue.

   Otherwise, end your reply with one line saying whether the ledger is
   updated (or that there is none), that the session clears automatically
   after this turn, and that the new session then continues by itself in the
   task that the `task:` value names, so the operator types nothing. Do not
   show `go <task>`, `/clear` or any other command for the operator to type.

   In each case, if
   there is a `new:` line, add one line
   before that last line: the task was made, and where it started: the work
   thread `ledger task start` opened, or the worktree on its `worktree` line.
   If the start was refused, or failed with any exit but 5, say instead that
   it did not start, and why. After exit 6, also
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

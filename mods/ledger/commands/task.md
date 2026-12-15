---
description: Write a backlog ledger for a separate task; this session never starts it. `/ledger:go <slug>` starts it; `--start` starts it in a new session. `--stack` makes its worktree and branch now, stacked on the current branch; `--here [<slug>]` gives the current linked worktree a ledger. Labels the operator names go on the task.
argument-hint: "<what the task is> [labels: <label>, …] [--start] | --here [<slug>]"
---

The operator asks for a separate task: $ARGUMENTS

If that request starts with `--here`, the operator wants a ledger for the
linked worktree this session is in, not a new worktree:

1. Take the slug from the word after `--here`, if there is one. Without it,
   the script names the task after the branch, without its owner prefix.
2. Write a one-paragraph goal from this conversation. State the problem first,
   then what done looks like. If the conversation does not show the goal,
   leave out `--goal`.
3. Run the script as in step 5 below, with `--here [<slug>]` in place of
   `<slug>`. Never add `--stack` or `--repo`: the script refuses them with
   `--here`. It also refuses the main checkout and a worktree that already
   has a ledger; then reply with its error and stop.
4. Reply with the `ledger` line the script printed. This session already works
   in that worktree, so do not offer `/ledger:go`.

Otherwise, if that request is empty, ask what the task is and stop.

If the request ends with `--start`, take that word off it. The operator wants
the task started now: in a new session where one can be opened, or in this
one when it already sits in the task's checkout and holds no task. If the
request also has `--stack`, or the work builds on the current branch, do not
write the task. Reply in one line that `--start` cannot start a stacked task, because a
new session starts only a backlog task, and stop. Otherwise write the
task as the steps below say, but skip step 6 and its start line. Then run
`/ledger:go <slug>@<key> --new-thread` with the Skill tool, and follow what
it says. `<slug>` is the new task, or the parent task when the request needs
one. `<key>` is the key the script printed on the `repo:` line for that task.
Do not start the task or enter its worktree yourself before that run.

If the request clearly holds two or more parts that ship separately, as
separate PRs or separate merges, it needs a parent task. Write the parent
task's backlog ledger first, then the ledger of each child task, each with
steps 1 to 5 and without `--stack`. Add `--repo <repo>` to step 5 for the
parent and for each child task. `<repo>` is the repo the operator named for
it, such as `api` or `github.com/acme/api`. The task then lands in that repo,
whatever folder this session is in. When the operator named no repo,
`<repo>` is `.`, the repo of the checkout this session is in. If the script
refuses the repo, it lists the repos it could mean. Ask the operator which
one, and run step 5 again with it. When it lists one repo, add a second
option "None of these", which writes nothing. On it, ask the operator in one
line which repo is meant, and stop.
The script prints the key of each task's repo on its `repo:` line. After
each `@` below, `<key>` is that key, never the name the operator said: after
an `@`, the script reads a key or a path, never a name. For a task written
before, the key is in `bin/ledger list --json --no-pr-check`: the
`currentRepo` of the task's row, or else its `repo`.
The parent task's goal from step 2 also states the split and the order: each
part, in the order they ship. Then attach each child task in that order: run
`bin/ledger tree add <parent>@<key> <child>@<key>` from the ledger repo, as
in step 5. Each child task you add goes after the ones before it. To change
the order later, run `bin/ledger tree order <parent>@<key> <child>@<key>...`
and name every child task, first to last. When a child task cannot start
until another task is retired, run
`bin/ledger tree depends <child>@<key> <task>@<key>...`. Never promote the
parent task.
Step 6 does not apply, except that a current ledger gets one decision that
names the parent task, written with `ledger notes decide`. A current ledger is
one that `ledger show` finds in the working directory of this session, outside
the main checkout.
Reply with `/ledger:go <parent>@<key>` as the start line, with the `<key>` of
the parent: it names the parent by its repo. It starts the first child task.
If the split shows up while you plan the current ledger's task, the Plan gate
applies instead: the current task becomes the first child task of a new
parent task.

1. Pick a short kebab-case slug for the task, such as `fix-login`.
2. Write a one-paragraph goal. State the problem first, then what done looks
   like.
3. Add `--stack` only if the work builds on the current branch. Without it,
   the script writes only a backlog ledger, with no worktree or branch;
   `/ledger:go <slug>` makes them later. With it, the script makes the
   worktree and branch at once.
4. Before running the script, check the task repo for `llp/`. If it exists,
   read its file names and `llp/current/` if present; `llp/current/` is
   background only. Read the titles of the likely documents. Pick the LLPs the
   task touches. Each number must name a file directly in `llp/`, as
   `llp/<number>-*.md`. If none match, pick nothing. This also applies to
   `--here`.
5. Run the script from the ledger repo. The repo is two directories
   above the real path of `~/.claude/rules/10-operating-model.md`. Put the goal
   in single quotes, and write each `'` inside it as `'\''`:

   ```bash
   f=~/.claude/rules/10-operating-model.md
   while [ -L "$f" ]; do
     l=$(readlink "$f")
     case "$l" in /*) f="$l" ;; *) f="$(dirname "$f")/$l" ;; esac
   done
   "$(cd -P "$(dirname "$f")/.." && pwd)/bin/ledger" task new <slug> --kind <kind> --goal '<goal>'
   ```

   If step 4 picked LLPs, add `--design-refs` with their numbers,
   comma-separated, such as `--design-refs 3,12`. The script writes them on
   the `- design refs:` line of the new ledger.

   If the operator named labels for the task, add `--label <label>` for
   each, such as `--label sdk-59`. Add no label the operator did not name;
   the "Task labels" rule says when to propose one. A child task gets its
   parent's labels when step 5 attaches it.

   Pick the kind of task from the goal, and always add `--kind` with it.
   Use `docs` when the work changes only documentation. Use `investigation`
   when the result is a report or an answer, with no code change. Use `code`
   for anything else. The kind sets the stages the task goes through.
6. Reply with the `start:` line the script printed, and nothing else of
   substance. Do this with or without a current ledger. With one, the script
   also added a line under its Decisions that names the new task, and printed
   that ledger on its `noted` line. Never start the task in this session: do
   not plan it, and do not move this session into its worktree. The
   `start:` line starts it later.

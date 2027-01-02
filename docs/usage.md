# Using the setup

> **The v1 task list is off.** Since 2027-01-02 a deploy turns off the `/ledger`
> commands and the list at session start. This page describes
> v1 as it was. [How to turn it on again](installation.md#the-v1-task-list-is-off).

This page describes the daily loop: what you do, what the orchestrator does, and
how the ledger and `/clear` keep a long task cheap.

## The parts

The **orchestrator** is your top-level Claude Code session. It plans, routes,
and reviews. It does not usually write code.

The **subagents** do the expensive work in their own contexts and return short
reports. See [fleet.md](fleet.md).

The **ledger** is a record in the ledger store. Every non-trivial task has one.
It is the state of the task. `ledger show` prints it, and `ledger notes`
writes it: one item per command, or several at once with `ledger notes batch`.

The **hooks** read the ledger into a session at start, and protect it when a
session compacts.

## The pipeline

```
investigate -> resolve ambiguity -> plan -> ledger -> red tests -> implement
            -> verify -> review -> next step (if more remains) -> you accept
```

Four things need you: starting the task (the "Start now" answer, or typing the `start:` line that a backlog task prints), plan approval, typing `/ledger:next` when the session grows large, and typing `/ledger:retire` after the merge.

## A worked example

The task: an offline write queue drops items when the app restarts mid-sync.

### 1. You describe the task

```
There's a bug: items in the offline queue disappear if the app is killed
during a sync. Repo is ~/repos/acme/mobile.
```

This is a request for a new task, so the orchestrator asks you one question
before it plans anything:

- "Start now (Recommended)" runs `/ledger:task <request> --start`. The task
  starts in a new session where one can be opened. See
  [Starting a task in a new session](#starting-a-task-in-a-new-session).
- "Backlog" runs `/ledger:task <request>`.

For a small change that needs no task, say so, such as "this is a quick one".
The orchestrator then runs `/ledger:quick <request>` instead. See
[Quick work](#quick-work).

In this example, you pick "Backlog". The command writes a ledger from
`~/.claude/ledger.template.md`, with the goal filled in. The ledger goes to the
backlog, `~/.claude/ledger-backlog/github.com%2Facme%2Fmobile/offline-queue-loss.md`. There is no
branch or worktree yet.

With or without an open task, the command does not start the new task. The
ledger stays in the backlog, and the command replies with one line:

```
start:   /ledger:go offline-queue-loss
```

You type that line. `/ledger:go` makes a branch and a worktree, and moves the
ledger into the worktree. The branch starts at the `--base` ref given when the
task was written. Without one, it starts at the commit that `origin/HEAD`
points to. Nothing fetches first, so that commit is from your last `git fetch`.
Without `origin/HEAD`, the branch starts at the branch that the main checkout
is on. A worktree with a lockfile and no `node_modules` gets its packages
installed, with bun, pnpm, yarn or npm by the lockfile. The task is claimed for the session, so a second session is warned.
The session then clears and continues in the task's worktree.

### 2. The orchestrator investigates

The cause is not obvious from the error, so it delegates to `researcher`. The
search happens in the researcher's context. What comes back is a short report,
not a file dump.

> `researcher` report: `flushQueue()` in `src/sync/queue.ts:88` removes items
> from storage before the network call resolves. A kill between the two loses
> them. Persistence is in `src/sync/storage.ts`; two callers, both in
> `src/sync/index.ts`.

### 3. It writes a plan and asks you

> Plan:
> 1. Failing test: queue survives a kill between removal and acknowledgement.
> 2. Move removal after acknowledgement; add an in-flight marker.
> 3. Failing test for a duplicate send after a crash, then de-duplicate on id.
>
> Assumption: at-least-once delivery is acceptable, duplicates are not.
> Approve?

You answer `yes`.

### 4. It writes the plan into the ledger

After approval the orchestrator writes the plan into the ledger from step 1.
It looks like this:

```markdown
# Task ledger — offline-queue-loss

## Goal
Items in the offline write queue survive an app kill during sync, with no
duplicate sends after restart.

## Location
- worktree: ~/repos/acme/mobile/.claude/worktrees/offline-queue-loss
- branch: fix/offline-queue-loss
- base: main

## Plan (approved 2026-09-30)
| # | step | status | owner | note |
|---|------|--------|-------|------|
| 1 | failing test for kill during flush | todo | opus-implementer | |
| 2 | remove after ack, in-flight marker | todo | opus-implementer | |
| 3 | de-duplicate on id | todo | sol-implementer | |

## Decisions
- At-least-once delivery, de-duplicate on id — approved by operator.

## Next step
Step 1: delegate to opus-implementer at medium effort, write the failing test.
```

### 5. Red, then green

The implementer writes the test and runs it. The failing run is evidence, and it
goes in the report. Then the implementation makes it pass. Tests are never
edited to fit the code; if a test looks wrong, that is a question for you.

### 6. Verify and review

`runner` runs the full suite and returns a verdict, not the log. `reviewer` —
a fresh agent, never the one that wrote the code — checks the diff against the
spec and the acceptance criteria. On user-facing, architectural, or
security-relevant work, `astra-reviewer` adds a second, independent verdict.

The ledger now reads:

```markdown
| 1 | failing test for kill during flush | done | opus-implementer | red run 1 fail, green after step 2 |
| 2 | remove after ack, in-flight marker | reviewed | opus-implementer | reviewer: pass |
| 3 | de-duplicate on id | todo | sol-implementer | |

## Next step
Step 3: delegate to sol-implementer, de-duplicate on id in flushQueue().
```

### 7. Clear point

Steps 1 and 2 are done and step 3 remains. The orchestrator updates the
ledger and goes on with step 3. It asks nothing after a review, also not after
a review that rejects the work.

When the session grows past a set size, by default 300,000 tokens, a hook
tells the orchestrator with the next tool result, in the middle of its turn.
The orchestrator finishes the step it is on, ends its turn, and ends its reply
with one line saying so. The line suggests `/ledger:next`. When the turn has no
tool call left to carry the news, the orchestrator learns it with your next
message instead. It comes again after each further 300,000 tokens. The plugin
setting `clearPointTokens` sets this size; 0 turns it off.

- **Type `/ledger:next`** to save, clear and continue. It saves the ledger,
  clears the session and sends `go <name>`, so the fresh session continues
  from the ledger.
- **Type `/ledger:close`** to save and clear without continuing. Type `go`
  later to continue.

If the orchestrator does ask the clear-point question, when you ask to stop
or clear, picking "Save, clear and continue" lets it run `/ledger:next` itself.

When `/ledger:next` or `/ledger:close` cannot read this session's ledger until
you fix something, the session is not cleared, and nothing is saved, except
that the task's claim may still note that this session is active. The
orchestrator shows what to fix and asks you. Fix it, then type the command
again; do not type `/clear` then, as the latest results are not saved yet. If
the session cannot be cleared for another reason, the orchestrator says so;
then type `/clear`, then `go`.

When every plan step of the task is done, `/ledger:next` first shows one line
in the fresh session on how to finish the task with the finalize question:

- The branch is merged: ``Task <name> is finished and merged. Ask the question `ledger task gate finalize <name>` prints.``
- The branch is merged, but something blocks retiring it: ``Task <name> is finished and merged, but it cannot be retired yet: <what blocks it>. Run `/ledger:retire <name> --dry-run` to see the details; once that is cleared, ask the question `ledger task gate finalize <name>` prints.``
- The branch has an open PR: ``Task <name> is finished, and its PR #<n> is still open. After it merges, ask the question `ledger task gate finalize <name>` prints.``
- Anything else, or git or gh could not tell: ``Task <name> is finished. Ask the question `ledger task gate finalize <name>` prints.``

A branch is merged when it has no commits ahead of the default branch on
origin, or when a PR from it was merged. This is the rule `/ledger:retire` uses.

For a child task, a second line says that control goes back to its parent,
which starts its next child: ``<child> is a child task of <parent>: control goes
back to <parent>, which starts its next child.`` It names no other child task.

A session sees only the ledgers of its own repo. `/ledger:all` lists every task
ledger on the machine, from every repo, with its next step. It prints one table
with a status column: active, parked, backlog or retired. The title line counts
the live tasks: active, parked and backlog.

A backlog task is one that `/ledger:task` wrote and that has no worktree yet.
The SessionStart hook does not show backlog tasks. `/ledger:go <name>` starts
one only from a session in its own repo. From another repo, it names that repo
and changes nothing. `/ledger:task --stack` and `/ledger:task --here` skip the
backlog: the task has its worktree at once.

The SessionStart hook reads the ledger into the fresh session. The session knows
the goal, the worktree, what is done, and the next step. It continues with step
3. You type nothing else.

### 8. Accept

When the last review passes, there is no clear point — a clear before acceptance
saves nothing. The orchestrator reports the result and asks whether to commit or
open a PR.

You can let a task skip part of that question with its autonomy setting. You
pick it when you approve the plan: "open the PR" sets `pr`, and "push only"
sets `push`. At `ask`, or with no setting, the orchestrator asks before the
commit. At `commit`, the orchestrator commits
and then asks to push and open the PR. At `push`, it commits and pushes, then
asks to open the PR. At `pr`, it commits, pushes and opens the PR without
asking, then records it with `ledger task pr <url>`. The setting applies only
after verify and review have passed. A task of kind `docs` needs only a passed
review. Ask the orchestrator to change it, such as "Set the autonomy of this
task to push"; it runs `ledger notes autonomy push`.

## The ledger in detail

### Why it exists

Your session transcript is re-read, and re-billed, on every turn. The ledger is
read once per session. So the record of the task lives in the file, not in the
conversation.

### What goes in it

Facts, not narrative: the goal, the worktree path and branch, the approved plan
with a status per step, each decision with its reason, constraints found along
the way, the structured report from each subagent, open questions, and exactly
one next step.

Keep it under about 4k tokens. Every fresh session reads it whole. Finished
steps roll up into one line each. Superseded detail is deleted, and facts that
outlive the task move to a rule file or memory. A ledger that keeps growing
past the limit anyway is a sign that the work is too big for one task. Split
it into a parent task with child tasks; see [Parent tasks](#parent-tasks).

In repos with `llp/`, `ledger task new` writes the line `- design refs: none`.
`/ledger:task` then picks the design documents the task touches and writes
their numbers on that line. Without `llp/`, the ledger has no such line.
Ledgers stay local; durable decisions go in LLP documents committed with the
code.

### What does not go in it

Anything that will still be true next week. That belongs in a rule file or in
memory. The ledger dies with the branch.

### When it is written

At every pipeline boundary: after plan approval, after the red tests, after each
implementer report, after each review verdict. During long reasoning, decisions
and ruled-out options are written as they are made, so a compaction mid-step
loses only that step.

### Reading it

Do not `cat` the ledger. The SessionStart hook has already put it in context.

### Editing a task in the page

`ledger serve` shows your tasks in the browser; see
[The task server](../README-v1.md#the-task-server). You can change a task there
too.

Select a task and press **Edit**. A retired task has no Edit button; the
panel says it is already retired. The panel turns into a form. In it you can change the goal, the kind, the labels,
the requirements and the next step. You can park the task with a reason, or
block it on something. You can add and remove decisions, constraints,
questions and notes.

Press **Save** to write your changes. The page first checks them by the same
rules as the CLI. If something is wrong, it says what, and writes nothing. A
save makes several writes, one after another. If one is refused, the save
stops there. The page then lists what was saved before it stopped. Fix the
problem and press Save again. It sends only what is left. If the page lost
touch with the server during a write, it says it does not know whether that
write was saved.

If you close the panel or pick another task while a save runs, its result
shows in a message at the bottom of the page. A form you leave with changes
you did not save is closed without a warning, and those changes are lost.

Some notes have no remove button. These are copied headings and the note that
says the task was revived from the archive. `ledger notes remove` refuses
them too.

Save reads the task again before it writes. If a session changed the task
since the form opened, Save writes nothing and says so. The form then shows
the task as it is now, with the fields you changed kept. A park or block
the task can no longer take, such as on a task that is waiting now, is
dropped, and the page says so. Notes you marked for removal or added are
dropped, because their numbers may have moved, so make those changes again.

Your note changes and a new next step go in one write, last, so a refused
note change leaves the next step unsaved too. A write before it can move the
notes: a change to the requirements clears the `- requires:` lines copied
into them. Then Save does not send your note changes. It says what it saved
and that your note changes were dropped, so make them again.

**New task**, in the toolbar, makes a backlog task. Give it a repo and a slug.
A goal, a kind, labels and requirements are optional.

To delete a backlog task, press **Discard** and confirm. Discard deletes the
ledger with no copy in the archive. It works only on an empty task: one with
no plan steps, decisions, reports or notes. For any other backlog task, the
CLI refuses, and the page shows why. A task that is not in the backlog has no
Discard. The page shows `/ledger:retire <slug>` for you to copy instead.
Retire and abandon run only from the CLI, because they archive the task and
clean up its worktree and PR.

A task whose ledger is still in the old Markdown form cannot be edited in the
page. Change it with the CLI. A backlog task of that form can still be
discarded.

The page reads a task with `ledger show <slug> --json`. Its `record` field
holds the fields the editor changes. Each decision, constraint, question and
note has a `number`, the one `ledger notes remove` takes. Each note also has
`removable`, which is false for the notes that cannot be removed. For a
Markdown ledger, `record` is `null`.

### Several tasks at once

One ledger per task, and one per stacked PR. If more than one ledger exists, the
hook shows a summary of each and the session asks which task you mean before
reading the full file. Type `go <name>` to answer in advance. The session then
moves into that task's worktree and continues from its ledger.

Ask `What are we working on?` to see where each open task is. The answer comes
from the ledgers: the goal, what is done, and the next step.

In the examples in this section, the repository is `expo/expo` and the tasks
are made up. [examples.md](examples.md) has two longer ones: starting a new
task, and putting a second task in the backlog.

**Stop for the day, continue the next morning.** Two tasks are open.

**You:** `/ledger:close`

The ledger is updated and the session clears. The next morning you open a new
session in the main checkout.

**You:** go

**Agent:** Two tasks have a ledger: `image-clear-disk-cache` (next: check iOS)
and `router-modal-e2e-flake` (next: investigate the CI failure). Which one?

**You:** go image-clear-disk-cache

**Agent:** (moves into that task's worktree and continues from the next step in
its ledger)

The agent does not read files or run tests again to find out where it was. The
ledger is the state.

To give a linked worktree that has no ledger one, type `/ledger:task --here` in
its session. It adds the ledger without a new branch or worktree.

To set a task aside, type `/ledger:park <reason>` in its session. To set
another task aside, type `/ledger:park <name> <reason>`. `/ledger` shows a
parked task with the date and the reason. `/ledger:go <name>` resumes it and
removes the mark.

`/ledger:go <name>` and `/ledger:park <name> <reason>` work from any worktree
of the repository: the main checkout or a task worktree.

When the task you leave with `/ledger:go <name>` has every plan step done,
the fresh session first shows the same retire line as `/ledger:next`.

A task becomes done in one of two ways. A task with a PR is done once the PR
merges: when its checks and review pass, the agent asks you "Merge now" with
the question from `ledger task gate merge`, merges on that answer, and runs
`ledger task done`. A task with no PR, such as an investigation, is done only
when you answer "Goal met" to the question from `ledger task gate goal`.
`ledger task done` refuses a task whose PR gh does not say is merged.

When a task is done, `/ledger:retire <name>` archives its ledger and removes
its worktree. Add `--dry-run` to see what it would do first. It also deletes
the local branch when every commit on it is in the default branch or in a
merged PR. A branch with commits after its PR merged stays.
`/ledger:archive <term>` finds the ledger of a task that was retired. Add
`--all` to search the archive of every repo.

**The PR is merged, retire the task.**

**You:** `/ledger:retire image-clear-disk-cache`

```
archived ~/.claude/ledger-archive/github.com%2Fexpo%2Fexpo/2026-10-26-image-clear-disk-cache.md
archived evidence ~/.claude/ledger-archive/github.com%2Fexpo%2Fexpo/2026-10-26-image-clear-disk-cache/
removed  ~/repos/expo/expo/.claude/worktrees/image-clear-disk-cache
deleted  branch image-clear-disk-cache
```

The worktree is gone, and the ledger is kept. Months later,
`/ledger:archive glide` finds it again.

A backlog task of this repo can be retired the same way, for example a parent
task whose work all shipped in its child tasks. It has no worktree and no
branch, so `/ledger:retire <name>` archives its ledger, then deletes the
backlog file. A backlog task of another repo is not found.

`ledger show <name>` prints a task's ledger from the terminal: its active
ledger, in a worktree of this clone or, with git storage, on another machine;
else its backlog ledger, else its newest archive copy. `ledger show <name> --evidence` lists
the evidence files of the newest archive copy, and `--evidence <file>` prints one.

The paths in this guide are for file storage, the default. With
`{"storage": "sqlite"}` in `~/.claude/ledger-settings.json`, the backlog, the
archive with its evidence, and the list of tasks are in one database,
`~/.claude/ledgers.db`. Retire then prints locations such as
`~/.claude/ledgers.db:archive/expo/2026-10-26-image-clear-disk-cache`. They
name a place in the database, not a file. Use `ledger show` to read it. A bad
settings file makes every command that uses the storage exit 1, but
`ledger --help` still works, and hooks print the error and exit 0. Each hook
failure is logged in `~/.claude/ledger-hook-failures.log`, and the next session
start says how many there were since the last report.

Two `ledger` commands can run at the same time, for example in two sessions.
Neither loses the other's change, and only one of them can make a task with a
given name. With file storage, a command that changes a backlog ledger holds a
lock file next to it for that moment. A command that waits more than five seconds for
another stops with exit 1 and says so; run it again. The next command takes
over a lock that a killed command left behind. If another command changes a
backlog ledger while `ledger go` starts it, `ledger go` starts nothing. It
removes the new worktree, keeps the backlog ledger, and exits 1. Run
`ledger go` again. When the package install of `ledger go` fails, it exits 5,
prints the install's last lines, and keeps the worktree and its ledger. Fix
the cause and run `ledger go` again: it installs again.

#### Exit codes

Each `ledger` command ends with one of these exit codes. `bin/deploy` uses 0, 1
and 6 the same way.

| Code | Meaning |
|------|---------|
| 0 | It worked. |
| 1 | It failed for a reason no other code names. The message says why and what to do. |
| 2 | `ledger go` found no backlog task with that slug; `ledger task claim`, `touch` or `release` got no usable session id or a task that is not active; `touch --all` or `release --all` got a slug too; or `ledger deploy --latest` got an argument other than `--json`. `claim` takes no `--all`. |
| 3 | Another session holds the task, or the task belongs to another repo. `ledger go` also exits 3 when this machine has no known checkout of the task's repo and cannot clone it: the repo has no remote, the folder to clone into holds something else, or the key gives a folder outside the repos folder. |
| 4 | Not used. |
| 5 | `ledger go` started the task, but its package install failed. |
| 6 | A person must act first. Running it again changes nothing. |

Exit 6 covers, for example: a conflict in git storage, a file in the clone
that is not a ledger, `gh` not installed or not signed in, a retire that needs
`--force`, `ledger task done` for a PR that is not merged, a slug that needs
`--revive`, a `--repo` label that more than one repo has, a slug that two
repos with no remote and the same folder name both have, a `<slug>@<path>`
whose path maps to no checkout of its repo on this machine, a
`<slug>@<key>` whose repo has no known checkout on this machine, a clone of the
task's repo that `ledger go` could not make, a slug that tasks of more than one
repo with no checkout here share when `ledger go` would clone, and
`ledger deploy --latest` on a main checkout with changes of its own. It also
covers a slug that two live ledgers of one repo share, given to
`ledger notes --task`, to `ledger task edit`, `park`, `unpark`, `block`,
`unblock`, `done`, `pr`, `retire`, `abandon` or `gate plan`, `pr` or `finalize`,
or to a `ledger tree` command; `ledger show <slug>` takes the first match
instead.
`ledger task claim` takes the first active match, and exits 6 only when it sees
two or more matches and none is active. An active task hides its backlog copy
of the same slug. It covers a worktree that two active tasks name. It
covers `ledger go`, `ledger task retire` and `ledger task abandon` of a task
kept both as a record and as Markdown from before records, and
`ledger task discard` while any backlog ledger of the repo hides such Markdown.
On such a task, `ledger store migrate --remove-source` keeps
that copy in the source, says so, and succeeds. It covers
`ledger store sync init` when its folder already exists and is not a
clone of that URL. It covers `ledger store migrate` when the alias file of the
source cannot be read, when the target has one of the aliases as an alias of
another repo, or when the target holds an alias it cannot use. And it covers
`ledger store repair --remote` when moving the aliases would hide a live task
that has the same slug as one of this repo. With `--json`, the error also
has `"needsOperator": true`. An agent shows
the message to you and asks what to do. It does not run the command again, and
it does not add `--force`, `--revive` or `--take-over` on its own.

#### Switching storage

A change of the setting by hand hides the ledgers in the other storage. To
switch, run `ledger store migrate` from a terminal:

```
ledger store migrate --to sqlite --dry-run
ledger store migrate --to sqlite
```

The first command prints what it would copy and changes nothing. The second
one copies the backlog ledgers, the archive with its evidence files, and the
list of tasks into the database. It reads every copy back and compares it.
Only then does it write `"storage": "sqlite"` to
`~/.claude/ledger-settings.json`. The other keys in that file stay.

The files stay where they are. Add `--remove-source` to remove them after the
check. To go back to files, run `ledger store migrate --to file`.

The wizard of `bin/deploy` can make the same switch. Choose Migrate, then
Switch the store type, then the new store. It shows the dry run and asks before
it copies anything. It never removes the old copy.

When the database already has a ledger of the same name, the command lists
each one, exits 6, and changes nothing. A ledger with identical text counts
too.

If a copy fails, or reads back different, the command removes the copies it
made and exits 1. It exits 6 instead when git storage will not commit the
copies until you act, as for a file in the clone that is not a ledger. The
setting and the original files stay as they were.

`ledger store migrate` copies from the storage the setting names. To copy from
another one, add `--from file`, `--from sqlite` or `--from git`.

The fleet settings are the dispatch settings every machine shares; see
[Starting a task on another machine](#starting-a-task-on-another-machine). The
command copies them only in root mode, which you switch on with `ledger root on`,
and only when the new storage has none. Without root mode, it copies
everything else and prints a command that copies the fleet settings later.
With `--remove-source`, the old storage keeps the fleet settings, as nothing
copied them. To move them, switch on root mode and run the printed command,
such as:

```
ledger store migrate --fleet-only --from file --to git --remove-source
```

That command copies the fleet settings alone. It copies no ledger, so the
ledgers copied before do not stop it, and it leaves the storage setting as it
is. With `--remove-source`, it removes the fleet settings from the old storage
after the copy. Without root mode, it exits 6 and changes nothing.

#### Git storage: the same ledgers on several machines

With git storage, the backlog and the archive are files in a clone of a
private GitHub repository, `~/.claude/ledger-data`. Each machine that uses the
repository sees the same ledgers. Set it up once on each machine:

```
ledger store sync init https://github.com/<you>/ledgers.git
ledger store migrate --to git
```

Git must reach the repository without a prompt, as the push runs in the
background: use an SSH key, or run `gh auth setup-git` for an https URL.

`ledger store sync init` asks `gh` whether the repository is private and whether it
is empty. It stops, and changes nothing, when the repository is not private,
when `gh` says it is empty and git finds commits there or the other way round,
when `gh` is missing or fails, and when the URL is not a plain github.com URL: https or
`git@github.com:`, with no port, query or fragment. Only one `ledger store sync init`
runs at a time; a second one stops at once. Then it clones the repository:

- An empty repository, one with no branch at all, gets a marker file,
  `.ledger-data`, and a `.gitignore`. They are pushed at once.
- A repository that another machine set up keeps its contents. It must hold
  only ledgers and the marker, as plain files: a symbolic link, an executable
  file or any other path stops the setup before anything is checked out.
- Any other repository is refused. Its clone is removed, and nothing on the
  repository changes.

`ledger` writes its own pre-push hook into the clone's hooks folder,
`.git/hooks/pre-push`, at setup and again at each sync when it differs. The
hook is never pushed. `ledger` sets the clone's own `core.hooksPath` to that
folder, and puts it back at each sync when it was changed. So git never runs
a hook that came from the repository, and a `git push` by hand in the clone is
scanned too. The cost: when your global git config sets `core.hooksPath`, for
example for a hook manager, those global hooks do not run in this clone. A
clone set up by an older `ledger` gets the current hook and `.gitignore` at the
next sync or session start; the next commit pushes the `.gitignore`.

`ledger store sync init` does not change the storage setting. `ledger store migrate --to
git` copies your ledgers into the clone, commits and pushes them, and then
switches the setting. If the push fails, the setting still switches, because
the ledgers are safe in the clone; `ledger store sync` pushes them later.

After each command that changes a ledger, `ledger` commits the change in the
clone and starts the push in the background, so the command does not wait for
the network. One background push runs at a time: one that starts while another
runs exits at once, and the running one pushes once more, also after a push
that failed. At session start, the hook pulls the changes of your other
machines. The whole hook has five seconds: the pull uses at most the first
four, its undo included, and a pull that runs out of time is undone. When the undo itself
fails, the next session start says so.
When `ledger go <slug>` finds no task with that slug, it pulls once, with a
15-second limit, and looks again. It does not pull when another repo has a
live task with that slug, or when this repo has an archived one. Only then does it say that the task is not
found or offer a new task. So a task that another machine pushed after the
session started is found. `ledger task claim`, `ledger task touch` and
`ledger task release` also pull once when they find no task with the slug.
`ledger store sync` does all of it by hand: it commits, pulls with a rebase, checks
the commits, and pushes.

The ledger of a started task is an active record in git storage too, so your
other machines can read it:

- The record names the machine that started the task in `- host:`.
  `"host"` in `~/.claude/ledger-settings.json`, such as
  `{"storage": "git", "host": "work-laptop"}`, names it, in lowercase letters,
  digits and hyphens. Without it, the host name up to its first dot, in
  lowercase, with each other character as `-` and no `-` at either end. When
  that leaves no name, or `"host"` is no such name, the tasks this machine
  starts name no host, and another machine shows them on `unknown host` while
  their worktree is not there.
- ⚠ Two machines with the same host name take each other's tasks for their
  own. Set a different `"host"` on each of them.
- Each machine lists every host name it has written on a record in
  `~/.claude/ledger-hosts.json`. After you change `"host"`, the tasks it started
  under an older name are still its own, and the next change to each one writes
  the new name.
- `ledger hosts short-name MiniM4`, run on the machine, gives it a short name
  for views of the machines; `--clear` removes it, and no name prints it. A
  short name is 1 to 16 letters, digits, dots, hyphens and underscores,
  starting with a letter or digit. It is kept as `"shortName"` in that
  machine's `~/.claude/ledger-settings.json`, and other machines see it after
  their next sync.
- A machine can have two checkouts of one repo, such as `~/work/app` and
  `~/repos/app`. Its record names one of them, and `ledger go`, a start and
  an arrival use that one. The first checkout a session starts in is the
  one named, and a session in the other checkout does not change it.
  `ledger hosts checkout app` prints it. `ledger hosts checkout app
  ~/repos/app`, run on the machine, names another one; the folder must be a
  main checkout of the repo. Name the repo as `--repo` does: by its key, the
  last part of its key, or its label. Other machines see the change after
  their next sync.
- On another machine, `ledger list` shows the task as `active on <host>`, and
  it replaces a backlog ledger with the same repo and slug. `ledger show
  <slug>` prints one line that says the ledger is read-only and names the host,
  then the ledger. `ledger go`, park, claim, `ledger notes`, and `ledger tree
  add` and `remove` refuse the task there: continue it on its own machine. A
  retire of its child leaves it alone and says so.
- A machine never commits a change to another machine's record. A sync puts an
  edited or added record that names another host back as git storage holds
  it, and prints one warning for each; `--quiet` prints none. Only
  `ledger task retire --force` removes such a record, for a task whose machine
  is gone.
- Git storage set up before active records may hold copies of worktree ledgers
  under `active/<host>/`. Nothing reads them, and the first command that writes
  removes them.
- So the text of your tasks in progress leaves the machine too, to the
  private ledger repository. It goes through the same secret scan as every
  other ledger, before each push.

| Pushed | Stays on this machine |
|---|---|
| Backlog ledgers, `backlog/<repo key>/<slug>.json`, or `.md` from before task records | Evidence, in `~/.claude/ledger-evidence/<repo key>/<name>/`, and the `.claude/evidence/` of each worktree |
| Active ledgers, `active/<repo key>/<slug>.json` | The task list older versions kept, `~/.claude/ledgers-git.json`, which only the one-time moves read; the repo aliases `~/.claude/ledger-aliases-git.json`, the pre-push hook, lock files and temporary files |
| Archive copies, `archive/<repo key>/<name>.json`, or `.md` from before task records | |
| `.ledger-data`, `.gitignore` | |

`<repo key>` is the repo's address, URI-encoded as one folder, such as
`github.com%2Fchrfalch%2Fledger`, so your clones of one repo on every machine
share it.

Safety:

- Only the paths in the left column are committed, each as a plain file. Any
  other changed path in the clone, staged or not, stops the commit, and so does
  a symbolic link or an executable file. A path outside the left column, or
  anything but a plain file, in a commit to push stops the push. `ledger store sync`
  names the path. A `.gitignore` or exclude file cannot keep a ledger out of
  the commit, and `ledger store migrate --to git --remove-source` removes nothing
  before each copy is in the commit.
- A ledger or repository named `.` or `..`, or with a `/` or `\` in its name, is
  refused, so no path leaves its folder.
- `ledger store sync` asks `gh` each time whether the repository is still private.
  The background push asks once a day. A repository that is not private gets
  nothing. After `gh` says it is not private, every sync asks again and
  pushes nothing until `gh` says `PRIVATE`. The file
  `~/.claude/ledger-data.not-private` records this.
- A sync fetches from and pushes to the URL of `origin` that `gh` checked; a
  `pushurl` is not used. When `url.<base>.insteadOf` or `pushInsteadOf` in your
  git config sends that URL anywhere but the same GitHub repository, the sync
  stops.
- Before it rebases, a sync checks what it pulls: the same rule as at setup,
  for every commit it pulls, not only the last one. A symbolic link, an
  executable file or a path outside the left column stops it, and nothing is
  checked out. The sync rebases onto the commit it checked, even when the
  remote-tracking branch moves meanwhile.
- A sync commits nothing while a rebase, merge, cherry-pick or revert is in
  progress in the clone, or while a file has a conflict nobody resolved, for
  example after `git stash pop`.
- Git storage never writes through a folder in `backlog/`, `archive/` or
  `active/` that is a symbolic link.
- Before each push, `ledger store sync` scans each line the new commits add, merge
  commits, the first commit of a history and binary files included, and each
  commit message. It scans from the commit the remote branch has, and sets
  each scan option itself, so your git config does not change what it reads.
  It looks for GitHub, AWS, Slack, OpenAI and Anthropic keys and for private
  keys. A match stops the push. The message names only `file:line` or
  `message of commit <id>, line <n>`, never the text. The commits stay in the
  clone until you remove the text and rewrite them.
- The pre-push hook runs the same scan and the same allowlist and plain-file
  check, so a `git push` by hand in the clone is blocked too. When the scan
  cannot run, the push is blocked.
- Both read the commits as git pushes them: replace refs and grafts in the
  clone do not change what they read.
- No tag is pushed, as the scan does not read a tag message: `ledger store sync`
  pushes with `--no-follow-tags`, and the pre-push hook blocks a push of any
  ref that is not a branch.
- No message or status file holds the user name, password, query or fragment
  of a URL, a file name that is itself secret-like, or a secret-like word in
  an error from git.
- Known gaps, accepted: the scan does not find a key split over two lines, a
  key in UTF-16 text, or a random-looking string that matches no known key
  format, as it has no entropy check.

When a sync stops, `ledger` writes the reason to
`~/.claude/ledger-data.status.json`, and the next session start shows one line
about it. Run `ledger store sync` to see the details. A sync that gets through
removes the file, unless a sync that started later wrote it. Each sync takes a
number in `~/.claude/ledger-data.sync-order.json` when it starts, so that
order holds even for two syncs in the same millisecond. Reasons are a
conflict, a secret-like text, a path that is not a ledger, pulled files that
ledger refuses, a repository that is not private, unfinished work in the clone,
a remote that lost commits, and a network failure.

A conflict means that two machines changed the same ledger. The sync stops,
names the file, and keeps your commits in the clone, not pushed. You merge
them yourself, in a terminal: an agent does not run these git steps, and asks
you to run them. Run `git rebase origin/<branch>` in `~/.claude/ledger-data`, fix the
file, run `git add` and `git rebase --continue`, and then `ledger store sync`.
`git -C ~/.claude/ledger-data branch --show-current` prints `<branch>`.

A remote that lost commits is one that no longer has a commit the clone
fetched from it before, for example after someone force-pushed the data
repository. The sync and the session start then stop, and pull and push
nothing. They compare the commits, not the messages of git, so no git setting
or language changes this. The session start commits nothing, and leaves the
branch, the files and the commits of the clone as they are. The remote-tracking
branch of the branch that lost commits, `origin/<branch>`, also stays at the
commit the clone fetched before. The fetch of the session start still updates
`FETCH_HEAD` and the other remote-tracking branches under `origin/`: it moves
them forward, and removes those the remote deleted.
`ledger store sync`, and the background push after a command, first commit the
ledger changes made here, so those changes stay in the clone as commits that
are not pushed. Only a remote branch that the clone pushes to stops a sync. A
different branch that lost commits does not stop it, unless the remote also
has no branch that the clone pushes to. The sync then stops and names the
missing branch.

There are two ways to go on, both in `~/.claude/ledger-data`. In the commands
below, `<branch>` is the branch the clone pushes to. The message of the sync
names it, and `git -C ~/.claude/ledger-data branch --show-current` prints it.

- The commits were lost by mistake. Run `git fetch --force origin`, and then
  `ledger store sync`. That sync pushes each commit of the clone that the remote
  lacks: the lost commits, and the commits made here.
- The commits were removed on purpose, for example to take a leaked secret
  out of the history. Run `git fetch --force origin`, and then
  `git reset --hard origin/<branch>`. The clone then matches the remote, and
  the next `ledger store sync` pushes nothing. The reset also drops every commit
  made here that was not pushed, and every change not committed. To keep a
  ledger change, run `git log --name-only origin/<branch>..HEAD` before the
  fetch: it lists the ledgers changed here and not pushed. Copy those files
  out, reset, copy them back in, and run `ledger store sync`.

When git cannot check whether commits were lost, the sync says so and stops.
It does not report lost commits in that case.

A ledger names its repository by its full path, in `- main:`. That path can
differ on another machine. A command finds the task by its repository, not by
the path:

- A repository with a remote is the same repository on each machine.
- A repository with no remote matches a checkout here that also has no remote
  and has the same folder name, when its stored path holds no checkout here.
- When the stored path is not a checkout of that repository on this machine,
  the command uses this machine's checkout: the one in this machine's host
  record, the one you run the command in, or the one `--repo` names.
- `ledger go`, `ledger task retire` and the `ledger tree` commands read the
  paths in parent lines and child lines the same way. When this machine has no
  known checkout of a child's repository, `ledger tree show` lists the child
  as missing.
- A `<slug>@<path>` whose path maps to no checkout here stops the command with
  exit code 6. So does a path in a parent or child line that the ledgers of
  two repositories name. `ledger go` and `ledger task retire` only warn when
  it is the parent line. Retire still updates a parent whose ledger the
  store keeps under exactly that path.
- `ledger go <slug> --repo <repo>` takes a path, or the key, alias or label of
  the repository, such as `me/app`.
- When `ledger go` starts such a task, the task's ledger and its parent's
  child line get this machine's paths.
- When `ledger task retire` archives such a task, the `- main:` line and the
  parent line of the archive copy get this machine's paths, when this machine
  has a checkout of each repository.
- When two repositories with no remote and the same folder name have the slug,
  the command stops with exit code 6. Name the one you mean by its key:
  `ledger go <slug> --repo <key>`.
- When this machine has no known checkout of the repository, `ledger go`
  clones it. This also holds when `--repo` names a key, alias or label of a
  repository with a live task of that slug. It clones into
  `<reposFolder>/<repo label>`, and prints `cloned   <address> to <path>`.
  A key such as `github.com/me/app` gives the label `me/app`. A key that is a
  path gives its last folder name.
  Then it starts the task as usual, and this machine's host record names the
  new checkout.
- `"reposFolder"` in `~/.claude/ledger-settings.json`, such as
  `{"reposFolder": "~/src"}`, sets the folder to clone into. Without it, the
  folder is `~/repos`. It must be an absolute path, or one that starts with
  `~`. This machine's host record names the folder, so that a task started
  from another machine can be cloned here; see
  [Starting a task on another machine](#starting-a-task-on-another-machine).
- The address comes from the repository's key. A key such as
  `github.com/me/app` gives `https://github.com/me/app.git`. A key that is a
  path gives that path. To clone over ssh, map the https address with git's
  `url.<base>.insteadOf` setting. git does not ask for a password: a clone
  that needs one fails.
- When a checkout of the same repository is already at that folder,
  `ledger go` uses it and clones nothing. When the folder holds something
  else, `ledger go` stops with exit code 3 and names the folder.
- When git cannot clone, `ledger go` stops with exit code 6 and prints the end
  of git's error. Clone the repository by hand, then run
  `ledger go <slug> --repo <path of its checkout>`.
- When tasks of more than one repository with no checkout here have the slug,
  `ledger go` clones nothing and stops with exit code 6. It names each
  repository's key. Run `ledger go <slug> --repo <key>`.
- When the key would give a folder outside the repos folder, such as the path
  key `/`, `ledger go` makes no folder and stops with exit code 3.
- A repository with no remote cannot be cloned. `ledger go` stops with exit
  code 3 and names the machines whose host record has a checkout of it. Copy a
  checkout to this machine, then use `--repo` with its path.
- `ledger go` clones nothing when the task is active on another machine, when
  the repository's key is a bare folder name from before repo keys, or when
  `--repo` names a key that no live task of that slug has. It then stops as
  it did before.

#### Starting a task with `ledger task start`

`ledger task start` is the one way to start a task on this machine. It
takes one of two forms:

- `ledger task start --new --slug <slug> --goal "<goal>" --repo <name>`
  writes a new backlog task first, then starts it. `--design-refs`, `--kind`
  and `--label` work as they do for `ledger task new`. `--repo` names the
  repo by its key, an old key, the last part of its key or its label, never
  by a path. Without `--repo`, or with one that matches no repo, it asks
  which of the known repos.
- `ledger task start <slug>[@<repo>]` starts a task or parent that exists.

It first reserves the task, so that no second start opens a second thread.
When this session sits in the checkout of the task's repo and holds no other
task, the task goes on in this session. Otherwise it opens one T3 thread in
that checkout. The thread's first message is
`go <slug>@<key> #start:<id>`. The prompt hook there carries the start on
with `ledger task arrive`, an internal command, and names the worktree to
enter. A repo this machine has no checkout of is cloned first.

It prints one status, each with exit 0:

| Status | Meaning |
|--------|---------|
| `started` | It opened the task's thread, named on the `thread` line. |
| `in place` | This session holds the task now, in the worktree on the `worktree` line. |
| `starting` | Another start of the task is under way. |
| asks | A question, such as which repo is meant, with one `- ` line per option. |
| `refused` | Nothing started. The reason says why and what to do. |

A failure, such as a slug a new task cannot take, a failed clone or a failed
package install, exits non-zero as `ledger go` does. Exit 6 means a person
must act first. `--json` prints the same result as one JSON object.

A typed `go <slug>` resumes the task when this session holds it, and else
starts it with `ledger task start`. A `go <slug>` another session's agent
sent, or the one that ends a clear point, only resumes. `ledger go` and
`ledger task go` in a session or a T3 thread start through the same code. At
a terminal, with no session and no thread, `ledger go` starts the task as
before.

#### Starting a task in a new session

`/ledger:task <request> --start` writes the task to the backlog, as
`/ledger:task <request>` does. It then runs
`/ledger:go <slug>@<key> --new-thread`, which decides where the task starts.
When the request needs a parent task, `<slug>` is the parent. `<key>` is the
repo key that `ledger task new` printed on its `repo:` line for that task.

`/ledger:go <slug> --new-thread` asks for the task to start in a new
session, on the machine best suited to it. It cannot go with `--here`,
`--dispatch` or `--on`: go then starts nothing and says why.

Without T3 Code, no plugin opens a new session. `--new-thread` then switches
in this session, as `/ledger:go <slug>` does.

In T3 Code, the ledger-t3 add-on starts the task in a new T3 thread. It picks
the machine as the next section says. When the pick is this machine, it runs
`ledger task start`. That opens the new thread on this machine too, so the
thread you asked in stays free. When the thread you asked in already sits in
the task's checkout and holds no task, the task goes on there instead. With
`"auto": false`, it first asks where to start the task:

- "Start on `<host>` (Recommended)" starts a new T3 thread on that machine.
- "Start here" starts the task on this machine, as above. The question leaves
  it out when the pick is this machine, or when T3 has no project for the
  repo on this machine.
- "Close" starts nothing.

With `"auto": true`, it starts the new thread without asking. When the
launch fails, or no machine can take the task, it stops with a plain
message. The task then does not start in this session either.

A parent task is different: its children report to the thread that runs
its `/ledger:go`. In T3 Code, `--new-thread` of a parent starts nothing and
says so. Run `/ledger:go <parent>` in the thread that should run the
children.

#### Starting a task on another machine

In T3 Code, `/ledger:go` can start a backlog task on another of your
machines when that machine has more room. Before it starts the task, the hook
asks T3 Code how many threads run on this machine and on each linked one, and
which projects each one has. It writes the answer to
`~/.claude/ledger-live.json`. The answer counts for 5 minutes.

A machine can take the task only when all of these hold:

- Its host record has a T3 environment id.
- The dispatch settings name it under `"hosts"`.
- Its host record has a `mailbox`, or T3 Code reaches it.
- T3 can open the thread in the project of its checkout of the task's
  repository. It can when the machine's host record names its checkout of
  the repository. It can also when the repository has a remote on a server,
  not a local path, and the record names the machine's repos folder. A
  record that an older ledger wrote names no repos folder, and neither does
  one whose `"reposFolder"` setting is invalid.
- Its free disk space is above its own low-disk warning level, which is 10%
  of its disk unless `LEDGER_DISK_WARN_GB` sets it.
- You have not disabled it.

This machine can always take the task, unless you disabled it: it then comes
after every other machine that can take the task, and is picked only when
none can, after a question. Of the machines that can, a machine
that is not low on disk comes before one that is. Next, the one with the
fewest running threads wins. Running, starting, preparing and queued threads
count; a thread that waits for you does not. A tie goes to this machine.

A machine with no T3 project for the repository ranks like any other. Before
the add-on starts the thread there, it asks T3 Code for that machine's
projects again, and looks only at the folder for the repository: the
checkout the host record names there, else `<reposFolder>/<repo label>`. A
project of the repository in that folder is used as it is. A project of the
repository in another folder is another checkout of it, and is never used.
A project in that folder of another repository, or one T3 names no
repository for, stops the start: that folder is no checkout of the
repository. The one exception is a repository with no remote, which T3
names no repository for, so its project there is used. A slash at the end
of a folder does not count.

Otherwise T3 makes a project of that folder. When it cannot, and the host
record names no checkout there, T3 clones the repository into the folder,
from the address `ledger go` would use, and makes the project after that.
The add-on then reads the new project back from T3, which names its
repository a moment after it makes it. It reads again for up to three
seconds. When T3 names another repository, or, for a repository with a
remote, still names none, the folder is no checkout of the repository: the
add-on removes the project T3 just made, and nothing starts. This also
catches a host record that names a
folder which now holds another repository. The project gets the title and
icon of the repository's project on another machine, this one first, else
the repository's name as its title. The message after the launch says T3 set
up the project.

When T3 cannot list all of that machine's projects, or the clone or the new
project fails, nothing starts. The message names the machine and T3's
answer; when both the new project and the clone after it fail, it gives both
answers. The task does not move to another machine. When only the icon
fails, the thread still starts, and the message says the icon was not set.

When you pick a machine whose project T3 must set up first, only
`/ledger:go <slug> --dispatch` starts the task there. The add-on refuses a
T3 launch that Claude makes by hand, as that launch would name a project of
its own choosing.

The dispatch settings are fleet settings: the ledger store keeps one copy
for every machine, and git storage pushes it to each of them. They look like
this:

```json
{
  "auto": false,
  "model": "claude-opus-5-5",
  "provider": "claudeAgent",
  "hosts": {
    "mac-mini": { "runtimeMode": "full-access" }
  }
}
```

`ledger fleet show` prints the settings in effect, and says where they came
from: the store, this machine's settings file, or the defaults. To change one
setting, name it by its path and give the value as JSON:

```bash
ledger fleet set hosts.mac-mini.runtimeMode '"full-access"'
ledger fleet set auto true
ledger fleet unset hosts.mac-mini
```

`set` and `unset` change the store only in root mode, which you switch on
with `ledger root on`; an agent runs them only when you ask. They check the
whole result first, and write nothing when a value breaks a rule. Root mode is
a guardrail against the agents on this machine, not a lock: only `ledger`
commands check it, not the store, so another program that runs as you can
still change the settings. Until the store holds fleet settings, a
`"dispatch"` key in this machine's `~/.claude/ledger-settings.json` still
counts, and the first `set` starts from it. Once the store holds them, that
key is ignored. When two machines change the settings before either syncs,
the copy written later wins. `ledger store migrate` copies them to another
storage only in root mode; see [Switching storage](#switching-storage).

- `"hosts"` maps a host label to the T3 runtime mode of the new thread:
  `"approval-required"`, `"auto-accept-edits"`, `"auto"` or `"full-access"`.
  A machine not listed is never picked. Without `"hosts"`, every task starts
  here.
- `"model"` and `"provider"` choose the model of the new thread. The defaults
  are `"claude-opus-5-5"` and `"claudeAgent"`.
- `"auto"`, `false` by default, makes `/ledger:go` ask first.
- `"heavyRepos"` and `"heavyLabels"` list the repo keys and the labels
  whose tasks are heavy: they need `"heavyMinMemoryGb"` of memory, 32 by
  default.
- `"accounts"` names a pool of Claude accounts for the new threads. See
  [Several Claude accounts](#several-claude-accounts).

To keep new tasks off one machine, disable it, and enable it again later:

```bash
ledger hosts disable mac-mini
ledger hosts enable mac-mini
```

`disable` sets `"disabled": true` under `hosts.mac-mini`, and adds that entry
when it is missing. `enable` removes the flag again, and the entry too when
nothing else is left in it. Both need root mode, as `set` does, and accept a
host that has a host record or an entry under `"hosts"`. Tasks already
running on the machine go on. A disabled machine is never picked on its own,
but when you name it, with `--on` or in your answer to where to start a
task, the task starts there and the reply says it was disabled by the
operator. `ledger hosts` marks each disabled machine.

Update ledger on every machine before you disable one: an older version
refuses a host entry that holds only `"disabled"`, and drops the flag when
it writes the fleet settings.

When another machine wins, `/ledger:go` asks where to start the task, and
names the running threads there and here:

- "Start on `<host>` (Recommended)" starts a new T3 thread on that machine
  with the message `/ledger:go <slug>@<key> --here`, where `<key>` is the
  key of the task's repo, such as `github.com/me/app`. That thread claims the
  task in its own checkout of that repo, wherever it is on that machine, and `--here` keeps it from picking a machine again. This session
  stays as it is, and this machine claims nothing. Every machine must run
  the same ledger-t3 version: an older one refuses
  `/ledger:go <slug>@<key> --here`, and this one refuses a relayed
  `/ledger:go <slug> --here`, which names no repo. If the pick names no task
  to start there, nothing starts, here or there.
- "Start here" starts the task in this session, as usual.
- "Close" starts nothing.

With `"auto": true`, it starts the task on the other machine without asking.
An earlier "Start on `<host>`" answer for that task then starts nothing.
`/ledger:go <parent>` picks a machine for each child task the same way. See
[A parent task in T3 Code](#a-parent-task-in-t3-code). It asks you about one
child task at a time. A second child task that needs your answer waits for the
next `/ledger:go <parent>`.

`ledger dispatch pick <slug> --json` shows the choice without starting
anything. `pick` names the machine, `ask` says whether go asks first,
`candidates` lists each machine that can take the task with its load and
free space, and `task` names the task a start there would start, with
`slug`, `main` and the repo `key`: for a parent, its child. A machine
left out has a reason of one of two kinds. `excluded` lists each one left
out for a requirement, with `"kind": "requirement"`: it cannot be
reached, the task's `requires` is not met there, or the task is a child
it cannot start for (below). A start there is refused even when you name
the machine. `overridable` lists each one left out only for advice, with
`"kind": "advice"` and the pick a start there needs: you disabled it, it
is away, low on disk or at capacity, it has too little memory for a heavy
task, its Xcode list is unknown, or its T3 reading is not fresh. Naming
it starts the task there all the same. Without `--json`, it prints
`Pick: <host>` and one line for each machine left out. For a task that is
not in the backlog, `pick` is `null`. It is `null` too, with the reason,
when this machine fails a requirement and no other machine can take the
task, as a start here would be refused.

The pick reads the store and T3, never the folder it runs in:

- A machine whose host record has a `mailbox`, which `ledger serve` sets
  there, can be reached. Its load is the number of tasks with a live claim
  that the store names on it, against its capacity. At capacity it is
  advice.
- Any other machine needs a T3 reading: the live file, which `/ledger:go`
  writes and which counts for 5 minutes, else the last good reading in
  `~/.claude/ledger-t3-readings.json`. `ledger dispatch live` keeps that
  file with the time of each reading. A reading from that file is advice,
  and names its time. With no reading at all, the machine is left out
  for a requirement. So `ledger serve`, which writes no live file, still
  picks among the machines with a `mailbox`.
- A task is heavy when its repo is in `"heavyRepos"`, one of its labels is
  in `"heavyLabels"`, or this machine's checkout of its repo, as its host
  record names it, has an Xcode workspace or project.
- A child task whose parent runs on another machine starts there only
  when both machines have a `mailbox`, as its questions and its retire
  wake reach the parent only through it. Otherwise it starts only on the
  parent's machine, and `ledger go` of it anywhere else is refused, with
  `--here` too.

`ledger dispatch pick --quick [--repo <path>] --json` picks a machine for
quick work, which has no task. It uses the repo of the current folder, or of
`--repo`, and names it in `quick`, with `main` and `key`, in place of `task`.
Outside a git repository, `pick` is `null`.

A machine can go offline while it has an active task. When a fresh live file
says T3 Code cannot reach a host, `ledger list` shows its tasks as
`active on <host> — host offline (<host>)`, and `ledger show` adds
`— host offline` to its read-only line. With `--json`, both add
`"hostOffline": true`. `ledger go` refuses such a task and leaves it on its
host: its worktree and claim are there. Continue it there once the machine is
back. A link status other than reachable or unreachable, such as an expired
link, says nothing about the machine, so its tasks show no mark.

#### Moving a task to another machine

`ledger task move <slug> --to <host>` hands an active task to another of your
machines. Run it on the machine the task is on: only that machine may change
the task's record. `<host>` is the other machine's host label, as
`ledger hosts` lists it, in any case.

The move first checks the task's worktree. It stops when the worktree has
uncommitted or untracked files, and lists them. Commit or remove them, then
move the task again. The move makes no commit of its own. It also stops for
a parked task, and for one in the backlog. It stops when the record names no
branch, when HEAD is detached, or when the worktree is on another branch than
the record names. The message names both branches. It stops for a parent
task: its work is in its child tasks, so move each child instead.

Then it pushes the task branch to `origin`. When the push fails, it stops
with git's error, and the record stays as it was. After the push, the record
names the other machine in `- host:`. A `- moved: from <host> at <time>,
branch <commit>` line marks the move, and a note says to run
`ledger go <slug>` there. The claim stays as it is. The old worktree stays on
this machine. With git storage, the move then syncs the store before it
returns, so the other machine can see the move at once. When that sync
fails, the move still stands, and the message gives the reason. The other
machine cannot see the move until the store syncs: run `ledger store sync`
here, then `ledger go <slug>` there. File and SQLite storage have no remote
to sync. The message then says that the other machine sees the move only if
it shares this store, as on a shared disk.

On the other machine, run `ledger go <slug>`. When its copy of the record
still names the machine the task left, go pulls the store once and looks
again. Go pulls only for a record that names another machine. A task that is
lost, or whose worktree is gone, gets no pull. Go fetches the branch and
checks that `origin/<branch>` has the commit the `- moved:` line names;
otherwise it stops, and the record stays as it was. It makes the worktree
from `origin/<branch>`. A branch of that name already there is used when it
has no commit the pushed one lacks; otherwise go stops and says so. When git
fails after it made the worktree folder, go removes the folder again. Go
then writes that machine's worktree, main checkout, T3 thread and
environment into the record, and removes the `- moved:` line. In the same
write, it takes the claim over with no `--take-over`. A go that knows no
session, or that runs outside the repo, claims nothing, and the old claim
stays. Until go, commands such as `ledger task claim` and `ledger task park`
there refuse the task, and say to run `ledger go <slug>` first.
`ledger store repair` there does not list the task as missing.

`ledger go <slug>@<key>` there uses that machine's own checkout of the repo.
The `- main:` line names the checkout of the machine the task left, so go
uses it only when that machine has no checkout of its own. With no checkout
of the repo at all, go clones it first, as for any task of a repo the
machine does not have.

A task can move back to a machine it was on before. That machine still has
the old worktree, on the task branch, at whatever path it has. Go there uses
that worktree again: it fetches the branch and fast-forwards the worktree to
`origin/<branch>`. Go stops, and the record stays as it was, when that
worktree has uncommitted or untracked files, or commits the pushed branch
lacks. It stops too when another task's record names that worktree. With no
such worktree, a folder at the task's worktree path stops go too.

To undo a move before go runs on the other machine, run
`ledger task move <slug> --to <host>` on that machine. It skips the worktree
checks and the push, as the branch is on `origin` already. It names the new
host, and rewrites the `- moved:` line with this machine as the one the task
left, and the same commit. The new host may be the machine the task came
from: go there then uses its old worktree again.

In T3 Code, `/ledger:go <slug> --on <host>` does both steps for an active
task on this machine. It runs `ledger task move`, then starts a new T3
thread on that machine, as for a backlog task. That thread runs
`/ledger:go <slug>@<key> --here`. When the move refuses, you see its
message, and nothing starts. A task already moved to that machine is not
moved again: the thread just starts. So you can type the same command again
after a start that failed. A backlog task starts on that machine as before,
with no move. On a machine a move handed the task to, before go there, the
command hands the task on to the machine you name, with no push, and starts
it there.

When the store did not sync after the move, no thread starts, as the thread
there could not see the move. The message says so, and gives the reason.
Run `ledger store sync`, then type the same command again. When
`ledger task move` gives no answer, as when it times out, the move may stand
or not. `ledger show <slug>` tells you: the record then names the other
machine. Type the same command again either way. It moves the task only if
no move stands. In both cases you can also start the task by hand: once the
other machine can see the move, open a session there and type
`/ledger:go <slug>`. With file or SQLite storage, the thread starts, and the
message says that the other machine sees the move only if it shares this
store.

The command also moves the task of the session you type it in. Its message
then tells that session to stop work on the task: the task continues on the
other machine, and the worktree here is stale. Do not edit or commit there.
When the move refuses, the session keeps its task.

T3 can report a new thread as started that never runs. If no thread for the
task shows up on that machine, open a session there and type
`/ledger:go <slug>`. The record already names that machine, so this does the
same as the thread.

`ledger dispatch pick <slug> --move --json` picks the machine for such a
move, as `pick` does for a backlog task. It works for an active task on this
machine, for one moved to this machine that `ledger go` has not taken up
yet, and for one that a move already handed to another machine, which
`movedTo` names. For a backlog task and for a parent task, `pick` is `null`,
and `reason` says why. The plain pick finds no backlog task for an active
task, and fails for a task active on another machine. Then
`/ledger:go <slug> --on <host>` shows the reason this pick gives.

#### Quick work

Quick work is a small change that needs no task. You declare it in plain
words, such as "this is a quick one". The orchestrator then runs
`/ledger:quick <request>`. It makes no task and no ledger. When the work
grows, the orchestrator says so and offers to make a task for it. It grows
when a plan is needed, when more than two files change, or when it runs past
a few exchanges.

Without T3 Code, the work happens in this session.

In T3 Code, the ledger-t3 add-on runs `ledger dispatch pick --quick` for
the repo of this session. It starts the work in a new T3 thread on the
picked machine, this machine included, so the thread you asked in stays
free. With `"auto": false`, it first asks "Do the quick work on
`<host>`?", with "Start on `<host>` (Recommended)" and "Close". With
`"auto": true`, it starts the new thread without asking. The reply gives the
link to the new thread. When the launch fails or cannot happen, it stops
with a plain message, and the work does not happen in this session either.
Outside a git repository, the pick names no machine, and the work happens in
this session.

#### Several Claude accounts

Every new T3 thread runs on one Claude subscription, the one that
`"provider"` names. That account can run out of its 5-hour or weekly quota
while your other accounts sit idle. A pool of accounts spreads the work: each
new thread starts on the account with the most quota you can still use.

Each account is a provider instance of Claude in T3 Code, with its own
`CLAUDE_CONFIG_DIR`, so its own login. Add the instances in T3 Code first.
Their ids are the keys T3 keeps under `"providerInstances"` in
`~/.t3/userdata/settings.json`, such as `claude-work`. An id belongs to one
machine: nothing syncs it to your other machines.

Then name the ids under `"accounts"` in the dispatch settings:

```json
{
  "model": "claude-opus-5-5",
  "hosts": {
    "mac-mini": { "runtimeMode": "full-access" },
    "studio": {
      "runtimeMode": "full-access",
      "accounts": { "pool": ["claude-office", "claude-personal"] }
    }
  },
  "accounts": {
    "pool": ["claude-work", "claude-home"],
    "usageFile": "~/.claude/state/account-usage.json",
    "block5h": 95,
    "block7d": 98,
    "soonMinutes": 20,
    "configDirs": {
      "claude-work": "~/.claude-work",
      "claude-home": "~/.claude-home"
    }
  }
}
```

`ledger fleet set` changes them as it does any dispatch setting:

```bash
ledger fleet set accounts '{"pool":["claude-work","claude-home"]}'
ledger fleet set hosts.studio.accounts '{"pool":["claude-office","claude-personal"]}'
```

- `"pool"` lists the instance ids, in the order you prefer them. A pool of
  one id, or none, changes nothing. The pool takes the place of
  `"provider"` only when `"model"` is a Claude model, and the model stays
  as it is.
- `"accounts"` under a host replaces the pool on that machine. `"pool"` is
  the only key it may hold. A machine whose instance ids differ from the
  shared pool needs it.
- `"usageFile"` is the file the usage is read from. It is an absolute path
  or one that starts with `~/`.
- `"block5h"` and `"block7d"` hold an account back once its 5-hour or its
  weekly use reaches that percentage. The defaults are 95 and 98.
- `"soonMinutes"`, 20 by default: a 5-hour window that resets within this
  many minutes does not hold an account back.
- `"configDirs"` maps an instance id to its `CLAUDE_CONFIG_DIR`, for the
  status line (see below).

A value that breaks a rule, or a key this list does not name, makes every
pick fail with a message that names the key. A start that opens a new
thread, or any move, then stops before it changes anything. `ledger task
start` stops before it clones or reserves the task; a start in place, or in
its parent's thread, does not read the pool. `ledger serve` stops before it
claims a request, and tries it again at its next pickup.

**The usage file.** T3 Code tells nothing about how much of each account is
used. So ledger reads the usage from a file:

```json
{
  "writtenAt": "2026-12-15T09:00:00Z",
  "accounts": {
    "claude-work": {
      "five_hour": { "used_percentage": 42, "resets_at": 1797336000 },
      "seven_day": { "used_percentage": 61, "resets_at": 1797800000 }
    }
  }
}
```

The fields are the ones Claude's status line gets in `rate_limits`:
`used_percentage` runs from 0 to 100, and `resets_at` is in seconds since
1970. An account may carry its own `"writtenAt"`, which then counts in place
of the file's.

Your own usage tracker writes the file; ledger ships none. The status line
script is a fallback for plain `claude` sessions, as T3 sessions do not run
the status line. It writes its session's readings under each instance id
whose `configDirs` entry is the session's `CLAUDE_CONFIG_DIR`, or
`~/.claude` when that is not set.

A 5-hour reading older than 15 minutes is unknown, and so is a weekly
reading older than 12 hours. So is a reading written more than 5 minutes
ahead of this machine's clock, and one whose reset has passed or lies more
than 8 days ahead. A file that is missing or broken makes every account
unknown, and the pick still works.

**How the pick ranks the accounts.** First it drops each pool entry that
this machine's T3 does not have, that is not a Claude instance, or that is
turned off in T3. With fewer than two left, the pool is not used on this
machine. It ranks the rest:

1. An account with both readings, and not held back, gets a score. Weekly
   quota left counts for more when its week resets soon, as what is left at
   the reset is lost. A low 5-hour use raises the score. The highest score
   comes first.
2. An account with a reading missing comes next, in pool order.
3. An account held back comes last, the one free again soonest first.

The first account wins. With no readings at all, that is the first entry
left in the pool. When every account is held back, it is the one that is
free again soonest. [LLP 0007](../llp/0007-account-pool.decision.md) gives
the formula.

**Where it picks.** Each new thread picks its account on the machine it opens
on, just before it opens. That holds for a start with `/ledger:go` or
`ledger task start`, for quick work, for a start that `ledger serve` picks up
from the mailbox, and for a move that needs a new thread on its new machine.
A thread that already runs keeps its account. A start or quick work on
another machine through T3 Code, not through its mailbox, has no ledger there
to pick, so it takes the first of that machine's pool.

The reply after the launch names the account and why:

```text
The new thread runs on account claude-work (most weekly quota per hour left).
```

`ledger task start` prints the account, or why the pool is not used, on its
own `account` line. In a launch the T3 add-on makes, a pool that is not used
names the provider the thread runs on, and why. When ledger fails to name an
account there, or takes more than 5 seconds, the thread starts on
`"provider"`; when `ledger dispatch pick` showed a pool, the reply says no
account could be picked.

**Checking the pick.** `ledger dispatch account [<host>]` prints the account
a new thread would start on, on this machine or on `<host>`:

```text
$ ledger dispatch account
Account: claude-home (most weekly quota per hour left)
```

With `--json`, its `account` also gives `ranked`, each account with its
`state` (`ok`, `unknown` or `blocked`), its `score` and why, and `skipped`,
the pool entries this machine's T3 cannot use. For another machine it prints
`picked on <host>`, as that machine picks for itself, and the account a start
there through T3 Code takes. With no pool, it says the thread runs on
`"provider"`, and `--json` gives no `account`.

`ledger dispatch pick <slug> --json` carries the same `account` for the
machine it picks, and without `--json` it prints an `Account:` line. That is
advice: the launch picks again, as the usage or the machine may have changed.

Limits:

- A clear point does not move a task to another account yet. A task keeps
  its thread's account until it starts in a new thread.
- The status line reads `configDirs` and `usageFile` only from `"dispatch"`
  in this machine's `~/.claude/ledger-settings.json`, never from the fleet
  settings in the store. Once the store holds those, keep both keys in the
  local file too, for the status line alone.
- The writers take no lock. When the status line and your tracker, or two
  sessions, write the file at the same moment, one account's readings can be
  lost until its next write.

### Parent tasks

A parent task ties together two or more tasks that ship separately: one
feature split into stacked PRs, or a group of related fixes. Each of those
tasks is a child task. Work with two or more parts that ship separately needs
a parent task, made before any child work starts. Do not make a parent task for
a single PR, or for a task that only has many steps.

A parent task is a normal task. Start it with `/ledger:task`, and start each
child task with its own `/ledger:task`. Then attach each child task:

```
/ledger:parent <parent> add <child>
```

The orchestrator attaches child tasks itself. It runs
`ledger tree add <parent>@<key> <child>@<key>`, with the repo key of each
task. This works from any folder.
Retiring a task stays with you.

A task becomes a parent task when its first child task is attached. There is
no flag that starts a task as a child task.

The parent ledger holds the overall goal, the split into child tasks, and the
decisions that cross tasks. Each child ledger holds its own plan and state, its
place in the order, and the tasks it waits for. You do not update the parent
ledger by hand. Retiring a child task
marks it retired there and copies its report. See
[Child reports](#child-reports).

`add` writes two ledgers and the task list:

- The child ledger gets `- parent: <parent>` under `## Location`. This line is
  the source of truth.
- The child ledger also gets `- order: <n>`, so the new child task comes last.
  Sibling tasks that have no order yet get one first, in the order of their
  lines, after those that have one.
- The parent ledger gets `- <child>` under `## Children`.

`/ledger:parent <parent> remove <child>` undoes all of these, the order too. The command refuses
a relation that breaks one of these rules:

- A task cannot be its own parent task, and the relation cannot make a cycle.
  When a task is already the parent task of `<parent>`, or of one of its
  parent tasks, the command refuses to make it a child task of `<parent>`.
- A child task has at most one parent task. A child task can have child tasks
  of its own, so a tree can be deeper than one level.
- A retired child task's name cannot be attached to the same parent task
  again.

`/ledger:go <child>` marks the child task started: its line in the parent
ledger becomes `- <child> (started YYYY-MM-DD)`. A line that already has a mark
keeps it. When the mark cannot be written, the command says so and still
continues in the child task.

`/ledger:go <parent>` starts a child task instead of the parent task. It picks
the first child task, in order, that is in the backlog and waits for no task
that is not done yet. When that child task has child tasks of its own, it picks
one of those the same way. A child task with none left to start is passed over.
The reply names the picked child task and the parent task. See
[Order and dependencies](#order-and-dependencies). In T3 Code, it starts the
child tasks in threads of their own instead. See
[A parent task in T3 Code](#a-parent-task-in-t3-code).

When no child task is left to start, the command continues in the parent task
if the parent task has a worktree. A parent task in the backlog stays there:
the command lists its child tasks with their status, and changes nothing.

Both steps run the `ledger` command. `ledger go <name>` writes the mark and
picks the child task to start. `ledger tree next <parent>` prints the child
task that starts next.

`/ledger:parent <parent>` prints the parent task, then one line per direct
child task: its name, its status (`active`, `parked`, `retired` or `missing`)
and its next step. Without a name, it prints how to use the command and
changes nothing. `/ledger:all` shows the name of each task.

The other commands show the relation too:

| Where | A parent task | A child task |
|---|---|---|
| `/ledger` | Nothing about its child tasks. It shows only the ledgers of this session | `- **Parent:** <parent>` under its goal, step and next step |
| `/ledger:all` | Its child tasks follow it as `↳ <child>`, one indent deeper for each level. Active child tasks come first | Its parent task in the `parent` column. A parent in another repo shows that repo's short name, as `<parent> (<owner>/<repo>)` |
| `/ledger:go <name>` | Starts its first child task not yet started, and names it. In T3 Code, starts each child task that can start in a thread of its own. With none left, a line that lists its child tasks with their status | A line that names its parent task; marks the child task started |
| `/ledger:worktrees`, ledger column | `parent of <n>`, where n counts the child tasks not retired | `child of <parent>` |
| Session start | `Child task: <child> (<status>).` or `Child task: <child> (retired YYYY-MM-DD).`, one line per child task | `Parent task: <parent> (<status>).` |

When a child task merges, retire it with `/ledger:retire <child>`. Its
line in the parent ledger, with or without a started mark, becomes
`- <child> (retired YYYY-MM-DD)`. A started child task still counts as
active. The retire then hands control back to the parent. When the parent
ledger names a T3 thread, the command prints a line that tells the agent to
wake that thread with `t3_thread_send`, also when the parent runs on another
machine. Without a thread, it prints:

```
Hand back to <parent>: continue it in its own session.
```

A child task never retires or finalizes its parent, and never starts the
parent's next child task. To retire a parent task that still
has active child tasks, add `--force`; without it the command refuses.
`--dry-run` names those child tasks. Only direct child tasks count, here and
in the `parent of <n>` count.

The parent task can be in a worktree or in the backlog of this repo. Either
way, its line for the child task is marked retired.

#### A parent task in T3 Code

In a T3 Code thread, `/ledger:go <parent>` runs the child tasks of the parent.
Each child task gets a T3 thread of its own. The session stays on the parent
task.

First, the command records this thread in the parent ledger, under
`## Location`, as `- thread:`, `- environment:` and `- main:`. It does this for
a parent task in the backlog too. A retired child task wakes this thread.

Then it starts the child tasks that can start, in order. At most
`fleetParallel` child tasks run at a time. Set it in
`~/.claude/ledger-settings.json`; the default is 2. A child task runs when it
is started, or for an hour after the parent ledger got the note
`launched <child> in thread <thread>@<environment> at <time>`. The time is in
UTC, such as `2026-12-06T09:30:00.000Z`.

For each child task, the command picks a machine, as in
[Starting a task on another machine](#starting-a-task-on-another-machine). It
starts a new T3 thread there with the message
`/ledger:go <child>@<key> --here --from <thread>@<environment>`. Here
`<thread>@<environment>` names the parent's thread. Then it writes the
`launched` note.

When the pick of a machine needs your answer, the command first launches the
other child tasks. Then you get the "Start on `<host>`" question for that one
child task. Only one such question is asked at a time. After you answer and
that child task launches, the parent's agent runs `/ledger:go <parent>` again.
That run asks about the next child task that waits for your pick.

When `ledger tree run` fails for a parent task, the command shows you why and
starts nothing. A task with no child tasks starts as usual.

The child task records the parent's thread as
`- started by: <thread>@<environment>` under `## Location`.
`ledger session --json` shows it as `startedBy`.

Such a child task sends each question to the parent's thread, not to you. The
message names the child task, its thread, the question and its options. The
child thread then waits for the answer. The child task has 15 seconds to find
its task and send the question. When the send fails, or takes longer than that,
the child task shows you the question box instead. A send that has not started
by then does not start later. A child task you started yourself shows you the
box as usual.

Each try to send a question to the parent's thread writes one line to
`~/.claude/ledger-t3.log`. The line says where the question went and how long
that took. When the question came to you instead, the line also says why.

The parent's agent answers a question that has a "(Recommended)" option with
that option. It logs the answer in the parent ledger. These questions always
come to you:

- a merge;
- the machine to start a task on;
- a command that exited 6;
- a question with no recommended option.

The agent sends your answer to the child's thread. Each answer is one line,
`Answer to "<question>": <label>`, so that a child that asked several questions
at once knows which one each answer is for.

When a child task is retired, its retire wakes the parent's thread with
`Child <child> of <parent> was retired. Run /ledger:go <parent>.` That run
starts the next child tasks that can start. When none can start, it says so
and starts nothing.

The add-on does this through `ledger tree run <parent> --json`. That command
records the thread and lists the child tasks to start.

#### Order and dependencies

Each child ledger holds its own place in the order, as `- order: <n>` under
`## Location`. The lines under the parent's `## Children` follow that order,
and so does `/ledger:parent <parent>`. A child task without an order comes
after the others, in the order of its line. A line that names no task stays
where it is.

`ledger tree add` also leaves a line where it is when the task it names has
another parent in its own ledger, or in its archive copy if it is retired.
That task gets no order from this parent.

To change the order, name every child task that is not retired, first to last:

```
ledger tree order <parent> <child> <child> ...
```

The command refuses a list that leaves out a child task, names a task that is
not a child task, or names one twice. It says which, and changes nothing.

A child task can wait for other tasks. It is not started until each of them
is done:

```
ledger tree depends <child> <task> <task> ...
```

This replaces the list of tasks the child task waits for. With no task named,
it clears the list. The child ledger gets
`- depends on: <task>, <task> @ <repo>` under `## Location`. Name each task in
one of three ways:

- `<slug>`: a task in the same repository as the child task.
- `<slug>@<path>`: a task in the repository that holds `<path>`.
- `<slug>@<address>`: a task in the repository with that remote address, such
  as `api@github.com/acme/api`. The address may also be a URL that git takes,
  such as `api@https://github.com/acme/api.git` or
  `api@git@github.com:acme/api.git`; the ledger stores it as
  `github.com/acme/api`. The repository does not need a clone on this machine.
  An address such as `host:2222/team/api`, with only digits between the colon
  and the first slash, is read as a host and a port, not as git's scp form
  `host:path`.

The command refuses a task that waits for itself, and a list that would make a
cycle, such as `a` waiting for `b` while `b` waits for `a`. It finds a cycle
only through the ledgers it can read. It also refuses an address whose stored
form would not read back as the same repository. For example, inside a repository
with a folder `tools/ledger`, `api@https://tools/ledger.git` would be stored as
`tools/ledger`, which names that folder, so this repository.

A task is done when it is retired: its archive copy is in the store. A task
that no ledger names counts as not done.

When every child task in the backlog waits for a task that is not done,
`ledger tree next <parent>` prints nothing and says which tasks each child task
waits for. `/ledger:go <parent>` does the same for a parent task in the
backlog.

#### A child task in another repository

A parent task and its child task can be in two repositories. Name a task in
another repository as `<slug>@<key>` or `<slug>@<path>`. The key is the
repository's key, such as `github.com/me/other-app`. The path is any folder in
that repository. The command finds the repository's main checkout on this
machine, and looks for the slug in that repository's worktrees and backlog:

```
/ledger:parent <parent> add <child>@/Users/me/repos/other-app
```

`/ledger:parent` does not expand `~`, so give an absolute path there. A
relative path is read from the session's folder. A `<slug>@<path>` whose path is in this repository is the same as `<slug>`.
A path that is not in a git repository is refused.

A link to another repository names that repository by the absolute path of its
main checkout:

- The child ledger gets `- parent: <parent> @ <main checkout>`.
- The parent ledger gets `- <child> @ <main checkout>`, and the started or
  retired mark follows it.

Two tasks with the same slug in two repositories are two tasks. The command
refuses a link to another repository when the path of either main checkout has
a space or another whitespace character.

To make the child task in the other repository, run `ledger task new` with
`--repo <repo>`. `<repo>` is the repo's name or key, such as `me/api` or
`github.com/me/api`, or the path of a checkout: `.`, `..`, `~`, a path that
starts with `./`, `../` or `~/`, or an absolute path. A bare folder name is a
name. `ledger task new` prints the repo's key on its `repo:` line. A path makes the backlog task as if
you ran it in that checkout.
`ledger go` also takes `--repo`. `--repo` does not work with `--here` or
`--stack`, because both build on the current worktree. `ledger go
<slug>@<repo>` names the repo by its key, or by its path for a repo with no
remote. Unlike `--repo <repo>`, it looks up the key before a folder of that
name, and never takes it as a label. When go finds no checkout here
of the repo named, it pulls the store first and looks again. A path that is
no checkout on this machine may be another machine's: go then starts the task
in this machine's checkout of the repo whose ledger of the task names that
path.

`/ledger:go <parent>` can pick a child task in another repository. It then
starts that task there, with `ledger go <child> --repo <main checkout>`, marks
it started, and names its new worktree. The session stays where
it is and is not cleared, because `EnterWorktree` enters only worktrees of the
session's own repository. The message says that this session sends a subagent
to work in the new worktree, by its absolute path. The operator can also open a
session there and type `go <child>`.

The parent session does the work of such child tasks through subagents:

1. It starts each child task in its own repository, with `/ledger:go
   <parent>` or with `ledger go <child> --repo <path>`. Both name the new
   worktree.
2. It sends one subagent per child task. The subagent gets the absolute path
   of that worktree, and works only in that path.
3. When a child task is done, its subagent writes `## Report` in the child
   ledger. See [Child reports](#child-reports).

`/ledger:parent`, `/ledger` at session start and `ledger tree next <parent>`
show such a child task as `<child> @ <main checkout>` or `<child>@<main checkout>`.
At session start, the status of a parent or child task in another repository
is looked up in that repository. A lookup that takes more than 3 seconds shows
`unknown`.

`/ledger:all` groups a family by main checkout. A child task
comes right after its parent task, also when the parent is in another
repository. Two repositories with the same folder name are two families.

Retire works across the two repositories:

- `/ledger:retire <child>` in the other repository marks the child task
  retired in the parent ledger. When the parent ledger does not list the child
  task, retire prints a warning with the line to add and the command to run.
  Retire also copies the child task's report into the parent ledger.
- `/ledger:retire <parent>` looks up each child task in another repository.
  A child task that is active, in the backlog, parked or missing there blocks
  the retire. Only a retired child task does not. `--force` overrides.

#### Child reports

A ledger has a `## Report` section, directly before `## Next step`. When a
child task is done, it writes three to five lines there for its parent task:
the outcome, the PR link, and what the parent task must know. The template's
hint line in angle brackets is not a report.

`/ledger:parent <parent>` prints the report of each child task under its line.
`ledger tree show <parent>` does the same. With `--json`, each child
task has a `report` list, which is empty when there is no report.

Retiring a child task copies its report into the parent ledger, under
`## Child reports`. The parent task can be in this repository or in another
one. Each copy has its own heading. A child task in another repository also
names its main checkout:

```
## Child reports

### parser
Merged in PR #12.

### async-storage@/Users/me/forks/async-storage
Merged upstream in PR #301. Release 2.1 is needed before the app can update.
```

A retired child task has no ledger, so `/ledger:parent` reads its report from
this copy. A child task with no report gets a warning, and the retire still
goes on. A second copy for the same child task replaces the first. A copied
line that starts with `#` gets a `\` in front, so it cannot start a section of
the parent ledger. `/ledger:parent` shows the line
without the `\`.

#### Example: one change in many forked libraries

A parent task holds a list of React Native community libraries. Each library
needs a similar change, and each one is in its own forked repository. Each
library is one child task.

1. Make the parent task. Its goal lists the libraries.
2. For each library, make a child task in its fork, and link it to the parent:

   ```
   ledger task new async-storage --repo ~/forks/async-storage --goal 'Support the new architecture.'
   ledger tree add rn-new-arch async-storage@$HOME/forks/async-storage
   ```

3. Start each child task:
   `ledger go async-storage --repo ~/forks/async-storage`.
4. The parent session sends one subagent per library. Each subagent gets the
   absolute path of its library's worktree.
5. Each subagent writes `## Report` in its child ledger when its change is done.
6. `/ledger:parent rn-new-arch` shows each library with its status and report.
7. Retire each child task when its PR merges. Its report stays in the parent
   ledger, under `## Child reports`.

### The models

`tools/models.json` lists the models the setup uses: their ids, prices and
the agents that use each. `ledger models` reads and changes it. Run it in
the ledger repo, or give the repo with `--root <dir>`.

- `ledger models list [--retired] [--json]` prints each current model with
  its id, provider, price and agents. `--retired` adds the retired models.
- `ledger models check [--json]` compares the agents, rules and notes with
  the registry. With no drift, it prints `ok`. On drift, it prints each
  drift as `file:line: reason` and exits 1.
- `ledger models update add|price|retire|lane` changes the registry and
  rewrites the agents, rules and notes to match it. Then it runs `check`.
  `--dry-run` prints a diff and writes nothing.

To replace `opus-5.5` with a new model, add the new model, look at the
retire first, then retire the old model, and check:

```
ledger models update add opus-5.6 --id claude-opus-5-6 --provider anthropic --price 4,20,0.2 --rank 5,9,9 --note 'default for everything judged' --after opus-5.5
ledger models update retire opus-5.5 --replaced-by opus-5.6 --dry-run
ledger models update retire opus-5.5 --replaced-by opus-5.6
ledger models check
```

The deployed copies change only at the next deploy, such as
`ledger deploy`. [LLP 0006](../llp/0006-model-registry.decision.md) records
the design.

## The clear loop, in short

```
implement -> review -> ledger updated -> next step
session past 300,000 tokens -> step finished, turn ends -> one line suggests /ledger:next -> you type it -> fresh session continues
```

Why it is worth typing: a cold start from the ledger costs a few
thousand tokens, once. Keeping a finished cycle in context costs those tokens on
every remaining turn of the task.

Two limits are worth knowing. The orchestrator cannot see its own context size
and cannot run `/clear` itself, so a hook tells it, in the middle of a turn, when the
session passes the size, and it passes the suggestion on to you. And auto-compaction is a last
resort near the top of the window, not a ceiling to aim for.

If the ledger turns out to be missing something after a clear, the old session
is still resumable. Go back, recover the fact, write it to the ledger, and clear
again. Do not finish the work in the old session.

## Delegating well

The subagent has none of your context. A delegation carries the spec, explicit
acceptance criteria, file paths, constraints, the test-first expectation, and
the effort level. It also asks for a concise structured report.

Two habits matter:

- **Never add "then verify your work."** Every model in the fleet self-verifies.
  The instruction causes over-verification and costs tokens.
- **Never delegate an ambiguous spec.** A spec is ready when a Codex model could
  run it without filling a gap you did not authorize. Ambiguity about intent is
  a question for you; ambiguity about technique is resolved at higher effort.

## A trap worth knowing

A green test run can be an empty test run. A repo whose Jest
`testPathIgnorePatterns` excludes any path containing `.claude` will collect
zero tests inside a worktree under `.claude/worktrees/`, and exit 0. That reads
as a full pass. Confirm a non-zero suite and test count before accepting green.

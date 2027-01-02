# Ledger v1 · Claude Code guide

> **The v1 task list is off.** Since 2027-01-02 a deploy turns off the `/ledger`
> commands and the list at session start. Work is tracked on the
> [v2 board](README.md). Old tasks stay readable with `ledger list` and
> `ledger show <slug>`. This guide describes v1 as it was.
> [How to turn it on again](docs/installation.md#the-v1-task-list-is-off).

<img src="docs/ledger-icon.svg" width="106" align="left" alt="">

ledger cuts the cost of long Claude Code sessions. Each task keeps its goal,
plan and next step in a small ledger file, and works in its own git worktree.
So you can clear the session often, and a fresh session continues from the
file. Subagents do the verbose work, such as builds, code searches and
implementation, and return short reports.

<br clear="left">

<img src="docs/ledger-demo.svg" width="800" alt="A Claude Code session with ledger. You type /ledger:go offline-queue-loss. The agent moves into the task's worktree, loads the ledger and proposes a three-step plan. You type yes, and the plan goes into the ledger. Helper agents find the cause, write a test that fails, write the fix and review it. The agent stops at a clear point. You type /ledger:next, and a fresh session loads the ledger and finishes step 3. The agent asks to commit and open a pull request. You type yes, and the pull request opens.">

`ledger serve` also draws your tasks as a graph in the browser, here while an agent plans a parent task and works through its children:

<img src="docs/ledger-graph-demo.gif" width="800" alt="The ledger task graph in a browser, above a terminal where a Claude Code session drives it; each command appears in the terminal as its change appears in the graph. You ask for a small to-do list app, split into tasks. The parent task todo-app, Build a small to-do list app, appears and fills with seven child tasks, one at a time, as the agent runs ledger task new, ledger tree add and ledger tree depends for each, with arrows from each task to the tasks that wait for it: data-model first, then add-items, due-dates and sync side by side, then complete-items and reminders, and release last. You answer yes. data-model starts with ledger go; helper agents report its new tests failing, then passing, and the reviewer accepts it. It goes through step 1 and step 2, opens PR 12 with gh pr create and ledger task pr, and turns green as Done when ledger task retire runs. ledger tree ready lists add-items, due-dates and sync, which then work at the same time, and their arrows turn green as each one is done. complete-items and reminders follow, then release. When all seven are done, todo-app turns Done too, and the agent reports 7 child tasks and 7 PRs merged.">

## How you use it

Most of the time you do four things. You start the task, approve the plan with
`yes`, type `/ledger:next` when the session grows large, and tick "retire"
after the PR merges. The full loop:

1. Start a task in one sentence: `Start a new task: …`. The agent asks one
   question. "Start now" starts the task in a new session. "Backlog" only writes
   it, and the reply ends with a `start:` line, `/ledger:go <name>`. Type it
   when you want to start it.
2. Approve the plan. Answer `yes`, or ask to change a step.
3. The agent works. It writes failing tests first, makes the fix, and gets it
   reviewed.
4. After each review with work left, the agent updates the ledger and goes on
   with the next step. Steps 3 and 4 repeat until the plan is done. When the
   session grows past 300,000 tokens, the agent finishes the step it is on and
   ends its turn, and the last line of its reply says so. Type `/ledger:next`
   then: it saves the ledger, clears the session, and a fresh session continues
   from the ledger. The plugin setting
   `clearPointTokens` changes that size; 0 turns it off.
5. When the last review passes, the agent asks to commit and open a PR.
   Answer `yes`.
6. After the PR merges, the agent asks one question with check boxes: retire
   this task, retire other finished tasks, start the next task. Tick the ones
   you want. The agent retires first and starts the next task last. A child
   task offers no sibling to start: it hands back to its parent. A retire
   archives the ledger and removes the worktree. The agent never forces a
   retire; when one would need `--force`, it fixes the cause or asks you.

To stop for the day, type `/ledger:close`. The next day, type `go`, or
`go <name>` when several tasks are open.

### Example session

**You:** Start a new task: items in the offline queue disappear if the app is
killed during a sync.

**Agent:** (creates a worktree and a ledger, and moves the session into the
worktree) Plan: 1. Write a test that kills the app during a sync and fails.
2. Save each queue item to disk before the sync sends it. 3. Delete the saved
item only after the server confirms it. Do you approve?

**You:** yes

**Agent:** (writes failing tests, makes the fix and gets it reviewed. Partway
through, the session passes 300,000 tokens. The agent finishes the step it is
on, updates the ledger and ends its turn.)

**Agent:** Step 2 is reviewed and the ledger is updated. The session has passed
300,000 tokens; type `/ledger:next` to save, clear and continue.

**You:** `/ledger:next`

**Agent:** (fresh session, reads the ledger, continues with step 3 in the plan)

### Things you can say

You write plain sentences, and the wording does not have to match these
examples.

| You type | What happens |
|---|---|
| `Start a new task: items in the offline queue disappear if the app is killed during a sync.` | The orchestrator asks one question. "Start now (Recommended)" runs `/ledger:task <request> --start`, and the task starts in a new session. There the orchestrator investigates, writes a plan, and asks you to approve it. "Backlog" runs `/ledger:task <request>` and replies with a `start:` line for you to type. Only a small single-file change is made without a plan. |
| `This is a quick one: fix the typo in the README.` | The orchestrator runs `/ledger:quick` and makes no task. The work runs in this session, or in a new session when another plugin starts it there. |
| `yes` | Approves the plan. The orchestrator writes the plan into the task's ledger and starts on step 1. |
| `Change step 2: keep the old API and add the new one next to it.` | The orchestrator rewrites the plan and asks again. |
| `What are we working on?` | It answers from the ledger: the goal, what is done, and the next step. If several tasks are open, it lists each one. |
| `go` | It continues from the next step in the ledger. Use this after `/ledger:close`, after a manual `/clear`, or in a new session the next day. |
| `go offline-queue-loss` | The same as `go`, when several tasks are open and you want to name one. The session moves into that task's worktree first. |
| `Why did we drop the retry counter?` | It answers from the decisions recorded in the ledger, with the reason for each. |
| `Explain that in more detail.` | Answers start as a short summary. This asks for file paths, function names, and what was ruled out. |
| `Commit and open a PR.` | A task at level `ask`, or with no level, does not commit on its own. When the last review passes it asks you, and this is the answer. |
| `Set the autonomy of this task to push.` | After verify and review pass, the orchestrator commits and pushes without asking, then asks to open the PR. A task of kind `docs` needs only a passed review. `commit` stops after the commit; `pr` also opens the PR and records it with `ledger task pr <url>`; `ask` asks first, as does a task with no level. You pick the level when you approve the plan. |

[docs/usage.md](docs/usage.md) has the rest: a full task with the ledger at
each stage, the clear loop, several tasks at once with short examples, and
parent tasks for big work, also across repositories.

## From the terminal

Deploy links the `ledger` command into `~/.local/bin`, so it runs from any
folder. If `~/.local/bin` is not on your `PATH`, deploy prints the line to add
to your shell profile:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

The `ledger` command reads and changes the task ledgers from a terminal,
without a Claude Code session. It also runs deploy. Its commands come in
groups: `task` for tasks, `tree` for parent and child tasks, `store` for where
the ledgers are kept, and `worktrees` for linked worktrees. `ledger go`,
`ledger list` and `ledger show` are short for `ledger task go`,
`ledger task list` and `ledger task show`. `task list`, `task archive`,
`task show`, `task gate`, `tree show` and `worktrees` only read. `task new`, `task go`,
`task edit`, `task park`, `task unpark`, `task block`, `task unblock`, `task pr`, `task done`, `task retire` and the other `tree` commands change
ledgers; each edit changes only the lines it names.

| You type | What happens |
|---|---|
| `ledger task list [--label <label>]… [--json]` | Lists the tasks that are not retired, in every repo it knows: active, parked and backlog. It reads the status from the ledgers on disk. Each task's labels follow its name. `--label`, repeatable, keeps only the tasks that carry every label named. With `--json`, each row has `labels`, `[]` for none, and `designRefs` from the ledger's `- design refs:` line: the refs as written, such as `["3", "12"]`, or `"none"`. A ledger with no such line, or only the template's placeholder, has no `designRefs`. A task whose PR is recorded with `ledger task pr` has `pr`, the PR's URL; others have no `pr`. A task that waits for others, set with `ledger tree depends`, has `dependsOn`: one `{ slug, repo }` per task, `repo` the repo key; others have no `dependsOn`. `labelColours` gives the square and hex colour of each label listed. |
| `ledger task archive [term] [--all] [--label <label>]…` | Lists this repo's archived ledgers, newest first. A term keeps only the ledgers that contain it, in any case. `--all` lists the archive of every repo. `--label` keeps only the ledgers that carry every label named. |
| `ledger notes label add <label>…`, `ledger notes label remove <label>…` | Adds labels to the task of the worktree you are in, or of `--task <slug>`, or removes them. A label is 1 to 40 lowercase letters, digits, dots, underscores and hyphens, such as `sdk-59`. The first time a label is used, it gets its own colour, which it keeps on every machine. A terminal shows labels in colour; anything else, and `NO_COLOR`, shows each as a square and its name, such as `🟦 sdk-59`. A change reaches every live child and grandchild of the task as well. |
| `ledger task show <slug> [--repo <repo>] [--json]` | Prints the task's worktree ledger in this clone, else its backlog ledger in this repo, else its newest archive copy, `<date>-<slug>`. A full archive name, such as `2026-11-01-fix-login-2`, prints that one copy. `--repo <repo>` reads another repo's ledgers; outside a repo it is required. It takes the repo's key, such as `github.com/me/app`, an old folder name kept as an alias, or the short label, such as `me/app`, when one repo has it. |
| `ledger task show <slug> --evidence [<file>]` | Lists the evidence files of the task's newest archive copy, one path per line. With a file, it prints that file's bytes. |
| `ledger task gate <plan\|pr\|merge\|goal\|abandon\|finalize> [<slug>]` | Prints the question the agent asks you at a gate, as JSON the question widget takes. `plan` asks to approve a plan, `pr` asks to open the pull request, `merge` asks to merge a pull request whose checks and review passed, `goal` asks whether a task with no pull request has met its goal, `abandon` asks to abandon a task that is no longer needed, and `finalize` asks to retire a finished task and the repo's other done tasks, then to start what comes next in its tree. At `pr`, a task's autonomy setting can run the commit, push and PR without asking. When it runs all three, `pr` prints no question. The recommended action comes first and Close last. Without a slug, the question names the task of the worktree you are in; outside one, it says "this task", but `finalize` exits 1 and asks for a slug. It exits 1 for a gate name it does not know. |
| `ledger tree show <slug> [--label <label>]… [--json]` | Shows a parent task and the status of each child task. Use `<slug>@<key>` for a parent in the repo with that key, or `<slug>@<path>` for one in the repo at `<path>`. `--label` shows only the children that carry every label named. |
| `ledger tree add <slug> <child>` | Makes `<child>` a child task of `<slug>`. It writes `- parent:` in the child's ledger and a line under `## Children` in the parent's. A child in another repo is `<child>@<key>` or `<child>@<path>`. It refuses a task as its own parent, a child that has another parent, a cycle, and a retired child. The child, and each live task under it, gets every label of `<slug>` it lacks, after its own. |
| `ledger tree remove <slug> <child>` | Removes the link again. A `## Children` section with no child left is removed too. The child keeps its labels. |
| `ledger tree start <slug> <child>` | Marks the child's line `(started <date>)`. Text written after the line's name stays. |
| `ledger tree next <slug>` | Prints the chain from the parent to its first child task that is still in the backlog, such as `epic part`. It prints nothing when no such child is left. |
| `ledger task new <slug> [--goal <text>] [--label <label>]…` | Writes a backlog ledger, `~/.claude/ledger-backlog/<repo>/<slug>.md`, from `~/.claude/ledger.template.md`, and prints a `repo:` line with the repo's key and the `start:` line. In a worktree with a ledger, it adds a line under that ledger's `## Decisions` that names the new task. `--stack` makes the branch and worktree at once, on top of the current branch. `--repo <repo>` writes the task for another repo: by its name or key, such as `me/app` or `github.com/me/app`, by the title of its T3 project, or by the path of a checkout: `.`, `..`, `~`, a path that starts with `./`, `../` or `~/`, or an absolute path. A bare folder name is a name. `--label <label>`, repeatable, gives the task labels. With git storage, update the ledger on every machine before anyone uses a label: an older ledger refuses to pull the files that keep label colours. |
| `ledger task new --here [<slug>]` | Gives the current linked worktree a ledger. Without a slug, the task takes the branch name without its owner prefix. It prints no `start:` line. |
| `ledger task go <slug> [--repo <repo>]` | Starts a backlog task: it makes the branch and the worktree `.claude/worktrees/<slug>`, and moves the ledger into it with the worktree, branch and base filled in. The branch starts at the ledger's `- base:` when it names one, else at the default branch. `--repo` takes a path in a checkout, or the key, alias or label of a repo, such as `me/app`. |
| `ledger task park <slug> --reason <text>` | Marks a task parked: it writes `- status: parked <date> — <reason>` under `## Location`. The reason is required. |
| `ledger task unpark <slug>` | Removes the parked status line. |
| `ledger task block <slug> --on <text>` | Marks an active task blocked: it writes `- status: blocked <date> — <text>`, naming what the task waits for. Refused for a task that is parked, waiting, done or lost. |
| `ledger task unblock <slug>` | Removes the blocked status line. |
| `ledger task edit <slug> [--goal <text>] [--kind <kind>] [--json]` | Changes the goal or the kind of a task that is not retired. `--goal` replaces the text of `## Goal`, written on one line. `--kind` replaces the `- kind:` line, or adds one; a task with no such line is a code task. It refuses a kind that does not have the stage the task is at, and writes nothing. A value the task has already writes nothing. One of the two options is required. |
| `ledger task pr <url> [--task <slug>]` | Records the task's PR: it writes `- pr: <url>`, moves the task to its pr stage and marks it waiting. The link must be `https://github.com/<owner>/<repo>/pull/<number>`. Without `--task`, it records the PR of the worktree you are in. Refused for a task that is parked, blocked, done or lost. A code task cannot become waiting without this link. |
| `ledger task done [<slug>]` | Marks a task done: it writes `- status: done <date>`. A task with no PR becomes done this way after you answer "Goal met". A task with a PR becomes done only when gh says the PR is merged. Refused for a backlog task and for one that is parked, blocked, lost or done already. It prints the finalize question to ask next. |
| `ledger task retire [<slug>] [--dry-run] [--force]` | Retires a task. Without a slug, it retires the task of the worktree you are in. It copies the ledger to `~/.claude/ledger-archive/<repo>/<date>-<slug>.md`, and `.claude/evidence/` to the folder of the same name. Then it removes the worktree, or the backlog ledger. It marks the task `(retired <date>)` in its parent and copies its `## Report` to the parent's `## Child reports`. It deletes the branch when the branch is merged: no commits ahead of the default branch, or a merged PR that ends at HEAD. Uncommitted changes, an unmerged branch and child tasks that are not retired each need `--force`. Evidence that cannot be archived whole stops it even with `--force`: a `.claude/evidence` that is not a folder or cannot be read, a symbolic link in it that leaves it, or an archive copy whose evidence differs. `--dry-run` prints the checks and steps; it fetches origin's default branch and changes nothing else. It exits 6, with nothing changed, when one of these checks stops it, when two tasks share the slug or the worktree, or when the worktree is the main checkout, as a person must decide first; a slug no task has exits 1. |
| `ledger store migrate --to <file\|sqlite\|git> [--from <storage>] [--remove-source] [--dry-run]` | Moves the backlog ledgers, the archive with its evidence, and the repo aliases from the storage the setting names, or from `--from`, to the one you name. It copies everything, reads each copy back, and then sets `"storage"` in `~/.claude/ledger-settings.json`. The other storage keeps its ledgers unless you add `--remove-source`. It exits 6, with nothing changed, when the target already has a ledger of the same name, or when git storage will not commit the copy until you act. A move into git storage commits and pushes; a failed push is reported, and the setting still switches. `--dry-run` prints the plan and changes nothing. |
| `ledger store migrate --repo-ids [--dry-run]` | Once, for ledgers filed under the folder name of a checkout, as before repo keys: moves each to its repo's key, with its evidence, and keeps the folder name as an alias. It only renames on the same disk. A ledger whose checkout is gone or cannot be told, that lies on another disk, or whose name the key already has, stays where it is for you to move by hand, and the command exits 1. It exits 6 when one it leaves fits more than one checkout or repo, as only you can pick. With git storage, it commits and pushes the moves; the aliases stay on the machine that ran it. `--dry-run` prints the plan, changes nothing, and exits the same way. |
| `ledger store migrate --pending [--json]` | Lists what `--repo-ids`, `--active` and `--records` would move, in the order they run: each task from where to where. A task a move would leave is marked with the reason. It prints `Nothing to move.` when nothing is left, and changes nothing. `--json` prints the list as one JSON object. `bin/deploy` reads this list to offer the moves. The list is a preview: each move checks again when it runs, so it can still leave a task the list showed as movable. |
| `ledger store sync init <url>` | Sets up git storage in `~/.claude/ledger-data` from a private GitHub repository. It asks `gh` whether the repository is private, and stops when it is not, or when `gh` cannot tell. An empty repository gets its layout, pushed at once; a repository another machine set up keeps its contents; any other repository is refused. It does not change the storage setting. |
| `ledger store sync [--quiet]` | With git storage: asks `gh` whether the repository is still private, commits the ledgers, pulls with a rebase, checks that the commits hold only ledgers and no secret-like text, and pushes. It pushes nothing when it stops, and names the file or `file:line`. It exits 6 on a conflict, a check that fails, or a `gh` that is not signed in, and 1 on a network failure. `--quiet` prints nothing, asks `gh` once a day, and exits at once when another `--quiet` sync runs; the background push after each command uses it. |
| `ledger store pull [--quiet] [--json]` | With git storage: fetches the ledgers of your other machines and rebases the commits made here onto them. It pushes nothing and commits no ledger changed here. After a rebase it may add one commit that puts archived ledgers back as the repository has them. When the pull cannot complete, it leaves the clone as it was. It exits 6 when a person must act, such as on a conflict, and 1 when a later pull may work, such as on a network failure. With file or SQLite storage, it does nothing. `--json` prints `{"ok":true,"changed":…}`, where `changed` says whether the pull brought anything. |
| `ledger serve [--port <n>]` | Serves every task as JSON over HTTP on this machine until Ctrl-C. See [The task server](#the-task-server). |
| `ledger dispatch account [<host>]` | Prints the Claude account a new T3 thread on this machine, or on `<host>`, would start on, when the dispatch settings hold a pool of accounts. Each launch picks the account with the most quota left. See [Several Claude accounts](docs/usage.md#several-claude-accounts). |
| `ledger worktrees` | Shows each linked worktree of this repo: size, last commit, uncommitted files, ledger and PR, largest first. |
| `ledger worktrees prune <name>\|--all [--dry-run]` | Deletes the git-ignored build folders (`.build`, `.expo-prebuild`, `.cache`, `build`, `.DerivedData`) and the worktree's own Xcode build folder, `.claude/worktrees/.build/<name>` in the main checkout, each of 0.05 GB or more. It never deletes anything else in `.claude`, nor anything in `node_modules` or `Pods`. `--dry-run` only lists the folders. It exits 1 when a folder could not be deleted. |
| `ledger worktrees prune-orphans [--dry-run]` | Deletes the Xcode build folders in `.claude/worktrees/.build/` whose worktree git no longer lists. It keeps `.main`, the folder of the main checkout. `--dry-run` only lists the folders. It exits 1 when a folder could not be deleted. |
| `ledger models list\|check\|update` | Lists the models of `tools/models.json`, checks the agents, rules and notes against it, or changes both together. `update add\|price\|retire\|lane` takes `--dry-run`. See [Refreshing the models](CONTRIBUTING.md#refreshing-the-models). |
| `ledger deploy [options]` | Runs `bin/deploy` from this repo. The options pass through, so `ledger deploy --dry-run` prints every change and writes nothing. |
| `ledger help [command]` | Prints help for `ledger`, or for one of its commands. |

### Where the ledgers are kept

Every ledger is kept in the ledger store: the active ledgers, the backlog
ledgers and the archive. Read a ledger with `ledger show`, and write it one item
at a time with `ledger notes`. The ledgers are files by default, at the paths this README names.
An active ledger is `~/.claude/ledger-active/<repo>/<slug>.json`. To keep them in one SQLite
database, `~/.claude/ledgers.db`, write this to `~/.claude/ledger-settings.json`:

```json
{ "storage": "sqlite" }
```

SQLite storage needs Node.js 22.13 or later, and 23.4 or later on Node.js 23.
A settings file that is not valid
JSON, or names another storage, makes every command that uses the storage
exit 1; `ledger --help` still works, and hooks print the error and exit 0.
The database also holds the evidence files of each archive copy. Read a ledger or its evidence with
`ledger show`. A change of the setting by hand does not move the ledgers.
Use `ledger store migrate --to sqlite` or `ledger store migrate --to file`: it
copies the ledgers, checks the copy, and then changes the setting.

To share the backlog and the archive between machines, use git storage: a
clone of a private GitHub repository at `~/.claude/ledger-data`. Run
`ledger store sync init <url>` once on each machine, then `ledger store migrate --to git`.
Each command that changes a ledger commits it and pushes in the background,
and each session start pulls. Evidence stays on the
machine. Your other machines list a task you started here as
`active on <host>`, and read its ledger, but cannot change it. `"host"` in
`~/.claude/ledger-settings.json` names the machine; without it, the host name
does. A secret scan and an allowlist guard
every push, a manual `git push` in the clone too: the clone sets its own
`core.hooksPath`, so hooks from a global one do not run there.
`git push --no-verify` skips that pre-push hook, and with it the scan and the
allowlist.
[docs/usage.md](docs/usage.md) explains setup, what is pushed, what the scan
does not find, and what to do on a conflict.

#### Security limits of git storage

The secret scan looks for known key formats, line by line, in UTF-8 text. It
does not find a key split over two lines, a key in UTF-16 text, or a
random-looking string that matches no known key format: it has no entropy
check. These gaps are accepted. Keep keys out of ledgers; the repository must
stay private.

Do not run `git push` in the clone yourself: that is not supported. The
pre-push hook still checks such a push, but ledger puts a changed hook back
only when a ledger command, `ledger store sync` or a session start runs. Push with
`ledger store sync`.

### The task server

`ledger serve` is one process that serves every task as JSON over HTTP, so
pages such as a task board need not collect tasks on their own. Start it by
hand in a terminal; Ctrl-C stops it.

```sh
ledger serve              # http://127.0.0.1:7420
ledger serve --port 8080
```

Open http://127.0.0.1:7420/ for the task board. The first open builds the page,
which needs Node 20.19+ or 22.12+.
You can also edit and make tasks there; see
[Editing a task in the page](docs/usage.md#editing-a-task-in-the-page).

It listens on 127.0.0.1 only. A request whose `Host` header is not
`127.0.0.1:<port>` or `localhost:<port>` gets 403. This stops a web page that
points its own name at 127.0.0.1 from reading your tasks.

| Route | What it gives |
|---|---|
| `GET /health` | `{"ok":true,…}` with the server's process id, start time and number of open event streams. |
| `GET /tasks` | What `ledger list --archived --json` prints. |
| `GET /tasks/<repo>/<slug>` | What `ledger show <slug> --repo <repo> --json` prints. Its `record` field holds the fields the page can edit, or `null` for a ledger in the old Markdown form. Write the repo key URL-encoded, such as `github.com%2Fme%2Fapp`. |
| `GET /trees/<slug>` | What `ledger tree show <slug> --json` prints. |
| `GET /events` | A stream of Server-Sent Events: `hello` with the task list when the stream opens, `snapshot` with the task list each time it changes, `pr` when a PR changes state, and `write` for each write the server runs. |
| `GET /tasks/<repo>/<slug>/dispatch` | What `ledger dispatch pick` prints for the task: the machine it would start on. It writes nothing. |
| `POST /tasks/<repo>` | `ledger task new`, in the one checkout of the repo on this machine. Body: `{"slug","goal"}`, and optionally `"kind"`, `"labels":[…]` and `"requires":[…]`. A goal that starts with `#`, is a placeholder such as `<goal>`, or opens a code fence is refused. |
| `POST /tasks/<repo>/<slug>/edit` | `ledger task edit`. Body: `{"goal"}`, `{"kind"}` or both. |
| `POST /tasks/<repo>/<slug>/park` | `ledger task park`. Body: `{"reason"}`. |
| `POST /tasks/<repo>/<slug>/unpark` | `ledger task unpark`. Body: `{}`. |
| `POST /tasks/<repo>/<slug>/block` | `ledger task block`. Body: `{"on"}`. |
| `POST /tasks/<repo>/<slug>/unblock` | `ledger task unblock`. Body: `{}`. |
| `POST /tasks/<repo>/<slug>/requires` | `ledger task requires`. Body: `{"requirements":[…]}`; an empty list clears them. |
| `POST /tasks/<repo>/<slug>/tree/add` | `ledger tree add`. Body: `{"child"}`, the slug of a task in the same repo. |
| `POST /tasks/<repo>/<slug>/tree/remove` | `ledger tree remove`. Body: `{"child"}`, as for `tree/add`. |
| `POST /tasks/<repo>/<slug>/tree/order` | `ledger tree order`. Body: `{"children":[…]}`, slugs of tasks in the same repo. |
| `POST /tasks/<repo>/<slug>/tree/depends` | `ledger tree depends`. Body: `{"on":[…]}`, each a slug, `<slug>@<absolute path>` or `<slug>@<repo key>`; an empty list clears them. |
| `POST /tasks/<repo>/<slug>/notes` | `ledger notes batch`. Body: `{"items":[["note","…"],…]}`, at most 50 items. An item is `decide`, `constraint`, `question`, `note`, `next`, or `remove` of a decision, constraint, question or note. |
| `POST /tasks/<repo>/<slug>/discard` | `ledger task discard`, which deletes a backlog task without archiving it. Body: `{}`. |
| `POST /tasks/<repo>/<slug>/labels` | `ledger notes label add`, then `remove`. Body: `{"add":[…],"remove":[…]}`, such as `{"add":["sdk-59"],"remove":["ios"]}`. |

Every `POST` route is a write. A write needs `Content-Type: application/json`
and an `X-Ledger-Request` header. A write with an `Origin` header is refused
unless it is `http://127.0.0.1:<port>` or `http://localhost:<port>`. Each route
takes one method; any other method gets 405.

A page needs only `/events`. Its `hello` event carries `tasks`, the task list
that each later `snapshot` is compared with, so no change between the two is
lost. Before the server has read the list once, `hello` waits for that read; if
the read fails, `hello` has no `tasks`, and the first `snapshot` follows once a
read works.

A write that fails gives one of these codes:

| Code | Why |
|---|---|
| 400 | The body does not have the keys and types its route takes, or a string in it holds a NUL character. |
| 403 | The `X-Ledger-Request` header is missing, the `Origin` is another site, or the `Host` is not this server. |
| 404 | The task is retired, or the path names no route. |
| 409 | The task has no checkout on this machine, or has two, or its worktree is not on this machine. A `discard` of a task that is not in the backlog also gets 409. |
| 409 with `"needsOperator":true` | The CLI exited 6, which means the operator must decide. A `discard` while two backlog ledgers have the slug also gets it. |
| 413 | The body is larger than 16 KiB. |
| 415 | The `Content-Type` is not `application/json`. |
| 422 | The write command failed with another exit code; the body says why. |
| 502 | The CLI could not show or list the task, such as when no task has that name. |

Every read runs the `ledger` command. `list` and `show` run with
`--no-pr-check`, and `tree show` never asks GitHub. So a read never marks a
task done. A read also never starts the background push of git storage.

The server notices changes in three ways. It watches the store: the clone
folder with git storage, the database file with SQLite storage, and the
backlog, active, archive and label folders with file storage. It
runs `ledger store pull` every minute. It asks `gh` every 3 minutes about the
PR of each task on this machine that has one and is not done. It sends a `snapshot` event only
when the task list or a task board has changed. A board can change while no task
does, such as when a worktree gains a commit or a PR is opened. The server reads
the worktrees and LLP documents again at each store change, pull and PR check,
and the list of the repo's PRs at each PR check.

The server writes on its own only when `gh` says the PR of a waiting task is
merged. Then it runs `ledger notes stage pr pass` if the task is still at its pr stage, and
`ledger task done`. It prints each of these writes in the terminal. Every
write, a label edit too, goes out as a `write` event. The server never merges or
retires a task.

One server runs at a time. `~/.claude/ledger-server.lock` holds its process
id, and a second `ledger serve` exits 1. LLP 0003 explains these choices.

## Commands

The ledger mod adds these commands. Claude Code puts the plugin name in front
of every command that a plugin writes as a markdown file, so a plain `/task`
does not exist.

A hook answers `/ledger`, `/ledger:help`, `/ledger:worktrees`,
`/ledger:retire`, `/ledger:archive`, `/ledger:all` and `/ledger:parent`
directly, without a model turn. Most of them only print.
`/ledger:retire` and the three prune forms of `/ledger:worktrees` delete files.
Add `--dry-run` to see what they would delete first. The other commands run a
model turn, for example to write a ledger, start a task, or switch to one.

When every step of the session's task is done, the end of the turn deletes the
build folders of the task's worktree. It uses the checks of
`/ledger:worktrees prune`. The folders move at once to a trash folder, and a
background process deletes them. So the turn does not wait. The trash folder
goes in the worktree's git folder when that folder is on the same disk. Then
`git status` does not show it. Otherwise it goes next to the build folder.
There, `git status` shows it until the delete ends. A file
`.claude/build-folders-pruned` in the worktree stops a second prune. A failed
prune also writes this file, so the failure is shown once. The file names the
command to prune by hand. When the task has open steps again, the file is
removed, so the next finish prunes again.

When the first line under the task's `## Next step` starts with `Done`, a row
of buttons shows above the prompt box. **Retire &lt;slug&gt;** puts
`/ledger:retire <slug>` in the prompt box. For a child task whose parent has a
child task that has not started, **Next: &lt;child&gt;** puts
`/ledger:go <parent>` there. A click only fills the prompt box; you press Enter
to run the command. The text lines that name these commands stay, so hosts
without a prompt box, such as SDK hosts, still show them.

### Daily use

| You type | What happens |
|---|---|
| `/ledger` | Prints each task ledger's goal, current step and next step. A parent task in this repo's backlog is listed too, marked `(backlog)`, with its child tasks under it; so is that task's own parent task in the backlog. Other backlog tasks are not listed. |
| `/ledger <name>` | Prints each ledger whose name contains `<name>`, in any case. More than one ledger can match. |
| `/ledger:help` | Prints one line for each `/ledger` command. |
| `/ledger:task <description>` | Writes a separate task. The agent picks a short name, writes the goal, and runs `ledger task new`. The command writes a ledger with the goal filled in to the backlog, `~/.claude/ledger-backlog/<repo>/<name>.md`, with no branch or worktree yet. `/ledger:task` never starts the task, also when no other task is open. The reply ends with the `start:` line that `ledger task new` printed: `/ledger:go <name>` in a checkout of the task's repo, otherwise a `ledger go <name>@<key>` command with the key of that repo. Type it to clear the session and continue in the new task. You do not open a new terminal. `--stack` makes the branch and worktree at once, on top of the current branch. |
| `/ledger:task <description> --start` | Writes the task as above, then runs `/ledger:go <name>@<key> --new-thread`, so the task starts in a new session. This session never starts it. |
| `/ledger:quick <request>` | Does a small change with no task. Another plugin may start it in a new session, and then the reply shows where. Without one, this session does it. |
| `/ledger:task --here [<slug>]` | Gives the linked worktree this session is in a ledger, instead of a new worktree. Without a slug, the task takes the branch name without its owner prefix. It refuses the main checkout and a worktree that already has a ledger. The reply is the path of the new ledger. |
| `/ledger:update` | Writes the step status, the subagent reports, the decisions and the next step to the task's ledger. Its reply says only that the ledger is updated. With no ledger in the working directory, the agent creates nothing and tells you to use `/ledger:task`. |
| `/ledger:close` | Writes the ledger the same way, then clears the session. Type `go` later to continue. It never starts a task: with no ledger in the worktree, it prints why and does nothing. |
| `/ledger:next` | Writes the ledger the same way, clears the session, then sends `go <name>`, so the fresh session continues from the next step. When every step is done, it first says how to retire the task, and deletes its build folders as every finished turn does. For a child task, it says that control goes back to its parent, and names no other child task. Like `/ledger:close`, it never starts a task. |

### Switching and parking

| You type | What happens |
|---|---|
| `/ledger:go <slug>` | Switches to the task named `<slug>`; `/ledger` shows each name. If the session has a task ledger, the agent writes it first. The session then clears and `go <slug>` is sent, so the fresh session moves into that task's worktree. If that task was parked, the mark is removed. A backlog task first gets its branch and worktree. When no task has that name, the agent makes it: it writes the goal from the conversation, then makes the ledger, branch and worktree. If no ledger exists at the end of the turn, for example because it had to ask you what the task is, the session does not clear. The branch starts at the `--base` ref given when the task was written. Without one, it starts at the commit that `origin/HEAD` points to. Nothing fetches first, so that commit is from your last `git fetch`. Without `origin/HEAD`, the branch starts at the branch that the main checkout is on. A backlog task starts only from a session in its repo. From another repo, `/ledger:go` names the repo and changes nothing. For a parent task, `/ledger:go` starts its next child task instead: the first one under `## Children` that is not started yet and is still in the backlog. A child task in another repo is promoted there, and the session stays where it is. When you leave a task whose steps are all done, it first says how to retire it, and deletes its build folders as every finished turn does. |
| `/ledger:go <slug> --new-thread` | Asks for the task to start in a new session, on the machine best suited to it. Another plugin does that. Without one, it switches here, as `/ledger:go <slug>` does. It cannot go with `--here`, `--dispatch` or `--on`. |
| `/ledger:park [<slug>] <reason>` | Marks a task parked, with the date and the reason. With the slug of another task, it only marks that task. Without a slug, it writes this task's ledger, parks it, then clears the session. |

### Big work

| You type | What happens |
|---|---|
| `/ledger:parent [<name>] [--label <label>]…` | Prints a parent task and, for each child task, its labels, status, next step and report. `--label` shows only the children that carry every label named. A retired child task's report comes from the parent ledger's `## Child reports`. Without a name it shows the task this session is in when it has child tasks, or else that task's parent task. |
| `/ledger:parent <name> add <child>` | Makes `<child>` a child task of `<name>`. It writes both ledgers. A parent task ties together tasks that ship separately, such as stacked PRs. Write `<child>@<path>` for a child task in the repo that holds `<path>`. See [Parent tasks](docs/usage.md#parent-tasks). |
| `/ledger:parent <name> remove <child>` | Removes that relation from both ledgers. |

### Cleanup and overview

| You type | What happens |
|---|---|
| `/ledger:retire [<slug>] [--force]` | Copies the task's ledger and its `.claude/evidence/` folder to `~/.claude/ledger-archive/<repo>/`, removes its worktree and deletes the local branch when every commit on it is in the default branch or in a merged PR. A branch with commits after its PR merged stays. Last, it deletes the worktree's build folders in the background, so a big folder does not hold up the retire. It needs `--force` for uncommitted changes, for a branch that has commits not in the default branch and no merged PR, and for a parent task with active child tasks. Retiring a child task marks it retired in its parent ledger, also when the parent is in another repo. It also copies the child task's `## Report` under `## Child reports` in the parent ledger, and warns when there is no report. A child task in another repo blocks its parent until it is retired there; a missing one blocks too. A backlog task of this repo has no worktree or branch: its ledger is archived, then deleted from the backlog. Without a slug it takes the task this session is in. |
| `/ledger:retire [<slug>] --dry-run` | Lists what retiring the task would do: its worktree, branch, uncommitted changes and archive path, or for a backlog task its ledger and archive path. It names any active child tasks, which need `--force`. It deletes nothing. |
| `/ledger:archive [<term>] [--all] [--label <label>]…` | Lists this repo's archived ledgers in `~/.claude/ledger-archive/`, newest first, one line each. A term keeps the ledgers that contain it, in any case, and shows the first matching line. `--all` lists every repo. `--label` keeps the ledgers that carry every label named. |
| `/ledger:worktrees [--label <label>]…` | Prints a table of the repo's linked git worktrees, largest first, with size, last commit, changed files, ledger and PR. `--label` keeps the worktrees whose task carries every label named. |
| `/ledger:worktrees prune <name>` | Deletes the build folders of that worktree. It keeps `node_modules`, `Pods`, `.claude` and the worktree itself. |
| `/ledger:worktrees prune <name> --dry-run` | Lists those build folders and their sizes. It deletes nothing. |
| `/ledger:worktrees prune --all` | Deletes the build folders of every linked worktree, never the main checkout. It shows one table per worktree and the total freed. A worktree that fails is reported, and the others are still pruned. |
| `/ledger:worktrees prune --all --dry-run` | Lists the build folders of every linked worktree and their sizes. It deletes nothing. |
| `/ledger:worktrees prune-orphans` | Deletes the Xcode build folders of worktrees that no longer exist. Each folder is named after its worktree, so a folder no worktree matches is an orphan. It never deletes `.main`, the folder of the main checkout. |
| `/ledger:worktrees prune-orphans --dry-run` | Lists those folders. It deletes nothing. |
| `/ledger:all [--label <label>]…` | Prints one table of every task ledger on the machine, from every repo, newest first, with its labels, parent and next step. A status column gives each task's status: active, parked, backlog or retired. The title line counts the live tasks: active, parked and backlog. A child task follows its parent as `↳ <child>`, also when the parent is in another repo. It reads the ledgers of every known repo from the store each time. `--label` keeps the tasks that carry every label named. |
| `/ledger:deploy [--machine <name>]` | Runs `ledger deploy --latest`: it fast-forwards the main checkout of the ledger repo to the default branch of origin and deploys it, asking nothing. It deploys nothing when the main checkout has uncommitted changes to tracked files, is on another branch, or has commits that origin lacks. The reply names the deployed commit, each mod it installed or reinstalled, and each warning. When a mod changed, it sends `/reload-plugins` to each open Claude thread in T3, queued behind a running turn, and says which threads reloaded. `--machine <name>` starts the same command on another machine linked in T3, where you approve it. |

To remove a finished worktree, use `/ledger:retire <slug>` or
`ledger task retire <slug>`. It archives the ledger first, then removes the
worktree and its Xcode build folders. For a task in the backlog, it archives
the ledger, then deletes it from `~/.claude/ledger-backlog/<repo>/`.

## Install

```sh
git clone https://github.com/chrfalch/ledger.git
cd ledger
bin/deploy --dry-run   # print every change, write nothing
bin/deploy
```

A clone made before the project was called ledger can still be in a folder
named `agent-config`. Deploy works from any folder name.

You need Claude Code, Node.js 20.12 or later, `bash`, `git`, and `jq`. Deploy
runs on Node. `bash` runs the git hook dispatcher that deploy installs. Every
hook script and the status line use `jq`. Python is no longer needed. The
GitHub CLI, `gh`, finds merged PRs for `/ledger:retire` and for the retire hint
of `/ledger:next` and `/ledger:go`. `/ledger:worktrees` uses it for its PR
column. Without `gh`, these parts do not show. The first run of `bin/deploy`
runs `npm ci`, which installs dependencies into `node_modules` and writes the
npm cache in `~/.npm`. Codex CLI, the argent MCP server, the `gh stack`
extension and T3 Code's Antigravity provider are optional; deploy has a flag to skip each one.

Run `bin/deploy` with no flags in a terminal to start an interactive wizard.
Its menu has Deploy, Migrate, and Revert the last deploy. Every deploy moves
active ledgers into the store without asking. After Deploy, the wizard lists
any other stored task data still in an older format and asks whether to move it
now. It also lists each task that needs a person, with the reason; when only
such tasks are left, it asks nothing.
Migrate runs those moves, or switches the store type. Flags work as before and
skip the wizard; `bin/deploy --migrate` runs the pending moves without asking,
and does not offer to pull new commits first.
See [Moving stored task data](docs/installation.md#moving-stored-task-data).

Deploy also links the `ledger` command into `~/.local/bin`. If that folder is
not on your `PATH`, deploy prints the line to add. See
[From the terminal](#from-the-terminal).

Then add three variables to your shell profile:

```sh
export CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=30
export BASH_MAX_OUTPUT_LENGTH=10000
export MAX_MCP_OUTPUT_TOKENS=10000
```

That is the happy path. [docs/installation.md](docs/installation.md) has the
flags, what deploy owns, what it never touches, and how to undo it.

### Update

Claude Code reads the plugins in `mods/` directly from this checkout, not from
a copy. So a change that only touches a plugin needs no deploy. After it is
merged, run `git pull` here, then restart Claude Code or run `/reload-plugins`.

For any other change, run `git pull` in the clone, then run `ledger deploy`.
A copy deployed before the `ledger` command existed has no `ledger` on your
`PATH` yet; run `bin/deploy` once instead.

### First five minutes

Check that the install worked before you start real work. Open a new terminal
so the shell variables load, then start Claude Code in any repo.

1. In the terminal, run `ls ~/.claude/agents/`. The list should include
   `researcher.md`, `runner.md`, `reviewer.md`, and `opus-implementer.md`. The
   Codex and argent agents appear only if you did not skip them at deploy.
2. In the terminal, go to a folder outside the clone and run `ledger --help`.
   It should print the list of `ledger` commands. If the shell does not find
   `ledger`, add the `PATH` line that deploy printed to your shell profile.
3. With v1 turned on, type `/ledger` and then `/ledger:help` in Claude Code. Both
   commands should run. With v1 off, as deploy leaves it, Claude Code does not
   know them.
4. Ask `What are we working on?`. It should say that no task is open, because
   this repo has no ledger yet.
5. Pick a small real task that touches more than one file, and type
   `Start a new task: …` with a sentence describing it. You should get a plan
   and a question asking you to approve it. Answer `yes` and follow along.

If step 1 or step 3 fails, run `bin/deploy --dry-run` again and read what it
would change.

## The problem

Claude Code re-reads the whole conversation on every turn. So a long session
costs more with each turn. You can clear the session to stop that cost, but
then the agent forgets the task: the goal, the plan, and what is done.

ledger solves this in three ways:

1. The task state lives in a ledger file, not in the conversation. A fresh
   session reads the file and continues.
2. Each task gets its own git worktree. Two tasks never share a checkout.
3. Subagents do different types of work when needed and return short reports.
   Build logs and wide code searches stay out of the main session.

## What it ships

A Claude Code multi-agent setup. It gives the top-level session a contract: plan
the work, delegate it to subagents, review the result, and keep the state in a
file instead of in the conversation. It ships five things:

- **An orchestrator contract** — rule files that load in every session and tell
  the top-level agent how to work.
- **Ten subagents** — investigation, execution, implementation, and review
  lanes, each pinned to a model.
- **A task ledger** — a small file that holds the task state, so a session can
  be cleared and restarted without losing anything.
- **Four hook scripts and `ledger hook` across five hook events** — they put
  the ledger back into context when a session starts, and protect it when a
  session compacts.
  They block writes that would put a ledger in the wrong place or lose it, and
  Xcode builds into a wrong folder. They warn when the deployed config is old,
  and allow a retry of a denied read-only call. Usage pace warns when Claude
  runs ahead and guides model routing. A status line script records the usage
  snapshot. See [The hooks](docs/installation.md#the-hooks).
- **A ledger mod** — a Claude Code plugin that adds `/ledger` and thirteen
  `/ledger:` commands. [Commands](#commands) lists each one.

To set it up, see [Install](#install).

## Why it is shaped this way

One number drives the design. In eight weeks of one operator's sessions, 86% of
the spend was re-reading context, not generating output — 257 tokens read for
every one written. Everything you read stays in the session and is paid for
again on every later turn.

So the setup pushes verbose work out of the main session. A build log goes to
`runner`, which returns a verdict. A wide code search goes to `researcher`,
which returns a short report. Implementation goes to an implementer, which
returns a diff and a report. The main session stays small, and it stays the
place where planning, routing, and review happen.

## Documentation

| Document | What it covers |
|---|---|
| [docs/usage.md](docs/usage.md) | The daily loop, a worked example, the ledger, clear points |
| [docs/examples.md](docs/examples.md) | Two longer examples: a new task with `/ledger:next`, and a backlog task |
| [docs/installation.md](docs/installation.md) | Prerequisites, every flag, what deploy owns, revert |
| [docs/fleet.md](docs/fleet.md) | The ten agents, their models, and the routing rules |
| [docs/customizing.md](docs/customizing.md) | Changing models, gating rules, adding an agent, tests |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Forking, what to send back, what must never be committed |
| [DECISIONS.md](DECISIONS.md) | Why the setup is shaped this way |
| [llp/](llp/) | Design documents: how the ledger system is built, and plans for it |

New design goes in `llp/`, one numbered document per topic. `DECISIONS.md`
stays as the history of past decisions. Run `npm run llp` to check the
documents and the links to them.

## Layout

```
rules/                    the orchestrator contract, one file per topic
agents/                   the ten subagents
docs/                     this documentation
ledger.template.md        the starting text of each new task ledger
notes/                    rule detail the rules point to, read on demand, and the rationale behind them
DECISIONS.md              why the setup is shaped this way
llp/                      design documents, checked by npm run llp
settings.policy.json      Claude Code keys this repo asserts
codex/policy.toml         Codex keys this repo asserts
mods/ledger/              the /ledger command and its /ledger: commands, /ledger:worktrees included (a Claude Code plugin)
mods/ledger-t3/           the T3 Code add-on to the ledger mod (a Claude Code plugin)
.claude-plugin/           marketplace.json, which lists the plugins in mods/ for Claude Code
hooks/                    the hook scripts and status line that deploy installs
githooks/                 the git hook dispatcher that deploy installs
tools/                    the deploy code, its wizard and CLI, the settings merge and the rule filter
tests/                    the tests for tools/, bin/ and hooks/
bin/deploy                installs everything above
bin/ledger                the terminal command: lists tasks, the archive and parents; writes task, go, park, unpark and parent changes; retires tasks; shows and prunes worktrees; runs deploy
bin/cc-dd-path            prints and creates the Xcode build folder for a worktree and configuration
CONTRIBUTING.md           forking, what to send back, what must never be committed
```

## Notes

Agents you add under `~/.claude/agents/` that are not in this repo are left
alone by deploy. Keep private or employer-specific agents there, not here.

No secrets belong in this repo. Nothing here reads a key or a token.

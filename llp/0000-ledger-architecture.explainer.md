# LLP 0000: Ledger architecture

**Type:** Explainer
**Status:** Active
**Systems:** ledger CLI, ledger store, ledger plugin, hooks, rules, subagents
**Author:** Christian Falch / Claude
**Date:** 2026-11-19
**Related:** LLP 0001

## Summary

This document describes the ledger system as the code builds it today. A
ledger is the notes of one task: its goal, plan, decisions and next step. One
command, `ledger`, reads and writes all ledgers. A store keeps every ledger,
as files, in one SQLite database, or in a private git repository that several
machines share. A Claude Code plugin
exposes the command as `/ledger:` commands. At session start, hooks show a
short report on the current task: what needs the operator, where the task sits
in its tree, and its next step. `ledger show` prints the whole ledger. Hooks
also block unsafe writes. Rules tell the agent when to use all of
this.

[LLP 0001](0001-ledger-workflow.plan.md) is the plan for what comes next. This
document describes only what exists.

## Overview

The system has five parts:

1. The `ledger` command, in `tools/ledger/` and started by `bin/ledger`.
2. The store, which keeps active and backlog ledgers, archive copies and repo
   aliases.
3. The plugin, in `mods/ledger/`, which gives Claude Code the `/ledger:`
   commands.
4. The hooks, which Claude Code runs through `ledger hook <event>`.
5. The rules and agents, in `rules/` and `agents/`, which tell the agent what
   to do.

A task has one ledger at a time. Where the ledger is tells the task's status,
and inside active, its status line tells the detail:

| Where the ledger is | Status |
|---|---|
| Backlog, in the store | `backlog` |
| Active, in the store, naming its worktree | `active`, or the value of its status line: `parked`, `blocked`, `waiting` or `done` |
| Active, in the store, with a lost mark | `lost` |
| Archive, in the store | `retired` |

`toTask` in `tools/ledger/tasks.ts` sets the status this way. The tool writes
the status line under `## Location` as
`- status: <value>[ <date>][ — <detail>]`, such as
`- status: parked 2026-11-23 — waiting on design`. A line in any other form is
a note. An older ledger may still have a `Parked: <date> — <reason>` line
first under `## Next step`, or a `- state:` line with one of those values. It
reads as that status, and the next write saves it as the status line. When a
waiting task names its PR in `- pr:`, `ledger show` and `ledger list` ask gh
about that PR, and mark the task done once it is merged
(`markMergedDone` in `tools/ledger/write.ts`). They skip a task that has no live
git worktree of its repo on this machine, such as one of another machine, one
whose folder is gone, or one whose folder git does not list as a worktree. A write of the done mark that fails is a warning on stderr,
and the command goes on with the task as read.

A lost mark wins over the status line.
`ledger store repair <slug> --lost` writes the mark, a
Location line `- lost: <date> — folder <path> not found`, or `- lost: <date>`
for a task that records no worktree. A `- lost:` line counts as the mark only
in the exact form written for the recorded worktree. Any other `- lost:` line
is a note and is kept as it is.

A moved mark does not change the status, but it changes where the task is.
`ledger task move <slug> --to <host>` writes it on the machine the task
leaves, as the Location line
`- moved: from <old host> at <ISO time>, branch <commit>`, and sets
`- host:` to the new machine (`moveTask` in `tools/ledger/move.ts`). While the
mark is there, the task counts as on no machine: its worktree line names the
old machine's folder, and the new machine has none yet. A machine with no
host label is never the new host (`movedHere` in `tools/ledger/tasks.ts`).
`ledger go <slug>` on the new machine pulls the store once only when its
copy names another machine as the host. It gives the task its worktree
there (`arriveMoved`): a linked worktree of the repo on the task branch, at
any path, is taken up again unless another task names it, and else one is
made, which a git failure removes again. Then one record write removes the
mark and, with a session known, takes the claim over, so the record never
loses its mark while the old session still holds it. A parent task never moves: its child tasks move
one by one. A `- moved:` line in any other form is a note.

## Components

### The ledger command

`tools/ledger/cli.ts` defines the commands with `commander`. `bin/ledger` runs
it. Its second line is for bash, which starts Node, and a comment to Node: for
two hooks it first tries to answer without Node (see [Hooks](#hooks)).
`bin/ledger` checks for Node 20.12 or later and exits 1 on an older version, for `ledger hook` too. It runs `npm ci` when the dependencies are
missing. For `ledger hook` it installs nothing: it reports the missing
dependencies on stderr and exits 0, so the tool call goes ahead. For `ledger
statusline` it installs nothing either: it prints nothing and exits 0, as the
status line refreshes often and must not reach the network. The commands
are grouped by what they change (D30 in LLP 0001).
`ledger --help` lists the groups, and `ledger <group> --help` the commands of
each:

- `task`: makes, starts, claims, parks, retires and reads tasks.
  - `new`: writes a backlog ledger from `~/.claude/ledger.template.md`.
    With `--stack`, it makes the worktree and branch at once, on top of the
    current branch, and the task is active. With `--here`, it adds an active
    ledger to the linked worktree it runs in (`hereTask` in
    `tools/ledger/write.ts`). It refuses a main checkout. With `--here` and no
    slug given, the slug is the last part of the branch name, else the
    folder name. Without `--here`, it needs a slug.
  - `go`: starts a task. It makes the worktree and branch of a backlog task
    and moves its ledger from the backlog to the active ledgers, naming that
    worktree. For a parent task, it starts the first child task, in order,
    that is still in the backlog and whose dependencies are all retired or
    done (`firstToStart` in `tools/ledger/write.ts`).
  - `claim`, `touch`, `release`: take, refresh and remove this session's
    claim on a task (see Claims under [The plugin](#the-plugin)).
  - `park`, `unpark`: write the status line `parked <date> — <reason>`, or
    remove it when the task is parked.
  - `retire`: archives the ledger (see [Retire and archive](#retire-and-archive)).
  - `abandon`: archives a task that is no longer needed, with nothing merged
    (see [Retire and archive](#retire-and-archive)).
  - `show`, `list`, `archive`: print a task's ledger, list the live tasks, or
    list the archived ledgers.
    `list` covers the live tasks of every known repo. `show` prints the
    active ledger, else the backlog ledger, else the newest archive copy, and
    can also give an archive copy's evidence files. `archive` lists this
    repo's archive, newest first, and can keep only the ledgers that contain
    a term.
  - `gate`: prints the question for a gate, such as plan approval, as JSON
    the question widget takes. `tools/ledger/gates.ts` defines each gate;
    `tools/ledger/finalize.ts` works out the finalize gate's actions from the
    task tree.
- `notes`: writes one item of a task's ledger (see
  [The notes commands](#the-notes-commands)).
- `tree`: `show` prints a parent task with the status of each child task.
  `add`, `remove`, `start`, `order` and `depends` change its children, their
  order and what each waits for. `next` prints the child task that starts
  next.
  A child task may live in another repo. The commands name it as
  `<slug>@<path>`, such as `part@../lib`, or as `<slug>@<key>`, such as
  `part@github.com/acme/lib`, for this machine's checkout of the repo of
  that key (`taskRefByKey` in `tools/ledger/tasks.ts`). `depends` also
  takes the tasks a child waits for as `<slug>@<address>`, such as
  `api@github.com/acme/api`. A dependency keeps the address it was written
  with. `dependencyTask` in `tools/ledger/tasks.ts`
  finds the task under any key of its repo, so a dependency written before
  `ledger store repair --remote` filed that repo under its new key, and the
  old key became an alias, still names the task. When `ledger go`
  starts a backlog child of a backlog parent, it writes the main checkout of
  the clone the child started in on the child's line in the parent
  (`nameChildClone` in `tools/ledger/write.ts`).
- `store`: `migrate` moves the ledgers between file, SQLite and git storage.
  `sync` pushes and pulls the ledgers of git storage, and `sync init` makes
  its clone. `pull` only pulls: it never pushes, and the only commit it can
  make is one that the rebase it shares with `sync` may add to put archived
  ledgers back as the repository has them. It does nothing for file and
  SQLite storage. With git storage, a slug lookup that finds no task also
  pulls once before it says so (`pullAfterMiss` in `tools/ledger/sync.ts`).
- `worktrees`: shows the linked worktrees. `prune` and `prune-orphans` delete
  their build folders. `shed` frees a linked worktree while its PR waits. It
  deletes what `prune` deletes, and the git-ignored package folders that come
  back: the root `ios/Pods`, and, when a lockfile at the root picks an
  install, the root `node_modules` and in a workspace the `node_modules` of
  each package. It then writes `.claude/packages-shed`
  (`shedWorktree` in `tools/ledger/worktrees.ts`). `ledger task pr` runs it.
  The next `ledger go` clones the packages from the main checkout or installs
  them.
- `go`, `list`, `show`: short forms of the `task` commands of the same names.
- `deploy`: runs `bin/deploy`, which installs the files and offers the
  one-time moves that `ledger store migrate --pending` lists. With
  `--latest`, it first fast-forwards the main checkout and runs `bin/deploy`
  with no terminal (see [Deploy](#deploy)).
- `models`: works on the model registry, `tools/models.json`. The code that
  needs a model list, a price or a default model reads it through
  `tools/models.ts`. `list` prints the models. `check` compares the agents,
  rules and notes of the ledger repo with the registry and exits 1 on drift.
  `update add|price|retire|lane` changes the registry and rewrites those
  files to match; `--dry-run` prints the diff only. The deployed copies
  change at the next deploy.
  [LLP 0006](0006-model-registry.decision.md) records the design.
- `root`: `on`, `off` and `status` of the operator's override of the
  pre-tool-use gates (see [Hooks](#hooks)). `on` lasts 30 minutes, or
  `--minutes`, from 1 to 240; run again, it sets a new end time.
- `serve`: a local HTTP server on 127.0.0.1 that serves every task as JSON
  and pushes changes as Server-Sent Events (`tools/ledger/serve.ts`). It reads
  tasks only through the CLI, and those reads never ask GitHub. It also runs
  `ledger hosts --json` and sends each host record as `machines` in the
  `hello` and `snapshot` events, for the page's Machines tab. It runs the task
  writes a page asks for, such as new, edit, park, block, labels, notes and
  tree changes. Each first runs CLI reads, then one CLI command that writes. A
  labels edit that adds and removes runs two write commands (LLP 0003, What
  the server writes). On its own it writes only the stage and done status of
  a task whose PR merged. It also serves
  the task board page at `GET /`. Vite builds the page
  from `web/` into a cache outside the repo, `~/.cache/ledger/web/`. To build
  each repo's board, serve runs `git` in the task worktrees and `gh pr list`.
  On one hub Mac, `ledger serve install --tailscale` lets the operator's other
  devices reach it through Tailscale Serve, under the hub's tailnet name and
  only for the logins in `serve.hub`. The server still listens on 127.0.0.1
  only, on two ports: the local port, and a hub port (`serve.hubPort`) that
  only Tailscale Serve forwards to and that always checks the login.
  [LLP 0003](0003-task-server.decision.md) records the design.

Two commands are for Claude Code and stay out of the help. `session` prints
the ledgers a session in a folder works on. `hook` answers a Claude Code hook
(see [Hooks](#hooks)).

Most commands take `--json`. The plugin reads that output.

#### Exit codes

A command throws a `Failure` (`tools/ledger/failure.ts`) with its exit code,
and `runLedger` in `tools/ledger/cli.ts` returns that code.

| Code | Meaning |
|------|---------|
| 0 | It worked. |
| 1 | Any other failure: a `Failure` with no code of its own. The message says why and what to do. |
| 2 | `ledger go` found no backlog task with that slug, which the plugin takes as a new task to make; `task claim`, `touch` or `release` got no usable session id or a task that is not active; `touch --all` or `release --all` got a slug too; or `deploy --latest` got an argument other than `--json`. `claim` has no `--all`: commander refuses the option with exit 1. |
| 3 | Another session holds the task (`Held`), or the task belongs to another repo. |
| 4 | Not used. |
| 5 | `ledger go` started the task, but its package install failed. |
| 6 | `NEEDS_OPERATOR`: a person must act first. Running it again changes nothing. |

Exit 6 exists so that an agent stops and asks the operator, rather than
retrying or adding `--force`, `--revive` or `--take-over` on its own. The
helper `needsOperator()` throws it. A `SyncProblem` takes its code from its
kind: `conflict`, `allowlist`, `secret`, `incoming` and `private` exit 6, and
`network` and `timeout` exit 1. A `private` problem exits 1 instead when `gh`
fails in the privacy check for a reason other than a missing install or
sign-in, such as a timeout, as a rerun may work (`viewRepo` in
`tools/ledger/sync.ts`). A sync problem of another kind exits 6 only
where a person must act, as for a git lock file whose use ledger could not
check, or a clone with a detached HEAD. A git lock file that a running git or
program may still hold, young or in use, exits 1, as it clears once that
program ends, and so does one that ledger ran out of time to check, as the
next run checks it again. Other paths that exit 6: git storage that is not set up, though
a git that does not finish while it checks the clone exits 1; `sync init` of a
repository whose history holds a path ledger would not check out; a `--repo`
label of `show` or `task retire` that more than one repo has; a retire or
abandon stopped by a check of its plan, by two tasks with one slug or one
worktree, by the main checkout as its worktree or by `--repo` on an active
task; `task done` for a PR that is not merged or a `gh` that is not installed
or not signed in; `task new` for a retired slug without `--revive`; `go` of a backlog task
whose `- requires:` line this machine fails, or that does not read (D86 in
LLP 0001);
`store migrate` into a target that already holds a ledger, or whose copy git
storage will not commit until a person acts; `store migrate --active` that leaves a
ledger to merge or name by hand, or whose record the store will not commit
until a person acts; `--records` that leaves a task kept both as a record and
as Markdown; `--repo-ids` that leaves an item that more than one checkout or
repo fits; `store migrate` whose source has an alias file it cannot read,
or whose target holds an alias it cannot use, or one of the source's aliases
as an alias of another key; `store repair --remote`
whose commit git storage refuses until a person acts, or whose re-pointed
aliases would hide a live task with the slug of one of this repo; a slug two
live ledgers of the repo share, named to `notes --task`, to `task edit`,
`park`, `unpark`, `block`, `unblock`, `done`, `pr`, `retire`, `abandon` or
`gate plan`, `pr` or `finalize`, or to a `tree` command (`theTask`);
`task claim` that sees two or more matches and none active;
`store repair` of a slug two active records share, and a worktree two active
records name (`SharedWorktree`); `go`, `task retire` or `task abandon` of a
task whose record hides Markdown from before records (`HiddenMarkdown`); `sync init` where the clone's folder
exists and git reports it is not a clone of that URL, though a git that cannot
read the clone or its origin exits 1; and `deploy --latest` on a main checkout that has changes, is on
another branch, or has commits not pushed. `store sync --quiet` and the first
push of `sync init` keep the code of the sync. `bin/deploy` exits 6 too, for a
file of your own in the way, and `bin/deploy --migrate` passes on the 6 of a
move it runs or of its check for moves, ahead of any other failure. It exits 6
as well when its last check names a task that waits for a person. With `--json`, the
error object has `"needsOperator": true`; the plugin reads that field, not
the code, so it keeps no copy of it. `tools/deploy.ts` keeps a copy of the
code as `NEEDS_OPERATOR`, as it does not import the ledger.

### The notes commands

`tools/ledger/notes.ts` implements `ledger notes`. Each write command adds or
changes one item of the task record (D29 in LLP 0001), except `batch`, which
makes several:

| Command | Changes |
|---|---|
| `plan add "<step>" --owner <agent> [--note <text>]` | adds a `todo` step, numbered after the highest |
| `plan summary "<text>"` | sets the plan's summary, one line of at most two sentences, in place of any earlier one |
| `plan approve` | sets the plan's approval date to today |
| `step <n> [--status <status>] [--note <text>]` | sets the status or the note of a step, or both; `--note ""` clears the note |
| `decide "<text>" --because <reason> --tag <tag>` | adds a decision dated today |
| `constraint "<text>" --source <where> [--tag <tag>]` | adds a constraint |
| `question "<text>" [--blocks <n>]`, `question --resolve <id>` | adds an open question, or marks one resolved |
| `report --step <n> --file <path>`, `report --parent "<text>"` | sets the report of a step, or `## Report` |
| `note "<text>"` | adds a line to the general notes |
| `next "<text>"` | sets the next step |
| `label add <label…>`, `label remove <label…>` | adds the labels the task lacks, after its others, and registers the colour of each label the registry lacks; removes labels, and fails, removing none, when the task lacks one. Each change reaches every live descendant too (D54 in LLP 0001; `relabelDescendants` in `tools/ledger/write.ts`). The JSON names each descendant written in `descendants`, with the labels it got or lost in `changed`, and each one on another machine whose labels would change in `skipped`; each list is left out when empty |
| `autonomy <level>` | sets the task's autonomy level, written as `- autonomy: <level>` under `## Location`, `ask` too, as a task with none is unset; any level but `ask`, `commit`, `push` and `pr` is refused. `ledger notes check` names a stored value that is no level. `prQuestion` in `tools/ledger/gates.ts` reads it (D57 in LLP 0001) |
| `stage <stage> pass [--step <n>]`, `stage <stage> fail [--back <earlier>]`, `stage <stage> --skip "<reason>"` | records the outcome of the current stage, moves the stage, and adds a dated note |
| `remove <kind> <n> [--dry-run]` | removes one step, decision, constraint, question or note; `--dry-run` prints it and writes nothing |
| `batch` | makes the items of the JSON array on stdin, each the words of a command above, in one write; see below |

`remove` counts `<n>` from 1, by the item's place in its section as `ledger
show` lists it. A note is one line of `## Notes`. A step's `<n>` is its `#`
number, and the other steps keep their numbers. The questions after a removed
question move up one number. A step with a report is refused. A step that an
open question blocks is refused too; a resolved question blocks nothing. A
note line that starts with `#` is a copied heading, and is refused.

A tag is `observed`, `confirmed` or `inferred`. A step report keeps only the
path of its file: relative to the worktree when the file is inside it, else
absolute.

`ledger notes stage` keeps the stages in order. `STAGES` in `kinds.ts` lists
the stages of each kind: code, docs and investigation. `ledger task new
--kind <kind>` sets the kind, code by default, and writes it as `- kind:`.
`ledger task edit --kind <kind>` changes the kind later. It refuses a kind
that does not have the task's current stage. A task at `finished`, or with no
stage, can take any kind. A task with no `kind` is code. The record's `stage`
is the stage the task is at,
and no `stage` means the first. The command's first argument must be that
stage. Pass and `--skip` move to the next
stage, or to `finished` after the last. Fail stays, or with `--back` returns
to an earlier stage. A later stage is refused, as is an earlier one, and the
message says to use `--skip` or `fail --back`. `--step <n>` also sets the
status of plan step n: `red` after red, `green` after build, `reviewed` after
review, `done` after any other stage.

A fail with `--back red` or `--back build` sends the task back to work. When
`ledger worktrees shed` emptied its worktree, the command then restores the
packages as `ledger go` does: it clones them from the main checkout or
installs them (`reinstallShed` in `tools/ledger/install.ts`). A failed install
is a warning. The stage still moves, and the next `ledger go` installs again.

Each fail of the review stage adds one to the record's `reviewRounds`, written
as `- review rounds: <n>` under `## Location`; a record with none has no line.
A pass never resets it. The second rejection adds a sentence to the output:
run the next round at higher effort and tell the operator. From the third on,
the task is blocked on "review rejected three times", or stays blocked, and the
output says to ask the operator. A backlog task is not blocked, as only an
active task can be, and the output does not say it is. The stage still moves
as `--back` says.

Each pass or fail of the review stage also adds one event to the record's
`reviews`: the time as `toISOString` writes it, the verdict (`approve` or
`changes-required`), `runs` and `split`. `--runs <n>` is the number of
implementer runs since the review before, 1 by default. `--split` says that
those runs were planned parts of a split, not retries. Both are refused on
any other stage and with `--skip`, and a skipped review adds no event. The
events are one line under `## Location`, oldest first, joined by `; `:
`- reviews: 2026-12-06T10:15:00.123Z changes-required, 3 runs, split; 2026-12-06T12:00:00.000Z approve, 1 run`.
A record with none has no line. A value with an event that does not read, or
would not render back as written, such as `1 runs`, stays in the notes.

Each command acts on the task `--task` names, or else on the task of the
worktree the command runs in. An archived task is refused. A write changes the
record in the store, through `store.backlog.update` or `store.active.update`,
which hold the record's lock. It parses the ledger with `parseRecord`, changes the record, checks
it with `validateRecord` and writes `renderRecord` of it. When the new item or
the record is wrong, the command exits 1 and writes nothing.

Each command that a batch can hold is two parts. Its function in `notes.ts`,
such as `addStep`, makes every check that needs no record, such as an empty
text or a report file that is missing, and returns a `Change`: the function
that changes a record, and may still refuse. `writeChange` makes one change
in one write. `defineChanges` in `cli.ts` defines these commands once, with
their arguments and options, for both `ledger notes <command>` and the items
of a batch.

`ledger notes batch` reads a JSON array on stdin. Each item is an array of
the words of one command after `ledger notes`, such as
`["step", "2", "--status", "green"]`. A batch holds `plan`, `step`,
`decide`, `constraint`, `question`, `report`, `note`, `autonomy`, `next` and
`remove`. `batchItem` in `cli.ts` parses each item with a fresh commander
parser that `defineChanges` fills, so an item takes the same options as its
command. `notesBatch` in `notes.ts` then makes every change in order on one
record, in one `store.*.update`, so each
item sees the ones before it: a step number, a question id, a removal. The
reports are shortened, and `validateRecord` runs, once, after the last item.
The output is one line for each item, as its command prints, then the
warnings; the JSON has `items`, each with its `command` and what the change
made at that time.

Nothing is written when any item fails. Parse errors and refusals exit 2:
input that is not a JSON array of arrays of strings, an empty array, a stdin
that is a terminal, an item that starts with a flag in place of its command,
a command a batch cannot hold (`stage`, `label`, `check`, `batch`),
`remove --dry-run`, an item that passes `--task` or `--json` as options,
before its command checks its words, and an option or
argument its command refuses. Each item's own checks keep that command's own
exit code, usually 1. `notesBatch` parses and prepares every item before it
looks up the task, so a bad item fails before the store is opened.
`--task` and `--json` go on the batch. A failure names the item by its place
from 1 and its command: `Did not write the batch: item 2 (note): …` before
the lookup, `Did not write <slug>: item 3 (step): …` on the record.

Every write also shortens the report of each step whose status is `reviewed`
or `done` to one line (D31 in LLP 0001). That line is the report's first
non-empty line, trimmed and cut to 160 characters. The reports of other steps stay as they are.

`ledger notes check` reads the ledger and changes nothing. It reports a
record that does not read back the same from its Markdown, an empty goal, an
open question that blocks a step not in the plan, a step report for a step
not in the plan, an unknown kind, and a stage that is not a stage of the kind
or `finished`. It also reports a ledger over `LEDGER_SIZE_LIMIT`, 16,000
characters of `renderRecord`, and names its three largest sections. Every
write runs the same rules on the record it wrote and prints what they find as
warnings, with exit 0.

A question's id is its place in the list, from 1, and is not stored. A
question that is removed or moved by hand changes the ids of the questions
after it, so `--resolve` with an id read earlier can mark the wrong question.

### The store

`tools/ledger/store.ts` defines the store as interfaces. A `LedgerStore` has
five parts:

- `backlog`: ledgers of tasks not started yet, named by slug.
- `active`: ledgers of started tasks, named by slug. Each names its worktree,
  and `byWorktree` finds the task of a worktree folder. It skips a lost task,
  so a new folder at a lost task's old path is free.
- `archive`: copies of retired ledgers, named `<YYYY-MM-DD>-<slug>`, with the
  files of their evidence.
- `oldTaskList`: the text of the task list older versions kept. Only the
  one-time moves read it, and nothing writes it.
- `aliases`: old repo keys, each with the key that replaced it. `replace`
  removes some aliases and adds others in one write, so a stop between the
  two cannot lose an alias.

A ledger the store reads is a `StoredLedger`: its text, and `record`, the
ledger's fields as a `TaskRecord` of `tools/ledger/record.ts`, when the store
keeps the ledger as a record. A legacy Markdown ledger has no `record`.
`ledger show --json` gives the editable fields of it (LLP 0003).

Each ledger is filed under its repo's key. `repoKey` in
`tools/ledger/repo-key.ts` gives it: the address of the remote `origin`, else
of the only remote, such as `github.com/chrfalch/ledger`; else the absolute path
of the main checkout. `repoLabel` gives the short form people see, such as
`chrfalch/ledger`.

Hooks, commands and the plugin read an active ledger from the store too. The
worktree keeps only its `.claude/evidence/`. An active record names the machine
that started it in `- host:`: `"host"` in `~/.claude/ledger-settings.json`, else
the host name (`readHost` in `tools/ledger/settings.ts`). `activeOf` in
`tools/ledger/tasks.ts` makes a task `elsewhere`, with that host, when its
record names another host, and when git lists no worktree of it here. An
elsewhere task is read-only: `ledger go`, park, claim, retire's parent step,
`ledger notes` and `ledger tree add` and `remove` refuse it or leave it alone,
and name its host. A changed record of another host is put back, never
committed (`commitChanges` in `tools/ledger/clone.ts`). The owner of a record
is read from its committed copy in HEAD, so an edit on disk cannot make another
machine's record this one's. Only a record HEAD lacks is read from disk
(`recordOwner` in `tools/ledger/clone.ts`).

"Another host" means a label that is not among `ownHosts`. Each label a machine
stamps on a record goes into `~/.claude/ledger-hosts.json`, a list that stays
on that machine and is never synced (`noteOwnHost` in
`tools/ledger/settings.ts`). Each store gives that list, with the current label,
as `ownHosts`. So after `"host"` changes, the records a machine stamped earlier
are still its own. `updateActive` in `tools/ledger/write.ts` stamps the current
label on such a record at its next write.

The store also keeps a record of each machine (D63 in LLP 0001): `hosts`, the
`Hosts` interface in `tools/ledger/store.ts`, one record per host label, with
its T3 environment, free disk space, live claims and repos. It is not
`~/.claude/ledger-hosts.json`: that file lists one machine's own labels and
stays on it, while a host record lives in the store, and git storage pushes
it as `hosts/<host>.json`. `noteThisHost` in `tools/ledger/this-host.ts`
writes this machine's record at session start, only when it changed, and
`ledger hosts` lists every record. `ledger hosts remove <name>` removes the
record of another machine; it refuses a label among `ownHosts`.
The record's `repos` names one checkout per repo key (LLP 0004 "Project and
checkout"; `keptRepos` in `tools/ledger/this-host.ts`). A key keeps the
checkout the stored record names. A session that starts in another checkout
of the repo does not change it, and an active task whose `- main:` is
another checkout does not either. A key with no checkout gets its first
value from the session's checkout or an active task's main. A stored
checkout that no longer exists, or that is no longer a checkout of its key
(`isCheckoutOf`), counts as none, so a first value replaces it. A stored key
that nothing names stays while its folder exists. A clone by `ledger go` or
a start (`checkoutForGo` in `tools/ledger/repo-clone.ts`) is a first value
too. Only `addRepoToThisHost` replaces a checkout, and only two commands
call it: `ledger task arrive` in a clone the start made, and `ledger hosts
checkout <repo> <path>`. The operator runs that command on the machine. It
names the repo as `--repo` does, refuses a folder that is no main checkout
of the repo, and without a path prints the checkout. The record also
holds `diskWarnGb`, the machine's own low-disk level (`diskWarnLevel` in
`tools/ledger/disk.ts`), so another machine can tell whether it is low on
space. It holds the hardware too: `chip`, `perfCores` and `memoryGb`, measured
by `thisHostRecord`. On a Mac, sysctl gives the chip and the performance cores,
or all physical cores where there are no performance cores. Elsewhere,
`os.cpus()` gives them. `os.totalmem()` gives the memory, in whole GB of 2^30
bytes. A measurement that fails leaves its field out. The test variables
`LEDGER_TEST_CHIP`, `LEDGER_TEST_PERF_CORES` and `LEDGER_TEST_MEMORY_GB` stand
in for a measurement when they are set, and an empty one leaves the field out.
The record holds `reposFolder`, the absolute folder `ledger go` clones into
on that machine (`readReposFolder`), so that another machine can tell T3
where to clone a repo there; an invalid setting leaves it out. `setThisHostServeHub`
sets it too, so a record an older ledger wrote gets it on that write as well.
The record also holds `ledgerCommit`, the short commit of the ledger checkout
the CLI runs from, read with one `git rev-parse` there; a deploy changes it, so
the next session start writes the record again. `LEDGER_TEST_COMMIT` stands in
for it the same way.
A record can hold `shortName`, such as `MiniM4`, which views of the machines
show in place of the host label (D83 in LLP 0001). It is `"shortName"` in the
machine's own `~/.claude/ledger-settings.json`, trimmed: 1 to 16 letters,
digits, dots, hyphens and underscores, starting with a letter or digit
(`isShortName` in `tools/ledger/settings.ts`). A value that breaks the rule is
left out, of the settings read and of a record read. `noteThisHost` and
`addRepoToThisHost` read it under the record lock, so a change of it writes
the record again. `ledger hosts short-name`, run on the machine, sets or
clears it in the settings file, and `setThisHostShortName` puts it on the
stored record at once; a machine with no record yet gets it at its next
session start.
The record also holds `xcode`, the version of each Xcode on the machine,
oldest first (D86 in LLP 0001). On a Mac, `installedXcodes` in
`tools/ledger/this-host.ts` reads `CFBundleShortVersionString` from
`Contents/version.plist` of each `/Applications/Xcode*.app`, with a regex,
and with `plutil -extract` only when the regex finds nothing, as in a
binary plist. It skips
`Xcodes.app` and an app with no such plist, so an app named
`Xcode-27.3.0-release.candidate.app` counts as the version its plist gives.
On another platform the list is empty. A record with no `xcode` key is of a
machine whose Xcodes are unknown, which is not the same as an empty list.
`LEDGER_TEST_XCODE`, a comma-separated list of versions, stands in for the
probe, and an empty one leaves the field out, as for the hardware. A change
of the list writes the record again. `ledger hosts` shows the list once a
record has one.
The hub Mac's record also holds `serveHub`, its `https://<tailnet name>`
address, which `setThisHostServeHub` writes on `ledger serve install
--tailscale` and clears on uninstall. `noteThisHost` and `addRepoToThisHost`
keep it: these four writers read, merge and write the record under
`~/.claude/ledger-host-record.lock`. A Mac with no `linkBase` of its own links task names to it (LLP
0003, "Task links").

Dispatch (D68 in LLP 0001) starts a backlog task on the machine with the most
room. Only the T3 add-on, `mods/ledger-t3/`, runs it. The core plugin names
no T3 tool and runs no pick: it hands each `/ledger:go` to the add-on through
the `ledger.goStart` key (see The T3 add-on). The data flows in three steps:

1. Before `ledger go`, `readLiveMachines` in
   `mods/ledger-t3/hooks/t3.ts` asks T3 Code for the environment links, and for
   the busy threads and the projects of this machine and of each reachable
   linked one. It passes the result to the hidden `ledger dispatch live`
   command, and `writeLiveData` in `tools/ledger/dispatch.ts` writes the live
   file, `~/.claude/ledger-live.json`:
   `{writtenAt, here, environments: {<id>: {reachable, busy, projects: [{id,
   repoKey, title?, projectIcon?, faviconPath?}]}}}`. `parseLiveData` drops
   a null title, icon or favicon path, which T3 gives for a project with
   none. `readLiveData` returns it only for 5 minutes after
   `writtenAt`. Outside T3, nothing is written and go starts the task here.
2. `ledger dispatch pick` calls `pickMachine` in `tools/ledger/dispatch.ts`
   with the host records, `readDispatchSettings` in
   `tools/ledger/settings.ts` (the `dispatch` settings: `auto`, `model`,
   `provider`, `hosts`, `heavyRepos`, `heavyLabels`, `heavyMinMemoryGb`
   and `accounts`), the live file, the cached T3 readings and the
   store's active claims. Every input comes from the store, T3 and this
   machine's host record, never from the cwd. The dispatch settings are the fleet settings in the store, which
   every machine shares (D75 in LLP 0001): `fleet/settings.json` in git
   storage, `{writtenAt, dispatch}`. `dispatchOrigin` takes them from the
   store when it holds them, else from the `dispatch` key of this machine's
   `~/.claude/ledger-settings.json`, else the defaults; the store copy
   replaces the local key whole. `ledger fleet show` prints them and where
   they came from. `ledger fleet set <key> <value>` and `ledger fleet unset
   <key>` change one key, a dotted path under `dispatch` with a JSON value,
   and write the store only in root mode, else exit 6. They start from the
   settings in effect, and `parseDispatchSettings` checks the whole result
   before anything is written. A host in `hosts` with a `runtimeMode` can take tasks. A host in
   `hosts` may also have `away` windows, each with `days`, `from` and `to`,
   read in the host's optional `timeZone`, else this machine's zone. During an away window, a remote host is left out
   with reason `away until <to>`, and this machine ranks last and asks when
   no other machine can take the task. A host in `hosts` may also have
   `disabled`, true or false, and an entry may hold only it. `ledger hosts
   disable <host>` sets it to true, adding the entry when it is missing, and
   `ledger hosts enable <host>` removes it, and the entry when nothing else
   is left in it (D82 in LLP 0001). Both write through `changeFleet` in root
   mode, and write nothing when nothing would change. A disabled remote host
   is left out with reason `disabled by the operator`, and a disabled
   machine here ranks last and asks, as in an away window. A started task
   never moves. A host's
   `capacity` overrides `capacityOf`, which gives half the performance cores
   or one thread per 8 GB of memory, whichever is less, and at least 1. A
   record without both counts 1.
   A host record with a `mailbox` is reachable: a start there goes through
   the store's mailbox, so the pick needs no T3 link to it. A remote record
   older than 48 h is left out as stale, unless it has a `mailbox` or the
   live file lists its environment as reachable.
   `writeLiveData` also keeps the last good T3 reading of each environment
   in `~/.claude/ledger-t3-readings.json`: `{<id>: {readAt, environment}}`.
   Only a reachable reading replaces one. When the live file is older than
   5 minutes, or does not list an environment, the pick uses the cached
   reading, with the advice `no fresh T3 reading; last T3 reading
   <readAt>`. With no cached reading, a machine without a mailbox is left
   out: with `no live T3 data` when the live file is missing or older than
   5 minutes, and with `T3 link not reachable` when the live file is fresh
   but does not list its environment. A fresh live file that lists the
   environment as not reachable leaves it out with `T3 link not
   reachable`, whatever the cache holds. A cached reading never expires.
   The load of a machine with a `mailbox` comes from the store: its active
   tasks whose `- host:` names it and whose claim is live
   (`liveClaimsByHost` in `tools/ledger/claims.ts`). At its capacity it is
   left out with the advice `at capacity: <n> claimed tasks of <c>`. A
   machine without a mailbox keeps its busy T3 threads as its load, which
   only orders the machines.
   `isHeavyTask` decides whether the task needs a large machine: its repo
   is in `heavyRepos`, one of its labels is in `heavyLabels`, or the
   checkout of its repo that this machine's host record names holds an
   Xcode project.
   The pick returns `{pick, ask, askReason?, candidates,
   alternatives, excluded, overridable}`, and each candidate has `busy`,
   `capacity` and `load`, which is busy over capacity. `alternatives` is
   every eligible machine as a pick, `pick` first. A machine is left out
   for a requirement or for advice, with its first reason, and each entry
   carries its `kind`. `excluded` holds the requirements, `{host, reason,
   kind: 'requirement'}`. A start where a requirement fails is refused: a
   stale record, no T3 environment id, not in `dispatch.hosts`, no
   `runtimeMode`, no T3 reading or a T3 link that is not reachable (for a
   machine without a mailbox), no T3 project for the repo and no way to set
   one up, an unmet `- requires:` line, or the parent's rule.
   `overridable` holds the advice, `{pick, reason, kind: 'advice'}`, with
   the machine's full pick. Advice leaves the machine able to start the
   task: disabled by the operator, which comes first, an away window, low
   disk, no disk level in its record, too little or unknown memory for a
   heavy task, no `xcode` list, a cached T3 reading, or a mailbox machine
   at capacity. A machine the operator names, with `--on` or `--here`,
   overrides advice, never a requirement (D80 in LLP 0001).
   The parent's rule keeps a child where its questions and its retire wake
   reach its parent. The parent's machine is the host record whose
   environment is the parent's `- environment:` (`childOf` in
   `tools/ledger/parent-thread.ts`). `parentUnreachable` in
   `tools/ledger/dispatch.ts` refuses any other machine when it or the
   parent's machine has no mailbox: `<child> cannot start on <host>: its
   parent <parent> runs on <parent host>, and <host> has no mailbox. Its
   questions and its retire wake could not reach the parent. Start it on
   <parent host>.` It names the parent's machine when both lack one. A
   parent with no `- environment:`, or one no record names, sets no rule.
   The pick, `ledger go` and a `ledger go` of a task a move handed here
   check it.
   Every pick carries `setup` (`ProjectSetup`, D84 in LLP 0001): the
   thread opens in the T3 project whose root is `workspaceRoot`, set up
   there first when T3 has none (LLP 0004, "What launch-by-root shipped").
   `projectSetup` builds it, in `remoteSelection` and, for this machine, in
   `pickMachine`, whose pick carries `problem` instead when it gets none:
   `repoKeys`, the key and its aliases in lowercase, the key first, and
   `workspaceRoot` with `clone`. `workspaceOn` takes the machine's checkout
   from its record's `repos`, with `clone` false, by `checkoutNamedBy` in
   `tools/ledger/hosts.ts`: by the current key first, then by each alias in
   order, each as it is, else in any case, but a key that is an absolute
   path only in the same case. `ledger task start` reads this machine's
   record with the same function (`recordedCheckout`), so the pick and the
   start name one checkout. Else it is `cloneFolder(reposFolder, key)`, the folder
   `ledger go` would clone to, with `clone` true and `cloneUrl` from the
   repo key. `title`, `projectIcon` and `faviconPath` come from a project of
   the repo T3 lists, this machine's first, which never chooses where the
   thread opens, and the title falls back to the repo name. A `faviconPath` that is absolute, or that
   climbs out of the repo after `path.normalize`, is dropped, as it names a
   file on the source machine. When the machine cannot get a setup, the
   reason is `no T3 project for <key>, and <key> has no remote to clone`,
   `..., and its repos folder is unknown (its ledger is older than this
   check, or its reposFolder setting is invalid)`, or `..., and <key> names
   no folder inside its repos folder <reposFolder>`. A repo with no remote
   is one the pick's `noRemote` marks, or whose key is a folder name, no
   repo key, or an absolute path: a remote that is a local path or a
   `file://` URL exists only on its own machine.
   A task's `- requires:` line, such as `xcode>=27.3`, goes to the pick as
   `requires` (D86 in LLP 0001). `hostFit` in `tools/ledger/requires.ts`
   checks it against the `xcode` list of a record. A remote that fails it
   is left out for a requirement, such as `needs xcode>=27.3, has 27.2`.
   A remote whose record has no `xcode` list is left out with the advice
   `xcode unknown`. When this machine's record fails the requirements, or
   has no list, it ranks last. With no other machine to take the task, a
   record with no list makes the pick ask, with an `askReason`, as for a
   heavy task. A record that fails the requirements, or the parent's rule,
   gives no pick: `machineFor` returns `{pick: null, reason, excluded,
   overridable}`, as a start here would be refused, and `excluded` lists
   this machine too. A machine named in `overridable` may still start the
   task. A task with no `- requires:` line picks as before.
   A `- requires:` line that does not read, or a second line, is kept as
   written: `badRequires` in the record and in `Location`, read by
   `readRequiresLine` in `tools/ledger/requires.ts` in both, and written
   back as a line of its own. A whole `<...>` placeholder is no line.
   The pick gets it as `badRequires`, excludes no remote for it, ranks this
   machine last, and always asks, with an `askReason` that names the line.
   `ledger go` checks the same, so a start outside dispatch is checked too.
   `requirementsHere` in `tools/ledger/write.ts` checks the backlog task
   that `goTarget` picks, a parent's child too, right before `promote` makes
   its worktree, also after a clone. Before a clone, `checkBeforeClone`
   checks a task with no children, only to save a needless clone. It skips
   a parent, as the child it starts may be one only the clone shows, and a
   wrong refusal is worse than a needless clone. `goTask` runs it before it
   clones for a task of another repo, and `repoHere` in
   `tools/ledger/cli.ts` before `--repo <key>` or `<slug>@<key>` clones. It
   probes this machine's Xcode versions now with `thisHostXcodes` in
   `tools/ledger/this-host.ts`, which honors `LEDGER_TEST_XCODE`, as the
   stored record may be older than an install. When this machine fails a
   requirement, go exits 6 and names the unmet requirement and the hosts
   whose stored records meet them all, or says that no known host meets
   it. A `badRequires` line exits 6 and names the line and `ledger task
   requires`. When the probe cannot read the versions, the check before the
   worktree prints a warning to stderr at once, also with `--json`, and the
   task starts; the check before a clone prints none, so a run warns once,
   for the task it starts. A task that is active already is not checked, as its
   worktree exists. `ledger task new --requires` with `--stack` or `--here`
   runs the same check before it writes anything.
   With a pool of two or more Claude accounts in `dispatch.accounts`, and
   a Claude `dispatch.model`, the pick also carries `account`, from
   `pickAccountForHost` in `tools/ledger/accounts.ts` (LLP 0007). For this
   machine it ranks the pool entries that its T3 has as Claude instances
   by the usage file. For another machine it is deferred, with the first
   of that machine's pool as `fallback`. This `account` is advice: each
   launch picks again on the machine it runs on. `ledger task start`, a
   mailbox pickup that opens a thread for a start or a move, and the
   add-on's launch through T3, which runs `ledger dispatch account <host>
   --json`, each pass the picked T3 instance id as the thread's provider,
   and the launch text names it. For another machine the add-on passes
   that machine's `fallback` unchecked. A pool that is missing, of one
   entry, or that this machine cannot use, launches as without a pool.
3. `startGo` in `mods/ledger/hooks/register.ts` writes `ledger.goStart`
   with phase `start` after its checks. The add-on's `state.set` hook on
   that key calls `takeGoStart` in `mods/ledger-t3/hooks/dispatch.ts`, which
   runs the pick. A pick of this machine with a `problem` first drops the
   session's offer and the operator's earlier pick, whichever way the run
   goes on, so no earlier answer starts a thread for the task. A pick of
   this machine with an `askReason`, as for a heavy
   task that no machine has the memory for, stops /ledger:go with that
   reason. Nothing starts; only the operator can type `/ledger:go <slug>
   --here`. A pick of another machine is stored as the session's
   `ledger-t3.dispatchOffer`, and the hook adds a stop with a `dispatch:`
   line, so `ledger go` does not run. The add-on's `skill.prompt` handler
   puts the question where to start the task (`DISPATCH_IN_T3`) before
   go.md, and the model asks the operator. The answer sets
   `ledger-t3.dispatchApproved`, which lets the model run `/ledger:go <slug>
   --dispatch` or `--here` once. The core knows neither token: the add-on's
   `command.run` and `Skill` hooks on `ledger:go` take it off
   (`takeGoToken`), and the next `start` write carries it to `takeGoStart`,
   which uses the model's pick up. A run the core stops before that, such as
   at the session lookup, launches nothing and keeps the pick.
   The operator may type an answer in the Other box instead. It names a
   machine when exactly one host of `alternatives` or `overridable` is a
   whole word of it, in any case, and it has no question mark and no word
   that turns a machine down, such as "not", "don't", "except" or "Close"
   (`namedMachine`).
   An answer that names two hosts, as "lab, not mini" does, names none. A
   named machine of `overridable` is stored on the offer with its reason as
   `overridden`, and the text of its launch says that reason.
   Only the operator may type `/ledger:go <slug> --on <host>`: the hook
   refuses it from the model, and refuses an `--on` with no host, not last
   before `--from`, or beside `--here` or `--dispatch`. `onChoice` makes an
   `--on` of this machine a `--here` run, which it finds as the host whose
   record names the session's T3 environment; a T3 link label marks another
   machine. When neither tells, `takeGoStart` takes the host as this
   machine for the session's own task, and when the pick lists it as this
   machine; either run then goes on as a `--here` run, its stop for a
   person and its retry included. Any other host runs
   `startOn`, which runs the pick and launches on that machine with no
   question, whatever `dispatch.auto` says. A pick of no machine marked
   `underWay`, as a start or a parent note holds the task, moves and
   launches nothing (`underWayStop`). It looks for the thread of this
   session's launch of the task that T3 gave no answer to, as `launchOn`
   does before a launch (`earlierThread`). A thread T3 lists is reported
   as that launch's; with none, the text gives the pick's reason. When the
   pick finds no backlog task, or fails, as for a task active on another
   machine, `startOn` runs `ledger dispatch pick <slug> --move`. For an
   active task here, the session's own task included, it runs
   `ledger task move <slug> --to <host>` before the launch (`moveTo`), with
   the longest timeout. A refused move shows the refusal, and nothing
   starts. A move that gives no answer starts nothing, and the text says
   the move may stand. A move whose store sync failed starts nothing
   either, as the thread there could not see it, and the text says to sync
   and type the same `--on` again. A task that an earlier `--on` moved to
   that host launches with no second move; one moved to another host
   starts nothing. When the move pick picks no machine and gives a reason,
   the text gives that reason; when both picks fail, the machine check
   failed. A host of `overridable` adds
   the reason to the text. A host the pick left out for a requirement, or
   one it does not know, starts nothing, and the text gives the reason or
   the hosts that can start the task. A pick of no machine, as this one
   fails a requirement, still lets `--on` name a host of `overridable`;
   with none, the text gives the requirement. A plain `/ledger:go` of such
   a task goes on to `ledger go`, which refuses, unless the pick left a
   machine out only for advice. Then it starts nothing, drops the turn's
   offer and the operator's pick, and the text names those machines, their
   advice and the `--on` the operator types to start it there. A take-over starts the task here,
   so `--take-over` with `--on` a host known to be another machine is
   refused, and with any other host it is a `--here` run.
   When the live file cannot be written or the pick fails, `takeGoStart`
   stops /ledger:go with a message that offers a retry or `--here`. When T3
   cannot list the links, go starts the task here.
   A `--here` run first looks for an earlier launch's thread, as below;
   only a run that goes on uses the offer up and starts here, so a stop
   keeps the offer. A `--dispatch` run
   stops with the text of the launch. Two runs of one task at once could
   each read the approval and the offer before either uses them up, and
   each launch. So `takeGoToken` claims the task of every /ledger:go,
   whatever its token or none, by the slug of the task it names, before it
   reads or writes any state, with no await between the check and the
   claim. `slugOf` reads the arguments as the ledger mod does, with the
   options anywhere: `--from` and `--on` with the word after them, and the
   repo after an `@` cut off. So `kid`, `--from <thread> kid` and
   `kid@<key>` take one claim. The ledger matches a slug as it is written,
   so its case stays. A task of the same slug in another repo shares the
   claim, and its run stops while the other is under way; that costs a
   retry. The claim ends when the ledger mod's /ledger:go returns or throws
   (`endGoRun`). A run of the task in that time, the operator's or the
   model's, touches no state, starts nothing, and names the run under way
   (`goUnderWayMessage`). The claim is in memory, as one process holds the
   hooks module for the session; in state, taking it and ending it would
   each be a write that may fail. It holds the run its token stands for,
   which the `ledger.goStart` hook finds by the task (`goRunOf`), so runs of
   other tasks at once each keep their own. A parent run also claims each
   child, by its slug, around that child's launch (`launchChild`, through
   `claimTask`): a /ledger:go of the child at that time starts nothing and
   names the parent's run, and a child that its own run holds gets a
   `child:` line that names that run and says to start the child again if
   that run started nothing (`childUnderWayMessage`). A child with the
   parent's slug in another repo is already under the
   parent run's own claim, so the run launches it with no claim of its own.
   A /ledger:go of the child that ended before the parent run
   reaches it holds no claim. The parent run still launches the child no
   second time: that go noted its launch in the parent ledger
   (`noteChildLaunch`), or its start here reserved the child, and
   `treeRun` counts both as running. Three more cases are closed. The
   first is a /ledger:go of the child after a parent run launched it. The
   second is a parent run that reads `treeRun` while a go of the child in
   another session is still launching it. The third is a remote launch
   with no answer from T3 whose thread a later --here go finds. They are
   closed in four ways:
   - **A parent run reserves each child before it launches it.**
     `launchChild` runs the hidden `ledger task reserve <slug>@<key>
     --host <host> --from <thread>@<environment>` (`child-launch.ts`).
     `launchOffered` does the same for the offer of a child that the run
     stored, whether the operator's pick or the orchestrator's own
     --dispatch launches it: both go through `launchReserved`. The
     start's caller is `parent-run:<thread>` (`parentRunCaller`), which no
     session or thread is, so every go of the child, the parent's own
     thread's too, finds the start another caller's. The start is
     `launching`, with the parent link. What holds the child is decided by
     the store update that writes the start (`reserveStartWithChange`
     with `launchOnce`), never by what the run read before it. A start another
     caller holds stops the launch, with no thread. A live start this run
     holds stops it too, and the child's line says it is this run's own:
     two processes of one parent thread share the caller, and the later
     one leaves the first one's start as it is. The same update checks
     that the child is still in the backlog, so a go that made it active
     after the run read it keeps its start, and the run launches nothing.
     A takeover of an expired start that may have opened a thread, also
     one of this run's own, is undone and refused: the update says what
     it wrote over (a `tookOver` change), and that start is put back
     (`undoReservation`). A takeover that a git merge made ends at once,
     with its id and thread, as the push made the remote hold it as the
     run's (`withdrawReservation`).
     Once its start is written, and with git storage pushed, the run reads
     the parent notes again (`isLaunchNoted`). A launch that a parent of
     the child noted since the run's `treeRun`, as `startHereStop` notes a
     thread it found, stops the launch too, and the run drops its new
     start. After the launch, `--thread` records the thread on the start,
     and `--drop` drops the start of a launch that surely opened none. Both
     name the run by `--from`, as `--host` does, and exit 2 without it: a
     caller read from the thread or session the command runs in could
     match no start, and the record would be lost with no error.
     `--thread` checks the start and writes the thread in one store update
     (`recordOwnThread`), so a thread that another process recorded
     meanwhile is never written over. When it records nothing, the child's
     line says the thread is on no start (`settleReservation`). A launch
     that T3 gave no answer to keeps its start `launching`.
   - **`ledger dispatch pick` gives no pick** while a start holds the task
     (`holdsTask`), or while a note of the last hour in any parent of the
     task names it (`isLaunchNoted`): a parent run notes each launch in the
     parent it runs, which may be a parent of the child's own parent.
     `treeRun` reads every parent of a child the same way. That no-pick is
     marked `underWay`, with the `task` and `parent` a pick gives, so the
     operator's `--on` looks for its launch's thread rather than a move.
   - **`startHereStop` records the thread it found** before it ends the
     mark. With the thread's id, it asks `--thread`, with this session's
     thread and environment as `--from`, to record it. Only a start of
     the parent run in this session takes it; with none, as after a
     launch that reserved none or outside T3, the note alone holds the
     thread. For a child it writes the parent note, as `launchOn` does
     after a launch; a thread T3 gave no id of is noted as
     `unknown@<environment>`, as the note only holds the child. The parent
     is the one `ledger task reserve` names: a `- parent:` line with no
     repo is a task of the child's own repo, so it is named by this
     machine's checkout of that repo, wherever the go runs. A record that
     is not written, or a note that fails, keeps the mark, so the next go
     looks again. With no start of this parent run to record on, the note
     alone ends the mark.
   - **The relayed --here go of the child arrives on its parent run's
     start.** With `--from`, `goStart` first pulls the store, as the start
     may come from another machine. It arrives on the start only from a T3
     thread other than the parent's, when the start's caller is that parent
     run and its parent link is `--from`; once the start names a thread,
     only from that thread. A sync in another process may bring the start
     only after that match. So a go whose own start then finds a start
     under way matches once more, on the store as it is then, and arrives
     on that start when it matches. The parent run's `--thread` may land
     while the go makes the worktree, which changes the backlog ledger
     that the go removes only as it read it. The go then reads the ledger
     once more and goes on when that record is the only change, in its
     own thread (`threadRecordedOn`); the arrived start names that thread.

   With git storage, the `reserved` block is pushed at once, by
   `reserveStart`, and so is the `launching` state, before the launch
   (`markLaunching`). A crash after the launch then leaves a `launching`
   start, which a takeover keeps with its id and host, and which a start
   on another machine refuses. A `launching` state that cannot be pushed
   drops the start and launches nothing. The recorded thread and the drop
   are pushed at the next sync: until then other machines see the start
   `launching`, as after a launch that T3 gave no answer to. A start that
   `reserveLaunch` undoes or drops before any launch is pushed at once
   (`withdrawReservation`).

   The relayed message names no start id, as `launchRelayedGo` builds it,
   and so carries no `#start` marker. So no start finds a parent run's child
   thread by its id (`findStartThread`). Only the parent session's own
   mark finds that thread, by its title. A launch that T3 gave no answer
   to holds the child while its start is live, 10 minutes. After that,
   every later parent run's reservation is refused: it takes the expired
   `launching` start over, and `reserveLaunch` undoes that takeover.
   Before that refusal reaches the operator, a run in the session that
   launched the child looks for the thread by its title with that mark,
   as `launchOn` does before a launch (`foundLaunch`). A thread it finds
   is recorded on the start and noted in the parent, as `startHereStop`
   records one, and the child's line says it runs. A run in another
   session, or a lookup that finds no thread, leaves the refusal until a
   person starts the child by hand. A hand start on the start's host
   (`startTask`) takes the start over and looks for its thread by id.
   When the first thread exists but was never found, that lookup finds
   none, and the start opens a second thread.

   Known limits of the reservation:
   - A child that is itself a parent bypasses it: `goStart` hands a task
     with children of its own to `goPicked`, which reads no start, so a go
     of that child goes on in its session while a parent run's start holds
     it.
   - A `--thread` or `--drop` that fails leaves the start `launching`.
     Unless the child's thread arrives on it, every parent run refuses the
     child once its 10 minutes are over, until a person starts it by hand.
   - A cross-repo `- parent:` line that names another machine's checkout
     path finds no parent on this machine for `ledger dispatch pick` and
     `reserveLaunch`, which read it as written. So once the start's 10
     minutes are over, they miss the launch that parent notes there.
     `treeRun` maps such a path to this machine's checkout (`mainsHere`).

   Case 2 is closed for a parent run's launch, also of an offer it stored,
   and for every start through `startTask`. Since remote-start-mailbox,
   that covers all but one other launch of a backlog child, which the end
   of this paragraph names:
   `launchOn` starts a pick with no `--from` through `ledger task start`
   (`startByLedger`), with `--on <host>` for another machine, and that
   reserves before anything launches. So a /ledger:go of the child in
   another session, whichever machine its pick names, and a parent run stop
   each other: the later of the two finds the other's start and is
   `starting` (tests/ledger-child-launch.test.ts). `ledger dispatch pick`
   still reads the local clone with no pull, so a session on another
   machine whose clone lacks a parent run's start can still pick the child.
   Its start then loses that start's merge when it pushes, and is
   `starting` too (tests/ledger-start-reservation.test.ts). One launch of a
   child still reserves nothing before the thread opens: a new thread on
   this machine with a runtime mode, which a `--new-thread` run, or the
   --dispatch of its offer, launches with the relayed
   `/ledger:go <slug>@<key> --here` and no `--from`. `ledger task start`
   refuses a runtime mode on this machine, as `t3 thread start` sets none,
   and that go names no start id and no parent run, so no start could be
   matched to the thread that arrives. Until that thread's go reserves the
   child, only the parent note that `noteChildLaunch` writes after the
   launch holds it, and `ledger go`, which reads no parent note, starts
   the child again. The relayed launch of a task that `startOn` moved
   reserves nothing either, but that task is active, not in the backlog.

   Open item, for the parent-signal child: a start holds the child for 10
   minutes, and the parent note holds it for 60 minutes. In between, a
   /ledger:go of the child by hand gets no pick, and its lookup finds no
   thread. `ledger go` then starts the child in that session, as `goStart`
   does not read parent notes.

   Every launch goes through
   `launchPassed` in `dispatch.ts`. It first runs `setupProject` in
   `t3.ts`; a site from an offer an older version of the mod stored, which
   has no `setup`, launches nothing and says to pick again. `setupProject`
   lists the target's projects again, as another session may have set one
   up since. A list that fails on any page, runs past `MAX_PROJECT_PAGES`,
   or gives a `nextCursor` that is neither null nor a whole number of 0 or
   more, launches nothing; the live snapshot instead takes such a cursor as
   its last page. It uses only the project whose root, compared after
   `stripTrailingSlash`, is `workspaceRoot`: when its repo key is one of
   `repoKeys`, or T3 names none for a repo with no remote. A project of the
   repo at another folder is another checkout, and never used. One of
   another repo at the root, or one with no repo key there for a repo with
   a remote, launches nothing.
   Otherwise `registerFolder` calls `register`, whose `t3_project_create`
   on `workspaceRoot` answers with `repositoryIdentity` null: T3 fills it
   in a moment later. So `register` reads it back with `t3_project_read`,
   again after each of `IDENTITY_WAITS_MS` (3 s in all, through
   `$.clock.sleep`) while it is null, and keeps the project only when its
   `canonicalKey` is one of `repoKeys`, or null for a repo with no remote,
   which is read once, and when T3 confirms its root: the `workspaceRoot`
   of the last read, else of the create's answer, must be `workspaceRoot`
   after `stripTrailingSlash`. A project the create or the read gives at
   another folder or at none, any other project, or one whose read fails,
   is removed with `t3_project_delete`, unless the list showed it, and
   launches nothing. This holds for every create, so a host record that
   names a folder now holding another repo launches nothing too.
   When `clone` is true the register comes first, as the folder may hold a
   checkout already that the host record does not name. Only a create that
   fails leads to `t3_project_clone` and a second `register`; when the
   clone fails too, the error keeps both T3 answers. Then
   `t3_project_update` sets the icon and favicon. A failed list, clone or
   create launches nothing, and the text is `projectSetupFailedMessage`,
   with the machine and T3's error; no other machine is tried. A failed update still launches, and the note says the
   icon was not set. A setup that made the project adds `projectSetUpNote`
   to the launch text. Then `launchT3Thread` in `t3.ts` calls
   `t3_thread_launch` with `/ledger:go <slug>@<key> --here`, where
   `<slug>@<key>` is the `task` the pick printed, with the key of its repo, so the machine that gets
   the task does not pick again, and starts that task of that repo. A
   launch that T3 refuses, or that throws before it reaches T3, puts the
   offer back for the rest of the turn, but not the approval: every
   `--dispatch` run uses up the approval of its task, the operator's typed
   one too, so only the operator's new "Start on <host>" answer to the
   same question allows one retry. An approval of another task stays: a
   model's run uses up the approval that names its task when `takeGoToken`
   read it (`usesPick`), matched as the run's gate matches it
   (`namesPicked`); the operator's `--dispatch` run uses up the one that
   names its task when the run starts, by the bare slug, as the claim does
   (`sameSlug`), so `kid@<key>` uses up an approval saved as `kid`.
   `namesPicked` matches a run's target to the task that a pick, an offer or
   a "Start here" approval names: `kid@<key>` matches one saved for `kid`,
   and a bare `kid` matches one for `kid@<key>` when `<key>` is the key the
   store files this session's repo under (`ledger session --json` gives that
   key, an alias resolved). `kid@<other key>` matches neither. A relayed
   approval of one exact command, as a relay's `--here` or "I fixed it",
   matches only that command. A typed key other than the saved one, case
   aside, as an alias or a main
   path, matches nothing, which refuses the run and launches nothing. A
   `t3_thread_launch` call that throws, as on a
   timeout, or whose answer is no error but holds no JSON object, is
   `unanswered` (`callT3`): its thread may have started. `launchOn`, which
   every task launch goes through (the offer, `dispatch.auto`, `--on` and a
   parent run's children), then marks the launch in
   `ledger-t3.launchUnconfirmed`, by `<slug>@<key>`, with the machine,
   project, host and title, `text`, the first message it launched, and
   `at`, the time the clock gave just before the call. Its text says the
   thread may have started, or for a start line that it may have opened.
   That holds when the clear of the pass after it fails too. A later launch
   that finds the thread reports it with the mark's `text`; a mark an older
   version wrote has none, and is reported as the relayed `/ledger:go`. `noteLaunch` writes the
   mark in memory first (`unconfirmedHere`), with no await, then in state,
   and `earlierLaunch` reads both, so a write in state that throws or
   misses on each try still has the next start in the session look. A
   reload of the module ends the marks in memory and leaves those in
   state. Within one event, a read
   may give the marks as an earlier read of that event found them, so a
   launch of another task may have marked its own since: `noteLaunch`
   writes with `ifVersion`, and on a miss reads again and retries, up to
   `MARK_TRIES`; the read after a miss gives the marks as they stand. The
   mark outlives the turn and any new offer. It is this
   session's state by design: a start of the task from another session is
   guarded by the ledger's own claim on the task, and so is a
   `ledger task start` run by hand, which cannot read the add-on's marks.
   A parent run's launch of a child is also guarded across sessions: the
   run reserves the child in the store before it launches it (`ledger task
   reserve`), and every other start reads that reservation.
   Before any later launch
   of the target, `launchOn` asks `findT3Thread` in `t3.ts` for the thread
   titled exactly the slug in that project on that machine. So does each
   path of `takeGoStart` that lets the task start here (`startHereStop`):
   `--here`, an `--on` that names this machine, the session's own task, a
   pick of this machine, a task not in the backlog, no T3 links, and a
   `--new-thread` run outside T3. It takes the marks of the slug, as a
   target here may name no repo, so a mark of the slug in another repo may
   stop the start too. A take-over looks for none: it is the operator's
   own choice to take the task from whatever holds it, and the model's
   take-over needs the operator's pick. The lookup is
   `t3_thread_list` with `titleContains`, page by page, up to
   `MAX_THREAD_PAGES`. A thread T3 stamps as made before `at`, less
   `CLOCK_MARGIN_MS` (5 minutes, as in `tools/ledger/t3-client.ts`) for the
   clock of that machine, is another, older thread and does not count. One
   with no time T3 gives, one with no id or link, and, for a mark the clock
   gave no time for, any thread of that title counts, so that no doubt
   leads to a second launch. A thread found stands for the launch: the text
   names it, nothing is launched or started here, and the mark ends. When
   none is found, the launch or the start goes on, and a launch that T3
   confirms ends the mark, as does a
   start here that `ledger task start` confirms as started or in place,
   and one that `ledger go` claims for this session, which the ledger mod's
   arm of the go shows, or hands to a new work thread, which the ledger mod
   writes to `ledger.goStart` with phase `handedOff` (`endLaunchMarks`):
   from then on the ledger's own claim on the task guards it. The arm and
   the hand-off name the repo by the key the store files it under, and only
   the mark of that `<slug>@<key>` ends, the key compared in any case. An
   arm that names no repo, as for a child that `ledger go --from` started in
   a checkout of another repo, ends the marks of the slug in every repo, as
   the `ledger go` answer names no repo key. A `ledger go` that answers
   `starting` keeps the mark. A
   list that fails, answers with no `nextCursor`, runs past the bound, or
   lists a thread whose title cannot be read, which may be that thread,
   launches and starts nothing and keeps the mark: only a `nextCursor` of
   null ends the list. So does a start here that cannot read the marks.
   The text (`threadCheckFailedMessage`) says that each later start of the
   task in the session, but a take-over, checks again, has the operator
   look in T3 for the thread, and says that the check is this session's
   own, so a /ledger:go of the task in another T3 thread makes none. With
   `dispatch.auto`, the hook
   launches at once. A `t3_thread_launch` that the model calls itself goes
   through the `t3_thread_launch` hook. The send guard (LLP 0004) refuses
   any model launch whose first line is a start command, so the model's own
   launch of `/ledger:go <slug>@<key> --here` is refused, also after a pick;
   only the add-on's own launch passes. Before it calls the tool, the
   add-on opens a pass in memory and writes it to `ledger-t3.selfLaunch`,
   with the session, the machine, the project, the thread's title and
   either the target or, for a start line or quick work, the exact
   message. `takeSelfLaunch` lets a launch through only when a pass in
   memory and the value in state, as hooks on its write left it, name all
   five, so a launch of the same message into another project, or with
   another title, is refused. It uses the
   pass in memory up with no await between the check and the removal: the
   engine runs the hook inside the launch's own call, so it cannot wait on
   the launcher, and two hook calls at once could each read the value in
   state before either cleared it. With no pass in memory, a value left in
   state lets nothing by, so a clear of it that fails is reported only for a
   launch that went through. The stored pass has one slot, yet launches of
   two tasks at once each pass: the hook on a launch's call reads the pass
   as that launch's own event chain wrote it, so a later write or clear by
   the other launch does not reach it. A test holds one launch while the
   other writes, uses and clears its pass; it fails if the engine ever gives
   one value to every event chain. `ownLaunchRefusal` checks the pick and
   uses nothing up, so the
   approval stays for `/ledger:go <slug> --dispatch`, which finds or sets up
   the project at the pick's `setup` root and launches from code. The approval records
   `setupOn` with the host when the operator's answer approves the pick: a
   later offer of the same task may pick another machine, or no longer name
   the approved one. A `--dispatch` approval stored before approvals had `setupOn`
   counts as no pick: the refusal says to ask the operator again. A
   subagent's launch is refused with a text that sends
   the main session to `/ledger:go <slug> --dispatch`.

The add-on's `AskUserQuestion` hook compares the offer shown with the offer
the add-on wrote last, which `dispatch.ts` keeps in memory (`latestOffer`).
Within one event, the engine gives a hook the first value it read of a key
again, even after a hook of a nested event wrote a newer one; the plugin
tests show this [observed].

Most launches relay no `/ledger:go`: `launchOn` in `dispatch.ts` runs
`ledger task start <slug>@<key>` (`startByLedger`). On this machine that
opens the thread or goes on in this session. On another machine it runs
with `--on <host>`: the target's mailbox opens the thread, or the hook
launches there over MCP the start line that the command gave (LLP 0004,
"What remote-start-mailbox shipped"). Three launches keep the relay. A
child a parent run starts keeps it, as its `--from` is its only parent
link until LLP 0004's parent-signal child lands. A pick of this machine
whose host sets a runtime mode keeps it, as `t3 thread start` has no flag
for it. A task that `startOn` moved first keeps it, as `ledger task start`
refuses a task active on another machine. A relayed prompt is T3's relay
line followed by exactly `/ledger:go <slug>@<key> --here`, with
`--from <thread>@<environment>` after it for a child a parent run started.
`relayedHere` in
`dispatch.ts` reads `<slug>@<key>` and the `--from`, and `approveRelayedHere` sets
`dispatchApproved` to `--here` for it, so the model there may run the
command once in that turn. The core passes `<slug>@<key>` to `ledger go`,
and `goRepo` in `cli.ts` finds this machine's checkout of the repo of
that key (`repoHere`) before any folder of that name, pulling the store
first when it finds none; it never takes the key as another repo's label.
A prompt with any other text approves nothing, and so does a bare
`/ledger:go <slug> --here`, which names no repo. When a `--here` run stops on a cause only a
person can clear, as when `ledger go` or the session lookup exits 6, the
core's `needsOperatorArgs` writes `ledger.goStart` with phase `stopped`.
`takeGoStart` stores the stop as `ledger-t3.hereNeedsOperator` and names
the retry, so go.md's arguments get a `retry: /ledger:go <slug> --here`
line. The operator's "I fixed it" answer in the next question box approves
that retry once (`fixedHere`). Each `/ledger:go` run that claims its task
first clears `hereNeedsOperator`, so only the stop of the latest run counts. At the end
of each turn of the main session, the add-on clears `dispatchOffer`,
`dispatchApproved` and `hereNeedsOperator` (`forgetPicks`). The core then
clears the other picks and marks of the turn: `takeOverApproved`,
`clearApproved`, `lookupStopped`, the session's `prOpened` mark, and an
`armed` switch, which it then runs.

**A parent run.** In a T3 thread, `takeGoStart` hands a `/ledger:go` of a
parent to `runParent` in `dispatch.ts`. It runs `ledger tree run <parent>
--json`. `treeRun` in `tools/ledger/write.ts` records the thread, its
environment and the main checkout in the parent's Location, also for a
backlog parent. It returns the ready children to start, at most
`fleetParallel` (`readFleetParallel` in `tools/ledger/settings.ts`, default
2) minus those running. A child runs when it is started, when a note
`launched <child> in thread <thread>@<environment> at <ISO time>` from
the last 60 minutes names it, in the parent or in any parent of the child
(`launchedChildren`, `isLaunchNoted`), or when a start
reservation holds it as a start would find it (`holdsTask`): a reservation
that expired, or that its target released early with an `expired` result,
does not. After that, a child that has not
claimed its task is ready to start again. A note in the old format,
with no `at` time, is not counted. `treeRun` fails with the code
`not-a-parent` for a task with no children and `no-such-task` for a slug
that names no task (`FailureCode` in `tools/ledger/failure.ts`). On either
code `runParent` steps aside and `/ledger:go` goes on as for any task: a
single task starts as before, and a new slug reaches the new-task flow.
`startChild` runs `ledger dispatch pick` for each child. A pick of no machine
launches nothing. The child's line gives the requirement, and names each
machine left out only for advice with its advice (`noMachineMessage`). It
gives no `--on`: that start runs no parent run, so the child would not be
linked to its parent. No pick at all, as while a start holds the child or
a parent notes its launch, launches nothing either, and the child's line
gives the pick's reason (`childNotPickedMessage`). A pick that needs no
answer launches the thread with `/ledger:go <child>@<key> --here --from
<thread>@<environment>`, and `noteChildLaunch` writes the `launched` note.
`launchOn` writes that note for every launch of a child in a thread, also
for a /ledger:go of the child, whose pick names the parent (`parent`). A
pick that asks stores the session's offer with the parent, the `--from`
and the pick's `alternatives` and `overridable`, one child per run. The
operator's "Start on <host>" answer launches it as above. An answer in the
Other box that names a remote machine of `alternatives` or `overridable`
launches it there, and for an overridable machine the text names the reason
the pick left it out. An answer that names this machine launches nothing,
as the session stays on the parent. When that pick asks with no
`askReason`, only because `dispatch.auto` is off, the offer also carries
`orchestratorMayStart`, and its `child:` line (`childPickMessage`) tells
the agent to run `/ledger:go <child>@<key> --dispatch` itself.
`takeGoToken` lets that model run through with no `dispatchApproved` when
the session's offer has the mark and names the same task
(`orchestratorOffer`, through `namesPicked`),
and `launchOffered` launches it on the pick, as for the operator's pick.
Any operator answer to a question about that offer, in a box of several
questions too, removes the mark (`dispatchPicked`), so after "Close" the
agent cannot start it. A failed launch puts the offer back without the
mark, and a later `/ledger:go` in the turn that stops for the operator on a
pick of this machine clears the offer. A pick with an `askReason` keeps no
mark: the operator answers it (D85 in LLP 0001). A text answer runs no model turn, so `runParent` stops the go with
lines for go.md: `parent-run: <parent>`, a `child:` line for each child it
tried and a `running:` line for the children already running
(`parentRunLines` in `instructions.ts`). The add-on's `skill.prompt`
handler puts `parentRunInT3` before go.md, typed or through the Skill tool,
so the agent asks any machine question in that turn and keeps the rules for
the children's questions. A run that fails, or has no child to start and
none running, answers with text alone. `ledger go --from` records
`- started by:` in the child's Location only when it has none, and
`ledger session --json` gives it as `startedBy`. A go never removes that
bullet, so a re-run keeps the first parent (LLP 0004, "Parent signal"). The
"Take over" retry
of a held child keeps the `--from` of the go that found it held, in the
same session (`heldTask.from` in `mods/ledger/hooks/register.ts`). The add-on's
`AskUserQuestion` hook in such a child sends the questions to the parent's
address with `t3_thread_send` and denies the box: the parent's own thread
when it records one, else the thread in `started by`. Only a child whose
`started by` names its parent has an address. When the send fails, or the
child has none, the box shows. `ledger tree remove` deletes the child's
`started by` with its parent line (LLP 0004, "What parent-signal
shipped"). The parent's agent answers as D71 in LLP
0001 says. A retired child's wake line ends `Run /ledger:go <parent>.`

**A new-thread run.** `/ledger:go <slug> --new-thread` sets `newThread:
true` on `goStart` (D81 in LLP 0001). The core refuses it beside `--here`,
`--dispatch` or `--on`, and so does `takeGoToken`. In `takeGoStart`, a run
outside a T3 thread, with no `T3CODE_THREAD_ID` and no T3 links, gets no
stop, so go switches here as before. In a T3 thread, a parent never reaches
`runParent`, which would record this thread on it: `refuseParent` reads
`ledger tree show <slug> --json`, which writes nothing, and stops a task
with children with a text that says where to run `/ledger:go <parent>`.
Any other run goes to `offerNewThread`, which stops it every time. It runs
the pick as `offerMachine` does, but a pick of this machine launches too:
`hereSite` gives this machine as a site with the pick's `setup`, the
checkout its host record names, and the launch to it runs `ledger task
start`, as above, which finds that checkout itself and adds its project; a
pick with a runtime mode launches through `setupProject` by root instead.
The offer holds that site in `newThread.here`, and go.md gets a `new-thread:` line
after `dispatch:`, then `reason:` when the pick has an `askReason`. The
`skill.prompt` handler then puts `DISPATCH_NEW_THREAD_IN_T3` before go.md.
"Start here" approves `--dispatch` to that site (`pickedHere`), and the
hook refuses `--here`. A pick that fails, no project here, a failed launch,
the session's own task and a take-over each stop with
`noNewThreadMessage`.

**Quick work.** `takeQuickStart` takes the core's `quickStart` hand-off
(The plugin, below). It sets no stop outside T3, outside a checkout, or in a
session marked `quickThread`: `noteQuickThread`, at each prompt, marks the
session whose prompt, after any relay line, starts with the quick-work line
(`isQuickWork`). Else it runs `ledger dispatch pick --quick --repo <cwd>`.
With `dispatch.auto`, `launchQuick` launches `quickWorkMessage(request)` at
once, on this machine too, through `launchPassed`. The model's
`/ledger:quick` then launches the request with no operator question. A pick
that asks stores `ledger-t3.quickOffer` and stops with a `quick-machine:`
line, then `reason:`; `QUICK_IN_T3` goes before quick.md. The operator's
"Start on <host>" answer to a question with "quick work" in it launches the
work (`answerQuickOffer`); any answer uses the offer up, and `forgetPicks`
drops it at the turn's end. Each `/ledger:quick` drops the offer of an
earlier one first, so an answer to the earlier question launches nothing.
The `t3_thread_launch` hook passes a message
whose first line is the quick-work line only as the add-on's own launch of
that exact message on the same machine, into the same project and with the
same title (`takeSelfLaunch`), never from a subagent. It checks no other free-text
launch. A quick launch that T3 gave no answer to says its thread may have
started; it is not marked, and the next one looks for nothing.

`offlineHosts` in `dispatch.ts` gives the hosts whose environment a fresh live
file lists as not reachable. `listView` in `tools/ledger/views.ts` and
`ledger show` mark their tasks `host offline`, and `notGoneHere` in
`tools/ledger/write.ts` makes `ledger go` refuse such a task with
`hostOfflineMessage`.

Three stores implement the interfaces:

- `fileStore` in `tools/ledger/file-store.ts` keeps files under `~/.claude`.
- `sqliteStore` in `tools/ledger/sqlite-store.ts` keeps everything in
  `~/.claude/ledgers.db`. It loads `node:sqlite` only when it is used, so the
  file store also runs on a Node without it.
- `gitStore` in `tools/ledger/git-store.ts` keeps the active, backlog and
  archive ledgers in `~/.claude/ledger-data`, a clone of a private GitHub repository.
  It is the file store with other folders. After a command writes, it commits
  once and starts `ledger store sync --quiet` in the background, so a command
  never waits for the network. Any command, a read too, starts that sync when
  the clone holds commits not pushed yet. `LEDGER_NO_BACKGROUND_SYNC=1` turns
  it off; `ledger serve` sets it for its reads. Only the ledgers, the label colours in
  `labels/<label>.json`, the host records in `hosts/<host>.json`, the fleet
  settings in `fleet/settings.json`, the meter logs in
  `meter/<repo folder>/<slug>.jsonl`, the mailbox records in
  `requests/<host>/<id>.json`, `results/<host>/<id>.json` and
  `messages/<host>/<id>.json` (LLP 0004), a `.ledger-data` marker and a
  `.gitignore` are committed. Evidence, the old task list and the repo aliases stay on this
  machine.

`readStorage` in `tools/ledger/settings.ts` picks the store. It reads
`"storage"` from `~/.claude/ledger-settings.json`. With no file and no key, the
store is `file`. `openStore` in `tools/ledger/open-store.ts` opens the store
that the setting names.

`ledger store sync init <url>` makes the clone, once on each machine. It
accepts only a private GitHub repository. `ledger store sync`
(`tools/ledger/sync.ts`) commits, pulls, checks that only ledgers and no
secret-like text go out, and pushes. The pull rebases the commits made here
onto the fetched commit (`rebaseOnto`). With no commit made here, it moves the
branch forward with `git merge --ff-only` instead, and starts no rebase. Before
it commits, a sync clears a rebase that an earlier git left in the clone, when
that loses nothing (`clearLeftoverRebase` in `tools/ledger/clone.ts`; see
[Known gaps](#known-gaps)). A pre-push hook in the clone runs
the same secret scan (`tools/ledger/secret-scan.ts`). Both read a line of a task
record also with its JSON escapes undone, so a secret after an escaped line
break starts a line, as it does in Markdown. `ledger store pull`
(`pullLedgers`) fetches and rebases the same way, but pushes nothing and
commits no ledger changed here. After a rebase it may add one commit that puts
archived ledgers back as the repository has them.

A slug lookup that misses pulls the store once and looks again. It does so only
with git storage (`pullAfterMiss` in `tools/ledger/sync.ts`). The pull is the
one the session start runs (`pullForSession`), with a 15-second limit. It
prints only a stale-lock warning, to stderr, and never fails the command. Like
the session start, it commits uncommitted ledger changes in the clone before
the rebase. `ledger go` (`goTask` in
`tools/ledger/write.ts`) pulls when no live task of any repo has the slug and
no task of this repo has it, archived ones included. Only then does it report
the task as not found. `ledger task claim`, `ledger task touch` and
`ledger task release` find their task with `namedTask` in
`tools/ledger/claims.ts`, so they also pull on a miss. A lookup that finds the
task pulls nothing.

The rebase runs with `-X no-renames`. With rename detection on, git carried an
edit to a stale backlog ledger into the active or archive file that the other
machine had moved it to, without a conflict. `resolveConflicts` in
`tools/ledger/sync.ts` settles a stopped rebase only when it can settle every
conflicted file:
- `labels/<label>.json`, as when two machines first used one label before
  either synced: it stages the entry with the earlier `firstUsed`, the lower
  colour on a tie (`earlier` in `tools/ledger/labels.ts`).
- `fleet/settings.json`, as when two machines changed the fleet settings before
  either synced: it stages the side with the later `writtenAt`, whole, and the
  remote's side on a tie (`later` in `tools/ledger/fleet.ts`). Settings that
  pass the dispatch rules win over a side that removed them, and a removal wins
  over a side that holds anything else: text that is no fleet settings, or
  settings that break the rules. When both sides hold such text, the conflict
  is for a person.
- `meter/<repo folder>/<slug>.jsonl`, as when two machines appended to the meter
  log of one task before either synced: it stages every line of both sides
  once, the remote's first, as a log only grows (D76 in LLP 0001).
- An archive file both sides changed from the copy they shared: the remote's
  bytes win. An archive copy is never changed. Two different copies that each
  side added under one name, as when two machines retire one slug on one day,
  are a conflict for a person.
- A backlog ledger edited here that the fetched remote commit deleted, while
  that commit holds an active ledger of the slug under the same repo key, or an
  archive copy of it there newer than the one the ledger's revive note names:
  it stays deleted and the edit made here is dropped, as the task was started
  or retired there. Only the fetched commit counts, not the commits made here
  that the rebase replayed already. A hand merge that kept such a file is what
  brought a retired task back as a backlog copy.
- A task record, `backlog/` or `active/`, that both sides changed, as when
  each machine retired a different child of one parent and copied its report:
  `mergeRecords` in `tools/ledger/record-merge.ts` merges it field by field,
  and the merge is staged only when it is a valid record. A field one side
  changed takes that change. A field both sides changed differently follows
  its rule. Children are matched by slug and main checkout, and a child entry
  both changed keeps the higher mark: retired, then started, then none.
  `notes`, `report` and `childNotes` keep the remote's text, then each block
  added here that the remote did not add too. A block is a `### ` heading with the lines
  under it, or a single line. Decisions, constraints and step reports merge
  the same way, item by item. A question both changed keeps the one with
  `resolved` when that is the only difference. Labels merge as sets. A plan
  step's status moves forward: todo, red, green, reviewed, done.
  `reviews` merges as decisions do, and a side with none counts as an
  empty list. `reviewRounds` takes the higher count, and `created` the
  earlier time. A `start` block (LLP 0004, "Reservation and store sync")
  with one start id on both sides keeps the later state and either thread
  id. With two ids it keeps the live block; a live `reserved` block over an
  expired `launching` or `launched` one takes that one over and keeps its
  id. With both or neither live it keeps a `launching` or `launched` block
  over one that is not, else the remote's.
  Where the order differs, the remote's comes first, then what was added here.

A record merge still stops the sync when both sides changed the same field
and no rule combines the two. Every case below is about a field both sides
changed; a field only one side changed takes that side's value as it is. Examples are `goal`, `next`, `stage`, `status`
or `claim`, or a step's text. Notes and the other appended lists combine when
this machine only added entries after all the earlier ones, and the remote
still holds each earlier entry, in the same order, with new entries anywhere
between them. That is the case when the sync replays a second commit made here
after the remote's additions. The sync stops when a side changed or removed an
earlier entry, when this machine added an entry amid the earlier ones (appending
it would move it under another heading), or when both added the same heading
with different text. Other cases are one child
with the same mark on two dates, a child removed on one side and changed on the
other, a side that lists one child, question or step twice, and a merge that
would leave no label. The hand-merge message names those fields, one line per
record: `<path>: <field>, <field> changed on both machines`. A merge that is
not a valid record stops the sync too, with the line
`<path>: the merged record is not valid: <reason>`.

The rebase then continues, and a commit that changes nothing is skipped. After
a rebase, `keepArchiveCopies` restores, in a commit of its own, any archive
file the remote holds that a replayed commit modified without a conflict. An
archive file a replayed commit deleted stays deleted. A conflict in any other
file still aborts the rebase, as before. That includes a backlog ledger
deleted here and edited on the remote, and one the remote deleted with no such
active ledger or archive copy, as after `ledger task discard`. For those, the
hand-merge steps say to rebase with `-X no-renames` too, to keep the deletion
with `git rm <path>`, and show the edit the deletion drops, at most 40 lines of
its diff, to make again with ledger commands. A backlog ledger kept as Markdown
that the remote deleted, for any reason, and that a write here turned into a
record is no conflict for git, as the replay adds the record as a new file;
the sync stops at it all the same, and the branch goes back to the commits
made here before the pull. The sync looks for such a record on the branch its
rebase made: git skips a commit made here whose change the remote made too,
such as the deletion of the record, while it replays the commit that added it.
The hand-merge steps name each such record, also when the rebase stops at
another conflict. They say to keep its deletion with `git rm <path>`, to commit
if anything is staged, and only then to rebase by hand, with
`--reapply-cherry-picks` so that this rebase does not skip that commit either;
the rebase keeps every record not removed. Until that rebase, a sync between
two of the steps, such as one a write starts, stops while it still finds such
a record; once `git rm` has removed the last one, it may commit that deletion
and push it before the step that commits it. A sync after the rebase pushes
without a rebase, so a deletion made after the rebase could come too late.
When any git call fails while a conflict is settled, the rebase is aborted: no file is settled by a side git could not
read. When git fails while archive copies are put back, the branch
goes back to the commits made here before the pull. Either way nothing is
pushed, and the next sync pulls again. So such a git failure exits 1, not 6,
unless what stopped the settling itself needs a person; so does any rebase
step of the pull that fails with no file left unmerged, the first one as well
as a `rebase --continue` or `--skip`, as it is undone too. Each of these steps ends 500 ms before
the pull's deadline (`ABORT_MS`), so the abort or the reset has time to run;
a pull that runs out of time is undone and reported as a timeout, which the
session start does not record as a problem.

A slug that is archived in a repo, under its key or an old key that is an
alias of it, is not reused by accident: `task new` refuses it unless
`--revive` is given. With it, the new ledger gets the note
`<date> revived <archive entry>`, naming the newest archive entry of the slug
(`revivedNote` in `tools/ledger/tasks.ts`). A backlog ledger of an archived
slug without that note for the newest entry is a leftover copy (`leftoverOf`):
`retire` refuses it, also with `--force`; `list` and the session-start report
mark it; and `ledger task discard <slug>` deletes it without a new archive
entry (`tools/ledger/discard.ts`). The session-start report, in a task's
worktree as in the main checkout, gives each leftover copy of the repo a line
within its 20 lines, and counts the ones that do not fit on one line,
`+K more leftover copies`. Discard also deletes an empty backlog ledger,
where a revive note that names an archive entry of the slug does not count as
content. It deletes backlog ledgers only: an archive entry is the record of a
retired task, and discard never deletes one, so it refuses a slug with no
backlog ledger. Discard refuses, and deletes nothing, while a file named as an
archive copy of the slug cannot be read, as that copy may be the newest, which
decides whether a backlog ledger is a leftover copy. It also refuses while any
backlog file of the repo, or an archive file whose name gives no slug, cannot
be read, or a backlog record hides a Markdown file of the same name, as that
file may hold the slug.

The `.gitignore`, the commit allowlist (`isAllowed` in
`tools/ledger/clone.ts`) and the pre-push hook take `labels/<name>.json`,
whose name is not `.` or `..` and holds no `/`, `\` or line break. A machine
with an older ledger refuses to pull such a file, as it is outside that
version's allowlist, until it is updated.

The same three take the mailbox records of LLP 0004:
`<folder>/<host>/<id>.json` for the folders `requests`, `results` and
`messages`, at that depth only. `tools/ledger/mailbox.ts` holds their types
and parsers. Their writers are on with `mailboxWriters` true and off with
false; without that setting, they wait until every host record names a
ledger commit that contains the floor of LLP 0004, "What mailbox-switch
shipped". Only the host in the path writes a
record. The pre-push hook refuses a push whose new commits change a record
in another host's folder; a merge is judged by what it changes against all
its parents. `commitChanges` puts such a change back before it commits, as it
does for another host's active record. The hook names this machine's host
labels, so ledger writes it again when they change. The host record's
`mailbox` field, `{commit, since}`, is kept by every session write of the
record. `ledger serve` writes the record's `ledgerCommit` as it starts, sets
the field while the mailbox writers are on, and removes it when they turn
off or it stops (LLP 0004).

The send guard in `mods/ledger-t3/hooks/send-guard.ts` denies a model's send,
launch, handoff, import or new thread whose first line, after T3's note, is a
start command, or that holds a `#mailbox:` line. It covers the MCP tools and
`t3 thread send` and `t3 thread start` in Bash, and denies a Bash message it
cannot read. The store write guard also covers `~/.claude/ledger-mailbox/`,
which holds each start, send or move id's lock and launch log
(`tools/ledger/mailbox-local.ts`) and, in `received/`, the `#mailbox:` ids
the prompt hook has seen (`tools/ledger/mailbox-receipt.ts`).

`ledger mailbox report`, which `ledger serve` runs after each pickup, works
for the requesting machine. It pushes again this machine's requests whose push
may not have landed (`tools/ledger/mailbox-requester.ts`). It reports each of
this machine's requests once, plus at most one correction, to the requesting
thread, else as a note or a record in `messages/<host>/`
(`tools/ledger/mailbox-report.ts`). And it removes done records, old launch
logs and old receipts (`tools/ledger/mailbox-tidy.ts`).

A task that another machine owns can move through the mailbox (LLP 0004,
"Moving an active task"). `requestMove` in `tools/ledger/move-request.ts`
writes a `move` request to the owner. Its id is `move-` and 20 hex digits,
new for each request. The owner's `ledger mailbox pickup` checks that the
task is active there and pushes a `delivering` claim. Then it sends the one
line `move <slug>@<key> #move:<id>` to the task's thread
(`pickUpMoves` in `tools/ledger/mailbox-pickup.ts`). A task with no
thread, a thread T3 does not find, or a thread that takes the line as an
answer gets a new thread instead. It opens, after `t3 project add`, in the
project of the checkout `checkoutOf` finds, the host record's first. The
ledger mod's
prompt hook runs `ledger task move --request <id> --session <its session>
-- <slug>@<key>` for that line. That command moves the task only for the
one request of its id for this host and task that this host claimed, and
takes the destination from the request. It runs under the id's lock, and
logs that the move began first, so no second run moves the task again.
A live claim of another session refuses the move; the claim of the
session that runs it does not. It writes `moved`, `unsynced` or `refused`
over the claim. A result whose
push fails waits in the store clone for the next sync. `waitForMove` reads
the result on the remote for the machine that asked. `moveRoute` uses the
mailbox only when both host records have `mailbox`; otherwise the move
goes in session, as before.

`migrateStorage` in `tools/ledger/migrate.ts` copies everything from one store
to another, between any two of the three. It reads every copy back before it
switches the setting. When a copy fails, it removes the copies it made, and
nothing changes. A move into git storage commits, then pushes; a failed push is
reported, and the setting still switches.

It copies the fleet settings only in root mode, as a copy changes what every
machine reads (D75), and only into a store that has none. Without root mode it
copies the rest and prints `ledger store migrate --fleet-only` with the same
`--from`, `--to` and `--remove-source`; until that runs, a `--remove-source`
leaves the fleet settings in the source. `--fleet-only` (`migrateFleet`) exits
6 without root mode, before it opens a store. It copies the fleet settings
alone, checks and commits them as a whole migrate does, and with
`--remove-source` removes them from the source. It copies no ledger, so the
ledgers copied before raise no conflict, and it leaves the setting as it is.

`migrateRepoIds` in `tools/ledger/migrate-repo-ids.ts` runs once for stores
that filed ledgers under the main checkout's folder name. It moves each such
ledger to its repo key on the same disk, by a store move that links the file at
the target and then removes it from the source (see
[Data and storage](#data-and-storage)), and records the
folder name as an alias only for tasks it moved. A ledger whose main checkout it
cannot find, that lies on another disk, or whose target name is taken stays
where it is. In git storage the moves are committed and pushed like any other
write; each machine records its aliases itself.

What stays is of two kinds. Most of it needs a person, who moves it by hand. A
finished task whose repo is gone or unknown needs nobody, and is accepted as it
is: an archive copy whose main folder is not there, or
whose ledger names no main that any record knows, and evidence of whose name no
ledger is in the store, under a folder name that no alias names and whose other
tasks get no repo in the same run. It stays readable in the archive under its
old folder name. A main folder that is there but no git repo, or that git did
not answer for, is not accepted, as the lookup may have failed; nor is one
under `/Volumes/<disk>`, `/mnt/<disk>` or `/media/<user>/<disk>` whose disk is
not there, as that disk may only be unmounted, nor one that cannot be read. A
main folder whose whole home is missing, as on another machine, is accepted. A main folder that is not there needs no git to tell, so
the dry run spawns none for it.

The move reports an accepted item with `accepted: true` and does not count it
as left: `ledger store migrate --repo-ids` exits 0 when only accepted items
remain, and prints one line that counts them, not one line each; `--pending`
names each with its reason. The session-start hint (`conversionHint`) counts
only the others, and names an alias that a task contradicts when it runs the dry run described next. It learns which
items are accepted from the move's own dry run, so the rule has one copy, and
runs that dry run only when an archive copy or evidence is under a folder name,
as nothing else can be accepted. A backlog or active ledger is never accepted,
nor is a finished task that stays for any other reason, such as a taken name,
another disk or an ambiguous folder name.

The main checkout of a ledger is its `- main:` line. People and agents often
write a path as code, so one pair of backticks around the path of a `- main:` or
`- worktree:` line is removed first: `` `/repos/app` `` reads as /repos/app.
People add notes to a `- main:` line, so a value that ends in `)` loses all
from its first ` (`, unless the whole value is the absolute path of a folder on disk, as a folder named `engine (legacy)` can be. Other notes,
such as one after a dash, are not recognised and make the value a path that is
not there. A value that is then no absolute path, such as `.`, names no main,
and is never looked up on disk, as it would be read against the folder the
command runs in. The worktree and the records decide instead, as for a ledger
with no `- main:` line; `ledger go` still starts a backlog task filed under the
repo's key that has such a line, or none at all, as a task written by repo name
has none. Without `@` or `--repo`, it starts the task in the checkout the
command runs in, as `checkoutToStart` in `tools/ledger/write.ts` keeps it. With
`<slug>@<key>`, the checkout this machine's host record names for the repo
comes first. `ledger go --repo`, `ledger task start` and `ledger task arrive`
find the checkout in one order, with `checkoutHere` in `tools/ledger/tasks.ts`:
the host record's checkout for the repo, then the ledger's stored path, then
the checkout the command runs in, where it passes one.
A worktree path that is not absolute, such as `.claude/worktrees/<slug>`, names
no main either: it would resolve against the folder the command runs in. Such a
ledger follows the folder-name rules, as one with no main.

`migrateActive` in `tools/ledger/migrate-active.ts` runs once for ledgers from
before active records. It moves the `.claude/ledger.md` of each linked worktree
into an active record that names the worktree, and deletes the file;
`.claude/evidence/` stays. A ledger whose slug or worktree is taken stays as it
is, for a person to merge. Until it runs, `session-start` says how many are
left.

Each of `migrateRepoIds`, `migrateActive` and `migrateRecords` takes a callback
that it calls once per item, with the item's source, its target, and whether
the move takes it or leaves it, with the reason. `pendingMoves` in
`tools/ledger/pending.ts` runs the three as dry runs, in that order, and
collects the items. `ledger store migrate --pending` prints them, or with
`--json` prints them as JSON. The list comes from the moves' own dry runs, so
it follows their rules with no second copy of them. A dry run of `--repo-ids`
asks the file store whether a move's link would cross onto another disk
(`acrossDisks`), so such a ledger is listed as one to move by hand, as the run
reports it. The list is still a preview: each move checks again when it runs,
so it can leave a task the list showed as movable, for example one whose name
another command took in between.

`bin/deploy` reads that JSON to offer the moves. A list it showed earlier is
only for display: `runMoves` in `tools/deploy.ts` checks again before each kind
of move, runs the kind only when that check lists an item it can move, and
checks once more at the end. It never runs an item the move
would leave; that item waits for a person, or for nobody when it is accepted.
`bin/deploy --migrate` prints such an item with its reason. When the last
check names an item that waits for a person, it exits 6, whether or not a move
ran; it decides from that same check, the one it prints. An accepted item is no
failure, and the dry run exits 0 for either kind. A move or a check that exits 6
gives 6 as well, and a 6 goes before any other
failure of the run. Of the `--repo-ids` run it ran, it passes on the moves and
the final count, not the lines on what that run left, as the last check prints
each of those once. Otherwise it exits 1
only when a check fails, a move cannot start, is stopped by a signal or exits
with another code above 1, or the last check still lists a move it could have
made.

`bin/deploy --migrate`, its dry run and `ledger store migrate --pending` print
the items in three groups: the moves they can make, then the tasks that need a
person under a line that counts them, then the accepted items under one line
that says there is nothing to do, each with its plain reason. A plain
`bin/deploy`, its dry run, and the wizard after a deploy, also when it runs
the moves, show nothing for accepted items, so a second machine with finished tasks of repos it never had
is not told about them on every deploy.

`repairStore` in `tools/ledger/repair.ts` runs `ledger store repair`. It takes
flags only and never prompts:

- With no task, it reports two kinds of problem in every repo of the store. The
  first is an active task of this machine, neither parked nor lost, whose
  recorded folder is gone. The second is a repo key whose tasks name a main
  checkout that has another key now, as after a renamed remote. It prints the
  command that fixes each, and exits 1 when it finds one.
- `--search <folder...>` adds, for each missing task, the linked worktrees of
  its repo on its branch. It looks only in the named folders, 6 levels down,
  and follows no symbolic link. It refuses a named folder whose path, part by
  part as named, goes through a symbolic link, and names the folder the path
  leads to, as searching nothing there would read as "no checkout". It checks
  the parts before it drops any `..`: `/tmp/..` leads to `/private` on macOS,
  not to `/`. It skips a `.git` or `node_modules` folder and a
  `.claude/worktrees/.build` folder, also one it is given by name and any
  folder it is given inside one, such as `/r/node_modules/pkg`, so such a
  name finds nothing. It compares these names in any case, and reads a given
  name as the folder is named on disk, so `Node_Modules` and
  `.Claude/Worktrees/.Build` are skipped too. It is the only command that
  searches the disk for a task's folder.
- `<slug> --to <folder>` points the task at a new folder and runs
  `git worktree repair` there. It accepts an active or a lost task, and it
  removes a lost mark. It refuses a parked task, even one that is also marked
  lost. It refuses a main checkout, a folder on another branch, a folder another
  record names, and a checkout whose repo key differs from the task's after
  aliases are resolved.
- `<slug> --lost` marks the task lost. It refuses a parked task, and it
  refuses while the folder exists.
- The checks of `--to` and `--lost` read the store first, so a refusal opens
  nothing to write. Each write checks again in its update, under the record's
  lock: `--lost` that the record names no folder that is there, and `--to`
  that no other record names the folder. `--to` also records the main
  checkout of the folder by the record as it reads it there, so a `--to` that
  pointed the task into another clone of its repo in between cannot leave its
  main checkout behind. A record's lock covers one record,
  so each write of `ledger store repair` also holds
  `~/.claude/ledger-repair.lock`: `--to` and `--lost` while they write,
  `--remote` from before it lists the old key's ledgers to its last write, as
  it plans its moves by what it lists. Of two `--to` runs that point two tasks at one folder, the
  second sees the first's record and refuses. Of two `--remote` runs, the
  second waits up to five seconds for the lock. When the first is done by
  then, the second finds nothing left to move; otherwise it stops with
  "Gave up waiting for the lock", moves nothing and exits 1. Without the lock
  it would find each move gone and take back the alias the first recorded.
  The lock is kept, however old, while the process that holds it runs, as a
  `--remote` run may take longer than a minute. A dry run takes no lock. Other commands that set a task's folder take no such lock.
- `--to` and `--lost` both refuse a task whose record names a host that is
  none of this machine's.
- `--remote <old-key>` moves the active, backlog and archive tasks of the old
  key to this repo's key, as `migrateRepoIds` does. A task stays under the old
  key when its main checkout is gone or is a checkout of another repo, or when
  it names no main checkout and no old → new alias exists yet. An active or
  backlog task also stays when the new key already has a live task with its
  slug, the slug of its title. An archive task stays when the new key already
  has an archive copy of that name, as an archive copy is never replaced. It
  refuses, moving nothing, when an alias of the old key files a live task
  whose slug the new key has: once re-pointed, the alias would hide one of the
  two. It also refuses, moving nothing, when this repo's key is itself an
  alias of a third key, so no alias chain forms. It refuses before it writes
  anything, also as a dry run, and exits 1 when the old key and this repo's
  key are the same repository folder in the store (`sharesFolder`), as a key
  and its URI encoding are in a file or git store, or two keys that differ
  only in case on a disk that ignores case: the tasks are filed under the
  new key already, and a move between them would remove them. A SQLite store
  keeps each key apart, so it has no such check. It also moves evidence left
  under the old key whose archive copy is under the new key already, as after
  an evidence rename that failed or a run that stopped between the two; it
  does so on a rerun that finds old → new recorded already, too. Evidence under the old key whose archive
  copy is under neither key stays where it is, and keeps no alias from being
  recorded. Repair reads the old key's record and evidence folders before
  moving anything. A missing folder counts as empty. If it cannot read a
  folder, it names the folder and exits 1. This includes an evidence folder
  spelled differently on a disk that ignores case. Other commands can still list
  ledgers in other repos. An unreadable record stays under the old key. The
  run names it and exits 1. A folder in a repo folder, such as the evidence of an
  archive copy whose name ends in `.md`, is no record. When the plan moves every
  task, it records old → new as an alias, re-points each alias of the old key
  to the new one, and removes a new → old alias, so a rename back leaves no
  cycle. It writes these before the moves, in one `aliases.replace`. A run
  that stops after the moves therefore leaves old → new, and a rerun finds
  the key by it and finishes. A repo folder a move emptied but cannot remove,
  as under a read-only folder, stays and fails no move. When a move fails, it
  takes the aliases it recorded back in one more `aliases.replace`; an alias
  recorded before the run stays, and the run says it kept it. A run that is
  killed before that, or whose take-back fails, leaves the aliases while
  ledgers stay under the old key; a rerun moves them. A file store move stopped
  between its links and its removals (see [Data and storage](#data-and-storage))
  leaves the task under both keys, as two links of one file; a rerun finishes
  the move, also one that stopped between the record and the Markdown it
  hides. A rerun skips the checkout check whenever the record or its
  Markdown is already linked under both keys. The first run checked the
  checkout before linking, and the checkout may have vanished since. A
  conflicting ledger under the new key still blocks the move. If the old
  key holds only hidden Markdown, repair checks both its slug and the slug
  of the record under the new key. On git storage,
  repair commits the moves. A failed commit exits 1, or 6 when git storage
  refuses it until a person acts, as for a file in the clone that is not a
  ledger, and keeps the aliases, which are
  never committed, also when a move failed too; the message says to fix the
  problem and then run `ledger store sync`. A rerun that finds old → new
  recorded already also commits the moves a run left uncommitted
  (`commitPending`), as the run that recorded it may have been killed between
  its moves and their commit. Repair, ordinary commands and sync recognise
  the same pending move before deciding which host owns a change. HEAD must
  hold the old path. A different spelling of the new path in HEAD rules out
  the move. The old path must be absent on disk in any spelling,
  and the recorded alias must point to the new key. The new path must exist
  on disk with its exact spelling and hash to the old HEAD blob. If HEAD
  already holds that blob at the exact new path, only the old deletion
  remains to commit. A different blob at the new path rules out the move. For a
  matching move, the commit takes whichever paths git reports as changed,
  even for another host's record. So a pair is committed together only when
  git status shows the source removal. A source removal hidden by an index
  flag stays in HEAD, and repair then fails and names it.
  A different blob gets the usual ownership check.
  Repair uses the same checks to find moves for `commitPending`. It then
  checks HEAD holds each of these paths as the disk does, so a removal git
  left out, as of a file marked `assume-unchanged`, exits 1 with the sync
  message, on every rerun until it is fixed. Only git storage has
  `commitPending`, so on a file or SQLite store a rerun opens nothing to
  write. A rerun with nothing left under
  the old key prints "Nothing is left under <old-key> to move." and exits 0,
  or exits 1 with the sync message when that commit fails, or 6 as above. A key that has no task and no alias,
  also before a SQLite store's database exists, gives "No task is filed under
  <old-key>, so nothing was moved." and exits 1.
- `--dry-run` with `--to`, `--lost` or `--remote` prints what would change and
  changes nothing. It runs the same checks, so it refuses, with the same exit
  code, wherever a check of the command would refuse. It commits nothing, so
  a `--remote` commit that git storage refuses, with exit 6 when a person must
  act, shows only in the real run.
- Every check reads a read-only store. The store opens for writing only once
  the checks pass, so the report, a dry run and a refusal make no SQLite
  database and repair no git hook. Before a SQLite store's database exists,
  the report prints "No problems found." and exits 0.

### The task list

The task list is a query over the task records, as D29 in LLP 0001 says.
`findTasks` in `tools/ledger/tasks.ts` reads every active, backlog and archived
task from the store each time. Nothing caches the result, so no write has to
keep a list in line with the records.

A command that names one task by its slug (`claim`, `touch`, `release`,
`park`, `unpark`, `block`, `unblock`, `wait`, `done` and `notes --task`) looks
in that task's own repo first, through `tools/ledger/live-named.ts`: its active
records, then its backlog. Only when that repo has no live task of the slug
does it read the whole store, so a retired task or a wrong slug gives the same
answer and error as before. `task move` still reads every task.

Each row of `ledger list --json`, with or without `--archived`, has
`designRefs` from the ledger's `- design refs:` line, which `parseDesignRefs`
in `tools/ledger/format.ts` reads for the task list and the task record alike.
`- design refs: 3, 12` gives `["3", "12"]`, each ref as written.
`- design refs: none` gives `"none"`. A ledger with no such line, or with the
template's placeholder, has no `designRefs` key.

A row has `pr`, the URL of the ledger's `- pr:` line that `ledger task pr`
writes, as written. A ledger with no such line has no `pr` key. A task
board can then link the PR, even one in another repo. The rows of
`ledger session --json` come from the same function, so they carry it too.

A row has `thread` and `environment`, the ledger's `- thread:` and
`- environment:` lines that a claim inside T3 writes (LLP 0001 D62). A
ledger without such a line has no such key. A task board can then link
the task's T3 thread as `t3-thread://v2/<environment>/<thread>`. The task
server and `ledger session --json` carry them too, as they do `pr`.

A row has `dependsOn`, the tasks of the ledger's `- depends on:` line that
`ledger tree depends` writes, in their order. Each is `{ slug, repo }`, and
`repo` is always a repo key: a task of the same repo, which the line names
without one, gets the key of the task's repo (`dependenciesOf` in
`tools/ledger/tasks.ts`). That is the row's `currentRepo` when it has one,
else its `repo`. A key the line names itself, such as one written before its
repo was renamed, is kept as written, an alias of that repo now. A ledger
that waits for no task has no `dependsOn` key. A task board can then draw
which task waits for which, across repos. The rows of `ledger session
--json` carry it too.

Each row also has `labels`, the labels of the ledger's `- labels:` line in
their order, `[]` for none (D53 in LLP 0001; `parseLabels` in
`tools/ledger/format.ts`). A line with a value that is no label, or a label
twice, is no labels line, and the record keeps it as a note. `ledger list
--json` also has `labelColours`, an object with a key for each label its rows
carry: `{"square": "🟦", "hex": "#4a90d9"}`, the registered colour, or the
fallback colour of its name while the registry lacks it. The rows of
`ledger task archive --json` and the children of `ledger tree show --json`
have `labels` too, and so has the `ledger` of a `ledger worktrees --json` row.
`--label <l>` on each of those commands, repeatable, keeps the rows that carry
every label named.

Each row has `kind` and `stage`. A record that names no kind gets `code`. A
record that names no stage gets the first stage of its kind (`stageOf` in
`tools/ledger/awareness.ts`). A parent's row has `children`: the children
that `ledger tree show` gives, in the same order, each as `{ slug, main }`
like `parent`. A row with no children has no `children` key.

With `--no-pr-check`, `ledger list` and `ledger show` do not ask gh about
PRs, so they mark no task done.

Older versions kept a cache of it, the registry: `~/.claude/ledgers.json`, the
`registry` table of `~/.claude/ledgers.db`, or `~/.claude/ledgers-git.json`.
Nothing writes it now. The one-time moves read it, through `oldTaskList` and
`parseOldTaskList` in `tools/ledger/unmoved.ts`. Before
`ledger store migrate --active` runs, a repo's active tasks exist only in its
worktrees' `.claude/ledger.md`, and deploy runs the moves from HOME. So the old
list is what names those repos there. `--active` also looks in the repo of every
task the store holds.

### The plugin

`mods/ledger/` is a Claude Code plugin. It has two parts:

- `mods/ledger/commands/*.md`: one prompt per `/ledger:` command, such as
  `go.md`, `retire.md` and `update.md`.
- `mods/ledger/hooks/`: TypeScript that the plugin engine loads through
  `hooks.json`. `register.ts` registers the `/ledger` command and handlers for
  session start, command runs, `Skill` and Bash tool calls, and turn end.

The plugin does not keep task state. `mods/ledger/hooks/cli.ts` runs
`bin/ledger` from this checkout and reads its `--json` output.

**The T3 add-on.** T3 Code is optional, so its behaviour lives in a second
plugin, `mods/ledger-t3/`, and the core plugin holds no T3 names. Deploy
installs it only when the `t3` feature is on, and uninstalls it when the
feature is off (see Rules and agents). Its manifest lists `ledger` under
`dependencies`, not as optional, so the engine loads the core first and the
add-on's hooks wrap the core's: the add-on is the outer layer. It:

- Renames the T3 thread and unsettles it. It watches the core's state key
  `ledger.claimedTask` (a `go <slug>` prompt that claimed a task) and
  `EnterWorktree`. At each turn end that does not clear, it reads
  `ledger.titled`, the title the core last gave the session, and gives the
  thread that title again when the thread has another or its rename failed.
  The core writes `ledger.titled` only when the title changes, so watching
  the write alone would leave a thread a `go <slug>` prompt renamed. A
  session that knows its own thread (`T3CODE_THREAD_ID`) leaves its
  thread's title to the title work below, its one writer, so the
  session's title renames no T3 thread. A session whose read of
  `T3CODE_THREAD_ID` fails renames none at all, as it cannot tell whether
  it runs in T3.
- Titles a parent's thread with its plain slug, waits or not. `ledger task
  title --thread <T> --environment <E> --json` gives it, for the one live
  task that records that thread (`threadTitled` in `tools/ledger/cli.ts`),
  with the tasks the thread waits on, and fails while a record it needs
  cannot be read. The parent's agent names its waits itself: it ends each
  turn with a child open with the lines `ledger task waiting --save`
  prints and saves as its next step (LLP 0004, "A parent shows what it waits
  on"). No hook posts them, as each T3 send starts a turn in the thread
  it goes to. The parent's hooks ask about their
  own thread after a dispatch launches children, at each prompt submit and
  turn end, and where the session takes a task. For a child with a parent
  signal, the child's hooks ask about the thread in its `started by` after
  a claim a mod runs, at each prompt submit and turn end, and after each
  retire, abandon or park of it in a Bash script, chains of `&&`, `;` and
  `|` included, read before the command runs. Each reads the title T3
  shows and renames only when it differs (`retitle` in
  `mods/ledger-t3/hooks/title.ts`), so a thread
  that no one task records keeps its title, and so does every thread
  while no T3 environment is known. Each call gives up after 5 seconds,
  and a read that fails, exits non-zero or gives no whole answer renames
  nothing. The work runs after the hook returns, one job at a time, so no
  hook waits on it (`titleThreadsLater`, `titleOwnThreadLater`,
  `titleThreadLater`, `titleStartedByLater`).
- Settles the T3 threads that retires and abandons queue in
  `~/.claude/ledger-t3-settle/`. It drains that folder after every Bash
  call, after `/ledger:retire`, typed or through the Skill tool, and at
  each turn end, in a session that runs in a T3 thread. Each drain runs
  after the hook has returned, one after another, so no hook waits on it,
  except a claim, which waits up to 5 s for this session's drain
  (LLP 0001 D61).
- Has a child task watch its own PR. After a Bash call that ran
  `ledger task pr` in the main session, it reads the task from
  `ledger session --json`. When it is the session's own task and has a
  parent, it adds an
  instruction to the tool result: call T3's `watch_pull_request` with until
  `merged`, end the turn, and act on the PR when the watch wakes the
  session. The core stays as it is: the waiting task and the session-start
  check do not change.
- Adds T3 instructions to the prompts of `/ledger:go`, `/ledger:next` and
  `/ledger:deploy` with a `skill.prompt` handler.
- Takes over the hand-off below through `ledger.armed`.
- Picks the machine for a backlog task through `ledger.goStart`, and may
  start the task on another machine (Dispatch, above). It does the same for
  quick work through `ledger.quickStart`.
- Answers `/ledger-t3:status` with the T3 threads of this machine and of
  each reachable linked one, those that need the operator first, each with
  its ledger task. `statusText` in `mods/ledger-t3/hooks/status.ts` builds
  the list, and it only reads (D51 in LLP 0001).

The contracts it reads are the `ArmCompletion`, `GoStart` and `QuickStart`
types in `mods/ledger/types/index.d.ts`.

**Clearing the session.** `/ledger:next`, `/ledger:close` and `/ledger:go` end
a session. When one of them runs, `register.ts` arms a clear in the plugin's
state. The agent then writes the ledger in its turn. At the end of that turn,
the plugin clears the session. After `/ledger:next`, the new session continues
from the ledger's next step with no typing. After `/ledger:go`, it continues in
the other task. After `/ledger:close`, nothing starts. In a session with no
person at the prompt, such as one an Agent SDK host like T3 Code drives, a
`/ledger:next` or `/ledger:go` is a typed switch. The core neither clears it
nor sends `go <slug>`: such a host cuts the turn of a submitted prompt off at once,
and a clear would drop a new session an add-on queued. The hook passes the
command a `continue: typed` line and, under it, a line that tells the agent to
end by asking the operator to run `/clear`, then type `go <slug>`. At the turn
end, even one cut short, the core releases the claims, hands the task of a
`/ledger:go` over (see Claims), cleans up, shows the retire hint, and logs
that the operator should run `/clear`, then type `go <slug>`, if no new
session starts by itself. When the turn end cannot read the arm, it acts on
the typed switch the core last wrote, which `register.ts` keeps in memory as
`lastArm`. A typed switch's completed arm that stays stored, as its disarm
was refused, is dropped at the next turn end, not acted on again. Any other
arm whose disarm is refused stops the turn end, and a later one acts on it.

In T3 Code, the add-on's `skill.prompt` handler replaces the core's line
under each `continue: typed` line with an instruction that names the slug and
the steps to queue the new session; it finds the core's line by its text,
which a repo test pins to the core's. When the arm cannot be read, it takes
the slug of the current arming it saw written, and only when it saw none, the
slug of that line. A typed command's arguments also reach
the agent in a row of their own, so the add-on's `session.append` handler
makes the same swap in the `command` row of the command that armed, for that
slug alone: a line that names `kid-two` stays under an arm of `kid`. When the
arm cannot be read, the current arming stands for it there too. The agent
follows it. As its last tool
call, it sends `go <slug>` to its own thread with `t3_thread_send`, in mode
`queue` and with `freshContext`. T3 starts that message in a fresh session
once the turn ends. The add-on's `tool.call` handler notes the slug in its
module when that call goes through, matches the armed slug, and the arming it
was sent under still stands. Each write of an arm that is not complete starts
a new arming and forgets the slug, so a send under an earlier arm, even one
that T3 answers after a later arming, never stands for a later one. When the
tool is missing or the call fails, the agent's last line asks the operator to
run `/clear`, then type `go <slug>`.

The agent can skip that call, and a thread with no person at the prompt then
stops. So for a typed `/ledger:go` of a task that exists, the add-on queues
`go <slug>` itself at the turn end. A go that makes a new task gets no such
send, as go.md may not make the task. The add-on sends only when it
noted no send from the agent. An agent's send that went through but
was not noted still gets a second `go <slug>`: one from a subagent, one
not in mode `queue` or without `freshContext`, or one whose arm read or
thread lookup failed. The second fresh run then finds the task claimed, so
at worst a go is queued twice, never lost [inferred]. The add-on asks `t3_thread_list` for the
calling thread and sends to it with `t3_thread_send`, in mode `queue` and with
`freshContext`. Outside a T3 thread, or when the send fails, it queues
nothing. The agent's own send stays as a fallback, and the only signal for a
typed `/ledger:next`.

The hand-off is a state write. At the turn end, the core writes `ledger.armed`
once more with `phase: 'complete'`, then empties it. The completed arm is a
notification: the add-on's `state.set` handler on that key sends its
`go <slug>` before the write goes on, so the send depends on neither write
landing, and for a typed switch the core goes on when either fails. Only the
add-on queues the new session of a typed switch, through the agent or itself;
the core never clears one. The add-on appends each of its log lines, and for
each completed typed switch whether the agent, the add-on or neither queued
`go <slug>`, to `~/.claude/ledger-t3.log`: one line at a time within a
session, and that line even when the write of the completed arm throws. That the core's release finishes before T3 starts
the queued run is not yet checked in T3 [inferred]. Whether T3 shows the
core's log line is not yet checked [inferred].

For `/ledger:go`, `startGo` in `register.ts` runs
`ledger go <slug> --session <id>` before the prompt expands. With a session,
`ledger go` starts the task through `startTask` (LLP 0004). A `started` or
`starting` answer means the task's work thread runs it: `startGo` says where,
and arms nothing. It arms the clear when `ledger go` goes on in place, or
when the slug names a task that does not exist yet. A task that started in
another repo returns before the clear is armed.

For a task that does not exist yet, `go.md` runs one
`ledger task start --new`. A `Bash` hook in `register.ts` reads its answer.
Only `in place` keeps the clear armed. Any other answer, or a failure, drops
it, as the queued `go <slug>` would only resume, so the session stays as it
was. When that start exits 6, `go.md` asks the operator with a question
that offers "I fixed it" (`FIXED_IT_OPTION` in `ledger.ts`).

Before `ledger go`, `startGo` writes `ledger.goStart` with phase `start`
and reads it back. Another mod's
`state.set` hook may add a `stop`: `lines`, which go.md gets after the
`task:` and `ledger:` lines, or a `text`, which the run answers with. Then
`ledger go` does not run, and nothing is armed. When the session lookup or
`ledger go` exits 6, `needsOperatorArgs` writes phase `stopped`, and a mod
may add a `retry` command, which go.md's `retry:` line gets. When `ledger
go` answers `started`, as it hands the task to a new work thread, `startGo`
writes phase `handedOff` with the slug and the repo key, and reads nothing
back; a write that fails changes nothing. Without such a
mod, both writes change nothing. A write that fails leaves the run as it
was. A read that fails after the write ends a start with an error, without
`ledger go`, because a mod may already have started the task on another
machine; a stop for a person then gets no retry.

`/ledger:quick <request>` hands off the same way (`handOff`): `startQuick`
writes `ledger.quickStart` with `{sessionId, request, cwd}`, the `QuickStart`
type, and reads it back. A mod's `stop` with `text` ends the command with
it. With `lines`, quick.md gets a `request:` line, then those lines. Without
a stop, quick.md does the work in this session. A write that fails does the
work here; a read that fails after it does nothing here. The Skill tool's
`/ledger:quick` from a subagent is refused (`QUICK_FROM_SUBAGENT`).

`/ledger:park <reason>` arms a clear too. At the end of its turn, the plugin
runs `ledger task park <slug> --reason <reason>` for the session's task, then
clears, and nothing starts. When the park fails, the plugin says so and does
not clear. When the first word is the slug of another live task of the repo,
the plugin parks that task at once and does not clear.

**After a clear.** After `/ledger:next`, `/ledger:close` and `/ledger:go`, a
T3 queued run included, the plugin makes one `ledger worktrees auto-clean`
call (`cleanUp` in `register.ts`, `autoClean` in `tools/ledger/cleanup.ts`).
It deletes two things. First, the build folders of the task the session
leaves, once its plan is finished, as `ledger worktrees auto-prune` does.
Second, the orphan build folders of every repo the store knows with a main
checkout on this machine, as `prune-orphans` does. Then it starts
`ledger worktrees clean-scratch` in a background process (`cleanScratch`),
so a clear never waits for its walk. That process deletes each Claude Code
session folder in `/tmp/claude-<uid>` whose newest file is 7 days old, unless
it is this session's or a session with a live claim. Session ids match
regardless of case. A root that is a symbolic link, or that another user
owns, is left alone. The process walks the whole root, with no limit. A lock
in `~/.claude` lets one run at a time, and a lock whose process is gone is
taken over. Just before each session folder is deleted, the process checks
again that it is old, unclaimed, the user's own and still inside the root. A
folder is moved to a trash folder, and the process deletes it there itself;
one that cannot be moved stays, and one whose delete fails is not counted as
freed. The process writes what it freed to
`~/.claude/ledger-scratch-freed.json`. The next `auto-clean` takes that file
and names it once. Each `auto-clean` prints at most one line with everything
it freed. When that would show as 0.0 GB, it prints nothing, unless a prune
failed: then it prints only that failure, in a short line of its own. A
build folder that a safety rule kept, as another worktree may use it, is no
failure and prints nothing.

For a finished task left by `/ledger:next` or `/ledger:go`, the plugin then
shows a retire hint. The hint uses `ledger task retire --dry-run` to say
whether the branch is merged, whether a check still blocks the retire, and
whether its PR is still open. After `/ledger:next` of a child task, the
plugin also says that control goes back to the parent, which starts its next
child. It names no other child (`showRetireHint` in `register.ts`, D70).

**At a turn end.** A turn may open a PR without `ledger task pr`: a Bash
call that runs `gh pr create` where a command starts, or a tool whose name
ends in `pull_request_create`. A `tool.call` handler marks it, a subagent's
call too, and the main turn's end runs `ledger task auto-pr` for the
session's task (`recordOpenedPr` in `register.ts` and in
`tools/ledger/write.ts`). It asks gh about the GitHub repo that `origin`
names, and records a PR only when exactly one open PR of the task's branch
comes from that repo, not a fork; then it sheds the worktree as
`ledger task pr` does. It skips a task in the main checkout or on the
default branch, which it takes from gh first and from `origin/HEAD` only
when gh fails. Under the ledger's write lock it checks again that no PR was
recorded and that the branch has not changed while it asked gh.

**While a PR waits.** `ledger task pr` sheds the task's linked worktree, as
`ledger worktrees shed` does (`recordPr` in `tools/ledger/write.ts`). A task
in the main checkout is not shed. A folder that cannot be deleted is a
warning, and the PR is still recorded. The next `ledger go` brings the
packages back (`installPackages` in `tools/ledger/install.ts`). On macOS it
clones `node_modules` and `ios/Pods` from the main checkout when the lockfile
there is the same. Otherwise it installs `node_modules`, and `ios/Pods` waits
for the next Pods install. A workspace always installs. When the PR check at
session start sends a shed task back, it restores nothing, as an install can
take minutes. Its line says that the packages come back on the next
`ledger go`.

**A task in another repo.** When `/ledger:go` names a task of another repo,
the session runs outside its checkout. So `startTask` opens the task's work
thread in that checkout, or refuses with no T3 here and names the checkout
to open a session in (LLP 0004, "Where the work runs"). The plugin does not
clear. A resume or take-over of such a task still goes on in that repo in
this process. Its message gives the worktree, and says to send a subagent
there by its absolute path, or to open a session there and type `go <slug>`
(`startedElsewhereMessage` in `ledger.ts`).

**Writing a task never starts it.** `/ledger:task` only writes the task
(`mods/ledger/commands/task.md`, D81 in LLP 0001). This is so with or without
a current ledger. The reply is the `start:` line that `ledger task new`
prints. With a current ledger, `ledger task new` also adds a line under its
Decisions that names the new task. `/ledger:go <slug>` starts the task.
`/ledger:task <request> --start` writes the task, then runs
`/ledger:go <slug>@<key> --new-thread`, with the key `ledger task new` printed
on its `repo:` line. `tests/ledger-task-command.test.ts` pins this.

**Starting a task.** `startTask` in `tools/ledger/start-task.ts` is the one
code that starts a task (LLP 0004). `ledger task start` calls it, and with
`--new` it writes the task to the store first (`createBacklogTask`). The
target is this machine only. A plan made from the store and this machine
alone comes first, so a start it can tell will be refused writes and clones
nothing. The start then reserves the task with a `start` block
(`reserveStart` in `tools/ledger/start-reservation.ts`). When the caller's
session sits in the task's checkout and holds no other task, the task goes
on in place: `arriveAt` runs `goTask` and marks the start arrived. Else
`launchStart` opens one T3 thread in the project whose root is that
checkout: it runs `t3 project add` on the checkout, then `t3 thread start`
by its path, which resolves to that project. An add that fails opens
nothing, and the start refuses with t3's error (`notAdded`). Its first
message is `go <slug>@<key> #start:<id>`. A
parent's start goes to the parent's own thread as a message instead. The
result is one status: `started`, `in-place`, `starting`, `asks` or
`refused`. It asks only when the repo is unclear: a repo name or a slug that
fits several repos. A new task and its start block are two store writes.

The hidden `ledger task arrive` carries a start on (`arriveTask`). With
`--start <id>`, it pulls for up to 30 s until the store holds that start,
live and reserved for this machine, then checks that the session sits in
the task's checkout and runs `arriveAt`. With `--resume`, it claims an
active task this session holds, or one `--from` handed over at a clear
point, and gives its worktree.

`ledger go` and `ledger task go` call `goStart`. With no session and no T3
thread, as at a terminal, it runs `goTask` as before. A resume, a takeover,
a parent and a task moved here go on as before too (`goPicked`). Any other
go starts through `startTask`: a question exits 6, and a refusal exits 1.

ledger-t3 denies a model's `t3_thread_launch` or `t3_thread_send`, and a
Bash `t3 thread start` or `send`, whose message holds a `#start:` id
(`START_LAUNCH_REFUSED` in `mods/ledger-t3/hooks/instructions.ts`). Only
`ledger task start` sends one. The guards stop a model by mistake; a
wrapper that hides the call still gets past them.

**Commands answered as text.** The plugin answers `/ledger:all` with
`ledger list --archived`, `/ledger:archive` with `ledger task archive`, and
`/ledger:parent`, `/ledger:worktrees` and `/ledger:retire` with their own
commands. `/ledger:help` answers with its help text. The output is the answer,
with no model turn. When the agent starts one through the `Skill` tool, it
gets the same text (`answerOf` in `register.ts`). The T3 add-on answers
`/ledger-t3:status` the same way, from `mods/ledger-t3/hooks/register.ts`.

**Claims.** A claim marks the one session that works on a task
(`tools/ledger/claims.ts`, [LLP 0001
section 5.4](0001-ledger-workflow.plan.md#54-claims)). `ledger go --session`
claims the task when it is in the repo the command runs in; a task of another
repo is not claimed, as the session stays in its own repo. A go prompt
carries on with `ledger task arrive` (`goAtPrompt` in `register.ts`): a
start's first message with `--start <id>`, any other `go <name>` with
`--resume`. The hook then adds the worktree to enter as context
(`carriedOnMessage` in `ledger.ts`), so the model's only step is
`EnterWorktree`. When a resume finds nothing to resume, the operator's own
typed `go` starts the task with `ledger task start`. A `go` another session's
agent sent, or the one that ends a clear point, only resumes. When the
arrival exits 6, the prompt gets a line that asks the operator, as for a
held task. Each turn end marks the session's
claims active, and a clear releases them. A mark that exits 6 is not tried
again in that session: the operator sees its message once, and the next
`go <slug>` prompt that claims a task starts the marks again (`touchStopped`
in `register.ts`). A release can fail, so before an
armed `/ledger:go` or `/ledger:next` clears, `register.ts` writes the state key `handover`: the
task's slug and the session `from` that claimed it. The new session's first
`go <slug>` prompt reads and empties it, and for that slug runs
`ledger task arrive <slug> --resume --from <from>`, which takes that session's claim over with
no held question. A T3 queued run (see Clearing the session) gets no clear,
so the turn end does the same release and writes the same `handover` itself.
The queued run then sends its `go <slug>`. That the release comes first is
not yet checked in T3 [inferred].

Only the operator may type `/ledger:close`, `/ledger:park` and `/ledger:root`
(`TYPED_ONLY` in `register.ts`). The plugin refuses them when the agent starts them through the
`Skill` tool. `isTypedOnly` in `register.ts` refuses three more commands from
the agent: `/ledger:retire` with `--force`, `/ledger:worktrees prune` or
`prune-orphans` without `--dry-run`, and `/ledger:parent` with an action other
than `next`, such as `add` or `remove`. The refusal names the command for the
operator to type. `/ledger:root` runs `ledger root` from the plugin's own
hook, not through an agent's Bash call, so the pre-tool-use hook never sees
it.
The agent may start `/ledger:next` once, right after the operator
picks "Save, clear and continue" (`CLEAR_POINT_OPTION` in `ledger.ts`) in the
clear-point question. In T3, a child's clear-point question goes to its
parent's thread instead, and the parent thread's relayed pick of that
option approves `/ledger:next` once (D78 in LLP 0001; `clear-point.ts` in
ledger-t3). The guarantee is narrower than the operator's pick: no clear
happens without the parent thread's reply to the clear-point question this
session relayed. The child's model writes that question, and the parent's
model picks a recommended option itself (D71, "In T3, `/ledger:go` of a
parent runs its children"), so the child's model can obtain a clear by
asking. That is acceptable because `/ledger:next` saves the ledger first and
destroys nothing. T3 writes the relay line, not the model, so only the
parent thread can send the reply. ledger-t3 keeps the relayed question and
the pick in memory, never in state, so ending either cannot fail. The next
question box or prompt ends both, and any write of `clearApproved` ends the
pick. The host lets no plugin write another's state, so ledger-t3 answers
the ledger plugin's read of `clearApproved` instead; each read uses the
pick up. Otherwise the plugin refuses `/ledger:next` too.

No clear-point question is required: after a review verdict with work left,
the agent updates the ledger and continues. When the session context passes
the plugin setting `clearPointTokens`, by default 300,000 tokens, the agent
finishes the step it is on, ends its turn, and ends its reply with one line
that suggests the operator type `/ledger:next`; 0 turns it off. The agent
learns it mid-turn: after each tool call of the main session, the plugin's
unfiltered `tool.call` hook in `register.ts` reads the context size, and past
the size `midTurnClearPoint` adds `midTurnClearPointReminder` from `ledger.ts`
to that tool's result. Only then does it list the agents and read the arm and
the session, the latter with a 3-second timeout. A running agent, an armed
switch, no unfinished task of its own or a failed lookup keeps the rest of the
turn quiet, its end included: once a running agent has made the turn quiet,
the advice stays off for that turn even after the agent finishes. So a quiet
turn checks each at most once. Tool calls that overlap check one at a time, so
they cannot both pass one clear point, and a denied call or an error result
carries no advice. A crossing no tool call reports is noted at the turn end by
`markClearPoint`, unless the task is finished, and the next prompt that is not
a slash command carries `clearPointReminder`. Either way the crossing is told
once, and the reminder comes again only after the context grows by another
`clearPointTokens`.

The agent may start `/ledger:go`; Claude Code
then asks the operator for permission. A subagent may not start `/ledger:go`,
because its turn end does not clear the session.

### Hooks

`ledger hook <event>` answers the Claude Code hooks. `answerHook` in
`tools/ledger/hooks.ts` handles them. The v1 task list is off, so
`settings.policy.json` wires `safeguard-report`, `prompt-submit` and
`pre-tool-use`, and deploy removes `session-start` and `pre-compact` and the two
plugins (`uninstallV1Plugins` in `tools/deploy.ts`). Their code stays for the day v1
is turned on again:

- `safeguard-report`: runs at session start and says, once each, which hooks
  failed and which calls root mode allowed. It reads no task and does not open
  the store. At the first session start of a day (`startDailyClean` in
  `tools/ledger/cleanup.ts`, which keeps the day in `~/.claude/ledger-daily-clean`)
  it starts `ledger worktrees daily-clean` in a process of its own, and does not
  wait for it. That does the parts of `auto-clean` that belong to no task: the
  orphan build folders and the old session folders. Besides the repos the store
  knows, it takes the repo of each worktree in `~/.t3/worktrees` and the repo of
  the session's folder. A build folder that holds a git checkout stays, and so
  does every build folder of a repo while git lists a worktree whose folder is
  missing, as plain `mv` may have moved it (`orphansOf` in
  `tools/ledger/worktrees.ts`). It leaves its line in
  `~/.claude/ledger-daily-clean-freed.txt`, which the next session start shows
  the operator once as a `systemMessage`. A failure goes to the hook failure log.

- `session-start`: gives a short report on the task the session's folder
  owns, read from the store, not the whole ledger (D26 in LLP 0001,
  `sessionReport` in `tools/ledger/awareness.ts`). A main checkout, or a
  folder that owns no task, gets the open trees of its repo instead (D27,
  `openTreesReport`), and with no open tree it still asks: a new task or quick
  work. A parent whose thread waits on tasks below it that it started ends
  its line with ` — ⏳ waiting for <thread>/<task> doing <reason>`, several
  joined by `; ` (`waitingOn` in `tools/ledger/waiting.ts`). For the same
  parent, `ledger statusline` adds the first wait after `<slug> · <stage>`,
  then ` +N` for the rest (`statusLineText` in `tools/ledger/awareness.ts`).
  It reads the live tasks, active and backlog, with no git call. Both
  reports read every task from the store alone (`storedTasks` in
  `tools/ledger/tasks.ts`), with no git call per task, and find a parent or
  child in another repo by the main checkout its record names
  (`storedRepoOf`), never by git there. With git storage it pulls first,
  and a sync problem adds one line above the report. It then asks gh about
  the PR of each waiting task (`tools/ledger/pr-check.ts`). Each PR that
  needs the operator is a line in the report's one *Needs you:* section,
  which in the open-trees report comes above the trees. The time
  is set in three parts. The pull, every git call and every lock wait share one
  five-second deadline. A git call still running at the deadline is stopped,
  so the pull starts a rebase only for commits made here, and the next sync
  clears a rebase that was stopped while it wrote its state (`pullForSession`
  in `tools/ledger/sync.ts`). Then gh gets 3 seconds for all PRs at once. The writes
  that gh's answers ask for then get 2 seconds of their own, from when gh is
  done, as the five seconds may be up by then. Last comes one line when the
  disk of the session's folder has less free space than
  `LEDGER_DISK_WARN_GB`: 10% of the disk's total size by default, and 0 turns
  the line off. The line
  gives the free space and the commands that free space. It runs no `du`
  (`tools/ledger/disk.ts`). It still comes when the ledger part fails.
  When `linkBase` is set in `~/.claude/ledger-settings.json`, or else one
  host record holds a `serveHub` address, both reports write each task name,
  sibling, next child and the parent a task hands back to as a Markdown link
  to the task graph page, in that task's own repo (LLP 0003, "Task links").
  A `linkBase` that is not a valid address, or two host records with a
  `serveHub`, gives plain names and a line in the hook log, so a bad setting
  never hides the report.
- `prompt-submit`: titles the session when the prompt's first paragraph is
  `go <slug>` alone, after dropping a first line
  `[<host>: the agent in … sent this message, not the user.]` (D62). The
  pattern names no host, so it needs `the agent in` to tell a relay line from
  any other bracketed note. The title is the plain slug (`taskTitle` in
  `tools/ledger/awareness.ts`, D43), and the plugin renames the session at a
  turn end whenever that title changes. In T3, the add-on renames the thread sooner: when a
  `go <slug>` prompt claims a task, and when EnterWorktree moves the session
  into a task's worktree. A thread rename is recorded only when it succeeds, so
  a failed one is tried again at the next of these points or turn end. /rename
  stays at the turn end, because the engine refuses a command while a turn runs.
  A `go <slug>` prompt or `/ledger:go` that claims a task also waits up to
  5 s for the session's own settle drain, then drops any queued settle of
  the calling T3 thread and unsettles it, so a thread that a retire
  settled becomes active again (LLP 0001 D61). Each prompt also gets the low-disk line of `session-start` as context, when
  the free space is under `LEDGER_DISK_WARN_GB`.
- `pre-compact`: tells the compaction to keep the task's slug, worktree path
  and next step.
- `pre-tool-use`: denies four kinds of tool calls. The first removes a
  worktree folder whose ledger is not archived. The second writes a
  `.claude/ledger.md` anywhere, as no ledger lives in a worktree; its message
  names `ledger show` and `ledger notes`. The third writes to a backlog
  ledger still in Markdown, from before task records, whose new text cites a
  file in a session folder. It does not check today's JSON records;
  `ledger notes` refuses such a citation itself. The fourth writes the ledger
  store by hand (D38 in LLP 0001):
  a file tool or a shell command that writes a path of the file store, the
  SQLite database or the git clone, or a git command in the clone that does
  more than read. Removing or moving a folder above the store counts too, and
  so does a glob that could match a store path. `ledger` itself is allowed,
  unless its output is redirected into the store. Its message names
  `ledger show`, `ledger notes` and `ledger store`. For a git command in the
  clone it adds that the operator resolves a sync conflict in a terminal, so
  the agent asks them.

  A hook sees only the tool call, so it denies a call the operator has
  just approved in the chat. The operator lifts the four checks above for a
  while with `ledger root on` in a terminal
  (`tools/ledger/root.ts`). That writes `~/.claude/ledger-root.json`, with
  its start as `sinceEpoch` and its end as `untilEpoch`, in whole seconds.
  Root is on while the current second lies from the start up to the end,
  the end lies at most 240 minutes after the start, and the file holds one
  JSON document. Its `since` and `until` texts are only for a reader. While
  root is on, a call the checks would deny goes ahead, and is appended as
  one JSON line to `~/.claude/ledger-root.log`: the time, tool, folder, deny
  reason, and the command or file. A call whose line cannot be appended is
  denied. The next `session-start` lists the lines not yet reported under
  *Allowed only because ledger root was on:*, below the hook failures, and
  `ledger statusline` adds `ROOT <minutes>m`.

  A fifth check, which runs first, is never lifted (`rootCheck` in
  `tools/ledger/hooks.ts`). It denies an agent's `ledger root on`, by
  `ledger` itself or a path that ends in `bin/ledger` or
  `tools/ledger/cli.ts`, run directly or through node, tsx, npx, bun or
  deno. With `-h` or `--help` it only prints help, so it is allowed. The
  check denies any write that may reach the marker file, by a glob too, and
  rsync into `~/.claude`. It denies a write or removal of the log or of its
  `.reported` offset file by a path that names the file or a folder above
  it. A glob does not count, so `rm ~/.claude/*.log` is allowed. But root
  lifts no other check's deny for a call that reaches the log, by a glob
  too. When this check and another both deny a call, the other check's
  reason is given. The check reads a command name, and dd's `of=`, after
  removing quotes and backslashes. It reads the script of `bash -c`,
  `sh -c`, `zsh -c` and `eval` the same way, in the folder that script
  starts in. Inline interpreter code is denied when its own command names
  one of those files or `ledger root on`. A program fed on standard input,
  by a pipe or a here-document, is denied when the whole command names
  one. If the check itself fails, it denies the call. `ledger root off`,
  `ledger root status` and removing the marker stay allowed.

  The check catches the usual ways an agent writes these commands. It is
  not a sandbox. Inline or piped interpreter code is judged by the file
  names in it, so a read that names one of those files is denied too, and
  so is code that names a file of the same name elsewhere. Among what it
  does not see: a script file that the agent writes and then runs, a path
  built from a variable or a command substitution, a write by awk, php or
  lua, rsync's `--log-file` and `--remove-source-files`, an rsync option
  whose value comes after the destination (`--bwlimit 500`), a backslash
  inside a path, a `cd` inside `eval`, and a second quoted prefix such as
  `'sudo' 'rm'`. It also denies more than it should in two cases: it reads
  `||` as a pipe, so `test -f <marker> || node -e ...` is denied, and it
  counts a `ledger root on` passed as arguments to another script. Two sessions that start at the same time may
  both list the same allowed calls. A Bash call that `derived-data-gate.sh`
  and one of these checks would both deny is logged by each, so it is
  listed twice.

Node and the modules of `ledger` take about half a second of CPU to start,
and `pre-tool-use` runs before every write and Bash call, `prompt-submit` at
every prompt. So `bin/ledger` first runs `tools/ledger/hook-precheck.sh` for
these two, in the bash it is already in. The precheck ends the hook, with exit
0 and no output, only when it can prove that `hooks.ts` would print nothing.
Any other call goes to Node with the same input. The precheck never denies.

- For a Bash call it takes every quote and backslash out of the command. The
  checks only ever take those out of a word, so a word they can match is then
  still there. The precheck ends the call when no word for a command that
  writes or hands on a script is left, no redirect but to `/dev/null` or a
  file descriptor, and not both `ledger` and `root`. With `git` in it, each
  folder it can run in must also lie outside `~/.claude`.
- For a file tool the path must lie outside `~/.claude`, in a folder that is
  there, with no symbolic link in it, and be no `.claude/ledger*`.
- It leaves to Node any input with a `\u` escape, a key that is there twice, a
  Bash input over 8 KB, a backslash before a line break after a `#` or `<<`
  (bash joins no lines there), and git and file calls while `~/.claude`, HOME or a
  `~/.claude/ledger*` entry is a symbolic link.
- For a prompt it ends the hook when the text cannot start with `go` and `df`
  finds more than 11% of the disk free, with `LEDGER_DISK_WARN_GB` not set.

The rule for a change: a check in `hooks.ts` that learns a new command, name or
path needs it in the precheck too. `tests/hook-precheck.test.ts` compares the
two on thousands of commands, with `preToolUse` as the one that is right. The
precheck stands in the checkout beside `bin/ledger`, not in `~/.claude/hooks`:
a checkout without it still has the full checks.

When a hook fails, `tools/ledger/cli.ts` prints the error to stderr and exits
0. Claude Code then allows the tool call, so a failing hook does not block work.
The root check is the one exception: when it fails, `pre-tool-use` denies the
call, as root might otherwise lift a deny that the check would have kept.
The failure is also appended as one line to `~/.claude/ledger-hook-failures.log`
(`tools/ledger/hook-failures.ts`). The shell hooks run through `hooks/logged.sh`,
which logs any exit other than 0 or 2 the same way and exits 0. The next
`session-start` puts the number of failures not yet reported, and the time of
the first, above the report.

`settings.policy.json` registers the four events. Each entry runs
`"$HOME"/.claude/bin/ledger hook <event>`. Deploy merges these keys into
`~/.claude/settings.json`.

`settings.policy.json` also registers the shell scripts of `hooks/`. Each
runs through `hooks/logged.sh`, except the status line:

- `statusline.sh` is the status line. It prints the folder, the git branch,
  the model and the five-hour and seven-day usage percentages. It writes those
  rate limits to `~/.claude/state/usage-snapshot.json`. With
  `dispatch.accounts.configDirs` in the local `~/.claude/ledger-settings.json`,
  it also merges them into the account usage file, under each instance id
  whose config dir is this session's `CLAUDE_CONFIG_DIR` (LLP 0007). After
  the branch it shows what `ledger statusline <folder>` prints: the task and
  stage, read from the store alone, with no pull and no gh (D28), then `ROOT <minutes>m`
  while `ledger root` is on.
  Claude Code runs it again after each message, so it starts Node only where
  it must. In a main checkout and outside a repo there is no task to show, and
  one git call tells it that. In a linked worktree it shows the answer that
  `ledger statusline` kept last (`tools/ledger/kept-statusline.ts`), in
  `~/.claude/state/ledger-statusline/`, while each input it lists is as it
  was: the settings, the host labels, the aliases, the active records, or the
  database, and the git files that name the repo and list its worktrees. `find`
  compares their change times, which nobody can set back, with the time the
  answer was started. A kept answer also ends after five minutes, for what no
  file of that list shows, such as an included git config or a new version of
  Ledger. An answer that the clock alone can change is never kept: a parent's,
  whose children's claims end, and any while root is on.
- `usage-pace.sh` runs on each prompt, and only when the Sol or Astra
  implementer agent is deployed. It reads that snapshot and adds a routing
  hint to the prompt when Claude usage runs ahead of an even pace. When Codex
  usage is high too, the hint says to ask the operator instead.
- `deploy-drift.sh` runs at session start. It warns when a rule, agent or hook
  of the repo is not linked into `~/.claude`, or links elsewhere. It adds the
  lines of `ledger drift`, which names where the settings differ from the
  policy, a machine kind that is not set, an agent hook not linked on an
  agent Mac, an agent hook present on a human Mac, a permission mode set on
  this Mac, allow rules in `settings.local.json` that could move into the
  policy, and how far the ledger checkout is behind its upstream branch as
  last fetched. When `ledger drift` fails, it names the exit code. The
  warning says that `bin/deploy` fixes links, rules and policy entries, and
  that the rest needs a check by hand. It writes nothing and never fetches.
- `denied-read-retry.sh` runs when a permission is denied. It lets the agent
  retry a denied `Read`, `Grep`, `Glob` or `NotebookRead`. It also lets it
  retry a Bash command whose every part is a read-only command from a fixed
  list, with no redirect and no command substitution. Any other denial stands.
- `derived-data-gate.sh` runs before each Bash call and denies an Xcode build
  folder other than the one LLP 0001 D44 names. While `ledger root` is on, it
  allows that call instead and logs it to `~/.claude/ledger-root.log`, as the
  `ledger hook pre-tool-use` checks do. When the log cannot be written, the
  deny stands. It reads the marker with `jq -s`, by the rule of `rootState`
  in `tools/ledger/root.ts`. jq also accepts some numbers that are not JSON,
  such as `01` or `NaN`. A marker written by hand that way may read as on
  here alone.

### Worktree layout

- A task's worktree is `<main>/.claude/worktrees/<folder>`. `taskWorktree` in
  `tools/ledger/paths.ts` builds this path. `mainOfTaskWorktree` there finds
  the main checkout from it.
- Its evidence is `<worktree>/.claude/evidence/`, as `tools/ledger/retire.ts`
  names it.
- The file store, and the git store in its clone, name each repo folder by its
  repo key, such as `github.com%2Fchrfalch%2Fledger`. `folderOf` in
  `tools/ledger/file-store.ts` URI-encodes the key. A folder from before the
  repo key, named after the main checkout's folder, keeps that name until the
  conversion moves its ledgers.

### Retire and archive

`retireTask` in `tools/ledger/retire.ts` retires a task. It checks first. It
exits 6 with nothing changed when a check stops it. Checks include uncommitted
changes, an unmerged branch and active child tasks. They also include
git-ignored files that do not come back on their own, such as `.env.local`:
`git worktree remove` deletes ignored files without asking. Build and package
folders, such as `node_modules/` and `build/`, are not counted. Nor are `ios/`
and `android/` at the top of the checkout, which `expo prebuild` makes again in
an Expo app that ignores them. Nor is an ignored `.claude/evidence/`, which the
retire archives before it removes the worktree. `--force` skips
these checks. It never skips an evidence check, such as an archive copy whose
evidence differs or a link in `.claude/evidence/`, as evidence would be lost.
`--dry-run` prints the plan. It changes nothing but the remote-tracking branch
of the default branch, which it fetches.

Then it does these steps:

1. Copies the ledger and the worktree's `.claude/evidence/` to the archive.
2. Removes the worktree, or the backlog ledger.
3. Marks the task retired in its parent's ledger and copies the child's
   report there.
4. Deletes the merged branch and the worktree's Xcode build folders.
5. Removes the active record. It comes after every other change to the task, so a retire that stops early
   leaves the task for a plain rerun to find and finish.
6. Queues the T3 thread to settle, and prints `settle-thread <id>`, when the
   ledger's `- thread:` bullet names one. A claim made inside T3 writes that
   bullet from `T3CODE_THREAD_ID`, and beside it `- environment:` from
   `$T3CODE_HOME/userdata/environment-id` (LLP 0001 D62).
   No thread is queued when another active task of the repo names the same
   thread. The CLI cannot reach T3, so it writes the thread and its
   environment as one file in `~/.claude/ledger-t3-settle/`, and the
   ledger-t3 hooks drain that folder and settle each thread, also one on
   another machine (LLP 0001 D61).

The task list is a query over the task records, so removing the active
record, or the backlog ledger, also takes the task off the list. No step
updates the list itself.

An archive copy is never replaced. `Archive.write` throws when the name is
taken.

`abandonTask` runs the same retire for `ledger task abandon --reason <text>`,
with three differences. First, an unmerged branch does not stop it; a
detached HEAD with unmerged commits still needs `--force`, as no branch keeps
those commits. Second, the unmerged branch is kept. Third, its first step
adds the note `<date> abandoned: <reason>` to the live ledger, as the last
line of the ledger's own `## Notes`; the rest is a retire of that noted
ledger, so the archive copy has the note. Only that section counts: an
`abandoned:` line in a child report copied into the ledger is no abandon
note, and the note never goes under a child report. A dry run, or a check
that stops the abandon, writes no note. A lost task, or one on another
machine, gets the note in its record in the store too, once `--force` lets it
through. A ledger whose own `## Notes` hold an abandon note already, of any
date and reason, gets no second one, so a rerun after a failure finds the
copy it wrote as a retire rerun does. When a retire archived the ledger
already, without the note, as when it stopped after its archive step, the
abandon adds no note and leaves that copy as it is: it finishes as a retire
run again does, and warns that the reason is not saved. The reason must be
one line, with no line break before or after it either; an empty one is
refused before anything is read. The `--json` output of both commands has a
`verb` field, `retire` or `abandon`, and the dry run of an abandon is titled
`Abandon`.

### Rules and agents

`rules/*.md` are the orchestrator contract. `agents/*.md` are the subagents.
`bin/deploy` links the agents into `~/.claude/`. It never links the rules or
`notes/*.md`, the longer notes the rules point to. `tools/build-rules.ts`
filters both by their `needs:` markers, and deploy copies the result into
`~/.claude/rules/` and `~/.claude/notes/`, so an edit to either is live only
after the next deploy. Flags such as `--no-codex` filter out more. The `t3` feature
keeps the T3 Code parts, Gemini included. Deploy turns it on when
`detectT3` finds T3 Code: `~/.t3` is a folder, or `T3CODE_HOME` is set.
`--t3` and `--no-t3` override that.

After the files, deploy handles the one-time moves of stored task data. Every
deploy, from the wizard or not, runs `ledger store migrate --active` without
asking, because the ledger it just installed reads active ledgers only from the
store. A plain `bin/deploy` then lists the other pending moves and names
`bin/deploy --migrate`, which runs them and deploys no files. The wizard
(`tools/wizard.ts`) has a Migrate entry beside Deploy and Revert. After Deploy
it lists the other pending moves and asks whether to run them; with none
pending it asks nothing. Migrate runs them, or switches the store type with
`ledger store migrate --to`: it shows the dry run first and never removes the
old copy. Deploy runs `bin/ledger` as a separate process and never imports the
ledger code. Deploy supports Node 20.12, and the SQLite store needs Node 22.13.

`notes/ledger-checkpoint.md`, `notes/resume.md`, `notes/end-of-task.md` and
`notes/parent-tasks.md` hold the ledger workflow: when a task needs a ledger,
when to update it, the clear point, resuming, parent tasks and the end of a
task. `rules/10-operating-model.md` keeps a short summary and points to them. The rules
name the `ledger` command and the `/ledger:` commands. The code does not read
the rules. The agent follows them.

At a gate, the agent asks the operator with the question widget. For the gates
that `ledger task gate <name>` knows, `plan`, `pr`, `merge`, `goal`, `abandon`, `retro` and `finalize` today, the question comes
from that command, not from the rule text. `finalize` prints one or two
questions, and its Retire or Keep question has no Close. The agent writes any other gate
itself, by the same rules: one to three actions, the recommended one first, and
Close last.
`rules/20-writing.md` says how to ask everything else.

`rules/40-model-routing.md` says which agent gets which work.
`notes/model-routing.md` ranks each model by cost, intelligence and taste.
It gives each agent of `agents/` an engine, an effort range, what it answers
and what it never does. `rules/10-operating-model.md` sends every subagent
result to a fresh `reviewer`. On critical work, `astra-reviewer` reviews after
it, blind: its Codex prompt holds the spec, the criteria and the diff, but not
the first verdict (`agents/astra-reviewer.md`).

`sol-implementer`, `astra-implementer`, `astra-reviewer` and `codex-runner`
are thin Claude agents, on `claude-haiku-5-5` at low effort, that run Codex.
Each writes a self-contained prompt to a file and starts Codex with
`bin/codex-run start`. That command runs `codex exec` in a session of its own,
with the prompt on stdin, so Codex outlives the agent's shell and its turn. It
writes the output, the process id and, at the end, the exit code to a run
directory. The run's shell locks the file `lock` in that directory on a file
descriptor that Codex inherits. `wait` counts the run as alive while that lock
is held, not by its process id, which another program can reuse. A process that
Codex leaves behind with the descriptor open keeps the run alive too. The shell
also locks the file `supervisor` on a second descriptor, which Codex does not
inherit. `wait` blocks on that lock, so it returns once the shell has written
`done`, even if Codex left a process behind. It blocks on `lock` instead when
the supervisor is gone without `done`, or when an older run directory has no
`supervisor` file. The agent then calls `codex-run wait` in the foreground,
again while it prints `state: running`, and relays the result. Deploy links `codex-run`
into `~/.local/bin`; `tests/codex-run.test.ts` covers it.
`rules/60-subagent-mechanics.md` sends every Codex run through such an agent.
`tests/codex-wrappers.test.ts` pins the wait steps of all four.

Where T3 Code's Antigravity provider is installed (feature `antigravity`),
`notes/model-routing.md` also ranks `gemini-4-neon`; `tools/build-rules.ts`
drops that model without the tool, as it drops the OpenAI models without
`codex`. Only when the operator asks for it on a task does the orchestrator
send `opus-implementer` work to Neon through T3's `delegate_task`; everything
else stays on Opus. Rule 40 points to `notes/gemini.md`, which holds the switch
and how to call Gemini.

`rules/80-ui-automation.md` sends all device UI automation through the argent
MCP server to `ui-runner`, so no view hierarchy reaches the orchestrator.
`ui-runner` runs the flow and reports the steps, a verdict (pass, fail,
blocked or inconclusive), what it saw for each criterion, the failures, and
the paths of saved screenshots and hierarchies. It puts the steps of its brief
that do not depend on the screen in one `run-sequence` call, and takes no step
or typed text from the screen. `ledger report` shows each lane's turns, its API
calls, so batching shows as fewer `ui-runner` turns per run.

`rules/30-stacked-prs.md` applies where the `gh stack` extension is
installed. Implementers and reviewers never run `gh stack`; the orchestrator
does. The rule points to `notes/stacked-prs.md` for the steps: the
orchestrator links each PR to its parent, syncs after a parent branch moves,
rebases a child onto its parent and merges bottom-up. Each stacked PR is a
child task with its own ledger, under one parent task.

### Deploy

`bin/deploy` checks for Node 20.12 or later and runs `tools/deploy.ts`.
After the Node check and before `tools/deploy.ts`, it fetches the remote of
the branch's upstream. It does this in a terminal or with
`DEPLOY_PULL_CHECK=1`, and not with `--migrate` or `--help`. When that fetch
fails, it deploys without the check. When the upstream has new commits, it
asks to pull them with `git pull --ff-only`. It stops with nothing deployed
when that pull fails. With `--dry-run` it only says how many commits are new.
When
`node_modules/.package-lock.json` is missing, it runs `npm ci` first. In a
terminal with no arguments, an interactive wizard (`runWizard` in
`tools/wizard.ts`) picks the components and flags, previews a dry run, and
runs deploy.

A deploy does these steps:

1. Copies the generated rules and notes into `~/.claude/rules/` and
   `~/.claude/notes/` (see [Rules and agents](#rules-and-agents)). It deletes
   the file in each place first, so a rule or note link from an older deploy
   is replaced, not written through. Links the agents, `hooks/*.sh` and the
   ledger template into `~/.claude`. It asks before a copy
   or a link replaces a file of the operator's own that the manifest does not
   name, and backs that file up in
   `~/.claude/backups/deploy-<time>/`. With no terminal, it refuses unless
   `--force`.
2. Links `bin/ledger` to `~/.local/bin/ledger` and `~/.claude/bin/ledger`. The
   settings hooks run the second path, so they need no `PATH`.
3. Sets up the git hook chain (see below).
4. Removes a rule or note copy no longer selected, a hook link no longer in
   the repo, and a notes link an older deploy made.
5. Writes every path it placed to `~/.claude/.ledger-manifest`.
6. Runs `tools/apply-policy.ts`. It merges the keys of `settings.policy.json`
   into `~/.claude/settings.json` and keeps the operator's other settings,
   hooks and allowed commands. It removes the retired allow rules. On an agent
   Mac, set with `--kind agent`, it also merges `settings.policy.agent.json`,
   and deploy links the hooks of `hooks/agent/`. A human Mac loses those
   hooks from every hook event, and their links or copies. A Mac with no
   kind keeps them as they are. When `~/.codex/config.toml` exists, it sets the
   keys of `codex/policy.toml` there in the same way.
7. Adds this repo as the plugin marketplace `ledger` and installs the plugins
   at user scope. It installs `ledger-t3` only when the `t3` feature is on.
   It reinstalls a plugin when the installed copy differs
   from its folder under `mods/`, and passes back its saved settings. It installs
   nothing while the marketplace points at another folder.
8. Runs `ledger store migrate --active`.

`--dry-run` prints every change and writes nothing. `--revert` removes each
path in the manifest and restores the files of the newest backup. It leaves
the plugin and `core.hooksPath` in place, and prints the commands that remove
them.

**Linked worktrees.** Every link points into the checkout deploy runs from.
Retiring a task deletes its worktree, so a deploy from a linked worktree would
leave every link dangling. `tools/deploy.ts` therefore refuses there, in one
line that names the main checkout: the folder that holds the git common folder.
It refuses before the wizard and for every flag but `--help` and `--migrate`,
which link nothing. `--from-worktree` deploys anyway and warns that retiring
the task breaks the links. `DEPLOY_FROM_WORKTREE=1` does the same without the
warning; it is for the tests, which may run in a worktree. When the
worktree that `ledger task retire` removes holds the target of
`~/.claude/bin/ledger` or `~/.local/bin/ledger`, retire warns, in its dry run
too, and names the deploy to run from the main checkout. It still retires.

**Git hook chain.** Unless `--no-githooks`, deploy links `githooks/_chain`
into `~/.config/git/hooks/`, once under its own name and once for each git
hook name. When `core.hooksPath` is not set, it sets it globally to that
folder. When it names another folder, deploy leaves it and says so. For
`commit-msg`, `_chain` removes AI attribution trailers: a `Co-Authored-By:`
line that names Claude or anthropic.com, a line with
`Generated with [Claude Code]` and a `Claude-Session:` line. Then it runs the
repo's own hook of the same name, from the git common folder, so the hooks of
a worktree are the main repository's.

**Deploy the latest main.** `ledger deploy --latest` (`deployLatest` in
`tools/ledger/deploy-latest.ts`) deploys the main checkout of the repo that
holds the running `bin/ledger`, also when that is a linked worktree. It
stops, with nothing deployed, when a tracked file has an uncommitted change,
staged or not. Untracked files do not stop it. It also stops when the main
checkout is not on the branch `origin/HEAD` names, when the fetch of that
branch fails, when the local branch has commits the remote one lacks, and
when the remote one has no `tools/deploy-mods-lines.ts` to read the report
of `bin/deploy` with.
It checks the tracked files and the branch again after the fetch, since the
checkout can change while the fetch runs. Otherwise it runs
`git merge --ff-only` and then `bin/deploy` with no arguments, stdin closed
and `DEPLOY_PULL_CHECK` unset, so nothing asks a question and nothing passes
`--force`. The fetch runs with `GIT_TERMINAL_PROMPT=0`, so it fails rather
than wait for credentials. It names its own refspec, so it moves
`origin/<branch>` whatever fetch refspecs origin has. git and `bin/deploy`
run without the variables that `git rev-parse --local-env-vars` lists, such
as `GIT_DIR`, so a caller in a git hook cannot point them at its own
repository.

From the `mods` lines of `tools/deploy.ts` it reports the reinstalled and
installed mods, and three kinds of warning: the `ledger` marketplace points
at another folder, the install was skipped for that reason, or no `claude`
CLI was on PATH. `tools/deploy-mods-lines.ts` holds both the wording of these
lines and the reading of them, so the two cannot drift apart. ledger reads
them with the main checkout's copy, imported anew after the fast-forward, so
the reading comes from the same commit as the wording, also when the running
ledger is older. `needsReload` is true when a mod was installed or
reinstalled. `--json` prints the commit, its subject, `from` and `to`, those
lists and `needsReload`.

A stop before the fast-forward is `ok: false` with only the `error`. A stop
after it also carries the commit, `from`, `to` and the mods report read from
what `bin/deploy` printed, if it ran. That stop comes when `bin/deploy`
fails, when the time is up before it can start, or when the main checkout's
`tools/deploy-mods-lines.ts` does not load. Without `--json`, those lines
follow the error.

The whole run has one time limit of 9 minutes, under the 10-minute Bash
limit of the agent that runs it. Each git call gets what is left of it, and
`bin/deploy` gets what the git calls left; when nothing is left, it does not
start. A step that runs out of time is named in the error. `bin/deploy` runs
in a process group of its own. At the time limit the whole group gets
SIGTERM, and SIGKILL a tenth of the limit later, at most 5 seconds later. A
SIGINT, SIGTERM or SIGHUP that ledger gets goes to the whole group too. So a
plugin install that `bin/deploy` waits for stops with it.

`/ledger:deploy` is a model turn, not answered by a hook. It runs
`ledger deploy --latest --json` and reports in plain words. In T3, the
add-on puts the T3 steps in its prompt: when `needsReload` is true, it sends `/reload-plugins` to each open Claude
thread in T3, this thread too, without asking. It sends in queue mode, so a
thread in a turn reloads when the turn ends, and no turn is interrupted. It
gives one line per thread: reloaded, reloads after its turn, or failed.
Claude Code sessions outside T3 still need `/reload-plugins` by hand.
`--machine <name>` deploys nothing here: it starts
`/ledger:deploy` in a new thread on the T3 environment of that name, where
the operator approves it.

### Checks

- `npm run llp` checks the names and header fields of the LLP documents, and
  that each `@ref LLP` comment in the source names an LLP and one of its
  headings (`tools/llp-refs.ts`).
- `npm test` runs `tests/*.test.ts`. Each plugin's own tests, in
  `mods/<name>/hooks/`, run with `claude plugin test mods/<name>`. The test
  kit cannot import across mod folders, so the add-on's tests load a stub of
  the ledger plugin (`mods/ledger-t3/hooks/fake-ledger.test-helper.ts`) that
  writes the core's state keys the way the core does.
- `runLedger` in `tools/ledger/cli.ts` runs a command line inside the test
  process.
  - Inputs: the home folder, working folder, environment, store and stdin.
  - Output: collected and returned, together with the exit code.
  - Each run first clears the time limits and caches an earlier run left.

  LLP 0002 sets out the design.

## Data and storage

| Data | File store | SQLite store | Git store |
|---|---|---|---|
| Backlog ledger | `~/.claude/ledger-backlog/<repo key>/<slug>.json` | `~/.claude/ledgers.db`, table `records` | `~/.claude/ledger-data/backlog/<repo key>/<slug>.json`, committed |
| Archive copy | `~/.claude/ledger-archive/<repo key>/<YYYY-MM-DD>-<slug>.json` | `~/.claude/ledgers.db`, table `records` | `~/.claude/ledger-data/archive/<repo key>/<YYYY-MM-DD>-<slug>.json`, committed |
| Archive evidence | `~/.claude/ledger-archive/<repo key>/<YYYY-MM-DD>-<slug>/` | `~/.claude/ledgers.db`, as bytes | `~/.claude/ledger-evidence/<repo key>/<YYYY-MM-DD>-<slug>/`, never committed |
| Old task list, read-only | `~/.claude/ledgers.json` | `~/.claude/ledgers.db`, table `registry`, only in a database an older version made | `~/.claude/ledgers-git.json`, never committed |
| Repo aliases | `~/.claude/ledger-aliases.json` | `~/.claude/ledgers.db` | `~/.claude/ledger-aliases-git.json`, never committed |
| Label colours (D53), `{"colour": <palette index>, "firstUsed": <ISO time>}` a label | `~/.claude/ledger-labels/<label>.json` | `~/.claude/ledgers.db`, table `labels` | `~/.claude/ledger-data/labels/<label>.json`, committed |
| Host records (D63), one a machine, as `ledger hosts` lists them | `~/.claude/ledger-host-records/<host>.json` | `~/.claude/ledgers.db`, table `hosts` | `~/.claude/ledger-data/hosts/<host>.json`, committed |
| Fleet settings (D75), `{"writtenAt": <ISO time>, "dispatch": {...}}`, as `ledger fleet` changes them | `~/.claude/ledger-fleet-settings.json` | `~/.claude/ledgers.db`, table `fleet` | `~/.claude/ledger-data/fleet/settings.json`, committed |
| Meter logs (D76), one a task, a stage, question or clear point event a line | `~/.claude/ledger-meter/<repo folder>/<slug>.jsonl` | `~/.claude/ledgers.db`, table `meter_events`, an event a row | `~/.claude/ledger-data/meter/<repo folder>/<slug>.jsonl`, committed: a stage line in its own commit after the stage's commit, a question or clear point line with the next commit the ledger makes |
| Active ledger | `~/.claude/ledger-active/<repo key>/<slug>.json` | `~/.claude/ledgers.db`, table `records` | `~/.claude/ledger-data/active/<repo key>/<slug>.json`, committed |
| Store setting | `~/.claude/ledger-settings.json` | the same file | the same file |

The git store also keeps a clone lock, `~/.claude/ledger-data.lock`, and the
last sync problem, `~/.claude/ledger-data.status.json`, outside the clone.
Every git call that changes the files, the index or the refs of the clone holds
the clone lock, so no two of them run at once. No step that waits for the
remote holds it, as every write waits for this lock and gives up after five
seconds. `withFetched` in `tools/ledger/sync.ts` therefore downloads before it
takes the lock. The download adds objects to the clone and keeps its refs and
lock files in a folder of its own, `.git/worktrees/ledger-fetch-<random>`. Then
`moveTracking` moves `refs/remotes/origin/` under the lock, each branch only
forward. When another process moved those refs during the download, the download
is made again, as it may be older than they are. After three such downloads the
fourth holds the lock. The clearing of a rebase left in the clone holds it too, and needs
no lock of its own. So does the clearing of a git lock file a stopped git left
(see [Known gaps](#known-gaps)). While the clearing holds the clone lock, no
ledger git that changes the clone runs, so only a git started outside ledger
can still use a git lock file there. A check of the lock's age and of running
programs is then enough.

The file store writes backlog and active ledgers atomically. It holds a
lock file, `<target>.lock`, during each such write. `ledger store repair`
`--to`, `--lost` and `--remote` also hold `~/.claude/ledger-repair.lock`, with
any storage (see [The store](#the-store)). `withLock` in `tools/ledger/lock.ts` waits
up to five seconds for a lock. It takes over a lock whose process is gone or
that is older than one minute, except the clone lock and the repair lock,
which it keeps while their process runs. A lock names the host that took it.
A pid tells whether the process is gone only on that host, so a lock of
another host, as on a shared folder, is never taken over by its pid. The
host is `os.hostname()`, which macOS can change on the network; a lock kept
while its process runs that was left before such a change is deleted by
hand (LLP 0004, "Reservation and store sync").

Every ledger in the store is a task record: JSON with one field or list
per part of the ledger (LLP 0001 D29). `tools/ledger/record.ts` defines it.
`parseRecord` reads Markdown into a record, and `renderRecord` writes the
record back as Markdown in the template's layout. A wrapped or indented line
stays with the item above it. The tag of a decision or constraint, such as
`[observed]`, is read only at the end of the item, so a tag on the first line
of a wrapped item stays in the item's text. A line that fits no field goes to
the record's general notes, under a copy of its heading. The conversion drops
only these:

- the template's placeholder lines and preamble, and the plan table's header
  and separator rows of five cells;
- blank lines, except one blank line between paragraphs of the goal, the next
  step, the report, the notes or a section's lines that go to the notes, and
  every blank line inside a wrapped item;
- spacing at a line's end and around the parts of an item, such as a bullet's
  dash, a table cell or a Location value;
- Windows line endings.

The stores keep their text interface: a read renders the record, and a write
parses the Markdown it is given. So `text` reads back as
`renderRecord(parseRecord(text))`, not always as the bytes written. A write
whose record would not read back the same fails and changes nothing
(`recordToWrite`). When the file or git store puts a record in place of
Markdown, in a conversion or a write, the new file keeps the Markdown's mode,
and the store keeps the Markdown's birth time as `created` beside the record,
as a new file's birth time cannot be set. The Markdown does not show
`created`, so it is no field of the record: each later write carries it over.

A file store move takes the record and Markdown locks under both repo keys
in path order. Writes, creates, removals and archive copies use the same
locks. A writer waits up to five seconds and can reclaim a lock older than
60 seconds even if its holder still runs.

The move records each source inode before linking the file at the target.
A hard link fails with `EEXIST` if another entry already has that name.
Once all links exist, the move sets each source aside and compares its inode
with the one linked. It removes the files only after every source matches.
If a writer reclaimed the lock and replaced a source, the move puts the
sources back and refuses the move. A target record is taken back only while
the old key holds a record. Leftover Markdown alone does not authorize
removing a moved record. A target Markdown file is taken back while the old
key holds a regular file at its name or a record. A folder or a symbolic link
at the old key counts for neither. A record there is
newer, because a write puts a record in place of Markdown. Otherwise the link
is kept, because another mover finished and it may be the only copy. A source
removed by an unrelated command therefore brings the task back under the new
key. A takeover writer keeps its replacement except in the limits below.
A stop after linking but before removal
leaves the ledger under both keys. The next move finishes it. A stop while a
file is set aside can leave a `<file>.removing-<id>` link beside it. It
normally duplicates the file. If a writer reclaimed the lock and replaced
the file just before it was set aside, the link can hold that write.
Nothing reads the link, so the write would need to be put back by hand.

These limits require another process to take a lock from a live mover after
60 seconds. Automatic recovery would need a sweep, which is out of scope.

- The mover sets a writer's update aside. A second writer creates a file
  at the empty source name. Put-back fails because that name is taken.
  The first update is lost. The target holds the bytes from before it, or
  is absent when the move returns: the second writer's file at the source
  makes rollback take the target back.
- A writer reads the source before the mover sets it aside and publishes
  its update at the old key afterward. Both report success. The new key
  holds the older bytes.
- Another mover finishes and removes the source. Rollback sets the only
  target aside and then crashes. The record survives only in
  `<file>.removing-<id>`. Nothing reads it there. Put it back by hand.

Three more limits each need a hand-made store layout that no ledger command
produces.

- Case-equivalence is judged by JavaScript lower-casing. It can differ from
  the volume's Unicode folding, for example for `ſ`.
- A symbolic link used as a store folder inside the git clone is not
  detected by the pending-move check.
- A destination staged under one case spelling and present on disk under
  another is judged from HEAD only.

A file at the target that is a link of the one at the source (the same
device and inode) counts as linked, and when every file left at the source
is linked so, the move only removes them. A link onto another disk fails with
`EXDEV` at once, with nothing changed, and the move is left to do by hand.
A move between two keys whose repo folders are one folder, the same device
and inode, gives false before it takes a lock, and `canMove` gives false for
it: each file at the target is the one at the source, which would pass for a
link of it, so the move would remove the ledger, and the two spellings of one
lock file would make it wait on itself.
When a name at the target is taken, it takes back the links it made by the
rule above, and the move gives false. To take a link back, it moves it aside and checks the inode
before unlinking it. It tries to put a replacement back. A
ledger kept as Markdown also counts as taken when a record of its name is at the target, which would
hide it. A file of the ledger that is a symbolic link fails the move, with
nothing changed, as a link to it could lead elsewhere from the target;
`canMove` fails for it too, so a dry run says the same. An
evidence folder still moves by rename, which can replace only an empty folder.
A source repo folder the move leaves empty is removed when it can be; one that
stays fails nothing.

A store still reads a ledger kept as Markdown from before records: a
`<name>.md` file, or a row of the SQLite table `ledgers`. A write replaces
that Markdown with a record. It holds the lock of `<name>.md` as well as that
of `<name>.json`, as a writer from before records locks only the Markdown.
When a task has both, as after an older machine wrote one, the record is read
and the Markdown is hidden; no write removes it. `go`, `task retire` and
`task abandon` of such a task fail with exit 6, as the Markdown would be read
again without the record; `task discard` fails with exit 6 while any
backlog ledger of the repo hides Markdown, and
`store migrate --remove-source` keeps it in the source, says so, and succeeds.
A move takes both along. `ledger store migrate --records` converts all Markdown at once, and
names each task kept both ways as a conflict for a person to merge, with exit 6. Its dry
run checks each ledger as the conversion does, so it fails where the
conversion would.

Known limits of task records:

- A number above 2^53 in a record field, such as `- order:` or the step a
  question blocks, is rounded.
- The template's example plan row is dropped even next to real rows, so the
  plugin's plan progress, which counts it, can change.
- A numbered plan row of other than five cells is no step of the record; it
  stays as text, in the note of the step above it or in the general notes.
- `ledger store migrate --to` copies the text, so the copy has no `created`
  and its birth time is that of the copy.
- `ledger store migrate --to git --dry-run` puts back a pre-push hook that
  differs, as it opens git storage for writing (`openForMigrate` in
  `tools/ledger/migrate.ts`).

### Activity log

Each machine logs what happened to its tasks in
`~/.claude/ledger-activity.jsonl`, for the console of `ledger serve`.
`tools/ledger/activity-log.ts` writes and reads it. The log is outside
`~/.claude/ledger-data/` and outside every folder of the store that
`ledger serve` watches, so it is never synced and an append never reloads
the task list. The server watches the log on its own; see LLP 0003.

A line is one JSON object:
`{"v":1,"at":<ISO time>,"repo":<repo key>,"slug":<slug>,"source":"command"|"sync","command":<command words>,"exit":<exit code>,"result":<result>,"host":<host label>}`.
`host`, the machine that made the change, is left out where it is not known.
`result` is a fixed word chosen by the exit code, as the table in
[Exit codes](#exit-codes) gives its meaning: `ok` (0), `failed` (1),
`not found or refused` (2), `held or in another repo` (3), `no main line` (4),
`install failed` (5), `needs operator` (6), and `exit <n>` for any other code.
It is never the error text, which can hold an argument value such as a path.
A reader makes `result` again from `exit` and does not take it from the line,
so no other text there leaves the machine. For the same reason a reader
drops a line whose `command` is not command names, lowercase words one
space apart, and leaves out a `host` that is not a host label. [confirmed]
(tests/ledger-activity.test.ts) A reader skips a line it cannot read and a
line of another version.

A command line writes the entries when it ends, after its store is closed,
with its exit code. It writes one for each task whose stored state it changed,
once for each source:

- `command`: the command wrote a backlog or active ledger, or an archive
  copy: a create, update, write, removal or move (`noticingChanges` wraps the
  store the command opens, whatever its storage). The wrapper replaces only
  the writes and reads every other property from the store itself, so a
  store whose methods are inherited, a getter or a class's keeps them all.
  A move logs the task under both repo keys. An archive copy logs the slug
  its ledger names, as `ledger list` shows it, and only its name when the
  ledger cannot be read or names no slug: a second retire of `alpha` on one day makes
  `<date>-alpha-2`, the same name as a copy of `alpha-2`. A conversion of
  Markdown to a record, label colours, host
  records, fleet settings and meter logs log nothing. Nor does a storage
  switch, whose copies go to a store the command does not open as its own.
  `host` is this machine's host label, when it has one.
- `sync`: a pull of git storage brought in a change of the task's ledger.
  `ledger store pull`, `ledger store sync`, and the pull of a session start
  or of a command that found no task note it. The changed tasks are those
  that `git diff` names between HEAD before the pull and after it, so a
  commit made here is on both sides and is never logged as a sync. An
  archive copy's slug is read from the copy at HEAD, or before the pull for
  one the pull removed, as for a command. One `git cat-file --batch` reads
  every copy the pull changed, within 2 seconds and the pull's own time
  limit; a copy it did not read is named by its name. [confirmed]
  (tests/ledger-activity.test.ts) `host` is the machine that the newest
  pulled commit to change the ledger names, as below.

A commit of ledger changes ends with the trailer `Ledger-Host: <host label>`
(`HOST_TRAILER` in `tools/ledger/clone.ts`), the label of the machine that
made it: `commitChanges` adds it when it is given this machine's host label,
as every commit of a command or a sync is. [confirmed]
(tests/ledger-git-store-init-and-writes.test.ts) Other machines read the trailer, so its key
and value are part of the commit format of git storage: a change to either
needs every machine deployed together. A pull reads the trailers with one
`git log` of the commits it brought that changed a ledger, `<incoming> --not
<before>`, newest first, within 2 seconds and the pull's own time limit, as
the copy read (`pulledHosts` in `tools/ledger/sync.ts`). Each changed file
takes the trailer of the newest of those commits that changed it. The range
leaves out the commits made here and their rebased copies. A file gets no
`host` when that commit names no machine, names something that is no host
label, or names one of `ownHosts`, so a sync is never put on this machine.
[confirmed] (tests/ledger-activity.test.ts) Every file gets none when the
`git log` fails or runs out of time. [observed] (tools/ledger/sync.ts)

Known limits of `host` on a sync entry:

- A commit from a ledger before the trailer names no machine, so a fleet
  names every machine only once each one runs this version.
- `git log --name-only` lists no file for a merge commit, so a change made
  only in a merge names no machine. [inferred]
- The commit of `keepArchiveCopies`, which restores the remote's text,
  carries no trailer, so a pull whose newest commit of a ledger is that one
  names no machine for it. The set-up commit of a new git storage and the
  format upgrade carry none either, but change no ledger. [observed]
  (tools/ledger/sync.ts, tools/ledger/clone.ts)
- Only the newest pulled commit of a file counts, so a pull that brings
  changes of one ledger from two machines names only the later one.

A read logs nothing, and nor do `hook` and `statusline` unless they change a
task. `command` holds only the words that name the command, such as
`notes stage`, never an argument or option value, so no goal, note or secret
reaches the log. `hook` is logged as `hook`, without its event.

Before an append, a log over 512 KB is renamed to
`ledger-activity.jsonl.1`, in place of an older one, so the two stay near
1 MB. So that two commands that both see the log full never move a fresh log
over `.1`, a command first renames the log to
`ledger-activity.jsonl.rotating-<pid>` and moves it on to `.1` only if it is
still the file it saw full, else back. [confirmed]
(tests/ledger-activity.test.ts) A log that cannot be written is
skipped, so logging never fails a command. The log and `.1` are written and
read only when each is a regular file or a link to one. Each is opened
without blocking and its type checked on the open file, so a named pipe,
socket or folder there stops neither a command nor `ledger serve`, and
nothing can swap the file between the check and the use. [confirmed]
(tests/ledger-activity.test.ts) `LEDGER_ACTIVITY=off` turns logging off; the tests set it,
and a test of the log turns it back on.

A reader that follows the log, as `ledger serve` does, keeps a position:
the file, by device and inode, and the byte after the last whole line it
read (`readActivityAfter`). When the log is another file, the rest of the
old one is read from `.1` and the new one from its start. An offset that is
no byte of the file reads it from its start, as for a log rewritten in place.
A log rotated twice between two reads loses the rest of the first and all of
the second. [confirmed] (tests/ledger-activity.test.ts)

Known limits [inferred]: a third command that starts a log in the instant
another gives a log back loses its lines to it, and a reader that read those
lines then reads the log given back from its start again. A new file that
reuses the inode number of the file a reader was in is taken for that file,
and read on from the old offset. A command that dies between its two
renames leaves `ledger-activity.jsonl.rotating-<pid>`, which nothing reads
or removes.

## Task life today

1. `ledger task new` writes a backlog ledger from the template, filed under
   the repo's key in the store by `createBacklogTask` in
   `tools/ledger/write.ts`, which never reads the cwd. `--repo <name>` names
   the repo, ignoring case: its key, the last part of its key, an alias or a
   label, such as `chrfalch/ledger` (`tools/ledger/repo-name.ts`). A task
   named so needs no checkout, and its ledger has no `- main:` line. A name
   that matches no repo, or more than one, is refused with the repos it could
   mean. A known key named exactly wins alone, and keys that differ only in
   case are several matches. A name shaped like an address, such as
   `git.example/tools`, matches no label or last segment. A name is never a
   folder of the cwd. `--repo` is a path when it is absolute, `.`, `..` or
   `~`, or starts with `./`, `../` or `~/`. A path names the checkout that
   holds it, which the `- main:` line keeps, also where the path is a known
   key. Only where no checkout is does it name the repo whose key it is,
   such as a checkout of another machine. Without `--repo`, the repo is that
   of the checkout the command runs in, with a `- main:` line too. A checkout
   whose remote still has an old key is filed under the current key. Outside
   a checkout, a command with no `--repo` is refused with the repos the store
   knows, and so is an empty `--repo`. Every new task prints
   the key it is filed under on a `repo:` line, and as `repo` with `--json`;
   `/ledger:task` passes that key after the `@` of its tree commands. Names
   are for `--repo` alone: after the `@` of a task, `ledger tree` reads a key,
   ignoring case, as this machine's checkout of that repo. That is the
   checkout its host record names, else one a live ledger of the repo names;
   with neither, the command exits 6. A key whose repo has no task of the
   slug fails with `no-such-task`, naming the key, and never goes on to a
   folder. Keys that differ only in case are
   refused. A path, a folder of the cwd, and text that is no known key keep
   their old meaning there. `ledger go <slug>@<repo>` and the dependency
   values of `ledger tree depends` read the `@` as before.
2. `ledger go <slug>` makes the worktree and branch, and moves the ledger
   from the backlog to the active ledgers. The branch starts at the ledger's `- base:` line, or at
   the default branch. It claims the task for the session, when the task is in
   the repo the command runs in, and restores the
   packages of a worktree with a lockfile and no `node_modules`
   (`tools/ledger/install.ts`): it clones them from the main checkout or
   installs them. A failed install exits 5 and keeps the worktree.
3. The agent writes the ledger with `ledger notes` during the work, all the
   items of one update in one `ledger notes batch`. `stage` and `label` still
   run as separate commands. The rules say when.
4. `ledger task park` and `ledger task unpark` mark a task that waits.
   `ledger task block` and `ledger task unblock` mark a task that cannot
   go on, and name what it waits for. Each refuses a move the state table
   of [LLP 0001 section 5.1](0001-ledger-workflow.plan.md#51-states) does
   not allow (`tools/ledger/states.ts`).
   `ledger task pr <url>` records the PR link and marks the task waiting. A
   code task cannot become waiting without that link. It then sheds the
   task's worktree (see the `worktrees` command). Each session start
   asks GitHub about the PR of each waiting task (`tools/ledger/pr-check.ts`).
5. `ledger task retire` archives the ledger and removes the worktree.

A parent task stays in the backlog. Its ledger lists its child tasks.
`ledger tree` adds and removes child tasks and shows their status.
`ledger tree add` gives the child and its live descendants each parent label
they lack (`addChildTask` in `tools/ledger/write.ts`). Its JSON names those
labels in `added`, and has `descendants` and `skipped` as `label add` has;
each is left out when empty. `ledger tree remove` changes no labels.

## Known gaps

`ledger notes stage` tracks a task's stage, claims track the session that
works on a task, and `ledger tree order` keeps a parent's child order. The
code does not track PR state, except `ledger serve`, which asks `gh` every
few minutes while it runs ([LLP 0003](0003-task-server.decision.md)).
`ledger notes step` sets a step's status as free text, and only rules guard
most steps. [LLP 0001
section 15](0001-ledger-workflow.plan.md#15-from-today-to-this-spec) lists each
gap and the planned work.

A git stopped at the session-start deadline can leave a rebase half written:
`.git/rebase-merge` empty, or with only some of its files. `git rebase --abort`
fails on such a rebase, so a sync that asked for it stopped every later sync
too. A sync now clears a rebase with `git rebase --quit`, which leaves HEAD,
the index and the files as they are, but only when that loses nothing. All of
these must hold:

- HEAD is on the branch, and the rebase names that branch, if it names one.
- No commit was rebased (`done`) or stopped at (`stopped-sha`).
- The rebase started from the branch's tip (`orig-head`), if it names one.
- No file has a conflict.

Ledger changes not committed yet do not stop it, and neither do commits not
pushed yet: a pull rebases only when there are such commits, and `--quit`
leaves the branch on them. The sync then commits, pulls and pushes them. Any
other rebase stays, and the sync says what a person would lose and what to
run. It names `git rebase --continue` only for a rebase that got partway: HEAD
detached, a commit rebased or stopped at. A `.git/rebase-apply`, which `git am`
or a rebase that applies patches leaves, always stays, and the sync asks the
operator to finish or stop it. So `rebaseOnto` runs `git rebase --merge`, even
when the clone sets `rebase.backend` to `apply`: a rebase the sync itself leaves
behind is then always one in `.git/rebase-merge`, which it can clear.

A git stopped at the deadline can also leave a lock file, such as
`.git/index.lock` or a `.lock` under `.git/refs`, which fails every later commit.
A sync or a ledger write removes such a lock, and says so, only when all of
these hold:

- The lock is older than five minutes.
- No program has it open, as `lsof` shows.
- No git runs with its folder inside the clone, as `lsof` shows.

Otherwise every lock stays, nothing is committed or pushed, and the message
says why and to wait for that git, then run `ledger store sync`. When `lsof`
cannot run, the message says the lock may be removed by hand once no git runs
there. When the time runs out before `lsof` answers, it says to run
`ledger store sync` to check again instead.

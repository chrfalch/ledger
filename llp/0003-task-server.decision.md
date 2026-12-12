# LLP 0003: Task server

**Type:** Decision
**Status:** Draft
**Systems:** ledger CLI, ledger store
**Author:** Christian Falch / Claude
**Date:** 2026-12-02
**Related:** LLP 0000, LLP 0001

## Summary

Pages that show tasks, such as the vllp task board and later the control
room, each collect tasks on their own today. They run `ledger list --json`,
ask GitHub for PR states and watch folders. Each copy can lag or disagree.

`ledger serve` is one long-running process on one machine that does this job
for every page. It serves every task as JSON over HTTP, pushes changes to
open pages with Server-Sent Events, and makes a small set of writes. It also
hosts the task graph, the board, graph and tree views that vllp showed before.
vllp is no longer the viewer, and the server stays local only.

## Decisions

### Reads go through the CLI

The server learns about tasks and machines only by running `ledger` commands:
`ledger list --archived --json --no-pr-check`,
`ledger show --repo=<repo> --no-pr-check --json -- <slug>`,
`ledger tree show --json -- <slug>` and `ledger hosts --json`. `tree show`
never asks GitHub, so it
takes no `--no-pr-check`. It never reads store files with rules of
its own, so the store format stays private to the CLI. [observed] (operator,
task goal)

`GET /tasks/<repo>/<slug>/dispatch` runs
`ledger dispatch pick --json --repo=<main> -- <slug>` as a read. `dispatch
pick` opens the store read-only and writes nothing, so it needs none of the
write checks. [observed] (tools/ledger/cli.ts) [confirmed]
(tests/ledger-serve-writes.test.ts)

One exception: the server reads the activity log,
`~/.claude/ledger-activity.jsonl` (LLP 0000, Activity log), itself, as a
second local source beside the CLI. The log is not the store. It is an
append-only file of this machine that never syncs, and
`tools/ledger/activity-log.ts`, the module the CLI writes it with, also reads
it for the server, so no rule of its format is written twice. See Activity
stream below. [observed] (tools/ledger/serve.ts)

`--no-pr-check` exists for the server. Plain `ledger list` and `ledger show`
ask GitHub about each task's PR and can mark it done (`markMergedDone`). A
server that polls would otherwise write on every read. [observed]
(tools/ledger/cli.ts, tools/ledger/write.ts)

`--no-pr-check` also leaves out each task's `reviewState`, which needs
GitHub. The server adds it to the rows itself, from its own PR poll; see
Review state below. [observed] (tools/ledger/serve.ts)

`ledger list --json` gives each task's `kind` and `stage`, and the
`children` of a task that has any; a leaf task has no `children`. So a page
can draw a tree and stage words without one `show` per task.

A read never pushes. With git storage, any command that ends with commits the
remote lacks starts a background push. The server runs its reads (`list`,
`show`, `tree show`) with `LEDGER_NO_BACKGROUND_SYNC=1`, so a read on a timer
never pushes. Its writes push as any command does. [observed]
(tools/ledger/git-store.ts)

### One server at a time

The server takes `~/.claude/ledger-server.lock`, which holds its process id.
It refuses to start while a live process holds the lock and removes a stale
lock. Two servers would both make the writes below. [inferred]

### Polling, not webhooks

The server notices changes three ways:

- It watches the store, with a short delay to group bursts of changes: the
  clone folder with git storage, the database file with SQLite storage, and
  the backlog, active, archive and label folders with file storage.
- It runs `ledger store pull` about once a minute, which brings in the other
  machine's tasks. `ledger store pull` only pulls. `ledger store sync` also
  commits and pushes, and the server must not push on a timer.
- It asks GitHub about PRs about every three minutes, only for tasks that
  have a PR and are not done, retired or elsewhere. One GraphQL query per PR
  gives its state, whether it is a draft, and its review threads.
  `gh pr view --json` has no review threads, so the server runs
  `gh api graphql`. [observed] (gh pr view --help, gh 2.87.3)
  The query names a PR only by a github.com address or a bare number. For
  any other PR, such as one on a GitHub Enterprise host, the server asks
  `gh pr view` for its state alone, so a merged one still marks its waiting
  task done. [observed] (tools/ledger/serve.ts)

It sends an event to open pages only when the task list it reads has changed,
when a PR poll changes a task's review state, or when a task board alone has
changed. The server reads the worktrees and LLP documents again at each store
change, each pull and each PR poll, so a change to a worktree or a document
reaches open pages at the next of these, even when no task changed. It runs
`gh pr list` again only at each PR poll, every 3 minutes; a store change or a
pull builds the boards again from the last list it read, so a change to the
repo's PR list reaches open pages at the next PR poll. [observed]
(tools/ledger/serve.ts)
A page needs only `/events`: the `hello` event carries the task list that
each later `snapshot` is compared with, read first if the server has none
yet, and the recent activity that each later `activity` event follows. A
page that read `GET /tasks` and then opened `/events` could miss a change
made between the two.
`hello` and each `snapshot` also carry `machines`, for the Machines view: the
host record of each machine (LLP 0001, D63). The server reads them with
`ledger hosts --json` at each load of the task list. A record can leave this
machine, so each is rebuilt from the fields a host record has, and a key
beyond them is dropped. `ageSeconds` is dropped too, as it changes at each
read and would make each pull send a `snapshot`. A page counts the age from
`writtenAt`. When `ledger hosts` fails or prints no host list, `machines` is
empty and the tasks still go out. A record keeps its `shortName` (LLP 0001,
D83), and one that breaks the rule of a short name is dropped from it.
[confirmed] (tests/ledger-serve-changes.test.ts)
A change of a host record reaches pages at the next load of the task list.
With git and SQLite storage, the store watch sees the write, so that is at
once. With file storage, the watch leaves out the host records folder, so a
new short name shows at the next pull, up to about a minute later.
[observed] (`storePaths` in tools/ledger/serve.ts)
The page's Machines tab, beside Board, Tree and Graph, lists these records
with no fetch of its own. It shows the same list in every repo: one row a
machine, named `host · shortName` when it has a short name, with its kind,
ledger commit, record age and marks for a stale
record (none written for over 24 h), low disk and a commit that differs from
the one most machines run. A row opens to every field of the record.
[confirmed] (web/src/machines.test.ts)
Webhooks (GitHub through a relay or Tailscale Funnel) stay a later option and
are unverified. [observed] (operator, 2026-12-02)

### Activity stream

The server streams the activity log to pages, for the console. `hello`
carries `activity`: the last 200 entries of `ledger-activity.jsonl.1` and the
log, oldest first, each of the fields of an entry alone: a key the log
holds beyond them is dropped. Each entry added later goes out
as an `activity` event whose data is the entry, one event per entry, in
order. The server adds an entry to those it holds and sends it in one step,
so a page that opens `/events` gets each entry once, in `hello` or as an
event. [confirmed] (tests/ledger-serve-changes.test.ts)

The page holds up to 500 entries. A reconnect's `hello` does not replace
them: the page keeps those from before the oldest entry of the `hello`,
then the `hello`, each entry once (`activityAfter` in `web/src/activity.ts`).
More than 200 entries written while the page was away leave a gap: those
older than the `hello` are never sent to it. [confirmed]
(web/src/activity.test.ts)

It watches the log's folder, `~/.claude`, without its subfolders, apart from
the store watch. It does not watch the log file itself: the log may not
exist yet, and a rotation renames it. A change to the log or to `.1` reads
the log about 150 ms later, so a burst of appends is one read. [observed]
(serve.ts) The store watch never sees the log, so an append reads no task
list and sends no `snapshot`. The server keeps its own position in the log
and reads on with `readActivityAfter`, which follows a rotation (LLP 0000,
Activity log). A line that is no entry is skipped, and a log that cannot be
read sends nothing until it can be read again. [confirmed]
(tests/ledger-serve-changes.test.ts) A watch that reports an error is
closed and not restarted, as the store watch is, so the stream stops until
the server restarts. [observed] (serve.ts)

The stream goes to every page, including pages on other devices through the
Tailscale hub (Who can reach it, below). An entry can leave this machine.
That is why the log holds only the command words, never an argument or
option value, and a result word chosen by the exit code, never the error
text, and why an entry is rebuilt from its known fields, its result made
again from its exit code, before it is sent. [confirmed]
(tests/ledger-activity.test.ts)

An entry names its task by the repo key the ledger is filed under, which
can be an old key that is now an alias of another. A board's `aliases`
lists the old keys that some of its tasks are still filed under, and the
console reads an entry's repo through them (`boardRepoOf` in
`web/src/activity.ts`): to tell whether the task is on a board, to show it,
and to switch to its repo. An old key that no task is filed under any more
is not known to the page, so its entries stay apart. [confirmed]
(web/src/activity.test.ts)

An entry can name the machine that made the change (LLP 0000, Activity log),
and the console shows it on the line: the machine's short name from
`machines`, else its host label. A command line shows it beside the slug,
and a sync line says `⇣ sync from <name>`. The names follow the latest
`machines`, so a new short name renames the lines already shown too
(`machineNames` in `web/src/activity.ts`). [confirmed]
(web/src/activity.test.ts) The hover gives `<short name> (<host label>)`.
[observed] (web/src/activity.tsx)

### Review state

A task row can carry `reviewState`, so a page such as the vllp board does
not work it out itself. The rule is the one the vllp board used. [observed]
(vllp src/taskboard.ts)

- `"ready"`: the task's PR is open and not a draft.
- `"in-review"`: also, the task's review stage has passed and no review
  thread is unresolved. The review stage has passed when the stage is
  `finished` or comes after `review` in the task's kind; a task with no kind
  is code. A skipped review counts as passed, because the stage has moved
  past it.
- No field: the PR is a draft, closed or merged, the task has no PR, its PR
  is neither a github.com address nor a bare number, or GitHub's answer is
  missing. The task's status, such as parked, does not matter.

GitHub gives at most 100 review threads. When none of those is unresolved
but there are more, or when the threads are missing from the answer, the
count is unknown and the task stays `"ready"`. [observed]
(tools/ledger/review-state.ts, tools/ledger/git.ts)

`ledger list --json` asks GitHub about every PR at once, for the same tasks
the server polls. The text list gives no field and runs no GraphQL query. It
still runs `gh pr view` for each waiting task with a PR, to mark a merged one
done (`markMergedDone`). `--no-pr-check` asks GitHub nothing and gives no
field. [observed] (tools/ledger/cli.ts, tools/ledger/write.ts)

Both ask about each PR once, however many tasks name it and however they
write it. A github.com address also counts in the forms a browser gives:
over `http://`, at `www.`, or with a trailing slash, a tab such as `/files`,
a query or a fragment, with the scheme and host in any case. The ledger keeps
the PR as it was written. The query for an address always goes to
github.com (`gh api --hostname github.com`), so a `GH_HOST` that names
another server cannot answer for a github.com PR. Each PR
has one key, its repo key and number, such as `github.com/me/app#7`, in
lowercase because GitHub ignores the case of owner and repo. So an address
and a bare number in a checkout of that repo share one query, which asks by
the address: the number names the PR only in the repo that gh finds for the
checkout. [observed] (tools/ledger/git.ts)

A PR address is asked anywhere. Anything else, such as a bare PR number,
names a PR only in the task's own checkout, so a task with no checkout on
this machine gets no query and no field; it is never asked in another
folder. [observed] (tools/ledger/git.ts, tools/ledger/serve.ts)

The server fills the field from its poll in `GET /tasks`, `hello` and each
`snapshot`. Until its first poll ends, about three minutes after it starts,
no row carries the field, so a page must not read a missing field as "not
ready" in that window. It keeps the answers by PR, not by task, so two rows
with the same slug and different PRs each get their own. The answers of a
poll take effect only once the whole poll has ended, so `GET /tasks` never
shows an answer that `hello` and `snapshot` do not. A failed poll of a PR
keeps the answer of the poll before. [observed] (tools/ledger/serve.ts)

### What the server writes

It makes these changes on its own initiative, each through the CLI:

When GitHub reports a task's PR merged and the task is waiting, it runs two
writes, in this order. A task that is not waiting gets neither write; a later
poll writes once it waits. This matches `ledger list`, which marks a merged
task done only while it waits (`markMergedDone`). [observed] (operator)

1. If the task's stage is still `pr`: `ledger notes stage pr pass`. A merged
   PR is the only stage lag that an outside fact proves. Other lags, such as a
   stage behind a running review, need the thread's state and stay out.
2. `ledger task done <slug>`, which itself refuses while the task
   names a PR that gh does not confirm merged. It runs even when the stage write failed, because done is the
   write that matters. When done fails, the next poll tries the writes
   again; the server counts a task as recorded only once done went through.

The server takes whether a task waits from the task list it last read,
before GitHub answers. `ledger task done` checks again that the PR is merged,
but not that the task still waits. So a task that became active in that
short window can be marked done. This narrow race is accepted. [observed]
(tools/ledger/serve.ts, `doneTask` in tools/ledger/write.ts)

It makes other changes only when a person asks on a page, with
`POST /tasks/<repo>/<slug>/<write>` and a JSON body. A request first runs CLI
reads, then one CLI command that writes. A `labels` request can run two
commands that write. The reads differ by route:

- `POST /tasks/<repo key>`, a new task, runs `ledger list` only.
- Each route under `/tasks/<repo>/<slug>/` runs `ledger show`, then
  `ledger list`.
- When the live rows name no checkout on this machine, either route then
  runs `ledger hosts --json`. When this machine's host record names a
  checkout of the repo, it runs `ledger session --json -- <folder>` too.
- A request that the header checks or the body check refuses runs no read.

[confirmed] (tests/ledger-serve-writes.test.ts) The writes are:

- `labels`: `ledger notes label add`, then `ledger notes label remove`. A
  body with both `add` and `remove` runs both commands. An empty list skips
  its command. When the add fails, the remove does not run. The add can go
  through while the remove fails. The answer then gives the error of the
  remove, and the labels that were added as `added`. [confirmed]
  (tests/ledger-serve.test.ts) [observed] (`editLabels` in
  tools/ledger/serve.ts)
- `edit`: `ledger task edit`, for the goal or the kind.
- `park`, `unpark`, `block`, `unblock`: `ledger task park|unpark|block|unblock`.
- `requires`: `ledger task requires`. An empty list clears it.
- `tree/add`, `tree/remove`, `tree/order`: `ledger tree add|remove|order`.
  Each child is a slug of the parent's repo, named in the parent's checkout.
- `tree/depends`: `ledger tree depends`. An empty list clears it.
- `notes`: `ledger notes batch`, with the items on stdin. An item is
  `decide`, `constraint`, `question`, `note`, `next`, or `remove` of a
  decision, constraint, question or note. One write takes at most 50.
- `discard`: `ledger task discard`, run in the task's checkout, because it
  takes its repo from its folder alone.

`POST /tasks/<repo key>` makes a backlog task with
`ledger task new --repo=<main>`. `<main>` is the one checkout on this machine
that the live tasks of that repo name. A task on another machine is left out,
because its `main` is a path on that machine. When they name none here, as
tasks written by repo name name none, `<main>` is the checkout this machine's
host record names for the key. With no checkout, or several, the request gets
409. When only tasks on other machines name a checkout, the 409 says so.
[confirmed] (tests/ledger-serve-writes.test.ts)

A write to a task whose live rows name no checkout takes its checkout from the
host record the same way. A record can be older than what its folder holds
now. So on either route the server uses the folder only when `ledger session`
finds the main checkout of that repo there, by a key the rows of `ledger list`
show the repo by: its key, its current key, or an old key. Otherwise the
request gets 409, and the error names the folder and the repo. No task is
written in a checkout of another repo. [confirmed]
(tests/ledger-serve-writes.test.ts)

The server names the task as `<slug>@<main>`, by its main checkout, as for
labels. Outside `notes`, a person's text goes only after `--` or into
`--option=value`, so it is never read as an option. A body with an unknown
key or a wrong type gets 400 before any command runs. A body string that
holds a NUL character also gets 400, because a command line cannot carry it.
[confirmed] (tests/ledger-serve-writes.test.ts)

`notes` is the exception. `notes batch` reads each item as the words of a
`ledger notes` command, so it reads the options in an item too, such as
`--because`, `--tag`, `--source`, `--blocks` and `--resolve`. Other
safeguards apply instead. The first word of an item must be one of the six
words above. `remove` is taken only for a decision, constraint, question or
note. One write takes at most 50 items. So a page cannot write plan, step,
report, stage, autonomy or label items. [confirmed]
(tests/ledger-serve-writes.test.ts) `notes batch` itself refuses `--task`,
`--json` and `--dry-run` in an item, so an item cannot name another task.
[observed] (`batchItem` in tools/ledger/cli.ts) A page can resolve a
question, with `question --resolve <n>`. [observed] (tools/ledger/cli.ts)

The only delete is `ledger task discard`. Before it, the server runs the
`ledger show` and `ledger list` reads that find the task, as for every write
to a task. A refused discard runs these reads too, but no write. The server
looks at every live ledger with the slug, under the key of the repo or an old
key of it:

- When one of them is not in the backlog, the server refuses with 409,
  without `needsOperator`. This holds also when another one is in the
  backlog.
- When two or more are in the backlog, and no other ledger has the slug, it
  refuses with 409 and `"needsOperator":true`. A request cannot name one of
  them, and `task discard` takes the first that it finds.

[confirmed] (tests/ledger-serve-writes.test.ts) [observed]
(`discardConflict` in tools/ledger/serve.ts)

`task discard` itself deletes only a backlog ledger. It refuses an active
task, and it never deletes an archive copy. It deletes a leftover copy of a
retired task. Else it deletes the ledger only when it is empty by its own
rule: no plan step, decision, report, step report or note, except a note
that the task was revived from an archive copy. So it deletes a ledger that
holds a goal, constraints, open or resolved questions, a next step, labels,
requirements, dependencies, child lines, or a plan summary without steps.
[observed] (`isEmpty` in tools/ledger/discard.ts)

It never merges, retires, abandons, answers gates, runs `ledger task pr`,
which deletes packages and build folders, starts a task with `ledger go` or
launches a dispatch. A page cannot have it write plan, step, report, stage or
autonomy notes; the only stage it writes is its own `pr pass` above.
[observed] (operator, 2026-12-02; task goal)

The page's Start does not ask the server to start a task either. It copies a
`/ledger:go <slug>@<key> --on <machine>` command, which the operator pastes
into a T3 thread. The server is a plain process, and only a Claude session
with the T3 tools can launch a thread. [observed] (operator; `goCommand` in
web/src/runcontrol.ts)

A write that the CLI refuses with exit 6, which waits for the operator, gets
409 with `"needsOperator":true`. Any other failed exit gets 422. This holds
for labels too. Exit 6 of the `ledger show` and `ledger list` reads that find
the task, and of `ledger dispatch pick`, also gets 409 with
`"needsOperator":true`. Their other failed exits get 502. [confirmed]
(tests/ledger-serve-writes.test.ts)

`task new` runs in the main checkout. Run in a task's worktree, it would add
a "New task" decision to that task. The repo is matched by the key its tasks
are filed under, or by `currentRepo`, the key a renamed repo has now.
[confirmed] (tests/ledger-serve-writes.test.ts)

`tree/depends` takes a task as a bare slug, as `<slug>@<absolute path>`, or
as `<slug>@<key>` whose first part has a dot, such as
`api@github.com/acme/api`. It refuses any other `@` form with 400, because
the CLI reads the text after `@` as a folder first, from the server's own
folder. So it also refuses an address in the https, ssh or scp form, such as
`api@git@github.com:acme/api.git`, which the CLI takes. A page must send the
key form. [confirmed] (tests/ledger-serve-writes.test.ts) [observed]
(`repoAfterAt` in tools/ledger/write.ts)

These limits are accepted:

- `GET .../dispatch` first runs the same `ledger show` and `ledger list`
  reads that find the task for a write. [inferred] (review of the write API,
  round 1)
- `discard` and `new` trust the main checkout path that `ledger list` gives,
  and run there. [inferred] (review of the write API, round 1)
- A relative folder whose first part has a dot, such as `api@lib.d/api`,
  passes the `tree/depends` check. When the server's folder holds a folder of
  that name, the CLI reads the task from it. [observed] (`relativeRepo` in
  tools/ledger/serve.ts, `repoAfterAt` in tools/ledger/write.ts)
- `discard` deletes a backlog ledger that is empty by the rule of
  `task discard` above, which lets a goal, constraints and open questions
  through. That ledger is not archived, so what it held is lost.
  [observed] (`isEmpty` in tools/ledger/discard.ts)
- The server names a bare tree child `<child>@<main>`. The CLI reads `<main>`
  as a checkout path that a ledger stores. When a live ledger of `<child>` in
  another repo names `<main>` as its main, such as one written on another
  machine, the CLI takes the child from that repo, at its checkout on this
  machine. [observed] (`storedCheckout` in tools/ledger/tasks.ts) [inferred]
  (the effect on a tree write)
- A discard has a short window between the server's `ledger list` check and
  the run of `task discard`. In that window, a second backlog ledger with the
  same slug can appear, and `task discard` can then delete it instead.
  [inferred] (tools/ledger/serve.ts)

Each CLI command that writes is sent to open pages as one `write` event, so a
`labels` request with both `add` and `remove` sends two. [confirmed]
(tests/ledger-serve-writes.test.ts) The writes after a merged PR are also
printed to the terminal; a write a page asked for is not, because that page
already has the answer.

### Tree edits on the page

The task panel changes a tree only through the writes above. The CLI
enforces the tree rules, such as a cycle or a child that already has a
parent; the page does not repeat them. [observed]
(web/src/treewrite.ts)

- A task becomes a parent when it gets its first child. So a live task
  shows its Children section with the add control, also with no children.
- A new child takes two requests: `POST /tasks/<repo key>`, then
  `tree/add`. The API has no single write for both. When the new task is
  made and `tree/add` then fails, the page says that the task was made in
  the backlog but not added as a child, followed by the error.
- A task moves to a new parent in one step, under the facts of its
  panel. A live task on this machine gets the control. Its parent now must
  be of the same repo, and neither retired nor active on another machine,
  because the server refuses to remove the task from such a parent. The
  choices are the live tasks of the board on this machine. The task itself,
  its descendants and its parent now are left out.
- A move takes two requests: `tree/remove` under the old parent, then
  `tree/add` under the new one. The remove goes first, because `tree add`
  refuses a task that has a parent. When the remove fails, nothing else is
  sent. When the answer to the remove is lost, the page says it is not
  known whether the task was removed, that it was not added under the new
  parent, and to check the board. When the add then fails, the page says
  that the task was removed from the old parent's tree, was not added under
  the new one, and has no parent now, followed by the error. When the
  answer to the add is lost, the page says it is not known whether the task
  was added, and to check the board. "No parent" sends only `tree/remove`.
- A move whose add fails, or whose add answer is lost, after its remove
  went through still changed the tree. So the move control stays disabled,
  as after a write that went through, until the board shows the task out
  of its old parent's tree. It waits for that, not for no parent, because a
  lost add may have gone through. The error shows meanwhile. After 15
  seconds the control is enabled again, and the error stays. A move whose
  remove answer is lost holds nothing, since nothing is known to have
  changed.
- `tree/depends` gets the whole list each time. A task of the same repo is
  a bare slug. A task of another repo is `<slug>@<key>`, the key form that
  the server requires. The list leaves out a dependency on the task itself,
  since `tree depends` refuses any list that names it, and a dependency
  whose key differs only in case is not offered again.
- A 409 with `"needsOperator":true` shows the error text and says that a
  person must act in Ledger first. A 422 shows the CLI refusal word for
  word. Any other refusal shows its error text, or its HTTP status when it has none. A network failure or
  a body that is not JSON is an error too. An error stays in its section
  until the next write, a dismissal, or until the panel shows another task.
  A failure that comes back after the panel moved to another task is not
  shown.
- While a request runs, every tree control of the panel is disabled. A
  second click before the page draws again is ignored.
- After a write, the page does not fetch the board again. The next
  `snapshot` event brings the change. The answer to a write comes before
  that snapshot, because the server waits for the store to settle and then
  runs `ledger list`. `tree/order` and `tree/depends` replace a whole list.
  A second write that the page computed from the old board would undo the
  first. So the section of the write, for that task, stays disabled until
  the board shows the result: an added child is there, a removed child is
  gone, the live children are in the order sent, the dependencies equal
  the list sent, as a set, or the moved task is under the parent sent. A
  new child counts as added.
- When the board has not shown the result after 15 seconds, the section is
  enabled again. It then says that Ledger took the change but the board has
  not shown it yet.
- A retired task gets no controls, and neither does a task that is active
  in a worktree on another machine (`onOtherMachine` on the board task, from
  `elsewhere` on its row). The server refuses both.
  Such a task is also not offered as a new child.
- Each live child of the same repo can move one place up or down. The page
  sends `tree/order` with every live child, in the new order. Retired
  children are not named. No child moves while a live child is of another
  repo, because a tree write cannot name that child. No child moves either
  while a live child is active on another machine, because the CLI then
  refuses the whole order.
- A retired child, and a child active on another machine, have no remove
  control, because `tree remove` refuses both. [observed] (`removeChildTask`
  and `refuseElsewhere` in tools/ledger/write.ts, `theTask` in
  tools/ledger/tasks.ts)

[confirmed] (web/src/treewrite.test.ts)

The board shows children in their stored order. Each `ledger list` row
gives its `children` as `ledger tree show` orders them, and the board sorts
a task's children by that list. A child is matched by slug, and also by
main when both name one. Children that the list does not name come after
the named ones, by repo and slug. [confirmed] (tests/board.test.ts)
[observed] (`childrenField` in tools/ledger/cli.ts)

### Run controls on the page

The task panel has a Run section. It shows where a task runs and whether
its session waits for the operator. It can park and resume a task through
the writes above, and copy the command that starts it. [observed]
(web/src/runcontrol.tsx)

- The board gives a task with a worktree its `machine`: the `host` of its
  row for a task on another machine, else the host label of the machine
  that runs the server. `ledger serve` reads that label from its settings,
  as `validHost` gives it. A task with no worktree, such as a backlog,
  done or retired task, has no machine.
  [confirmed] (tests/board.test.ts, tests/ledger-serve-changes.test.ts)
- The section shows the machine, by its short name where its host record
  has one, and the link to the task's T3 thread when Ledger recorded the
  thread and its environment.
- A task whose session waits on a question box shows "Question waiting
  since <time>", which links to the thread when both ids are known. Its
  card on the board, its row in the tree and its node in the graph show a
  small "question" mark too. The board gives the mark only to an active or
  blocked task, because a session that ends while its box shows leaves the
  mark behind on a task no session runs. [confirmed] (tests/board.test.ts)
- A backlog task and a parked task get Start. Start runs
  `GET .../dispatch` and shows the machine that `ledger dispatch pick`
  picks, or why it picks none. A task with a worktree, such as a parked
  one, is offered only the machine of its worktree, because the worktree
  does not move with it and `dispatch pick` gives no pick for a parked
  task. Else the operator can choose another machine: the machines the
  pick names, each one it left out with its reason, and every machine of
  the host records. The default is the pick. Copy puts
  `/ledger:go <slug>@<key> --on <machine>` on the clipboard. The task goes
  by its repo key, as the T3 mod's own launches name it, so a thread of any
  repo finds it. With no machine known at all, the command has no `--on`,
  and Ledger picks when it runs. The command also shows in a field that
  can be selected, for a browser that does not copy. A line under it says
  that nothing starts until the command is pasted into a T3 thread.
  [confirmed] (web/src/runcontrol.test.ts) [observed]
  (`launchTarget` in mods/ledger-t3/hooks/cli.ts)
- An active task gets Park, which asks for a reason. Park stays disabled
  while the reason is blank, because `ledger task park` refuses it. A
  blocked, waiting, lost or done task gets no Park, because the state
  table lets only an active task become parked. [confirmed]
  (web/src/runcontrol.test.ts) [observed] (tools/ledger/states.ts) The
  Run section goes by the board's `status`, as the board has no `state`.
  So a backlog task gets no Park here, though the editor of Editing a
  task in the page parks one whose `state` is active. [observed]
  (`runControls` in web/src/runcontrol.ts, `canHold` in web/src/taskedit.ts)
- A parked task gets Resume, which posts `unpark`. After it goes through,
  the panel opens Start, the way to start a session for the task.
- Park, Resume and the pick of Start go through the page's one client,
  web/src/writeapi.ts, as the editor's writes and the tree writes do, so a
  refusal, a refusal that needs the operator, and a request with no answer
  read the same everywhere. Park and Resume hold their controls as the
  tree edits above do, with the same state and the same messages, from
  one shared mechanism: disabled while a request runs and until the board
  shows the new status or 15 seconds pass, no fetch of the board, and an
  error that stays until the next write, a dismissal, or another task.
  [confirmed] (web/src/runcontrol.test.ts, web/src/writestate.test.ts)
  [observed] (`useWrites` in web/src/writestate.tsx)
- A retired task, and a task whose worktree is on another machine
  (`onOtherMachine`, for any status), get no Start, Park or Resume. They
  still show their machine, thread and question mark.

The mark of a waiting question is a `- question: open since <time>` line
under `## Location`. The ledger mod's AskUserQuestion hook sets it with
`ledger task question open` when the operator's question box of the main
session opens. It does not wait for that command, so the box never waits on
Ledger, and the mark can be written just after the box shows. After the box
returns, it waits for the open to end and then clears the mark with
`ledger task question close`, so a close never comes before its open. The
meter takes the answer time before that close. A subagent's box, and a box
whose answers the model wrote into the call, mark nothing. `open` and
`close` change nothing while another session holds the claim, so a session
that lost the task cannot close the question of the one that took it. A
claim of the task by another session clears it, and so do `ledger task
park`, `ledger task done` and a release by the claiming session. `ledger list
--json` gives it as `questionOpen`. [confirmed]
(tests/ledger-question.test.ts, mods/ledger/hooks/question.test.ts)

A record of the store that has `questionOpen` is refused by an older Ledger,
because the record check refuses a field it does not know. So every machine
on git storage needs the new version before a question is marked. [observed]
(`shape` in tools/ledger/record.ts)

### Who can reach it

It listens on 127.0.0.1 only. A request whose `Host` header is not
`127.0.0.1:<port>` or `localhost:<port>` gets 403, so a site that points its
own name at 127.0.0.1 (DNS rebinding) cannot read the tasks from the
operator's browser. [observed] (tools/ledger/serve.ts)

One Mac can be the hub for the operator's other devices, through Tailscale
Serve. Tailscale answers `https://<hub name>` on the tailnet and forwards to
the server; nothing is open to the LAN or the internet. The setting
`serve.hub` holds the hub's tailnet name and the logins it lets in.
[observed] (operator chose Tailscale Serve and the login check, 2026-12-07)

Tailscale Serve uses https port 443 unless the operator picks another with
`ledger serve install --tailscale --https-port <n>`, for a hub whose 443
already serves another app. `serve.hub.httpsPort` stores that port, and only
when it is not 443, so a 443 hub's settings are unchanged; a missing one reads
as 443. A rerun without the flag keeps the stored port. On another port the
hub address is `https://<hub name>:<port>`; on 443 it stays
`https://<hub name>`. Below, "the https port" means this port. [confirmed]
(tests/ledger-serve-agent.test.ts, tests/ledger-serve-hub.test.ts)

While `serve.hub` is valid, the server opens a second listener on 127.0.0.1,
the hub port: `serve.hubPort`, by default `<port>+1`. Tailscale Serve forwards
only to the hub port. Every request there needs the Host of the hub address
(`<hub name>`, `:443` allowed, on 443; exactly `<hub name>:<port>` on another
https port) and a `Tailscale-User-Login` header that names an allowed login,
and a write also needs the hub address as its Origin; anything else gets 403. The
local port answers as before, with no login, but refuses any request that
carries a `Tailscale-User-*` or `X-Forwarded-*` header. The listener, not the
Host header, decides which rule applies: Tailscale Serve passes the client's
Host through, so a tailnet client could send `Host: localhost:<port>`, and a
Host-based split let it skip the login check. [confirmed] (review of the
serve-hub branch, 2026-12-07; tests/ledger-serve-hub.test.ts) The hub port
opens only when the server starts, so a hand edit of `serve.hub` or
`serve.hubPort` takes effect at the next start. [observed]
(tools/ledger/serve.ts)

`ledger serve install --tailscale` checks everything before it changes
anything. It refuses a hub with no host label, a tagged hub, a handler on the
https port that forwards anywhere but its own address, and Funnel on
`<hub name>:<https port>`, since Funnel would open the page to the internet,
and a hub port that another program holds. Other https ports, 443 too when it
is not the chosen one, are not its concern. It also refuses an https port
other than the one the marker below notes while it is set: the earlier forward
would stay on with nothing to turn it off, so `ledger serve uninstall` must
run first. Then it writes `serve.hub`, writes the plist and loads the
agent, restarting it unless our server already holds the hub port. It waits,
up to 5 s of wall-clock time, until our server holds the hub port. Only then
does it run `tailscale serve --bg --https=<https port> http://127.0.0.1:<hub port>`,
write the marker, write `serveHub` on the host record and set `linkBase`. So
at install, Tailscale Serve never forwards to a port our server does not
hold, and while our server holds it, no other program can bind it.
[confirmed] (tests/ledger-serve-agent.test.ts, call-order test; operator chose
this order 2026-12-07 after review 4) The guarantee holds only while the
server runs. When it crashes, launchd waits about 10 s before it starts it
again, and in that window a local program can bind the hub port while Serve
still forwards to it. This is an accepted limit: closing it would need Serve
to check the backend, which it cannot. [inferred] (operator accepted
2026-12-07 after review 5)

The operating system, not the listener, decides who holds the hub port:
`lsof -nP -w -iTCP:<hub port> -sTCP:LISTEN -t` must list exactly one process
id, equal to the id in `~/.claude/ledger-server.lock`, and that process must
be running. The lock also records the ports the server was started with, and
the port must be its hub port, not its local port, which checks no login. No
lock, another id, several ids, a line that is not a plain number, an `lsof`
failure, or a result that arrives after the 5 s deadline count as not ours. Install never sends a request to the port, so neither a proxy nor a
foreign listener sees the hub name or a login. [confirmed]
(tests/ledger-serve-hub.test.ts) A process of the same user that gets a stale
lock's reused id would pass; such a process can read the tasks anyway.
Without root, `lsof` does not see other users' listeners, so the preflight
misses them, but the wait then fails and nothing is forwarded. [inferred]

When the wait fails, install exits 1 and names the port and any holder. It
leaves the agent loaded, so a slow start recovers on a rerun; it changes
nothing in Tailscale Serve and writes no marker, `serveHub` or `linkBase`.
When `tailscale serve` itself fails, no marker or `serveHub` is written.
[confirmed] The settings `serve.tailscaleServe` and `serve.tailscaleServePort`
are the marker: the address install forwarded to, and the https port it
turned on, written in the same write and only when it is not 443, so a marker
from before the option reads as 443. Uninstall reads the port from the
marker, not from `serve.hub`, so a hand edit or a broken `serve.hub` cannot
make it turn off the wrong port or block it. [confirmed]
(tests/ledger-serve-agent.test.ts) Install treats the https port as its own
when it forwards only to the hub port or to that marker, so a rerun after a
change of `serve.hubPort` moves the forward. [observed]
(tools/ledger/serve-agent.ts, tests/ledger-serve-agent.test.ts)

Uninstall clears `serveHub`, runs `tailscale serve --https=<https port> off`,
for the port the marker notes, only while that port still forwards to the
marker address, and only then boots the agent out, so the server holds the
hub port for as long as Serve forwards to it. It never runs
`tailscale serve reset`, which would remove handlers that are not ours, and
touches no other https port. When turning the forward off fails, uninstall exits 1, keeps the marker and
leaves the agent running, so a rerun tries again. `serve.hub` and `linkBase` stay. [observed]
(tools/ledger/serve-agent.ts)

This reverses the drop of Tailscale on 2026-12-02. That plan matched the
hub's own Tailscale user, and the hub then was a tagged device on a company
tailnet, so no person could be matched. The Mac mini M5 hub is a device of the
operator's own login, and the check now names the login of the device that
asks, which Tailscale Serve sends. Install refuses a tagged hub, whose login
is the shared `tagged-devices` user. A token is still not used: a browser's
`EventSource` cannot send headers, so a token would sit in URLs and logs.
[observed] (tailscale status, 2026-12-07) The check trusts that Tailscale Serve
replaces a `Tailscale-User-Login` header a client sends; this is to be checked
on the hub. [inferred]

Every write a page asks for is a `POST` with a JSON body. The server checks
it in this order, and the first three checks run before it reads the body:

- A write needs an `X-Ledger-Request` header, else it gets 403. A page from
  another site cannot send that header without the server's permission,
  which it never gives. So such a page cannot write anything in the
  operator's browser.
- On the local port, the `Origin` header must be `http://127.0.0.1:<port>`
  or `http://localhost:<port>`. A write with no `Origin`, such as one from
  curl, is let through there. On the hub port, the `Origin` must be the hub
  address. Any other `Origin` gets 403.
- The `Content-Type` must be `application/json`, else the write gets 415.
- A body over 16 KiB gets 413.

[confirmed] (tests/ledger-serve-writes.test.ts,
tests/ledger-serve-hub.test.ts)

Each route takes one method. Another method gets 405, with an `Allow` header
that names the method the route takes: `POST` for a write, and `GET` for
`GET /tasks/<repo>/<slug>/dispatch`. So `GET /tasks/<repo>`, the route of a
new task, gets 405 with `Allow: POST`. A word after `/tasks/<repo>/<slug>/`
that names no route gets 404. The server matches the route words as they are
sent. So an encoded slash in a route word, such as `tree%2Fadd`, names no
route and gets 404. The server decodes `<repo>` and `<slug>`, so a repo key
such as `me%2Fapp` still names `me/app`. [confirmed]
(tests/ledger-serve-writes.test.ts, tests/ledger-serve.test.ts)

### The task graph

The server builds the task board of each repo with a live task in-process.
Its sources are the rows of `ledger list --json`, the server's own PR poll,
one `gh pr list` per GitHub repo, the changes in each live task's worktree,
and the LLP documents in the repo's checkouts. The `gh pr list` runs once at
start, even when it fails, and then only on the 3-minute PR timer; a store
change reuses it but reads the worktrees and documents again. A refresh of the
`gh pr list` that fails keeps the last list that was read. A source that
fails is left out of that repo's board. [observed]
(tools/ledger/board-sources.ts)

Two limits are accepted. A PR found only by the task's branch, not recorded
on the task, can move the task to Ready for review but never to In review,
because the server's poll reads review state only for recorded PRs. A store change sends
the new task list only once every board's sources are read, so a slow `git`
delays it. [observed] (tools/ledger/board.ts, tools/ledger/serve.ts)

`hello` and `snapshot` carry `boards`, each repo's board by its key, beside
`tasks`. [observed] (tools/ledger/serve.ts) A board whose tasks include some
still filed under an old key of the repo names those keys in `aliases`.
[confirmed] (tests/board.test.ts)

`GET /` serves the page. The first request builds it with the checkout's own
Vite into `~/.cache/ledger/web/<hash>/`. The hash covers `web/`,
`vite.config.ts` and `package-lock.json`, so a change to any of them builds
again. A build of the newest sources removes the older pages and the
unfinished builds of processes that are gone. A build that fails gives 500 with a
one-line reason. Vite needs Node 20.19+ or 22.12+, so the package's `engines`
range is raised to match for the whole CLI: one supported Node range is simpler
than a CLI that installs but whose page cannot build. [observed]
(tools/ledger/web-build.ts)

The graph is placed by ELK's layered layout (elkjs), not by code of our own.
The hand layout wrapped a long level onto a second line that read as another
level, placed cards with no regard to what they wait for, and drew arrows
through the cards of the levels they skip. [observed] (web/src/taskgraph.ts)
Dagre was the other choice. It handles nested boxes poorly, and an open
parent is a box with its children inside. [inferred]

`taskGraph` stays synchronous and says what is shown. `layoutGraph` places it.
ELK's layout is asynchronous, and it runs in the page's main thread from
`elk.bundled.js`, with no web worker, so the same code runs in the tests under
Node. The page keeps the last drawing up until a new one lands, so no card is
drawn before it has a place. A layout ELK rejects is logged and keeps the
last drawing; with none, the page says it could not lay the graph out. ELK
adds about 445 kB to the built page gzipped, of about 642 kB in all.
[observed] (web/src/taskgraph.ts, web/src/taskgraph.tsx)

Each dependency level is a row, at the top and inside each open nest. We pick
the rows and give them to ELK as partitions; ELK orders each row, places the
cards and routes the arrows. A wait across a nest's border is drawn to the
border, so every drawn arrow joins two nodes of one nest, or an open parent
and a node directly inside it, and each nest is laid out on its own, inside
out. A wait between an open parent and a node inside it runs inside the
parent, from just under its heading or down to its bottom edge; ELK fails on a
port of the parent wired to a node inside it whose row is not the first or the
last, so that end is a point of no size in a row of its own. A wait into the
parent is then taken on to its bottom edge, at the nearest spot a port's gap
from where the parent's own arrows leave it and from the other such waits, so
no two ends meet. An open nest is wide enough for an arrow end every port's gap
along its top and its bottom edge, a wait into it from inside counted twice, as
ELK squeezes together ports that do not fit. A nest drawn by its children alone
left a 24-arrow parent's ends 1.5 px apart. While ELK packs the parent's own
ports a port's gap apart, as it did in every case tried, that width leaves each
wait into the parent a free spot. Should no spot be free, the end goes a port's
gap past the outermost one, off the parent but on no other end. In a loop of
waits, a wait that a walk in slug order finds leading back counts the other
way round, so no wait joins two cards of one row. A row that holds a card in
a loop, or a card that waits on itself, is headed "Level n · in a loop": such a
card waits on itself, so neither "waits for nothing" nor a count of waits is
true. Parent links that close a loop of parents are left out, in slug order,
so every nest has an outermost one. The chain of parents above a card is
followed to that outermost one however long it is: cut short at 64, it made a
card inside a nest stand for it at the top, and ELK rejected a wait drawn to
that card, so a nest 65 deep lost the drawing. Each arrow is routed orthogonally, around
the cards, with rounded corners. It leaves and enters a card at a port of its
own, so the arrows into one card end at different points. [observed]
(web/src/taskgraph.ts)

A refresh of the same view gives ELK the last position of each card. ELK keeps
the left-to-right order of those cards and finds the best place for a new one.
A card that changed row, or came out of the Not linked grid, is placed afresh,
as its old place says nothing about its new row. ELK reads more than the order
of the positions: it also reads the order its input lists the cards in. A
refresh after a card left the grid once gave ELK the same position order with
another list order, and the cards moved on the refresh after. So ELK's input is
built from that order and from which cards had a place: each card's position is
its place in the last drawing's order, and the cards are listed in that order.
[confirmed] (web/src/taskgraph.ts)

Each drawing keeps ELK's placement, with the input a fresh layout of its graph
at its bound gives ELK: the rows, the order of their cards, the nests, the
arrows and the sizes, and no position. The page passes the placement back with
the positions. When the refreshed graph at the same bound has that same fresh
input, the placement is kept as it is and ELK is not run, so a refresh with
nothing changed moves nothing, whatever ELK would do. This is the promise; it
does not rest on ELK. A key read back from the drawing broke it: ELK set a card
a hair below its rowmates, the offset under the row headings rounded that away,
and the refresh moved cards. [confirmed] (web/src/taskgraph.ts,
web/src/taskgraph.tsx; tested with a stand-in ELK that moves each row's cards
along on every call, and with one that sets a card a hair below its rowmates,
before and after a refresh that changed something)

A layout is also laid out again from its own drawing until that drawing, read
back as a refresh reads it, gives the input it came from, for at most four
passes. When the search ends before the cap, a refresh given only the positions
asks ELK for the last pass again, and ELK has laid an input out the same way
each time it was tried, so such a refresh has moved nothing too. That rests on
ELK: past the cap, or with an ELK that lays an input out another way, it can
move cards. [observed] (tested over 40 random boards with waits dropped and
added, bounds none and 3; stress runs of 450 refresh pairs, and of 60 chains
of eight changes each refreshed three times, moved nothing)

The graph's Re-layout button tries each width bound and picks the one whose
graph shape is nearest the shape of the pane. A width bound is the most cards
in one row. A level with more cards becomes several rows, each a row of the
layout, so the arrows route around them; a row is never wrapped. Each row is
headed by its own cards, with its own counts, and a further row whose heading
would repeat the one above reads "Level n · continued". ELK's own
bounded layering, Coffman-Graham, was tried and dropped: it fills its rows from
the bottom up, so a task that waits for nothing sinks away from what it feeds.
The bound holds inside open nests too, and sets the columns of the Not linked
grid. Bounds above the widest level change only the grid, so ELK is run only
up to that one. It stays through data refreshes. A filter change or a page reload drops
it. A resize alone changes nothing. Re-layout lays the graph out fresh and
fits the view to it. A press while the search runs is ignored. A result is
dropped when, while it searched, the filters changed, even to ones that show
the same cards, or the cards, nests or arrows shown changed, or the cards with
no arrow split into other groups of the Not linked grid, or the order a fresh
layout gives the cards changed: a task that finishes while done tasks are
shown unblocks nothing from then on, and goes behind the cards that still do.
A refresh that changes only what cards say, and not their order, keeps it, so
a busy board does not drop every result.
[observed] (web/src/taskgraph.ts, web/src/taskgraph.tsx)

In every layout but the wide one, the graph keeps the height of the page. A
toolbar above it holds, in this order, the search box, a Filters button that
counts the ticked chips, the "N of M done" bar, the problems chip, the parent
chip, Re-layout and the done fold. The parent chip shows only the parent's slug
and a ×. Its label for screen readers reads "Only <slug> and its children.
Show every task", and its tooltip reads "Show every task". The toolbar wraps to more rows when one does not hold them, and a
slug too long for a row is cut short. The state, column and label filters
open from the Filters button as a drawer over the graph, and the problems
list opens the same way, so the pane does not change size. Either closes on
Escape, on its button, and on a click or the focus anywhere else: the graph,
the search box and every other toolbar button close it. Only the drawer or
list itself and the two buttons that open them keep it open. A phone's
toolbar has no room for the "N of M done" bar, so its drawer shows it. When
the panel opens over the selected card, the view moves the card back into the
pane and does not zoom; a window that changes size moves nothing. The wide
layout keeps every control in a row above the graph.
The search box keeps its focus and its caret when the layout changes between
the wide one and another.
[observed] (web/src/taskgraph.tsx, web/src/taskgraph.ts, web/src/layout.tsx)

The detail panel, with the selected task or Next up, starts hidden in every
layout and every view when nothing is selected, and hiding it leaves nothing
of it on screen. A button
in the top bar, beside the theme switch, shows and hides it. Selecting a task
shows it. Without a `panel` key, the address opens the panel when it names a
task and hides it otherwise, so a plain task link opens on the task. The
address writes the key only where the panel differs from that: `panel=closed`
for a hidden panel on a task, and `panel=open` for a shown panel with no task.
So a reload or a shared link opens the panel as it was. Any other value reads
as no key.
[observed] (web/src/layout.tsx, web/src/taskapp.tsx, web/src/urlstate.ts)

#### Card states and colours

A card's colour and its band once came from two functions that disagreed.
The colour followed the column, and the band read the status too, so a task
marked done but still in its column was drawn Working inside Done. A backlog
parent counted as Working once any child left the backlog, so it stayed
Working when its children were all done or parked. [observed]
(web/src/cardstate.ts, web/src/taskgraph.ts)

One function, `cardState`, now gives both. A task whose status is done is
Done, whatever its column. A backlog parent has no work of its own, so its
children decide. It is Working while a direct child is in motion: not done,
retired, in the backlog or parked. It is Ready to close when every child is
done or retired, and Parked when every unfinished child is parked. Otherwise
its own waits make it Blocked or Ready, as for any backlog task. The graph's
bands are the card states, so a card's colour and its place always agree.
[confirmed] (web/src/cardstate.ts, web/src/cardstate.test.ts,
web/src/taskgraph.ts)

The board files a task marked done in the Done column, the `retired` one,
whatever its PR or review state. It used to file it in Active, or in Ready for
review while its PR was open, so its card read Done while its parent's progress
bar and the column filters counted it active. One finished task must not read
Done on its card and Active in a count. A child or tree row not on the board
takes its column from its status the same way. [confirmed]
(tools/ledger/board.ts, tests/board.test.ts, web/src/statusfilter.ts,
web/src/statusfilter.test.ts)

So the Done column holds tasks that are not yet retired. The rules that mean
retired read the status, not the column. The cap of the newest retired tasks
never cuts a done task, and the count of older retired tasks left out does not
include one. [confirmed] (tools/ledger/board.ts, tests/board.test.ts) A done
task can still be edited, and its card still names its branch, as its
worktree is still there. [observed] (web/src/taskeditor.tsx,
web/src/taskboard.tsx)

One limit is accepted. Children are read by their raw status, so a nested
backlog parent whose own children move is not in motion for its parent: the
outer parent can read Ready or Blocked while work goes on two levels down.
[observed] (web/src/cardstate.ts)

The colours say who acts next. Amber waits on the operator: Ready for review,
Ready to close and the question chip. The live states, Ready, Working and In
review, take a tint of their colour. The held states, Blocked and Parked, are
dashed and take no tint. A Done card recedes into the background, its name
grey and its border faint. [observed] (web/src/styles.css)

Every pill shows a mark and a word, so no state rests on colour alone. The
mark is a ring that fills along the way from Ready to In review, full for
Ready to close, a tick for Done, a barred ring for Blocked and pause bars for
Parked. A blocked card's pill says how many tasks it waits for. The same mark
stands wherever a state is named: the summary toggles, the graph's group
headings, the Next up headings and the tree. [observed] (web/src/styles.css,
web/src/taskboard.tsx, web/src/taskgraph.tsx)

Each state's pill colours are custom properties, `--pill-bg` and `--pill-fg`,
and every pair and the question chip reach 4.5:1 or better in light and dark.
A test reads the style sheet, works out each pair in both themes and holds
that line. [confirmed] (web/src/contrast.test.ts)

An open pull request is a footer chip, "PR n", and never takes the pill's
place, so the pill always names the state. [observed] (web/src/taskgraph.tsx)

The arrows are grey, so no arrow reads as a card's state. An open wait is the
stronger line, as it still holds work back; a met wait is thinner and paler,
grey with a faint tint of the Done green.
Within a selected card's highlighted chain, the waits upstream and downstream
are drawn alike, met or open: each takes the chain's colour at one width.
[observed] (web/src/styles.css)

### Editing a task in the page

The detail panel has an Edit button on every task that is not retired. It
turns the panel into the task's editor: its goal, kind, labels, requirements,
next step, park or block, and its decisions, constraints, questions and
notes. A New task button in the toolbar makes a backlog task. It is a
filled button with a plus, so it stands out from the tabs and toggles beside
it. [observed] (web/src/taskeditor.tsx, web/src/newtask.tsx) The calls below were made on
2026-12-11.

`ledger show --json` gives a `record` field with the fields a person can
change: `goal`, `kind`, `status`, `state`, `labels`, `requires`, `next`,
`decisions`, `constraints`, `questions`, `notes`, `parkedReason`,
`blockedOn` and `place`. `status` is where the task is kept, so a backlog task is
`backlog`. `state` is the task's state as `stateOf` in tools/ledger/states.ts
gives it, so a backlog task parked without a reason is `parked`. `requires`
holds each stored `- requires:` line as it is, a line that does not read
too, so the editor shows it and a person can remove it. Each
entry of the four note sections carries `number`, the 1-based number that
`ledger notes remove` takes. A note also carries `removable`. It is false for
a copied heading, which starts with `#`, and for the note that says the
task was revived from an archive copy, because `ledger notes remove` refuses
both. For a legacy Markdown ledger, `record` is null, and the page says to
change that task with the CLI. The ledger is stored as records, so the page
reads fields and never parses Markdown, and only the store can tell a record
from a legacy ledger. [observed] (`shownRecord` in tools/ledger/show.ts)
[confirmed] (tests/ledger-core-json.test.ts,
tests/ledger-core-sqlite.test.ts)

The form shows each requirement once, in the order first given, as `task
requires` stores them. So the list it shows is the list Save sends. A stored
list that holds a requirement twice is no change until the person changes
the list. [observed] (`requirementsOf` in tools/ledger/requires.ts)
[confirmed] (`draftOf` and `draftWrites` in web/src/taskedit.ts,
web/src/taskedit.test.ts, tests/ledger-serve-editor.test.ts)

The editor adds no route. It writes only through the routes of What the
server writes above, so every check and refusal there applies to it. The page
has one client of those routes, web/src/writeapi.ts. The editor and the tree
controls both post through it, with the same header and the same reading of
a refusal, a refusal that needs the operator, and a request with no answer.
[observed] (web/src/writeapi.ts, web/src/treewrite.ts) Before any request,
the page checks the CLI's own rules: each label, the kind, each requirement,
the slug and goal of a new task, and that only an active task is parked or
blocked. tools/ledger/states.ts lets only an active task become parked or
blocked. The page goes by `state`, not `status`: a backlog task with no
status line is active and can be parked, and a waiting one cannot. A draft
that breaks a rule sends nothing,
and the page says why. The CLI stays the authority: the page's checks only
spare a person a refused request. [confirmed] (web/src/taskedit.test.ts)

One Save first reads the task again. A staged note removal names its entry
by number, and another writer, such as a session, can move that number to
another entry. So when the record differs from the one the form opened with,
Save writes nothing. The page says the task changed elsewhere and reloads the
form with the new record. It keeps each field the person changed, except a
park or block that the task's state no longer allows, as when it is waiting now.
The page names that edit, with its text, and says why it was dropped. It
drops the staged note changes too, saying so. [confirmed] (`saveTask` and
`rebaseDraft` in web/src/taskedit.ts, web/src/taskedit.test.ts,
tests/ledger-serve-editor.test.ts)

Then it runs the writes of the fields, then one `notes` write, one request
at a time. The `notes` write holds the staged note changes, then a changed
next step. `notes batch` makes all its items or none, so a refused note
change does not leave the next step saved. Save stops at the first write
that does not go through. There is no rollback, because each write is its
own CLI command. So
the page names the write that stopped it, with its error, and the writes that
went through before it. It never says the write that stopped it saved
nothing: one CLI command can change the task before it is refused, as
`notes label add` writes the labels before it registers them. A labels
write refused after its add went through names the labels it added. A write
that got no answer may have gone through, so the page says it is not known
whether that one was saved. It reads the task again, so the next Save does
not send them twice. If the note sections it reads then differ from those
the form opened with, it drops the staged note changes that were not sent,
saying so, as the read before Save does. In the `notes` write, removes go
first, highest number first, because each remove renumbers the entries
after it in its section. A save
whose editor closed before it ended shows its result in a message on the
page. [confirmed] (`stopLines` and `saveTask` in web/src/taskedit.ts,
web/src/taskedit.test.ts, web/src/writeapi.test.ts,
tests/ledger-serve-editor.test.ts) [observed] (web/src/taskeditor.tsx,
web/src/notices.tsx)

A field write can move the notes. `task requires` drops each `- requires:`
line that a record keeps under a copy of the Location heading in its notes,
and the copy too when nothing else is left in it, so each note after it gets
a new number. So when a field write ran before a `notes` write with note
changes, Save reads the task again first. If the note sections differ from
those the form opened with, it does not send the note changes. It sends a
changed next step alone, names the writes that were saved, and drops the
staged note changes, saying so. If that read fails, it sends no `notes`
write, and says the note changes were not sent. [observed]
(`withoutLocationBullets` in tools/ledger/edit.ts) [confirmed] (`saveTask`
in web/src/taskedit.ts, web/src/taskedit.test.ts,
tests/ledger-serve-editor.test.ts)

Retire and abandon stay in the CLI. This holds the call of 2026-12-02 in What
the server writes, decided again for the editor: both archive the task and
settle its worktree and PR. For a task that is not in the backlog, the editor
shows `/ledger:retire <slug>` to copy. For every backlog task it offers
Discard, after a confirm step, a task of a legacy Markdown ledger too, by the
board's status, as it has no record. The page does not judge whether the ledger is
empty: `ledger task discard` refuses one that is not, and the page shows that
refusal. A backlog task also shows Discard next to Edit in the panel, so
it can be deleted without opening the editor. It asks for the same
confirmation as the editor's Delete section. [observed] (`deleteAction` in
web/src/taskedit.ts, `DiscardControl` in web/src/taskeditor.tsx)

Web code may import rules from modules in tools/ that import nothing from
`node:`: tools/ledger/labels.ts, requires.ts and kinds.ts. So the page and the
CLI share one copy of those rules. A rule whose module imports from `node:`
cannot load in the page, so it is copied, with a comment that names its
source: `NEW_SLUG` from tools/ledger/format.ts, the goal rule of `goalText`
in tools/ledger/write.ts, `TAGS` from tools/ledger/notes.ts, and
`MAX_NOTE_ITEMS`, which is `MAX_NOTES` in tools/ledger/serve.ts. [observed] (web/src/taskedit.ts)
As the page imports the shared modules, labels.ts, requires.ts and kinds.ts
among them, the hash that says when the page must be built again follows the
page's relative imports out of web/, so a change to a shared rule builds the
page again. It skips type imports and test files, which put nothing in the
page. [observed] (`sourceHash` in
tools/ledger/web-build.ts) [confirmed] (tests/web-build.test.ts)

`record` also carries `place`: `active`, `backlog` or `archive`. `ledger show`
reads an archive copy first when the slug reads as an archive name, such as
`2026-12-01-fix-login`, and a new slug may have that shape, while the write
routes change the live task. So the page refuses to change or delete a copy
whose `place` is `archive`, rather than edit one ledger and write another.
[observed] (`shownLedger` in tools/ledger/show.ts, `read` in
web/src/writeapi.ts) [confirmed] (tests/ledger-serve-editor.test.ts)

Some limits are accepted. Leaving a task with unsaved edits, by Cancel,
Escape, closing the panel or selecting another task, drops those edits
without a warning. [observed] (web/src/taskeditor.tsx) Another writer can
still change the notes between the last read before Save's `notes` write and
that write, which takes well under a second. [inferred] (`saveTask` in
web/src/taskedit.ts) An answer with a success status whose JSON body lacks
`ok: true` is read as a refusal, though the write may have gone through.
[observed] (`resultOf` in web/src/writeapi.ts) When `tree add` for a new
child fails after it wrote the links, as while it gives the parent's labels
to the child's descendants, the page says the child was not added, though it
may have been. [observed] (`addChildTask` in tools/ledger/write.ts,
`addNewChild` in web/src/treewrite.ts) The page's checks before a request
are a convenience and not complete, as it leaves the slug and goal of a new
child, and a kind the task's current stage does not allow, to the CLI, whose
refusal it shows. [observed] (`addNewChild` in web/src/treewrite.ts,
`draftWrites` in web/src/taskedit.ts, `editTask` in tools/ledger/write.ts)
A task whose next step starts with the legacy `Parked: <date> — <reason>`
marker loses that line of its next step when it is unparked, as the CLI's own
unpark drops the line its status is read from; the page only calls it.
[observed] (`unpark` in tools/ledger/edit.ts, `parseParked` in
tools/ledger/format.ts) Two identical `- requires:` lines show as one, so the
page cannot remove one of them alone. [observed] (`draftOf` in
web/src/taskedit.ts) A discard whose CLI process is killed after it deleted
the task can be shown as not deleted. [inferred] (`discardProblem` in
web/src/taskedit.ts)

### Kept running by launchd

`ledger serve install` writes `~/Library/LaunchAgents/ledger.serve.plist` and
loads it, so launchd starts the server at login and starts it again when it
stops. The plist runs the main checkout's `bin/ledger serve` in that folder,
with the `PATH` of the install, so retiring a worktree never breaks the job.
When the agent was loaded, install boots it out and retries the bootstrap once
after a pause, as launchd can refuse a bootstrap that comes too soon.
`ledger serve uninstall` removes it, and `ledger serve status` says whether it
is loaded. `ledger serve` by hand still works. [observed]
(tools/ledger/serve-agent.ts, 2026-12-06)

A `ledger deploy --latest` that moves main restarts a loaded agent with
`launchctl kickstart -k`, as the server holds the old code in memory until it
stops. The page needs no restart: it builds again on its own when the `web/`
sources change. A kickstart that fails does not fail the deploy; it adds a
warning that names the command to run by hand. [observed]
(tools/ledger/deploy-latest.ts, tools/ledger/web-build.ts)

One hub Mac runs the server for every device. `install --tailscale` writes
the hub address, `https://<hub name>` with `:<https port>` when that is not
443, as `serveHub` on the hub's host record
in the git store, so every Mac finds it with no setup of its own; uninstall
clears it. The server still shows the tasks of every Mac through the git
store. Only a Mac writes its own host record. Its writers read, merge and
write that record under the lock `~/.claude/ledger-host-record.lock`, so a
concurrent session-start note cannot drop `serveHub`. `ledger serve status`
shows the hub name, the hub port and the link base taken from the host
records. [observed] (operator approved the serve-hub plan, 2026-12-07; this
replaces one server per Mac, chosen 2026-12-06)

### Task links

A task link is `<linkBase>/?repo=<repo key>&tab=graph&task=<slug>`. The page
opens on that task in that repo. The link always carries the repo key, because
a slug is unique only within its repo. `linkBase` is a key in
`~/.claude/ledger-settings.json`. `ledger serve install` sets it to
`http://localhost:<port>` when it is empty, and `install --tailscale` to the
hub address, `https://<hub name>` or `https://<hub name>:<https port>`.
`install --tailscale` also replaces a `linkBase` that is exactly
`https://<hub name>` or `https://<hub name>:<n>` for this hub's own name and
differs from the new address, as after an uninstall on one https port and an
install on another; the old address may now belong to another app. It prints
the change from the old value to the new one. Any other `linkBase`, such as
`http://localhost:<port>` or another host, stays. [confirmed]
(tests/ledger-serve-agent.test.ts) A Mac with no `linkBase` uses the one `serveHub` in the
host records; with none there are no links, and two hubs are an error that
names both hosts. [observed] (tools/ledger/task-link.ts,
web/src/tasklink.test.ts, tests/ledger-serve-hub.test.ts)

With `linkBase` set, `ledger link <slug>` prints the link as Markdown.
`ledger list`, `ledger show` and the session-start report then write task names
as links, and `--json` gains a `link` field. Without `linkBase`, the output does
not change. A `linkBase` that is not a valid address makes `ledger list`,
`ledger show` and the session-start report fall back to plain names, so a bad
setting cannot break `ledger serve`. The session-start report also logs the
problem. `ledger link` fails on it with exit 1; a missing `linkBase` gives
exit 3. [observed] (tests/ledger-link.test.ts)

With a hub, links open on every device on the operator's tailnet, the phone
included. Whether T3 on iOS opens such a link from chat is not checked yet.
[inferred]

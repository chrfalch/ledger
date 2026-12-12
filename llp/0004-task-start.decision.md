# LLP 0004: One way to start a task

**Type:** Decision
**Status:** Draft
**Systems:** ledger CLI, ledger mod, ledger-t3 mod, ledger serve, t3 CLI
**Author:** Christian Falch / Claude
**Date:** 2026-12-11
**Related:** LLP 0000, LLP 0001, LLP 0003

## Summary

Starting a task is hard to predict today. Code, hooks and the model each do
part of it, and the model runs steps from printed text. A forgotten step
leaves the task half started. These things go wrong today:

- A thread in another project writes the task into the wrong repo.
- A start opens a relay thread before the work thread.
- "Start here" cannot be approved after a failed machine check.
- A child can lose its parent, so its questions and its retire wake go
  nowhere.

This LLP gives one start function in code, `startTask`, behind
`ledger task start`. A thread, a hook and the visualiser call it alike. It
derives the repo, the machine, the T3 project, the thread and the parent
link. It asks the operator only when it cannot know a value for certain,
and then only once. The operator's choice always wins.

`startTask` reaches T3 through one channel: the `t3` CLI. The CLI gains a
few small commands, so it can list projects and start or message a thread
on any linked machine. Those commands work from any process, in a session
or not. The CLI, the hooks and `ledger serve` all reach T3 the same way.
Ledger needs no new resident process.

The design meets the parent task's requirements:

- **R1.** A new task started from anywhere starts on the recommended machine
  in one work thread, with no relay thread.
- **R2.** "Start here" and "Start on <x>" always work, also after a failed
  check and for a child.
- **R3.** A start from outside the task tree never binds the task to a
  parent.
- **R4.** Every child that its parent starts reports back to that parent, on
  any machine.

## Where we start

The full map of 2026-12-11 at ccba804 is the evidence of step 1 of
start-path-llp. This document names functions, not lines. [observed]

- **Repo from the cwd.** `createTask` (tools/ledger/write.ts) takes its repo
  from the cwd. So do `ledger go` and `ledger dispatch pick` with a bare slug
  (`taskRef`, tasks.ts). Outside git they fail. `ledger serve` needs a local
  checkout for its pick and for a new task (`writeTarget`, serve.ts).
- **Projects by key.** The remote pick takes the first T3 project with the
  repo key (`isProjectOf`, tools/ledger/dispatch.ts). `localSite`
  (mods/ledger-t3/hooks/dispatch.ts) does the same, and `launchQuick` uses
  it. `ledger go` picks the stored path, then the host record, then the cwd
  (`checkoutHere`, tasks.ts). With two checkouts, the thread and the worktree
  can end up in different folders.
- **Model steps.** The launch sends `/ledger:go <slug>@<key> --here
  [--from T@E]` (`relayedGo`, hooks/cli.ts), which the model has to run.
  `/ledger:task --start` adds the model steps of its `--new-thread` step.
- **Offers.** A model's "Start here" passes only with a stored offer
  (`dispatchPicked`). A failed check returns before it writes one
  (`offerMachine`). A child is never picked here (`pickedHere`).
- **Two parent links.**
  - Questions use the child's `- started by:`, which arrives as `--from`.
    A `ledger go` without `--from` deletes it (`goTask`).
  - The retire wake uses the parent's `- thread:` (`parentThread`), which
    `tree run` sets to whatever thread ran it. The wake is only printed
    (`handBack`, retire.ts), so the model must send it.
  - The PR watch uses `own.parent`.
- **No sync before a remote launch.** `launchOn` pushes nothing first. Only
  `ledger task move` syncs (`pushMove`).
- **T3 only in a session.** The hooks reach T3 through MCP only. The CLI and
  `ledger serve` have no T3 client. The visualiser's Start only copies a
  command (`goCommand`, web/src/runcontrol.ts).
- **What the `t3` CLI does today (v0.1.15).** [confirmed]
  - `t3 thread start <project> <message>`: `<project>` is an id or a path
    inside a project. A path can resolve to a project in a parent folder.
  - `t3 thread send`, `t3 thread list --project`, `t3 project add <path>`.
  - `t3 environment list --json`: `environmentId`, `label`, `status`.
  - It has no project list, and no command takes a linked environment.
- **Writes from curl.** The serve port accepts writes that carry no Origin,
  such as curl (`writeRefusal`, `originless`, serve.ts). [observed]
- **A parked task cannot move.** `checkMovable` refuses it (move.ts).
  [observed]

### What the visualiser-editor run showed (2026-12-10/11)

- **Lost questions.** Its first child, visualiser-write-api, relayed three
  questions, and all three sends failed. The log line is "the send to
  a070b614… failed", at 21:25Z, 02:56Z and 07:39Z, in
  ~/.claude/ledger-t3.log on mac-mini-m5-pro-2.
- **Where the parent was.** The parent ran on the MacBook, in environment
  75e3. Each failure fell back to the operator's box, so the parent never
  saw the questions.
- **A lost wake.** The parent started the next child 8 minutes after the
  retire, which fits a lost wake. The wake leaves no log, so this is
  [inferred].
- **No fix here.** Relays worked from 07:53Z, with no change to this repo in
  between. [observed]

So a lost relay must never be silent, and its delivery must be retried by
something that does not wait for a prompt.

## Decisions

### The `t3` CLI is the one way to T3

Ledger depends on these additions to the `t3` CLI. They are a change to T3
Code, outside this repo.

| command | gives |
|---|---|
| `t3 project list --json [--environment <id>]` | each project's id, title, root and repo key |
| `t3 project add <path> --json [--environment <id>]` | the project id; a root that already exists returns its project, not a new one |
| `t3 project clone <url> <path> --json --environment <id>` | the new project id, as `t3_project_clone` does over MCP |
| `t3 thread start <project id> <message> --json [--environment <id>]` | the thread id |
| `t3 thread send <thread> <message> [--environment <id>]` | the send, with its status |
| `t3 thread list --project <id> --json [--environment <id>]` | each thread's id, title and first message |
| `t3 environment list --json` | today's fields, plus whether this machine may write there |

In this list:

- `--environment` names a linked environment. Without it, the command acts
  on this machine.
- Every Ledger call to T3 that starts, launches or messages goes through
  one module, `t3Client`, in tools/ledger. This includes the hooks' calls.
  The hooks' other MCP calls stay on MCP in the session: thread rename,
  settle and unsettle, and the fresh-context queue.

Child 0 also gives these, which Ledger relies on:

- **Output.** JSON output and exit codes that tell apart:
  - a denial (no write access);
  - an environment that does not answer;
  - a missing project;
  - a launch whose outcome is unknown.
- **One launch per start id.** `thread start --idempotency-key <start
  id>`: a repeat with the same key returns the first thread, not a new one.
- **A sender mark.** Every message sent by an agent, slash commands
  included, carries its sending thread and environment in a field that a
  hook can read apart from the text.

Until T3 ships these, today's in-session MCP launch stays the only way to
reach another machine. The children below say which paths wait for it.

### `startTask` and its inputs

`startTask` is one function in tools/ledger, behind `ledger task start`. It
is the only code that starts a task. Hooks and `ledger serve` call the
function or the CLI. They never copy its logic.

| target | form |
|---|---|
| new task | `ledger task start --new --slug <slug> --goal "<goal>" [--repo <name>] [--kind …] [--label …]` |
| existing task, or a parent | `ledger task start <slug>[@<repo>]` |

The operator's choices come as flags:

- `--here` or `--on <host>` picks the machine. See "Who the operator is".
- `--answer <offer>:<option>` answers an offer.

Code derives the rest. Nothing comes from the caller's folder or project.

| input | from |
|---|---|
| repo | the task record; for a new task, `--repo`, resolved as in "Repo by name" |
| caller | `T3CODE_THREAD_ID` (empty outside a T3 thread) and `readT3Environment()`, which follows `T3CODE_HOME` |
| machine | "Machine" |
| checkout and project on the target | "Project and checkout" |
| parent link | "Parent signal" |

A new task is written to the store by repo key, with no checkout.
`createTask` gains a store-only path for this, `createBacklogTask`. Some
fields come from the model, as `/ledger:task` writes them today: the slug,
goal, kind, labels and design references. They are the task's content. A
slug that already exists in the repo is refused, as `task new` refuses it.

`ledger task new` keeps writing backlog tasks and trees, now through the
same `createBacklogTask`, with `--repo <name>` resolved as in "Repo by
name". `createBacklogTask` never reads the cwd. A `task new` that does not
resolve to exactly one repo is refused. The refusal lists the candidate
repos, and the command shows the repo question. `task new` prints the key
the task is filed under, on a `repo:` line and as the `repo` field of
`--json`. `<slug>@<key>` then names the task from any folder.

Two callers change to match:
- **task.md's tree step** passes `--repo`.
- **go.md's `new:` branch** becomes `ledger task start --new`. A tree asked for from another project therefore lands in the right
repo too. Promotion takes the checkout from the target's host record, not
from a `- main:` line written on the caller's machine.

`ledger go` and `ledger task go` stay public, but each becomes a call to
`startTask`. `arrive` is internal: only the prompt hook and `startTask` call
it. No public command starts a task past the reservation.

The result (`--json`) has one status per task:

| status | meaning |
|---|---|
| `started` | a thread was opened; gives the host, project and thread |
| `in-place` | this session goes on; gives the worktree to enter |
| `starting` | another start of this task is live; gives its host |
| `asks` | gives an offer id and one question |
| `refused` | gives a reason the operator can act on |

### Where the work runs

`startTask` picks the target machine first. Then:

1. **In place.** The target is this machine, and the caller is a session
   whose cwd is inside the target checkout and which holds no task. The
   session goes on (`in-place`). This covers a T3 thread in the repo's
   project, and a terminal session in the checkout.

   Some sessions are never in place:
   - **A parent run's start of a child.** The parent's session stays on the
     parent. Today `pickedHere` keeps this rule.
   - **A thread recorded as some parent's `- thread:`.** It counts as
     holding a task, even though a parent claims nothing. The one exception
     is that parent's own start: `go <parent>` in that thread runs the tree
     there, as a wake does.

   "Here" is a machine choice, not a session choice. "Start here" in a
   parent's thread therefore opens a new thread on this machine.
2. **New thread.** Otherwise, if T3 runs on the target, exactly one thread
   opens: the work thread, in the target project. Its first message is
   written by code:

   ```
   go <slug>@<key> #start:<start id>
   ```

3. **Switch, or refuse.** With no T3 on the target, the session switches
   tasks as today's clear point does, when its cwd is inside the checkout
   and it holds another task (switch.test.ts). Otherwise the start is
   refused, with a reason that names the checkout to open a session in.

A typed `go <slug>` is a start when the task has no live reservation and is
not active in this session. The prompt hook then calls `startTask` for it.
A resume needs no reservation. A resume is any of these:
- an active task this session holds;
- a task handed over to this session by a clear point (the queued
  `go <slug>`);
- an active task on this machine that the operator takes over.

Its prompt hook calls `arrive --resume`, which claims the task, as today's
`claimAtGo` does, and returns the worktree. Tasks from before reservations
existed resume the same way.

### Arrival on the target

The target's prompt hook sees `go <slug>@<key> #start:<id>` and calls
`ledger task arrive <slug>@<key> --start <id>` in code. An in-place start
calls it too.

`arrive` does five things:

1. **Resolves the key** against this machine's host record, not as a path.
2. **Finds the reservation.** It pulls until the store holds that start id,
   for at most 30 s. A missing or expired id is refused with a reason.
3. **Starts the task.**
   - **A task:** it promotes a backlog task once, claims it for this
     session, and makes the worktree with packages, as `ledger go` does
     today.
   - **A parent:** it promotes, claims and makes nothing. It records this
     thread and environment as the parent's thread, and then runs the tree
     (see "Parent run").
4. **Writes `started by`** from the reservation, when the reservation
   carries one.
5. **Records the thread** on the reservation and marks it arrived.

The session cannot change its own cwd from a hook. Only the engine can, with
`EnterWorktree`. So `arrive` returns the worktree path, and the hook adds it
as context. The model's first step stays the one in notes/resume.md: enter
that worktree, then go on from the ledger. That is one step, and the model
remembers no value for it.

`arrive` checks the cwd only for a launched thread: the thread must sit in
the target checkout. An in-place start has already passed that check in
`startTask`.

### Repo by name

**Existing slug.** The repo is in the task record. A `<slug>` without `@`
is searched in every repo of the store. One match is used; two or more
become a question.

**New task.** The operator names the project, and the agent passes the name
as `--repo`. Code matches it, ignoring case, exactly against:

- each repo key;
- each key's last path segment;
- each alias;
- each label;
- each T3 project title, from `t3 project list --json` on every machine
  that answers.

The hits are merged into a set of repo keys:

- **One key:** it is used. If the only hit is a T3 title and some machine
  did not answer, a title there could name another repo. The match is then
  asked, as a one-option question to confirm.
- **None or several:** one question lists the matches, or every known repo
  when nothing matched. It never guesses.
- **No `--repo`:** the same question. Until the start function ships,
  `task new` without `--repo` inside a checkout uses that checkout; the
  question comes with the start function.

The question's options do not depend on the caller's project (rule 5).

**Exact key.** A known key named exactly is the only hit: no other match
counts. Keys that differ only in case all match, so they are several hits.

**Address shape.** A name shaped like an address matches no last segment
and no label. It holds a `:`, or a `/` after a first part with a dot, such
as `git.example/tools`. A name with a dot and no `/`, such as `next.js`, is
a plain name.

**Paths.** `--repo` is a path when it is absolute, `.`, `..` or `~`, or
starts with `./`, `../` or `~/`. `~` is HOME. A path names the checkout
that holds it, and the task keeps that checkout as its `- main:`. A
checkout wins over a known key equal to the path. Only where no checkout
is does the path name the repo whose key or old key it is. That is how the
path keys of other machines, which a refusal lists, are passed back. The
path is normalised first, so `/work/app/.` is `/work/app`. A folder this
process may not enter counts as no checkout. A checkout whose remote still
has an old key is filed under the current key. Any other `--repo` is a
name, never a folder of the cwd. `--repo ""` is refused, with the repos
the store knows.

**After `@`.** Names are for `--repo` alone. After the `@` of a task, the
tree commands read a key: `add`, `remove`, `start`, `order`, `show`,
`next`, `ready`, `run`, and `depends` for the task that waits. A path, a
folder of the cwd, and text that is no known key keep the meaning they had
before keys. Text that is a known key, ignoring case, names this machine's
checkout of that repo: the one its host record names, else one a live
ledger of the repo names. With neither, the command exits 6, and the key is
never read as a folder. A key whose repo has no task of the slug fails as
a missing task does, with the code `no-such-task`, and the refusal names
the key. The command never goes on to a folder or to a task of another
repo. Keys that differ only in case are refused. No name, label, last
segment or old key is read after an `@`.

**`ledger go` and dependencies.** `ledger go <slug>@<repo>` and the
dependency values of `ledger tree depends` read the `@` as before: `go`
takes a key, an old key or a path, and a dependency a path or an address.

### Machine

The pick is today's `dispatch pick`. Its inputs come from the store and from
T3, never from the caller's checkout.

| input | source |
|---|---|
| reachability and write access | `t3 environment list --json`, mapped to hosts through each host record's `environment` |
| projects | `t3 project list --json --environment <id>` per machine; it replaces `~/.claude/ledger-live.json` |
| load | the active claims per host in the store, which Ledger already keeps; busy thread counts go, since the `t3` CLI has none |
| checkout | each host record's `repos` |
| heavy-task checks | the task's kind and labels |

When `t3` answers nothing for a machine, the last good reading of that
machine is used, with its time shown, as advice. Each machine keeps the
last good reading of every machine in `~/.claude/ledger-t3-readings.json`.
That file is a local cache, never shared.

The pick's reasons come in two kinds:

- **Advice:** load, a heavy task, a failed recommendation check, a stale
  reading. The operator can override advice.
- **Requirements:** the machine does not answer, there is no write access,
  the task is active elsewhere and cannot move, or a `requires` of the task
  is not met there. A start there is refused
  with the reason, even when the operator chose it.

The operator's choice wins over the pick:

| operator chose | result |
|---|---|
| nothing | the pick, or one question when the pick asks |
| here | this machine: after a failed check, for a child, for any task |
| `<host>` | that machine, the same way |

### Who the operator is

A choice counts as the operator's only from one of these four sources:

- **Typed.** A `/ledger:go <slug> --here` or `--on <host>` that the
  operator typed as a prompt. A prompt that T3 marks as sent by an agent is
  not typed. T3 0.1.15 adds no sender note to an agent message that starts
  with `/`; a review read this in the T3 binary [observed]. So the typed
  source needs two guards:
  - **A send guard (child 2).** A PreToolUse guard denies any model send or
    launch whose message is a start command. Start commands are:
    - `/ledger:go`;
    - `/ledger:task` with `--start`;
    - a `go <slug>` line with a `#start:`, `#wake:` or `#move:` marker.

    `startTask`'s own sends pass, because they do not come from the model.
    Other commands, such as `/ledger:deploy` for `--machine`, pass as
    today.

    The guard covers MCP `t3_thread_send` and `t3_thread_launch`, and Bash
    `t3 thread send` and `t3 thread start`. A Bash send whose message comes
    from stdin (`-`) or a heredoc is denied. Threads that run no Claude
    hooks, such as Codex threads, rely on child 0's sender mark.
  - **A T3 change (child 0).** T3 marks every agent-sent message, slash
    commands included, in a field a hook can read apart from the text.

  Free text such as "start it on the m4" sets nothing. When the operator's
  prompt names a machine or says "here" but is not a command, the prompt
  hook forces the start to ask. The pick does not launch on its own, even
  with `dispatch.auto` on.
- **Widget.** The AskUserQuestion answer to the function's own offer, read
  by the PostToolUse hook from the tool result.
- **Relayed.** An answer from the thread that the offer was relayed to:
  the parent thread recorded in the offer, as `thread@environment`. The
  parent acts for the operator in a tree. The check accepts T3's note for
  both forms: same machine, and "on linked environment". An answer from any
  other thread does not count.
- **Clicked.** A visualiser write that carries the page's Origin. The new
  start routes refuse originless writes. A PreToolUse guard also denies a
  model command that addresses the serve port's start or answer routes.
  The same trust as typed prompts applies: Ledger stops a model by
  mistake, not by malice.

Hooks and serve carry the operator's choice in different ways:

- **Serve** calls `startTask` in-process.
- **A hook** runs `bin/ledger` as a separate process, like any plugin hook.
  So the channel is a **choice record**. The hook writes
  `~/.claude/ledger-offers/<id>.choice` with the task, the option, the
  source and the time, and passes `--choice <id>`. `startTask` takes an
  operator choice only from a choice record, and uses each record once.

The model's Bash can reach the same process boundary, so child 2's
PreToolUse guard denies two things:

- **Flags:** `--here`, `--on`, `--answer` and `--choice` on `ledger task
  start`, `ledger go` and `ledger task go` in a model command.
- **Writes:** any model write into `~/.claude/ledger-offers/`.

The denial returns the question. Ledger stops a model by mistake, not by
malice, as with typed prompts.

### Asking once

Every question has an offer. Offers are kept on the machine that asked, in
`~/.claude/ledger-offers/<id>.json`. A question for a new task comes before
the task's record exists, so the offer cannot live there.

An offer holds:

- the full target (request fields, slug, repo candidates);
- the asking host, session and thread;
- the parent run, when it asked;
- the host that "here" means;
- the thread it was relayed to, if any;
- every option;
- an expiry of 1 hour.

The options cover every machine:

- "Start here";
- "Start on <x>", for each machine;
- each machine left out, with its reason, marked as advice or requirement.

So a failed check still offers "Start here".

When the repo is open, the repo question comes first. The machine question
then uses the chosen repo.

An answer finishes the start in code:

1. The hook writes the answer into the offer with an atomic rename, so the
   offer is answered once.
2. It calls `startTask --answer`.
3. It marks the offer done.
4. It adds the result to the tool result as context, as `answerQuickOffer`
   does today.

An offer that is answered but not done is finished by the next prompt hook
on the asking host. A second answer, or an answer after expiry, starts
nothing and says why.

A relayed answer reads `Answer to <offer id>: <option>`. It goes back to
the asking thread. That thread's prompt hook matches it against the offer
and the sending thread.

**Children of a parent run.** A parent run reports per child: one child's
`asks` does not stop the others, and the parent's widget asks them one by
one. A parent with its own `started by` relays them up the tree, like any
question.

`dispatch.auto` keeps its meaning. `orchestratorMayStart` goes, because no
start needs the model to run `--dispatch` any more.

### Project and checkout

The thread opens in the target's project **whose root is the target's
checkout**:

1. The checkout comes from the target's host record.
2. The project is matched by root, from `t3 project list`.
3. The thread is launched **by project id**, never by path.

Matching by key alone is removed: `isProjectOf` in the remote pick,
`localSite`, and the first-key choice in `setupProject`.

| the target has | then |
|---|---|
| a checkout and a project at that root | launch by its id |
| a checkout and no project at that root | `t3 project add <root> --json`, then launch |
| no checkout | `t3 project clone` into its `reposFolder`, then launch; `arrive` writes the clone into that machine's own host record |

`ledger go` and `arrive` find the checkout in the same order: the host
record, then the stored path. Take a session whose cwd is another checkout
of the same repo key:

- **For in place:** it is not in place, because `EnterWorktree` accepts only
  worktrees of the session's own checkout. The start opens a thread in the
  recorded checkout instead.
- **For a launched thread:** it is not refused as "another repo".

### Reservation and store sync

Every start reserves before it launches, local starts too. The code is
`tools/ledger/start-reservation.ts`: `reserveStart`, `launchStart` and
`markArrived`.

1. **Write.** It writes a `start` block on the task: start id, target host,
   caller, the parent link (when the caller is the parent run), state
   `reserved`, and an expiry of 10 minutes. A new task gets it in the same
   store write. The check and the write are one update under the store's
   own lock: the clone lock, the file store's record lock, or a SQLite
   transaction.
   - **Another caller's live block:** the start returns `starting`, and
     writes nothing.
   - **The same caller's live block:** the start goes on with it.
   - **An expired block:** a new block replaces it. An expired `launching`
     or `launched` block is taken over instead. It keeps its id, state,
     thread, host, `since` and `attempt`, and gets the new caller, parent
     link and expiry. So the thread lookup and the idempotency key still
     match the first attempt.
   - **A task active on another machine:** the start returns `refused`,
     as only that machine changes its record.
   A resume or a takeover keeps the host the block names, which may differ
   from the host asked for.
2. **Win.** Git storage commits and syncs synchronously, by one deadline
   15 s away. The deadline bounds the lock waits, gh, and every git call of
   the commit, fetch, rebase and push. It does not bound a few local steps:
   the clone check at the start, the check of the outgoing commits, and the
   status file and ref update after a push that landed. Those two keep
   their own 5 s lock wait, so a push that landed can still be reported as
   failed when one of them times out, as when the push timed out before git
   confirmed it. That is safe: the start is refused and its block put back
   here, so it opens no thread, and the next sync pushes the undo. Then it
   reads the task again.
   - **A rejected push** (someone else pushed first): the rebase merges the
     two `start` blocks (below). When the block left belongs to another
     caller, this start returns `starting`. A block that the merge made a
     takeover of this start (same caller and expiry, the older id) is this
     start's, and its launch looks for that id's thread.
   - **A push that fails for another reason** (network, timeout, a push
     still rejected after its tries): a start in place keeps its block and
     goes on, as `ledger go` does offline, when both the host asked for and
     the block's host are this machine. The next sync pushes the block. Any
     other start returns `refused`, and the block goes back to what it was
     before this start: a fresh block is dropped, a takeover is undone, and
     a resumed block stays as it was. A takeover the merge made goes back to
     the earlier start as the remote holds it, with its own caller, parent
     link and expiry.
   - **A store that is not git:** the store's own lock is the whole race.
     That also holds for a file or SQLite store that several machines
     share, so no store counts as one machine. A file lock names the host
     that took it, as `os.hostname()` gives it; a lock of another host is
     waited for, never taken over because its pid is not running here.
     Known limit: macOS can rename a machine on the network (`Mac.local`
     becomes `Mac-2.local`). A lock its own process left before the rename
     then looks foreign. A short lock is still taken over after a minute, but
     the clone lock and the repair lock, kept while their process runs, must
     be deleted by hand, as the wait message says. The ledger's own host
     name would not help: `settings.ts` imports `lock.ts`, `readHost` reads
     the settings file, and without a `host` setting it is the label of the
     same host name.
3. **Launch.** It sets state `launching` with `attempt`, the time the
   launch began, and syncs that by the same 15 s deadline before t3 runs.
   So a start that takes a crashed launch over sees `launching`, and looks
   for the thread. When that push fails, a start in place on this machine
   goes on; any other returns `refused`, puts the block back and launches
   nothing. The move to `launching` must find the block as the launch read
   it, state and attempt, and after the sync the block must hold the
   attempt it wrote. So of two launches of one caller at once only one
   opens a thread; the other starts over, and finds the thread or returns
   `pending`. A launch that other writers move on 3 times also returns
   `pending`, and the next start resolves the block. When the sync's merge turned the start into a takeover of an
   earlier one, the launch goes on with that start's id. Then it runs `t3 thread start --json`, and records the thread
   id with state `launched`. Recording a thread never lowers the state: an
   arrived block only gains the thread id. The first message carries
   `#start:<id>` as a token of its own; a message that holds the marker
   glued to a word gets one appended. `--idempotency-key <id>` is passed
   only when the installed t3 lists it in `thread start --help`. An unknown
   outcome stays `launching`. A failed launch drops the block. Only the
   caller the block names launches or drops it, as two takeovers share an
   id; an arrival matches the id alone, as the arriving thread is another
   caller.
4. **No thread id back.** If the launch gives no thread id (a crash or a
   timeout), the next start of the task takes the block over once it
   expires, and first looks for its thread. `t3 thread list` gives no first
   message. So the lookup shows every message of each thread of the target
   project created since 5 minutes before the block's `since`, which allows
   for clocks that differ. `thread show --messages <n>` gives the latest n,
   so n is the thread's `itemCount` plus 100, for messages that land
   between the list and the show, or 10000 when t3 gives no count. It
   looks for `#start:<id>` in any message shown, not only the first: a
   later message that quotes the id can only make it record a thread and
   launch nothing, never launch twice.
   - **Found:** it records that thread and launches nothing.
   - **None:** it launches again, as a new attempt, once the last attempt
     began at least 2 minutes ago, longer than t3's 60 s start timeout.
     Before that it returns `pending` and launches nothing.
   - **The lookup fails:** it launches nothing, and the block stays
     `launching`.

   So no outcome opens two threads, with one known edge: an offline start
   in place whose reservation was never committed can later launch over a
   crashed `launching` block it never saw, as the merge keeps the live
   block. It is the offline case of R2. The lookup only covers a crash
   before the thread shows up, so the real guard is child 0's
   idempotency key, which repeats the start id.

The block is one Location line, `- start: <id> <state> on <host> by
<caller> since <time>, expires <time>`, then `, attempt <time>`,
`, parent <repo key>/<slug> <thread>@<environment>` and `, thread <thread>`
when it has them. The record keeps it as `start`. A block holds the task
while it is `reserved`, `launching` or `launched` and not expired.

When both machines changed the block, the record merge (`mergeRecords`)
keeps:
- **one start id:** the later state (reserved, launching, launched,
  arrived), with a thread id from either side;
- **two start ids, one live:** the live block. When the live block is
  still `reserved` and the other is an expired `launching` or `launched`
  block, the live one takes it over: the expired block's id, state, host,
  thread, `since` and `attempt`, with the live block's caller, parent link
  and expiry. So a clone that had not seen that block cannot erase the id
  its thread is found by. A live `launching` or `launched` block is never
  taken over, as it may have a thread of its own.
- **two start ids, both or neither live:** a `launching` or `launched`
  block over one that is not; else the upstream block, which is pushed
  already.

No merge replaces a block that may have opened a thread with one that
cannot have.

So the loser of a push race sees the winner once its rebase is done.

**Known limit.** A task still kept as Markdown from before task records
cannot merge: two machines that each add a `start` line to it make a
conflict the sync refuses, so it stops for a person rather than open two
threads.

An expired reservation is treated as absent, lazily: whoever reads it next.
`ledger list` shows "start expired" until the next start, and its `--json`
gives `"startExpired": true`. No process sweeps it.

### Parent run

A parent runs its tree only in its own thread.

- **Start from elsewhere.** A start of a parent from any other thread, or
  from the visualiser, is an ordinary start of the parent. It reserves and
  opens, or messages, the parent's thread with `go <parent>@<key>
  #start:<id>`. A controller thread never becomes the parent's thread.
- **Arrival.** The parent's arrival records its thread and runs the tree.
- **`--here`.** For a parent, as for any task, `--here` means this machine.
  A thread becomes the parent's thread in place only under the in-place
  rule: it sits in the parent's checkout and holds no task. Otherwise the
  parent's thread opens as a new thread on this machine.
- **Who records the thread.** Only a parent's arrival writes its
  `- thread:` and `- environment:`. A plain `tree run` from another thread
  no longer does.
- **What the tree run does.** It calls `startTask` for each due child,
  marked as the parent run. It is the only code that does.

`runParent`, `startChild` and `launchChild` become this path.

### Parent signal: `started by`

A child has one parent signal:

```
- started by: <repo key>/<parent slug> <thread>@<environment>
```

Readers still accept the old `<thread>@<environment>` form. In that form,
the parent slug comes from `own.parent`.

- **When it is written.** It is set when a start by the parent run arrives,
  if the child has none yet: `arrive` copies it from the reservation. A
  reservation that expires writes nothing.
- **When it is cleared.** Only when the child leaves its parent:
  `tree remove`, or `tree add` under another parent. `--from` goes, and so
  does the deletion in `goTask`. Readers also check that its slug matches
  `own.parent`, and treat a mismatch as no parent.
- **What keeps it.** Resumes, moves, operator starts of a running child,
  and the parent's own re-runs all keep it.
- **R3.** A first start from outside the tree, such as the operator
  starting a backlog child, writes none.

Three things read it, and only it:

- **Questions:** the AskUserQuestion relay.
- **The retire wake.**
- **The PR-watch instruction:** in ledger-t3 register.ts, which reads
  `own.parent` today, and any later place where Ledger names the parent of
  a PR.

Each sender resolves the address at send time, through the parent slug:

1. the parent's current `- thread:` and `- environment:`, when it answers;
2. otherwise the thread in `started by`.

The guard in the ledger mod's register.ts tests `from` today before it
returns `startedElsewhereMessage` (mods/ledger/hooks/ledger.ts). It will
test the reservation instead.

### Messages to the parent

There are two kinds: the retire wake and the question relays.

**The retire wake.**

1. `ledger task retire` writes a `wake` message record in the same store
   write as the retire. Messages are their own records in the store (one
   file per message, under `messages/`), not lines on the parent. The
   parent's own record may belong to another machine's session, and the
   retire must not change it. Any machine can write a message record. A
   message holds its id, kind, the sending task, the parent's slug and
   repo, and the store revision.
2. After the push lands, retire sends the wake through `t3Client`:
   `go <parent>@<key> #wake:<id>`. The CLI does this itself, so it does not
   matter whether a Bash call or `/ledger:retire` through `process.run`
   ran the retire.
3. The printed "call t3_thread_send" line goes.

The parent's prompt hook reads `#wake:<id>` and calls the parent start in
code:

1. It pulls until it holds the wake's revision.
2. It runs the tree.
3. It marks the wake as acknowledged.

A tree run skips children that are done, so a wake that is delivered twice
is harmless.

**Question relays** send through `t3Client` too, so a relay to a parent on
another machine no longer needs the MCP session.

**Lost messages.** A failed send is retried once. If it fails again, it
stays as a pending message record. The hub `ledger serve`
already polls the store (LLP 0003). It retries pending messages through
`t3Client` until the parent acknowledges them, and it shows them on the
page meanwhile. A waiting parent gets no prompt, so delivery cannot wait
for one. A question also still falls back to the operator's own box, as
today.

### Moving an active task

When the operator chooses another machine for a task that is active
elsewhere, the task moves first. Only the owning host can push its work:

1. **Request.** `startTask` writes a `move` message record: id, task,
   target, operator flag and expiry. It does not write onto the task,
   because another machine owns the task. It sends `move <slug>@<key> #move:<id>` through
   `t3Client` to the task's thread, or to a new thread in its project on
   the owning host.
2. **Checks.** That host's prompt hook runs `ledger task move` in code. It
   checks the request id in the store first, so prompt text alone cannot
   trigger a move. A session that holds the claim and is live refuses the
   move, and the operator gets "Continue there" instead.
3. **Wait.** `startTask` waits up to 2 minutes for the owner's result
   record. That record must match the request id and target, and its push
   must have landed. Then `startTask` reserves and launches on the target.
   With no result in time, it returns `refused`: "move requested from
   <host>; start again once it lands". The visualiser shows the move
   request's state.
4. **Unsynced.** A move that returns `unsynced` is shown as "moved, waiting
   to sync". The next start goes on once the store holds it.

| the task is | result |
|---|---|
| parked on another host | refused as a requirement: resume it there first (`checkMovable` refuses parked tasks) |
| dirty | refused, with the reason from `task move` |
| already moved to the chosen machine | no move; it reserves and launches there |
| already moved elsewhere | the start follows the task's current host |
| active here | moved in code, as `startOn` does today |

### The visualiser

`ledger serve` gets three write routes, all of which call `startTask`:

- `POST /tasks/<repo>/<slug>/start` with `{machine}`;
- `POST /tasks/<repo>/start` with the new-task fields and a repo name;
- `POST /offers/<id>` with an option.

They need no local checkout, and they reach T3 through `t3Client`.

- **No "here".** The browser is not a machine, so the page offers only
  named machines.
- **Choices.** The machine choices are the offer's options, with their
  reasons.
- **Progress.** The page shows the start's states: reserved, launching,
  launched (with a link to the thread), arrived, expired or refused.
- **Copy.** Copy goes once the `t3` additions ship.

### Hooks add values

A start call that lacks a value code can derive gets it from the hook, and
the call goes on:

- a missing `@<repo>`, from the store search for the slug, never from the
  cwd;
- the thread id;
- the environment.

A hook refuses only in four cases:

- a choice that must be the operator's;
- a `t3_thread_launch` or `t3 thread start` of `go …` that does not come
  from `startTask`, which replaces the `STARTS_TASK` and `RELAYED_HERE`
  guards;
- a move without a request id;
- a call that the store cannot serve.

Each refusal names what the operator can do.

### What is removed

Each item goes only when its replacement has landed (see "No gaps between
children").

- **task.md.** The `--new-thread` step. task.md calls `ledger task start
  --new`. A request that needs a parent tree writes the tree with
  `task new` as today, then calls `ledger task start <parent>`.
- **go.md.** The `--new-thread` argument hint and its paragraph. Takeover,
  recovery and retry stay.
- **The relayed message.** `relayedGo`, `RELAYED_HERE`,
  `approveRelayedHere` and `relayedHereMessage`.
- **The parent link by flag.** `--from` on `ledger go`, and the deletion of
  `started by` in `goTask`.
- **The offer gate.** `dispatchPicked`, `pickedHere`, `takeDispatch`,
  `orchestratorMayStart` and the `--dispatch` step.
- **Model-run start texts.** `DISPATCH_IN_T3`, `DISPATCH_NEW_THREAD_IN_T3`,
  `childPickMessage`, `askHereMessage`, `childAskHereMessage`,
  `machineCheckFailedMessage` and the `--here` advice.
- **Projects by key.** `localSite`, key-only `isProjectOf` in the remote
  pick, and the first-key choice in `setupProject`. Quick work
  (`launchQuick`) moves to project by root.
- **The live file.** `~/.claude/ledger-live.json`, and the T3 session hook
  that writes it.
- **The launch call sites.** The six call sites of `launchOn` and
  `launchQuick`, and the hooks' MCP launch and send calls, once `t3Client`
  covers them.
- **The printed retire wake.**
- **Copy** in the visualiser, and its own copy of the command format.

What stays:

- `queueInstruction` and `continueTypedGo`, for a typed resume.
- `ledger task new`, for a backlog task.
- `goTask`, as the code behind `arrive`.

`ledger task arrive` is a CLI command, so its use is narrow:

- **With `--start <id>`:** it needs a live reservation for that id and this
  host.
- **With `--resume`:** it refuses anything outside the three resume cases.
- **Take-over:** an operator takeover maps to the typed resume case. A
  model's `--take-over` stays refused, as today.

### Values the model still passes

| the model passes | why |
|---|---|
| the new task's slug, goal, kind, labels and design references | it wrote them from the operator's words; they are the task's content |
| the repo name the operator said ("in the Ledger project") | the name is only in the operator's words; code resolves it, and an unclear name becomes a question |
| the step into the worktree | `EnterWorktree` is a step, not a value: only the engine can change the session's cwd; `arrive` gives the path |
| an offer's question in AskUserQuestion | the model copies the question and options that `startTask` returned, word for word; it chooses nothing, and the hook matches the answer by offer id |

A relayed answer is sent by code. The parent's PostToolUse hook reads the
widget answer and sends `Answer to <offer id>: <option>` through
`t3Client` to the asking thread. The model writes no answer line.

The model passes no machine, thread id, environment, checkout, project,
parent link, offer id, start id or start line.

## Child tasks and build order

Build order: 0 and 1 first, in parallel; then 3, 4, 2 and 5, in that
order.

Every decision above belongs to exactly one child. Each child updates the
parts of LLP 0000 that it changes. It also updates the LLP 0001 entries
that this document replaces: the relayed `--here` and the `started by`
entries.

**No gaps between children.** An old path is removed only by the child
that lands its replacement on every path that uses it. Until then the old
producer, receiver and guards stay:

- `relayedGo` and its message;
- `RELAYED_HERE` and `approveRelayedHere`;
- `launchOn`.

Each launch first checks the `t3` CLI it finds. It uses the new commands
only when they exist, and falls back to the old path. So mixed versions
across machines keep working.

**0. t3-cli-remote** (new, in the T3 Code repo). It delivers the `t3`
additions in "The `t3` CLI is the one way to T3":

- `project list`, `project add --json` and `project clone`;
- `--environment` on start, send and list;
- the output and exit codes;
- the idempotency key;
- the sender mark.

It blocks every remote path below.

**1. task-start-no-relay** (goal rewritten):

- `startTask`, its targets and its result;
- the store-only `createBacklogTask` for `task start --new` and for
  `task new` trees, with `--repo <name>`;
- repo by name: keys, segments, aliases and labels;
- the reservation, the `start` block, and the store sync;
- `ledger task arrive`, the first message with its start id, and the
  resume path;
- "Where the work runs", with its parent exclusions, and a typed `go` as a
  start;
- public `ledger go` and `ledger task go` through `startTask`;
- `t3Client` on this machine;
- "Hooks add values";
- `createBacklogTask` without the cwd, task.md's tree step with `--repo`,
  and go.md's `new:` branch through `startTask`;
- go.md's `--new-thread` text, for launches on this machine.

It removes the relayed message only for launches on this machine. Remote
launches keep `launchOn`, `relayedGo` and task.md's `--new-thread` step.

**2. pick-failed-here-loop** (goal rewritten), after 3
and 4. Every path that used the offer gate goes through `startTask` by
then:

- offers, answers and their recovery;
- "Who the operator is", with the send guard on slash-command messages,
  the start-flag guard and the serve route guard;
- free text forcing a question;
- relayed answers in both note forms;
- per-child results;
- the removal of the offer gate and the model-run texts.

Its test expects "Start here" after a failed check to start, which is R2.
The current test expects a refusal; that is the opposite.

**3. dispatch-one-checkout** (goal rewritten), after 0 and 1:

- `t3Client` with `--environment`, and the version check with its
  fallback;
- the machine inputs, the readings cache, and advice versus requirements,
  `requires` included;
- T3 titles in repo by name, with the confirm rule;
- project by root, and launch by id;
- the clone on the target;
- the checkout order;
- quick work by root;
- remote launches through `startTask`.

Then it removes the live file, `localSite`, `relayedGo` for remote
launches, and task.md's `--new-thread` step. It also fixes the host
record's checkout per repo key: a session's cwd no longer overwrites it
(`thisHostRecord`). Only `arrive` after a clone sets it, and so does an
operator command that names a checkout.

**4. parent-signal** (new), after 1 and 3. It is the last user of
`relayedGo`, so it also removes `RELAYED_HERE`, `approveRelayedHere` and
`relayedHereMessage`. With that, the version fallback ends. From child 4
on, every machine needs a `t3` with child 0's additions, which
`ledger deploy` checks.

- "Parent run", parent arrival, and who records the parent's thread;
- `launchChild` through `startTask`, then the removal of `launchOn`;
- `started by`: when it is written, its format, when it is cleared, and
  its readers;
- the address at send time;
- the removal of `--from` and the new guard test;
- the PR-watch instruction;
- message records, sends through `t3Client`, the wake, and the serve retry.

**5. start-anywhere** (new), after 2, 3 and 4:

- moving an active task through move records;
- the visualiser's routes and the start states;
- the removal of Copy.

### Left to the children

Review raised these points. Each is an acceptance criterion of its child,
not a decision here.

- **Child 0:**
  - the exact JSON fields and exit codes;
  - what a send returns when it times out;
  - where a thread's first message can be seen.
- **Child 1:**
  - The reservation's push and the re-read after a rejected push. Two
    callers on different store views must not both launch.
  - A crash between each pair of the reservation states (`reserved`,
    `launching`, `launched`, arrived).
  - An operator choice may take over a stale `launching` reservation after
    the thread-list check.
  - A found thread that never arrived gets a fresh `#start:` message.
  - Offline: a push that fails while the target is this machine and the
    caller is in place goes on in place, with the reservation kept local
    and pushed later. R2 holds offline as `ledger go` does today. A
    remote start is still refused.
  - A store that is not git but is shared, which `pushMove` supports, uses
    that store's own lock, not "one machine".
- **Child 2:**
  - the offer file's life: expiry, a superseded offer, two answers at once;
  - an answered offer that is finished after a crash.
- **Child 3:**
  - a target folder and repo key checked before a clone;
  - the verified folder reserved with the start, and used by `arrive`.
- **Child 4:**
  - a cross-machine retire, with a wake and a retry, as the R4 test;
  - acknowledgements for questions as well as wakes;
  - a pending question dropped once the operator's box is answered;
  - legacy addresses.
- **Child 5:**
  - a move under every task state in the table;
  - the page following a start id through to arrival, refusal or expiry.
- **Each child** names a check, run before and after, for each R1–R4
  criterion it touches.

### What child 1 shipped

Child 1 landed on 2026-12-12. It made these calls within the decisions
above:

- **This machine only.** `startTask` starts a task only on this machine.
  Remote launches, and a parent run's child, keep the relayed `--here`
  until a later child replaces it.
- **A runtime mode keeps the old launch.** A local start passes the pick's
  provider and model to `t3 thread start`. A pick with a runtime mode
  launches through T3's tool with the relayed `--here`, as before, since
  `t3 thread start` has no flag for it.
- **`asks` only for an unclear repo.** A repo name, or a slug, that fits
  several repos asks which one. Every other stop is `refused`.
- **The checkout path is the project.** A thread opens in this machine's
  checkout of the task's repo, by its path.
- **`ledger go` at a terminal.** With no session and no T3 thread,
  `ledger go` and `ledger task go` start the task in their own process, as
  before. So do a resume, a takeover, a parent and a moved task, until
  their children land.
- **Two writes for a new task.** `task start --new` writes the task, then
  its start block. One write for both is deferred.
- **go.md starts a new task in one call.** Its `new:` branch runs
  `ledger task start --new`, with `--design-refs` as `task new` takes them
  and `--repo` only when the operator named a project. Without `--repo`,
  the start asks which known repo, and go.md runs it again with the
  answer. A work thread that opens leaves the calling session as it was:
  it neither clears nor hands the task over.
- **An agent's go only resumes.** A plain `go <slug>` that another
  session's agent sent never starts a task.
- **A hand-over go only resumes.** The `go <slug>` that ends a clear point
  never starts a task either.
- **`started by` is kept.** A go writes it only when the task has none and
  never removes it, so a re-run keeps the first parent.
- **The guards stop a mistake.** They deny a model's launch or send of a
  `#start:` id. A wrapper that hides the call still gets past them, and
  that is accepted.

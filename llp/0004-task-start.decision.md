# LLP 0004: One way to start a task

**Type:** Decision
**Status:** Draft
**Systems:** ledger CLI, ledger mod, ledger-t3 mod, ledger serve, ledger store, t3 CLI
**Author:** Christian Falch / Claude
**Date:** 2026-12-11
**Related:** LLP 0000, LLP 0001, LLP 0003

> **Amended 2026-12-11.** The first draft had Ledger reach T3 on other
> machines through new `t3` CLI commands, built in T3 Code by child 0. T3
> Code (pingdotgg/t3code) auto-closes new-feature PRs from outside its team,
> unless the author is vouched in .github/VOUCHED.td or a maintainer asked
> for the PR (CONTRIBUTING.md:7-25, 67-73) [observed]. So that change will
> not land. Ledger now does the cross-machine part itself,
> through the store: see "Each machine starts its own threads". Child 0
> keeps its slug and builds that mailbox in this repo.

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

`startTask` reaches T3 through one module, `t3Client`. On this machine it
runs the local `t3` CLI. For another machine it writes a request into the
store, and that machine's `ledger serve` runs its own `t3` CLI. This works
from any process, in a session or not. The CLI, the hooks and `ledger
serve` all reach T3 the same way. Ledger needs no new resident process,
but `ledger serve` must run on each machine that takes requests.

The design meets the parent task's requirements:

- **R1.** A new task started from anywhere starts on the recommended machine
  in one work thread, with no relay thread.
- **R2.** "Start here" and "Start on <x>" always work, also after a failed
  check and for a child. One rule narrows it for a child on another
  machine than its parent (see "Offline and unreachable machines").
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
  (`offerMachine`). A child is never picked here (`pickedHere`). A
  model's `--dispatch` or `--here` that no pick or offer allows is
  refused with advice: tell the operator about a task started already,
  else run `/ledger:go <parent>` for a child or `/ledger:go <slug>` for
  any other task (`dispatchUnpickedMessage`).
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
- **What the `t3` CLI does today (v0.1.15).** [confirmed] Files are in
  pingdotgg/t3code, apps/server/src/cli. [observed]
  - `t3 thread start <project> <message> [--json]`: `<project>` is an id
    or a path inside a project. A path resolves to the project whose root
    contains it, the deepest root first. So a path can resolve to a project
    in a parent folder (`resolveProject`, thread.ts:361-420).
  - `thread start --json` prints `threadId`, `projectId` and `runId`
    (`ThreadLaunchResult`, thread.ts:191-195 and 1090).
  - `t3 project add <path>` has no `--json` (project.ts:460-472). For a
    root with an active project, it fails with "An active project already
    exists" (project.ts:544-549). For a root with an archived project, it
    restores that project (project.ts:512-543).
  - `t3 thread send`, `t3 thread list --project <id or path> --json`.
  - `t3 environment list --json`: each linked environment, with
    `environmentId`, `label`, `status` and `access` (environment.ts:93-100,
    281-294).
  - It has no project list command: `project` has only `add`, `remove` and
    `rename` (project.ts:677-679). The list exists only inside the CLI, as
    the MCP call `t3_project_list` (thread.ts:317-330).
  - Each command acts on this machine's T3 server only. No command takes a
    linked environment.
  - Machines may run older `t3` versions; one runs v0.1.10. The mailbox
    uses only `thread start --json`, `thread send` and `project add`, which
    v0.1.10 has with the same launch output, deepest-root resolution and
    "already exists" text (tag v0.1.10: thread.ts:173-177, 313-349, 778-851,
    858; project.ts:157, 470, 495). [observed]
- **The store as a channel.** [observed]
  - `otherOwner` (clone.ts) guards only active task records,
    `active/<repo>/<name>.json`, by the host they name. A commit puts back
    another host's change to one. Other paths have no owner check.
  - A commit takes only paths on the allowlist (`ALLOWED`, `GITIGNORE`,
    clone.ts), and the pre-push hook checks the same rule.
  - `ledger serve` listens on 127.0.0.1 only. It pulls the store every 60 s
    (`PULL_EVERY_MS`) and watches its files (serve.ts). A lock allows one
    server per machine. No code acts on a request record today.
  - Its launchd agent installs only on macOS (serve-agent.ts).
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

### Each machine starts its own threads

Ledger needs no change to T3. Each machine starts and messages its own
threads with its own `t3` CLI. To reach another machine, Ledger writes a
request into the store, and that machine's `ledger serve` carries it out.
The store is the mailbox.

**`t3Client`.** Every Ledger call to T3 that starts, launches or messages
goes through one module, `t3Client`, in tools/ledger. This includes the
hooks' calls. The hooks' other MCP calls stay on MCP in the session: thread
rename, settle and unsettle, and the fresh-context queue.

- **This machine:** `t3Client` runs the local `t3` CLI.
- **Another machine:** `t3Client` writes a request for that host and
  pushes it. The requester's own `ledger serve` watches for the result (see
  "Deadlines and reports").

**Requests.** There are three kinds:

| kind | fields |
|---|---|
| `start` | repo key, start id, first message; the project root on the target, or, when the target has no checkout, a clone URL and a folder in its `reposFolder` |
| `send` | thread id, message, the sending task, a message id; for a relayed answer, also the parent task and the child task |
| `move` | the task, its destination (the machine it moves to), the operator flag (see "Moving an active task") |

Each request also names its id, the requesting host and thread, the target
host, its time and its deadline.

- **`start`:** its id is its start id. Its deadline is the reservation's
  expiry, 10 minutes.
- **`send`:** its id comes from the sending task, the target thread and the
  message id. The sender chooses a new message id for each message, so two
  equal texts stay two messages. A retry of the same message reuses its
  id, so it rewrites the same request. Its deadline is 1 hour, as long as
  an offer lives.
- **`move`:** its id is the move id. Its deadline is 10 minutes, as long
  as the hooks wait for `ledger task move` today (`LONG_TIMEOUT_MS`,
  mods/ledger-t3/hooks/cli.ts:22, used at dispatch.ts:535) [observed].
  A move request whose deadline is more than 10 minutes and a clock skew
  of 1 minute after its time does not read. The request is itself the
  reservation for the thread it may open, so nothing is written on the
  other host's task.

**Records and their writers.**

| record | path | its only writer |
|---|---|---|
| request | `requests/<requesting host>/<request id>.json` | the requesting host |
| result | `results/<target host>/<request id>.json` | the target host |

`otherOwner` does not protect these folders: it guards only active task
records (see "The store as a channel"). A new pre-push check enforces the
one-writer rule instead, keyed by the host in the path:

- `requests/`, `results/` and `messages/` join the allowlist.
- The pre-push check refuses a push whose new commits change a file in
  another host's folder.
- A commit puts back such a change, as `otherOwner` does for active
  records.

The rule keeps honest hosts apart. The host in a path does not prove who
wrote the file (see "What a forger can do").

**Pickup.** On each pull or watched change, the target's `ledger serve`
reads every request that names its host and has no result, and every
`failed` send with attempts left. For each one, it:

1. checks it (see "Trust") and its deadline (see "Deadlines and
   reports");
2. for a `start`: runs `git clone` into the folder, when the request asks
   for a clone; adds the project at the root (see "Projects"); then runs
   `t3 thread start <root> <message> --json` under "At most once";
3. for a `send`: delivers it as in "Sends";
4. for a `move`: takes a `delivering` claim under "At most once", then
   delivers `move <slug>@<key> #move:<id>` to the task's thread, or opens
   a thread with it in the task's project;
5. writes the result and pushes it; for a `move`, only a result before
   delivery.

For a `move`, serve writes the results before delivery itself: `expired`,
`denied` and the `delivering` claim. After delivery, the owner's prompt
hook runs `ledger task move`, which writes the final outcome. So each
state has one writer.

**Projects.** The target resolves the project from the root itself. A path
given to `thread start` resolves to the deepest project root that contains
it (`resolveProject`, thread.ts:361-420) [observed]. A checkout with no
project of its own, inside a folder that is a project, would therefore
start in that parent project. So the target first runs `t3 project add
<root>`, which gives the root its own project. That project is then the
deepest match for the root:

- "An active project already exists" counts as success (project.ts:544-549)
  [observed].
- An archived project at the root is restored, not added twice
  (project.ts:512-543) [observed].

The start then goes by the root path, not by project id. The CLI has no
project list, so the target cannot read the id first (project.ts:677-679)
[observed].

**Results.** A result has one state:

| state | meaning |
|---|---|
| `launching` | a start's claim, pushed before `t3 thread start` runs |
| `launched` | gives the thread id and project id |
| `sending` | a send's claim, pushed before `t3 thread send` runs |
| `sent` | the send went through |
| `delivering` | a move's claim, pushed before serve delivers the `#move:` line |
| `denied` | a check in "Trust" refused it; gives the check |
| `missing-project` | no checkout, and no clone into `reposFolder` is possible |
| `failed` | `project add` or the clone failed before any attempt was logged, or a send got a named error (see "Sends"); gives the error, and for a send the attempt count |
| `expired` | written by the target: the request was past its deadline, or less than 2 minutes were left, so it took no claim. The requester writes no result: it only reports `expired` when no claim has landed by the deadline plus the grace (see "Deadlines and reports") |
| `unknown` | the outcome is not known: zero or one thread, or zero or one delivery, may exist; for a start, only after a lookup that fails or cannot run, or a `project add` that fails on a relaunch |

After `delivering`, a `move` result holds the outcome of `ledger task
move`, which writes it: `moved`, `unsynced` (moved, but the store does
not hold it yet), or a refusal with its reason (see "Moving an active
task"). Its id is a move id, as its request's is. A move result with
another id does not read.

A `thread start` that fails without a thread id gives no `failed`: the
target cannot tell whether T3 made the thread [inferred]. Its claim stays
`launching` for the lookup (see "At most once per start id"), as the
shipped `launchStart` keeps such a block `launching` [observed].

**At most once per start id.** A start id never launches two threads. The
lock and the launch log below add to the shipped `start` block and its
thread lookup (see "Reservation and store sync"); they do not replace
them. A launch with no thread id back stays `launching`, and the lookup
resolves it. The machine that launched it runs the lookup: the target for
a mailbox start, this machine for a local start. Only a lookup that fails
or cannot run leaves the start `unknown`: zero or one thread may exist,
and the operator decides.

1. **Lock.** The target takes a local lock for the request id, outside
   git, under `~/.claude/ledger-mailbox/`. `ledger serve` takes it, and so
   does `t3Client` for every launch or delivery it runs at once on this
   machine.
2. **Launch log.** Under the lock, it reads a durable local launch log in
   the same folder. An id with a launch attempt in the log is never
   launched without the lookup of step 7. A path record alone (see "On the
   requester") is not an attempt: it only says which way the id goes. The
   log is outside git, so a rewrite of the store's history cannot make
   this machine forget an attempt.
3. **Deadline.** It checks the request's deadline again, right before the
   claim: after a start's clone and `project add`, and after the wait for
   the lock. When less than 2 minutes remain, it takes no claim: it writes
   `expired` and launches nothing.
4. **Log.** It writes the attempt to the launch log and flushes it to
   disk, before it pushes a claim.
5. **Claim.** It writes the result `launching`, commits it, and pushes it
   fast-forward only. On a rejected push, it pulls, reads the result again,
   and goes on only if its own claim is still the one on the tip. Without a
   push that lands, it launches nothing.
6. **Launch.** It runs `t3 thread start` and writes the thread id to the
   log. Then it writes `launched` with the thread id and pushes it. With
   no thread id back, the claim stays `launching`.
7. **Restart and lookup.** For each `launching` claim with no `launched`
   result:
   - a log entry with a thread id gets its `launched` result, with that
     thread id; it is never launched again;
   - otherwise, with a log entry or none, this machine runs the lookup of
     "Reservation and store sync". A found thread gets `launched`. With
     none, it launches again, as a new attempt, once the last attempt
     began at least 2 minutes ago. A lookup that fails or cannot run gives
     `unknown`.

One server runs per machine (serve.ts) [observed], and the lock also keeps
out a local launch that runs at once.

**On the requester.** Under the per-id lock, the requester records the
path it chose for the id, `mailbox` or `mcp`, in its own launch log. It
does this before it publishes a request or launches. Both paths honour
that record:

- the MCP fallback never launches an id that is logged as `mailbox`;
- no request is written for an id that is logged as `mcp`.

The path of an id never changes.

**Sends.** A send takes the same steps, with `sending` in place of
`launching`, `sent` in place of `launched`, and the attempt's outcome in
place of the thread id. The log keeps each attempt and its outcome.

- **Text.** The deliverer sends the request's message byte for byte, plus
  a last line, `#mailbox:<request id>`.
- **Refused.** A send gives `failed` only after a named error that proves
  no delivery. The result gives the attempt count. The target tries a
  `failed` send again on its next pickups, at most 3 attempts. After that
  it stays `failed`.
- **Named errors.** These `t3 thread send` errors come before the CLI
  calls `t3_thread_send`, or are the server's refusal of that call. A
  thread that waits on exactly one question takes the send as its answer
  through `t3_pending_request` instead (thread.ts:1135-1144); see "What
  mailbox-send shipped" for that path
  (apps/server/src/cli/thread.ts in pingdotgg/t3code) [observed]:
  - no server: "No running T3 Code server uses …"
    (`ThreadServerNotRunningError`, thread.ts:61-69, raised at 268-271);
  - a usage error before the send: not a thread id, an empty message, or
    a thread that waits on more than one question (`ThreadUsageError`,
    thread.ts:304-315, 963-968, 1119-1133);
  - no such tool on the server (`ThreadToolMissingError`, thread.ts:92-101,
    234-236);
  - a refusal of the arguments by the server: "The server refused the
    arguments: …" (`rpcErrorDetail`, thread.ts:205-212, 237) [inferred:
    before delivery]. "The server refused the request: …" is not on this
    list: T3 gives it for any RPC error but invalid parameters, so it
    proves nothing, and it gives `unknown` [observed];
  - the tool's own failure, only when its message names a refusal before
    the send, such as a thread that is not found or a write that is
    denied (`ThreadToolFailedError`, thread.ts:241-243) [inferred: before
    delivery].
- **Uncertain.** Every other error gives `unknown`, and an `unknown` send
  is never sent again. This includes "Could not reach the T3 Code server
  …", which the CLI raises both before and during the call
  (`ThreadServerUnreachableError`, thread.ts:71-80, 230-232, 285-290)
  [observed]. It also includes an unexpected result (thread.ts:215-219,
  240, 245), a timeout, no reply, and a crash after `t3 thread send` and
  before its outcome is in the log.
- **Receipt.** The receiving prompt hook keeps the `#mailbox:` ids it has
  seen, and drops a message whose id it has seen. So a double delivery does
  no harm in a thread that runs the hook.
- **No hook.** Threads that run no hook, such as Codex threads, have no
  receipt check. The same rule holds for them: a send is retried only
  after a named error. A duplicate there needs T3 to deliver a send after
  such an error. [inferred]

**Deadlines and reports.** Every request has a deadline. The target takes
no claim when less than 2 minutes remain before it (see "At most once per
start id"). A request with no claim that is past its deadline, or within
those 2 minutes, gets the target result `expired`. An `expired` result
releases a `start` reservation (see "Reservation and store sync"). Only a
request with no claim can expire. A `launching`, `sending` or
`delivering` claim past its deadline is reported as `unknown`. For a
start, that report means "not resolved yet": the target's lookup still
runs (see "At most once per start id"), and a later `launched` result is
recorded.

A result is final when no step follows it: any state but a claim, and a
`failed` send only after its last attempt.

The requester's own `ledger serve` watches the results of its requests. It
reports the outcome once, at the earlier of two times: a final result
appears, or the deadline plus a grace of 3 minutes passes. The grace is
one pull interval plus pushes. At that time, a claim is reported as
`unknown`, a `failed` send as `failed`, and no result as `expired`. So
`expired` is reported only when no claim exists. The outcome is the thread
id, `denied`, `missing-project`, `failed`, `unknown` or `expired`.

- **Correction.** If a claim still lands after an `expired` report, the
  requester's serve sends one correction report: `unknown`, at once, for
  the operator to decide. It is the only second report allowed.
- **Push latency.** The 2-minute margin and the 3-minute grace need a push
  to land within 5 minutes. A later push is still caught by the
  correction.
- **A requesting thread.** Serve sends the report to that thread on its
  own machine, with a local `t3 thread send`. A report send follows
  "Sends": a refused one is retried, at most 3 attempts, and an uncertain
  one is not sent again.
- **Not delivered.** If the requesting thread is gone, every attempt is
  refused, or a delivery is uncertain, serve keeps the outcome. The task
  is the one the request is about: the started task, the moved task, or
  the task that sent the message.
  - **The requester's host owns the task:** a note in that task's ledger.
    A new task gets the note in its new ledger.
  - **Another host owns it:** a fallback record in the requester's own
    host folder. A report never writes into a task ledger that another
    host owns. The task's page shows the record.
- **No thread.** A requester with no thread, such as a `ledger task start`
  in a terminal, gets the outcome on stdout if it still waits. Otherwise
  it gets the note or the fallback record, as above.
- **The visualiser.** A visualiser start shows the outcome on the page.

**Offline and unreachable machines.** This is the one rule for a machine
that cannot take part. Other sections point here.

- **No mailbox.** A machine may not run `ledger serve`. Only its launchd
  agent is macOS-only: `ledger serve install` and `uninstall` refuse other
  platforms (`onlyOnMacOS`, serve-agent.ts:142-144) [observed]. When serve
  starts taking requests, it writes a `mailbox` field into its own host
  record, with the ledger commit that serves them. It removes the field
  when it stops. A machine without `mailbox` neither takes requests from
  another machine nor writes requests for one, as no server of its own
  would report their results. Ledger reaches it from another machine only
  through "The MCP fallback". A start from outside a session, such as the
  visualiser, cannot reach it. On the same machine, `t3Client` still
  writes the send record of a relayed answer in its own host's folder and
  delivers it at once. That needs neither `mailbox` nor serve (see
  "Relayed answers").
- **A parent and a child on two machines.** A child's questions and wake
  reach a parent on another machine only through the mailbox. So a child
  starts on another machine than its parent's only when both machines
  have `mailbox`. Otherwise it starts only on the parent's machine. The
  pick applies this as a requirement to the parent's machine and to the
  child's target machine (see "Machine").

  This narrows R2: "Start on <x>" for a child is refused when x has no
  `mailbox` and the parent is elsewhere. The refusal reads:

  ```
  <child> cannot start on <x>: its parent <parent> runs on <parent host>,
  and <host without mailbox> has no mailbox. Its questions and its retire
  wake could not reach the parent. Start it on <parent host>.
  ```
- **Offline or stopped.** A target with `mailbox` that is offline, or whose
  server stopped without removing the field, acts on nothing. Each request
  to it shows `expired` after its deadline and the grace (see "Deadlines
  and reports"). Until then a start shows "waiting for <host>".
- **Requester offline.** A requester whose push fails writes no request. A
  start returns `refused`, except in place (below): its `start` block goes
  back to what it was before this start, and nothing launches (see
  "Reservation and store sync"). A message stays a pending message record
  (see "Lost messages").
- **In place.** One start goes on offline: the target is this machine and
  the caller is in place. A push that fails does not refuse it. It goes on
  in place, with the reservation kept local and pushed later. R2 holds
  offline as `ledger go` does today. A start on another machine is still
  refused.
- **A store that is not git.** It has no push. The store's own lock is the
  whole race, also for one that several machines share, which `pushMove`
  supports (see "Reservation and store sync").

**The MCP fallback.** `launchOn` stays for machines without `mailbox`.
(Changed by remote-start-mailbox: a hook start with a runtime mode takes it
on mailbox machines too; see "What remote-start-mailbox shipped".) It
finds the project by root, not by key:

- a project from MCP `t3_project_list` whose root is the checkout;
- otherwise a new project from MCP `t3_project_create` with that root
  (`{title, workspaceRoot}`,
  apps/server/src/mcp/toolkits/project/tools.ts:85-92 in pingdotgg/t3code;
  a registered folder is rejected) [observed].

Its launches take the same per-id lock and write the same launch log as
"At most once per start id", on the requesting machine. Each id's path,
`mailbox` or `mcp`, is recorded in that log first, and it never changes.
So an id never goes both ways (see "On the requester").

The fallback pick still uses the live file's busy-thread counts. From
child 4 on, `launchOn` sends the code-written start line in place of
`relayedGo`. (remote-start-mailbox did this first for every remote start
but a child's and a moved task's: see "What remote-start-mailbox
shipped".)

**Latency.** A request waits up to one pull interval (60 s), plus the
requester's push and the target's push of the result. Its report waits for
the requester's next pull. The watch sees only what a pull brings, so the
pull sets the wait. [inferred]

**Trust.** Write access to the private store is the auth. The mailbox opens
no network port: `ledger serve` stays on 127.0.0.1. The target also refuses
these requests:

- a `start` for a repo key it has no record of, when it cannot clone into
  its `reposFolder` (`missing-project`);
- a `start` whose start id has no live reservation for this host in the
  store (`denied`); one that counts as absent (see "Reservation and store
  sync") is not live;
- a `start` whose first message is not the start line of its reservation
  (`denied`);
- a `move` for a task that is not active on this host (`denied`); the
  `move` request is its own reservation, and a thread it opens gets only
  its `#move:` line;
- a `send` to a thread that no ledger on this host records, as a task's
  thread or a parent's thread (`denied`);
- a relayed answer whose request is not in the parent host's folder, or
  does not name both the parent task and the child task (`denied`).

**Relayed answers.** `t3Client` writes a send request for every relayed
answer, also when the parent and the child are on the same machine:

- **Same machine:** `t3Client` writes it in its own host's folder and
  delivers it at once itself, under the request id's lock (see "At most
  once per start id"). This needs neither `mailbox` nor `ledger serve`.
- **Another machine:** the target's `ledger serve` delivers it.

The deliverer checks the request before it runs `t3 thread send`. The
child's prompt hook matches the answer against the offer and its mailbox
request. The answer counts as relayed from the parent only when:

- the request exists in the store, in the parent host's folder;
- it names the parent task and the child task, and the offer was relayed
  to that parent;
- the text, with T3's note removed (see "T3's note"), equals the
  request's message byte for byte, plus that request's `#mailbox:` line.

**T3's note.** T3 puts one note line, `[T3 Code: …]`, and a blank line
before a message that an agent sent. It adds none when the text starts
with `/` or a skill mention such as `$deploy` (`withMessageSenderNote`
and `LEADING_COMMAND`, packages/contracts/src/orchestrationV2.ts:739 and
746-768) [observed]. A `t3 thread send` from the CLI gets the note "came
through T3 Code's tools", which names no thread [observed]. So a relayed
answer, and a `#start:`, `#wake:` or `#move:` line, can arrive after a
note.

The receiving prompt hook removes exactly one leading `[T3 Code: …]`
line, and the blank line after it, before it matches or compares. Nothing
else may come before the text. The byte-for-byte compare runs on the
rest.

Apart from this removal, Ledger uses T3's note only as a signal that
denies: a prompt that T3 marks as agent-sent is not typed (see "Who the
operator is"). The note is never a source of who sent a message.

**What a forger can do.** A record in the store does not prove who wrote
it:

- A model on the same machine can write records in that host's folders,
  as the host's own ledger does.
- Anyone who can push to the store can write any record. With a
  reservation and a request, they can start a thread on any machine of the
  fleet. They can also send text to any thread that a ledger there records.
- A stale or bypassed pre-push hook is the same class of risk: a host's
  folder then holds whatever any writer put there.

For Claude threads, the control is child 0's send guard (see "Who the
operator is"). Codex threads run no Claude hooks, so they remain the
accepted gap. Ledger stops a model by mistake, not by malice.

**No sender mark.** In pingdotgg/t3code [observed]:

- T3 puts no note on an agent-sent message that starts with `/` or a
  skill mention such as `$deploy` (see "T3's note").
- It stores the sender in `createdBy`, `senderThreadId` and `linkedSender`
  (orchestrationV2.ts:1655-1663). Those fields never reach Claude hooks:
  `makeClaudeUserMessage` sends Claude the text only
  (apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:3622-3656).

So no hook can tell from T3 who sent a slash command. Instead:

- Child 0's send guard stays, for Claude threads.
- Start lines that the mailbox delivers come from `startTask`, never from
  the model. Each carries a start id, and the target sends it only when
  that id matches a reservation.
- Codex threads have no guard (see "What a forger can do").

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
- **go.md's `new:` branch** becomes `ledger task start --new`. A tree
asked for from another project therefore lands in the right repo too.
Promotion takes the checkout from the target's host record, not from a
`- main:` line written on the caller's machine.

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
| `pending` | a launch of this start began less than 2 minutes ago and its thread is not found yet, or other writers moved the block on 3 times; nothing launched; start again later (see "Reservation and store sync") |
| `unknown-start` | the task's last start is `unknown`: its thread lookup failed or could not run; it exits 6, and the operator decides (see "Reservation and store sync") |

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

The target's prompt hook sees `go <slug>@<key> #start:<id>`, after it
removes T3's note (see "T3's note"). It calls `ledger task arrive
<slug>@<key> --start <id>` in code. An in-place start calls it too.

`arrive` does five things:

1. **Resolves the key** against this machine's host record, not as a path.
2. **Finds the reservation.** It pulls until the store holds that start id,
   for at most 30 s. A missing id, or one that counts as absent (see
   "Reservation and store sync"), is refused with a reason.
3. **Starts the task.**
   - **A task:** it promotes a backlog task once, claims it for this
     session, and makes the worktree with packages, as `ledger go` does
     today. The promotion removes the backlog ledger only as it read it.
     The launch may record its thread on the reservation while the
     worktree is made: `launchStart`, or a parent run's `ledger task
     reserve --thread`. So a removal that finds the ledger changed reads
     it once more, and goes on when that is the only change: the same
     start, now `launched`, in the thread this arrival runs in
     (`threadRecordedOn` in `write.ts`). The arrival then marks that
     start arrived with that same thread, as if it had read the ledger
     after the record. Any other change, another thread among them,
     stops the arrival, and it makes nothing.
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
- each T3 project title, from the live file that `ledger dispatch live`
  writes in a session today (`~/.claude/ledger-live.json`). The `t3` CLI
  has no project list, so the titles stay with today's readings.
  [observed]

The hits are merged into a set of repo keys:

- **One key:** it is used. If the only hit is a T3 title and the live file
  lacks a machine, a title there could name another repo. The match is
  then asked, as a one-option question to confirm.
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
| reachability | a host record with `mailbox`; for a machine without one, today's in-session reading, for the MCP fallback |
| projects | the target resolves its own project from the root; T3 titles for "Repo by name" come from the live file |
| load | the active claims per host in the store, which Ledger already keeps; busy thread counts go for mailbox machines, since the `t3` CLI has none; the MCP fallback's pick still uses the live file's counts |
| checkout | each host record's `repos` |
| heavy-task checks | the task's kind and labels |

When the live file has no fresh reading of a machine, the last good
reading of that machine is used, with its time shown, as advice. Each
machine keeps the last good reading of every machine in
`~/.claude/ledger-t3-readings.json`. That file is a local cache, never
shared.

The pick's reasons come in two kinds:

- **Advice:** load, a heavy task, a failed recommendation check, a stale
  reading. The operator can override advice.
- **Requirements:** the machine cannot be reached; for a child, it is not
  the parent's machine, and it or the parent's machine has no `mailbox`
  (both in "Offline and unreachable machines"); the task is active
  elsewhere and cannot move; or a `requires` of the task is not met there.
  A start there is refused with the reason, even when the operator chose
  it.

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
  not typed (see "T3's note"). T3 0.1.15 adds no note to an agent message
  that starts with `/`; a review read this in the T3 binary [observed]. So
  the typed source needs two guards:
  - **A send guard (child 0).** A PreToolUse guard denies any model send or
    launch whose message is a start command: its first line, after T3's
    note is removed, is one. A message that only mentions a start command
    in its text, such as today's retire wake (retire.ts:233), passes.
    Start commands are:
    - `/ledger:go`;
    - `/ledger:task` with `--start`;
    - a `go <slug>` line with a `#start:`, `#wake:` or `#move:` marker;
    - a `move <slug>@<key> #move:` line.

    `startTask`'s own sends pass, because they do not come from the model.
    Other commands, such as `/ledger:deploy` for `--machine`, pass as
    today.

    The guard covers MCP `t3_thread_send` and `t3_thread_launch`, and Bash
    `t3 thread send` and `t3 thread start`. A Bash send whose message comes
    from stdin (`-`) or a heredoc is denied.

    The guard also denies a model send that carries a `#mailbox:` line,
    and any model Bash, Write or Edit into the store clone's `requests/`,
    `results/` and `messages/` folders. Threads that run no Claude hooks,
    such as Codex threads, have no guard. This is an accepted gap (see
    "What a forger can do").
  - **Start lines with a reservation (child 0).** A start line that the
    mailbox delivers comes from `startTask`, not from the model. The target
    sends it only when its start id matches a live reservation.

  Free text such as "start it on the m4" sets nothing. When the operator's
  prompt names a machine or says "here" but is not a command, the prompt
  hook forces the start to ask. The pick does not launch on its own, even
  with `dispatch.auto` on.
- **Widget.** The AskUserQuestion answer to the function's own offer, read
  by the PostToolUse hook from the tool result.
- **Relayed.** An answer from the parent that the offer was relayed to:
  the parent task and its host, recorded in the offer. The parent acts for
  the operator in a tree. On any machine, the answer comes as a send
  record. On the same machine, `t3Client` writes it and delivers it at
  once, with neither `mailbox` nor serve. It counts as relayed only when
  the request exists in the parent host's folder, names the parent task
  and the child task, and the text, with T3's note removed, is the
  request's message byte for byte plus its `#mailbox:<request id>` line
  (see "Relayed answers"). T3's note is no source of who sent it. Any
  other answer does not count.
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
- the parent task and host it was relayed to, if any;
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
the asking thread as a send record. That thread's prompt hook matches it
against the offer and that record: the parent's host, the parent task and
the child task (see "Relayed answers").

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
2. The target runs `t3 project add <root>`. A project already at that root
   counts as success.
3. The thread is launched **by the root path**, which then resolves to the
   root's own project, never to a parent folder's (see "Projects" in "Each
   machine starts its own threads").

Matching by key alone is removed: `isProjectOf` in the remote pick,
`localSite`, and the first-key choice in `setupProject`. The MCP fallback
matches by root too (see "The MCP fallback").

| the target has | then |
|---|---|
| a checkout | `t3 project add <root>`, then `t3 thread start <root>` |
| no checkout | `git clone` into its `reposFolder`, then the same; `arrive` writes the clone into that machine's own host record |

A machine can have two checkouts of one repo. Its host record names one
checkout per repo key, by these rules:

- **Keep.** A key that has a checkout in the stored record keeps it. A
  session that starts in another checkout of the same repo does not
  change it. An active task whose `main` is another checkout does not
  change it either.
- **First value.** A key with no checkout yet gets one from the session's
  checkout or from an active task's `main`. So a fresh machine gets its
  checkouts with no command.
- **Stale.** A stored checkout that no longer exists, or that is no longer
  a checkout of its key (`isCheckoutOf`), counts as none. A first value
  replaces it. A stored key that nothing names stays while its folder
  exists.
- **Who replaces.** Only two writers replace a checkout that is there:
  `arrive` in a clone that the start made, and the operator command
  `ledger hosts checkout <repo> <path>`. A clone by `ledger go` or by a
  start is a first value, so it never replaces a checkout.
- **Aliases.** The check is against the current key alone, not its old
  keys. A checkout whose remote still has an old key counts as stale, and
  `ledger hosts checkout` refuses it. This gap is accepted.

`ledger hosts checkout <repo> [path]` names the repo as `--repo` does: by
its key, an old key, the last part of its key, or its label. Without a
path, it prints this machine's checkout of the repo. With a path, it
refuses a folder that is no main checkout of the repo. Otherwise it sets
the checkout in this machine's record, and the next sync takes it to the
other machines. `--json` gives `repo`, `checkout`, and `changed` for a
set.

`ledger go`, the start and `arrive` find the checkout in one order, with
one function (`checkoutHere`, tasks.ts): the host record's checkout for
the key first, then the task's stored path. A command that passes its cwd
tries it last. An explicit `<slug>@<path>` of another checkout of the repo
resolves to the recorded checkout too. A bare `ledger go <slug>` takes the
recorded checkout, else the checkout it runs in (`checkoutToStart`). It
skips the stored path, which can be another machine's checkout on a
shared disk. `arrive` also takes its cwd when it is a checkout of the
key and neither of the two names a checkout: that is a clone the start
made. Take a session whose cwd is another checkout of the same repo key:

- **For in place:** it is not in place, because `EnterWorktree` accepts only
  worktrees of the session's own checkout. The start opens a thread in the
  recorded checkout instead.
- **For a launched thread:** it is not refused as "another repo".

### Reservation and store sync

Every start reserves before it launches, local starts too. The code is
`tools/ledger/start-reservation.ts`: `reserveStart`, `launchStart` and
`markArrived`.

A parent run's child reserves too. Its hook still launches the child's
thread with the relayed `--here`, so the hook reserves first, through the
hidden `ledger task reserve` (`tools/ledger/child-launch.ts`). So does the
--dispatch of an offer of a child that the run stored, the operator's or
the orchestrator's:

- **`--host <host> --from <thread>@<environment>`** reserves the child for
  the parent run on `<host>`, with the parent link that `--from` names. Its
  caller is `parent-run:<thread>`, which no session or thread is. The block
  goes to `launching`, which git storage pushes before the launch. The
  update that writes the block decides each answer (`reserveStartWithChange`
  with `launchOnce`), not what the run read before it. A block another
  caller holds gives `starting`, and nothing is launched. A live block of
  the run's own also gives `starting`, with `own`, and stays as it is, as
  when two processes of one parent thread reserve the child at once. A
  takeover of an expired block that may have opened a thread, also one of
  the run's own, is undone and refused: the update says what it wrote over
  (a `tookOver` change), and that block is put back (`undoReservation`). A
  takeover that a merge made ends at once, with its id and thread, as the
  push made the remote hold it as the run's (`withdrawReservation`). The
  update first checks that the child is still in the backlog: a go that made
  it active since gives `starting` with its start, or a refusal when it left
  none, and no block is written. Once its block is written and pushed, the
  run reads the parent notes again: a launch of the child that any parent of
  it notes within the hour gives `starting` with `noted`, and the new block
  is dropped.
- **`--thread <id> --from <thread>@<environment>`** records the thread
  the launch opened, as state `launched`. Its checks and its write are one
  store update (`recordOwnThread`), so a thread that another process
  recorded meanwhile is never written over. A block of the run's that
  names another thread, or arrived with none, gives `recorded: false` with
  a `reason`. With no block of the run's there is nothing to record:
  `recorded: false`, no reason. After its own launch, the hook says in the
  child's line that the thread is on no start, with or without a reason.
- **`--drop --from <thread>@<environment>`** drops the block of a launch
  that surely opened no thread. A launch T3 gave no answer to keeps its
  block `launching`.
- **`--parent`** gives the parent to note a launch in, and changes nothing.

`--host`, `--thread` and `--drop` name the parent run by `--from`, and
exit 2 without it. They never read the caller from the thread or session
they run in: a hook's process may lack that thread, and the caller it
read would match no block, so a record would be lost with no error.
`--thread` and `--parent` give the parent as `<slug>@<path>`, which
`ledger notes note --task` reads. A `- parent:` line with no repo names a
task of the child's own repo, so the path is this machine's checkout of
that repo, wherever the command runs; a bare slug would be read in the
repo of the command's folder.

The relayed message names no start id, as `launchRelayedGo` builds it, so
it has no `#start` marker, and no start finds the child's thread by its id. A
launch T3 gave no answer to holds the child while its block is live, 10
minutes. After that, every later parent run's reservation is refused, as
its takeover is undone. Before that refusal reaches the operator, the
hook looks for the thread of that launch by its title, with the mark of
the session that launched it, as `launchOn` looks before a launch
(`foundLaunch`). A thread it finds is recorded on the block and noted in
the parent, as `startHereStop` records one, and the child's line says it
runs. A run in another session, which holds no mark, or a lookup that
finds no thread or fails, leaves the refusal, until a person starts the
child by hand. A hand start on the block's host takes the block over and
looks for its thread by id. When the first thread exists but was never
found, that start opens a second thread.

The child's thread runs `ledger go <slug>@<key> --from <thread>@<environment>`.
That go pulls the store first, as the block may come from another machine.
It arrives on the block only from a T3 thread other than the parent's,
when the block's caller is that parent run and its parent link is
`--from`, and, once the block names a thread, only from that thread. Any
other go waits for the block, as for another caller's. A sync in another
process may bring the block only after that match. So a go whose own start
then gives `starting` matches once more, on the store as it is then, and
arrives on the block when it matches. It pulls no more for that. The
parent run's `--thread` may land while that go makes the worktree; the
go goes on when the thread recorded is its own (see "Arrival on the
target").

Known limits of a parent run's reservation:

- A child that is itself a parent bypasses it: `goStart` hands a task with
  children of its own to `goPicked`, which reads no block, so a go of that
  child goes on in its session while a parent run's block holds it.
- A `--thread` or `--drop` that fails leaves the block `launching`.
  Unless the child's thread arrives on it, every parent run then refuses
  the child once its 10 minutes are over, until a person starts it by
  hand.
- `ledger dispatch pick` and `--host` read a parent line as written. A
  cross-repo line that names another machine's checkout path finds no
  parent on this machine, so once the block's 10 minutes are over they
  miss the launch that parent notes. `ledger tree run` maps such a path to
  this machine's checkout (`mainsHere`).
- One launch of a child reserves nothing before its thread opens: a new
  thread on this machine with a runtime mode, which a `--new-thread` run,
  or the --dispatch of its offer, launches with the relayed `--here` and
  no `--from`. `ledger task start` refuses a runtime mode on this machine,
  and that go names no start id and no parent run, so no block could be
  matched to the thread that arrives. Only the parent note written after
  the launch holds the child until that thread's go reserves it, and
  `ledger go`, which reads no parent note, starts it again. Every other
  launch of a backlog child reserves first: a parent run's, also of an
  offer it stored, through `ledger task reserve`, any other through
  `ledger task start` (see "What remote-start-mailbox shipped"). The
  relayed launch of a task that `/ledger:go --on` moved reserves nothing
  either, but that task is active, not in the backlog.

A start through `startTask` goes through these steps:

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
   `pending`, and the next start resolves the block. When the sync's merge
   turned the start into a takeover of an earlier one, the launch goes on
   with that start's id. Then it runs `t3 thread start --json`, and
   records the thread id with state `launched`. Recording a thread never
   lowers the state: an arrived block only gains the thread id. The first
   message carries `#start:<id>` as a token of its own; a message that
   holds the marker glued to a word gets one appended.
   `--idempotency-key <id>` is passed only when the installed t3 lists it
   in `thread start --help`. An unknown outcome stays `launching`. A
   failed launch drops the block. Only the caller the block names launches
   or drops it, as two takeovers share an id; an arrival matches the id
   alone, as the arriving thread is another caller. For another machine,
   the target launches through the mailbox, and the requester records the
   thread id from the result.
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

   The lookup runs on the machine that launched the thread, as each `t3`
   sees only its own machine's threads: this machine for a local start,
   the target for a mailbox start (see "At most once per start id").

   So no outcome opens two threads, with one known edge: an offline start
   in place whose reservation was never committed can later launch over a
   crashed `launching` block it never saw, as the merge keeps the live
   block. It is the offline case of R2. The guards are the store lock, the
   launch log (see "At most once per start id") and the lookup. The lookup
   only covers a crash before the thread shows up (see child 0 in "Left to
   the children"). The idempotency key stays optional: it is passed only
   when the installed `t3` lists it, and nothing depends on it.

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

A reservation counts as absent only when all three hold:

- it is in state `reserved`;
- it is past its expiry, or the store holds an `expired` result for its
  start id;
- the store holds no claim for its start id, and no result other than
  `expired`.

The shipped check (#308, `isLiveStart` in format.ts) reads the block
alone [observed]; child 0 adds the result records. So a matching
`expired` result alone releases the reservation, even before its expiry.
Whoever reads the reservation next applies this, lazily. `ledger list`
shows "start expired" until the next start, and its `--json` gives
`"startExpired": true`. No process sweeps it.

A start is `unknown` only when the lookup in step 4 fails or cannot run:
zero or one thread may exist. Such a start launches nothing. It stops
with exit 6 and the status `unknown-start`, and tells the operator to
decide. An operator choice may take over an `unknown` start, with a new
start id (see child 1 in "Left to the children").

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

While the parent's thread waits on the children it started, every surface
says which child it waits on (see "A parent shows what it waits on").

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
- **What `own.parent` is for.** Only that check and the legacy form. No
  signal to the parent goes by `own.parent`.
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

The parent's wait also reads it: a child is waited on only while its
`started by` names the parent's own thread and environment (see "A parent
shows what it waits on").

Each sender resolves the address at send time, through the parent slug:

1. the parent's current `- thread:` and `- environment:`, when the parent
   records them;
2. otherwise the thread in `started by`.

A `thread@environment` address names its target host through the host
record whose `environment` matches it (hosts.ts).

The guard in the ledger mod's register.ts tests `from` today before it
returns `startedElsewhereMessage` (mods/ledger/hooks/ledger.ts). It will
test the reservation instead.

### Messages to the parent

There are two kinds: the retire wake and the question relays.

**The retire wake.**

1. When the task has a `started by` line, `ledger task retire` writes a
   `wake` message record in the same store write as the retire. A task
   without one gets no wake. Messages are their own records in the store
   (one file per message, under `messages/`), not lines on the parent. The
   parent's own record may belong to another machine's session, and the
   retire must not change it. A message record sits in its writer's host
   folder, under the one-writer rule (see "Records and their writers"). A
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
3. It writes the wake's acknowledgement: a separate record in its own
   host's folder under `messages/`.

A tree run skips children that are done, so a wake that is delivered twice
is harmless.

**Question relays** send through `t3Client` too, so a relay to a parent on
another machine no longer needs the MCP session.

**Lost messages.** Each message is sent with one message id, so a retry
reuses its send request (see "Requests"):

- **To another machine:** the target retries a `failed` send, at most 3
  attempts. An uncertain delivery gives `unknown`, not a resend (see
  "Sends").
- **On this machine:** `t3Client` delivers at once under the same lock
  and log, with the same rules. Without serve, it makes one attempt and
  returns any outcome other than `sent` to its caller, which shows it to
  the operator. Retries and later reports need serve.
- **Not delivered:** the requester's own `ledger serve` reports `failed`,
  `unknown` or `expired` (see "Deadlines and reports"), and the message
  stays a pending message record. The page shows it until the parent
  acknowledges it.

A waiting parent gets no prompt, so delivery cannot wait for one. A
question also still falls back to the operator's own box, as today.

### A parent shows what it waits on

Decided 2026-12-12 by the operator: the wait shows on every surface, and
its reason is the child's current plan step. Changed 2026-12-13 by the
operator: the parent's T3 thread title is its plain slug again, and the
parent's own reply names what it waits on instead.

While a parent's thread waits on a child's thread, Ledger shows:

```
⏳ waiting for <thread>/<task> doing <reason>
```

- **Derived, never stored.** `waitingOn(parent, tasks, clock)` in
  tools/ledger/waiting.ts computes it. A parent waits on a
  task below it when all of these hold:
  - the task is below the parent: a child, or a task below a child at
    any depth, as `ledger tree run` starts the leaves below a backlog
    child from the parent's thread;
  - the task is active, with a live claim: not expired, not released;
  - the task records its own `- thread:`, not the parent's;
  - the task's `started by` thread and environment match the parent's
    Location thread and environment. A task that the thread of a task
    between them started waits for that thread, not the parent's.

  A retired parent waits on none. Retire, park, release or a stale claim
  end the wait with no write, so no marker can stay behind.
- **`<thread>`.** The task's T3 thread id, without `mcp:`, cut to 8
  characters. Ledger does not know thread titles.
- **`<task>`.** The slug of the task waited on: for a task below a
  backlog child, the leaf's, not the child's.
- **`<reason>`.** `asking a question` while the child has an open question.
  Else its first unfinished plan row, as `step <n>: <text>`. Else its Next
  step. Else its stage. Whitespace is collapsed, and the text is cut to 80
  characters with `…`.
- **Surfaces.**
  - `ledger list`: the wait replaces the next cell.
  - The tree view: a line under the parent's header.
  - `ledger list --json`: each row has `waiting`, a list of waits.
  - `ledger show`: lines after the title.
  - The session-start open-trees report: ` — ⏳ …` after the parent, with
    several waits joined by `; `.
  - The status line: the first wait, then ` +N` for the rest. It reads
    the live tasks, active and backlog, with no git call.
  - The visualiser: a blue chip beside the state pill on board, graph and
    tree cards, from the list rows serve already reads. It adds no card
    state.
  - The parent's own reply: one line per open child, as its last lines,
    at the end of each turn while a child is open (see "The parent's
    reply" below).

  The parent's T3 thread title shows no wait: it is the plain slug.
- **The parent's reply.** The hidden `ledger task waiting [<parent>]`
  prints one line per open child of the parent, by slug
  (`knownOpenChildren` in tools/ledger/waiting.ts). A task the parent
  waits on gets its wait line, as above. A task below the parent that its
  thread started, and that has not claimed its task yet, gets
  `⏳ waiting for <task> to start`. It counts as started by a `launched
  <task> in thread … at <time>` note in the parent's ledger from the last
  hour while it is still in the backlog, as `ledger tree run` counts it,
  or by a `- start:` block whose parent link names the parent's thread
  and environment while that start has neither arrived nor expired. A
  child that is done, parked, retired or never started gets no line, and
  with no open child it prints nothing. `--json` gives `waits` and
  `starting`. It fails while a record below the parent cannot be read,
  as `ledger task title` does. With no slug, it is about the task of the
  worktree it runs in. With `--save` and at least one line, it also makes
  the lines, joined by `; `, the parent's next step, by the write
  `ledger notes next` makes, before it prints them. With no line,
  `--save` writes nothing.

  Before the parent's agent ends a turn with a child open, it runs
  `ledger task waiting <parent> --save`: the turn whose `/ledger:go
  <parent>` starts children, and each turn after a child's question or
  retire wakes its thread. It then ends its reply with the lines printed,
  one per line, as the reply's last lines. A thread that restarts shows
  them on resume, from the saved next step. When it prints nothing, no
  child is open, and the agent sets the parent's real next step with
  `ledger notes next`. The parent run's instructions say so
  (`parentRunInstructions` in mods/ledger-t3/hooks/instructions.ts), and
  so does rule 60. Deploy allows the command (`Bash(ledger task
  waiting:*)` in settings.policy.json). The saved copy is an ordinary
  next-step note: no hook reads it as a wait, so the surfaces above stay
  derived.

  No hook posts the lines into the parent's thread. In T3 0.1.16 every
  `t3_thread_send` starts a turn in the thread it sends to, and answers
  a question open there, so a post would wake the parent, or answer the
  operator's question for them.
- **One source for the title.** `ledger task title --thread <T>
  --environment <E> --json` gives it (`threadTitled` in
  tools/ledger/cli.ts): `slug`, `title`, which is the plain slug, and
  `waits`, the tasks the thread waits on. It names the one live task,
  active or backlog, whose Location records thread T on environment E.
  When no task records them, or more than one does, it gives
  `"slug": null`. It reads the store alone: no archive, no git call per
  task. It fails while a record it needs cannot be read, one it cannot
  open as much as one that is no valid record, as the store's lists
  leave such a record out:
  - a record below that task, as a wait it holds would drop from
    `waits` unseen;
  - any live record, when no readable task records them, as it may be
    the one that does.
- **Who renames the parent's thread.** The ledger-t3 hooks, on both
  sides, to the plain slug `ledger task title` gives. Each asks it about
  the thread, reads the title T3 shows with `t3_thread_read`, and renames
  only when the two differ (`retitle` in mods/ledger-t3/hooks/title.ts). This title work is the
  one writer of the title of a session's own thread whenever the
  session knows that thread (`T3CODE_THREAD_ID`). It renames a thread
  only after fresh reads that worked: a `ledger task title` answer that
  exited 0 with a whole reply, then the title T3 shows. So in T3 the
  session's own title, its task's slug (D43), renames no thread: a
  thread that no one task records keeps its title, and so does every
  thread while no T3 environment is known to ask the store about, as
  when links are off. The title work keeps no copy of the last title, so
  any session sets a stale title right at its next event, whoever wrote
  it. Only a session that knows no thread of its own, as `T3CODE_THREAD_ID`
  is not set, still renames the calling thread once per session and
  title, as before.
  - The parent asks about its own thread and environment: after a
    dispatch launches children, a later `/ledger:go <child> --dispatch`
    included, at each prompt submit and turn end, aborted and armed
    ones included, and where the session takes a task: a `go <slug>`
    claim or EnterWorktree. A backlog parent's thread takes its slug as
    its title at the first of these after `ledger tree run` records the
    thread.
  - The child asks about its `started by` thread: after a claim of the
    task that a mod runs, by `ledger go` or `ledger task go`, `arrive`,
    `start` or `claim`, at each prompt submit and turn end, and after each
    retire, abandon or park in a Bash script, also in a chain of `&&`,
    `;` or `|`, of the task the command names. That task's ledger is
    read before the command runs, since a retire removes it. A claim
    counts by its `--json` answer, and `ledger task claim` also by the
    `claimed <slug>` or `took over <slug> …` line it prints when it exits
    0.
- **What renames nothing.** Each call of the title work gives up after
  5 seconds: the read of `T3CODE_THREAD_ID`, the environment lookup, the
  store read, the read of the session's or the child's ledger, the
  thread read and the rename. A read that fails or gives up renames
  nothing, and the work after it goes on. So does a read of the store
  or of a ledger that exits non-zero, also one killed after it printed
  its answer, and a title read whose answer lacks a slug, or a slug and
  a title. A session whose read of `T3CODE_THREAD_ID` fails cannot tell
  whether it runs in T3, so it renames no thread at all. A rename that
  gives up is not called back: see the known limits.

  The title work runs after the hook returns, one call at a time in each
  session, so no prompt, tool call or turn end waits on it
  (`titleThreadsLater`, `titleOwnThreadLater`, `titleThreadLater` and
  `titleStartedByLater`). Only the read of the ledger of a task a Bash
  script ends runs before the script, as a retire removes it; each of
  its calls gives up after 5 seconds too. This is the one case where
  another session renames a thread (D43 in LLP 0001).

Known limits:

- A child that dies with no hook leaves a stale claim. Its wait stays
  until the claim expires: `claimExpiryMinutes` after its last activity,
  120 by default. The CLI and web surfaces then drop it with no write,
  since they derive it, and so does `ledger task waiting`.
- A child launched over an hour ago that has not claimed its task drops
  out of `ledger task waiting`, as it does out of the running children of
  `ledger tree run`. So does a child whose claim went stale.
- The lines in the parent's reply and its saved next step are as of the
  end of its turn. What a child does after that shows there only at the
  parent's next turn.
- A parent on another machine reads its own copy of the store, which
  shows a child's retire only once it syncs. Until then its `ledger task
  waiting` still names that child.
- A parent that resumes in a new T3 thread loses its waits, because a
  child's `started by` is written once (see "Parent signal: `started by`").
  Its saved next step still names the lines of its last turn.
- A rename that gives up after 5 seconds is not called back, as an MCP
  call cannot be cancelled. It may still land later, also after a newer
  rename of the same thread. The next title work of either side sets the
  title right, as it reads the title T3 shows.
- A task below the parent is told by its repo, which the walk knows by
  the main checkouts that live tasks name. A task whose line names
  another clone of another repo, a checkout that no live task of that
  repo names, is missed, so its wait does not show. The same holds when
  the only record that names such a checkout cannot be read: the walk
  cannot tell it is below the parent, so it does not fail.
- A thread that two live tasks record, as when `go` takes another task
  in a thread whose task stays active, gets no new title. It keeps the
  one it shows until one of the two leaves the live tasks.
- A record that cannot be read at one moment and can be at the next may
  be missed by one read, which then leaves out a wait it holds.

### Moving an active task

When the operator chooses another machine for a task that is active
elsewhere, the task moves first. Only the owning host can push its work:

1. **Request.** `startTask` writes a `move` request (see "Requests"): id,
   task, destination, operator flag and deadline. The request's target is
   the owning host. It does not write onto the task, because another
   machine owns the task. The request record is itself the reservation
   that the "Trust" check needs. The owning host's `ledger serve` takes a
   `delivering` claim, then delivers `move <slug>@<key> #move:<id>` to the
   task's thread, or to a new thread in its project (see "Pickup").
2. **Checks.** When `#move:` arrives, that host's prompt hook runs `ledger
   task move` in code, as today, for the session that got the line. It
   checks the request id in the store first, so prompt text alone cannot
   trigger a move. A live claim of another session refuses the move, and
   the operator gets "Continue there" instead. The claim of the session
   that got the line does not refuse it. `ledger task move` writes the
   final outcome.
3. **Wait.** `startTask` waits for the owner's final result record until
   the move request's deadline plus the reports' grace: 10 and 3 minutes,
   13 minutes in all. The request's deadline stays 10 minutes. That record must match
   the request id and destination, must be the successful outcome of
   `ledger task move`, and its push must have landed. `delivering`,
   `expired` and `denied` do not let it go on. Then `startTask` reserves
   and launches on the destination. Otherwise it returns `refused`, with
   the outcome as its reason: the refusal of `ledger task move`, `denied`,
   `expired`, `unknown` when a claim is the last state (see "Deadlines and
   reports"), or `unsynced`: "moved, waiting to sync; start again once it
   lands". The visualiser shows the move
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
  launched (with a link to the thread), arrived, expired, unknown or
  refused.
- **Copy.** Copy goes in child 5, once the mailbox ships.
- **Waits.** A card of a waiting parent shows its wait beside the state
  pill (see "A parent shows what it waits on").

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
  `approveRelayedHere` and `relayedHereMessage`. (Changed by
  parent-signal: they go in start-anywhere, as the moved-task start and
  the local start with a runtime mode still send `relayedGo`.)
- **The parent link by flag.** `--from` on `ledger go`, and the deletion of
  `started by` in `goTask`. (Changed by parent-signal: `--from` goes in
  parent-run-start. `goTask` already deleted no `started by`.)
- **The offer gate.** `dispatchPicked`, `pickedHere`, `takeDispatch`,
  `orchestratorMayStart` and the `--dispatch` step.
- **Model-run start texts.** `DISPATCH_IN_T3`, `DISPATCH_NEW_THREAD_IN_T3`,
  `childPickMessage`, `askHereMessage`, `childAskHereMessage`,
  `machineCheckFailedMessage` and the `--here` advice.
- **Projects by key.** `localSite`, key-only `isProjectOf` in the remote
  pick, and the first-key choice in `setupProject`. Quick work
  (`launchQuick`) moves to project by root.
- **The launch call sites.** The six call sites of `launchOn` and
  `launchQuick`, and the hooks' MCP launch and send calls, once `t3Client`
  covers them. `launchOn` itself stays as the fallback for machines without
  a mailbox.
- **The printed retire wake.** (Changed by parent-signal: it goes in
  retire-wake-messages.)
- **Copy** in the visualiser, and its own copy of the command format.

What stays:

- `queueInstruction` and `continueTypedGo`, for a typed resume.
- `ledger task new`, for a backlog task.
- `goTask`, as the code behind `arrive`.
- The live file, `~/.claude/ledger-live.json`, and the T3 session hook that
  writes it through `ledger dispatch live`. It gives T3 titles and the MCP
  fallback's readings, which the `t3` CLI cannot list.
- `launchOn`, as the fallback for machines without a mailbox.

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

Build order: 0 and 1 are built in parallel; 0 merges after 1, as its
reservation check reads child 1's `start` block. That block shipped in
#308, so this is met. Then 3, 4, 2 and 5, in that order.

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

A fallback message's producer and its receiver go in the same child. No
child removes text that a later child still sends.

Each remote launch first reads the target's host record. It uses the
mailbox only when the record has `mailbox`, and falls back to the old path
otherwise. So machines with and without the mailbox keep working together.

**0. t3-cli-remote** (new, in this repo; the slug is from when it was a T3
Code change). It delivers the mailbox transport in "Each machine starts
its own threads", and the send guard in "Who the operator is":

- the request and result records, and the `messages/` path with its
  acknowledgement writer;
- the one-writer rule: the allowlist and the pre-push check;
- the send guard: start commands, `#mailbox:` lines, and model writes
  into `requests/`, `results/` and `messages/`;
- `t3Client` for another machine: it writes a request;
- pickup in `ledger serve`, with the checks in "Trust" and the local `t3`
  CLI;
- at most once: the lock, the launch log, the deadline check, the
  fast-forward claim, the restart, the shipped lookup run on the target
  with `unknown` when it fails, and the requester's path record;
- the lock and the launch log in child 1's `t3Client` launch path on this
  machine, added to the shipped `start` block and lookup (#308);
- sends: message ids, `sending`, attempts, the named errors, and the
  receipt check;
- deadlines, `expired`, the grace, and the reports by the requester's
  serve, with the correction, the ledger note and the fallback record;
- the `move` request, which is its own reservation, and its `delivering`
  claim;
- the host record's `mailbox` field.

The clone and `project add` on the target are child 3's.

Child 0 ships as six tasks, each after the one before:

1. **store-mailbox:** the records and their parsers, the allowlist, the
   pre-push check, the host record's `mailbox` field, and the send guard.
   It turns on no writer.
2. **mailbox-start:** the lock, the launch log and the path record; start
   requests from `t3Client`; pickup of a start in `ledger serve`, with
   "Trust", the claim, the restart and the lookup; serve's `mailbox` field.
3. **mailbox-send:** sends, their attempts and named errors, the receipt
   check, and `messages/` with its acknowledgement writer.
4. **mailbox-report-move:** the requester's reports and the republish.
5. **mailbox-move:** the `move` request, its pickup in `ledger serve`,
   `ledger task move --request` and its prompt hook, and the requester's
   wait.
6. **mailbox-switch:** the switch that turns the writers on.

**Rollout.** Child 0 first ships the readers and the send guard: the
allowlist paths for `requests/`, `results/` and `messages/`, the pre-push
check, and the guard. Then it turns on the writers. No writer is turned
on until every host runs the readers and the guard, by its host record's
`ledgerCommit`. An old client that rejects mailbox paths stops the
rollout; it does not fall back.

A session picks up new hooks only after `/ledger:deploy` and a reload.
`ledgerCommit` shows the deployed commit, not the hooks a session runs. So
a session still on old hooks is an accepted gap until it reloads.

Every remote path below that uses the mailbox waits for it. Until it
lands and its writers are on, those paths use the MCP fallback.

**1. task-start-no-relay** (goal rewritten):

- `startTask`, its targets and its result;
- the store-only `createBacklogTask` for `task start --new` and for
  `task new` trees, with `--repo <name>`: shipped for `task new` (#307);
- repo by name: keys, segments, aliases and labels: shipped (#307);
- the reservation, the `start` block, and the store sync: shipped (#308),
  in tools/ledger/start-reservation.ts;
- `ledger task arrive` and the resume path, on the first message with its
  start id and `markArrived`, which shipped (#308);
- the removal of T3's note before the prompt hook matches a line (see
  "T3's note");
- "Where the work runs", with its parent exclusions, and a typed `go` as a
  start;
- public `ledger go` and `ledger task go` through `startTask`;
- `t3Client` on this machine: the module shipped (#308,
  tools/ledger/t3-client.ts); only start-reservation.ts uses it, and
  nothing calls that yet;
- "Hooks add values";
- `createBacklogTask` without the cwd and task.md's tree step with
  `--repo`, which shipped (#307), and go.md's `new:` branch through
  `startTask`;
- go.md's `--new-thread` text, for launches on this machine.

It removes the relayed message only for launches on this machine. Remote
launches keep `launchOn`, `relayedGo` and task.md's `--new-thread` step.

**2. pick-failed-here-loop** (goal rewritten), after 0 for the mailbox
send and the send guard that its relayed answers use, and after 3 and 4.
Every path that used the offer gate goes through `startTask` by then:

- offers, answers and their recovery;
- "Who the operator is", with the start-flag guard and the serve route
  guard, on child 0's send guard;
- free text forcing a question;
- relayed answers on every machine through a mailbox send request: the
  request check, the `#mailbox:<request id>` line, and the at-once local
  delivery;
- per-child results;
- the removal of the offer gate and the model-run texts.

Its test expects "Start here" after a failed check to start, which is R2.
The current test expects a refusal; that is the opposite.

**3. dispatch-one-checkout** (goal rewritten), after 0 (the mailbox, for
remote launches) and 1:

- remote launches through `startTask` and the mailbox, and the `mailbox`
  check with its MCP fallback;
- the MCP fallback's lock and launch log, on the requesting machine;
- the machine inputs, the readings cache, and advice versus requirements,
  `requires` and the `mailbox` rule for a parent and a child included,
  with its refusal;
- T3 titles in repo by name, from the live file, with the confirm rule;
- project by root: `project add`, then a launch by the root path;
- the clone on the target;
- the checkout order;
- quick work by root.

Then it removes `localSite` and task.md's `--new-thread` step. (Changed
by repo-name-titles: the `--new-thread` step stays until `startTask` picks
the machine itself.) It keeps `relayedGo`, which `launchOn` still sends
until child 4. (Changed by remote-start-mailbox: `launchOn` now sends the start line for every
remote start but a child's and a moved task's.) It also fixes the
host record's checkout per repo key: a session's cwd no longer overwrites
it (`thisHostRecord`). Only `arrive` after a clone sets it, and so does an
operator command that names a checkout.

Child 3 ships as six parts, each after the one before:

1. **dispatch-one-checkout:** one checkout per repo key in the host
   record, the checkout order, and `ledger hosts checkout` (see "Project
   and checkout").
2. **dispatch-guard-answer:** the operator's pick in the widget lets
   exactly one `--dispatch` through.
3. **launch-by-root:** `project add`, then a launch by root on every path,
   quick work included. It removes `localSite`, the key-only `isProjectOf`
   and the first-key choice.
4. **pick-inputs:** the machine inputs, the readings cache, advice versus
   requirements, the mailbox rule for a parent and a child, and a hub pick
   that sees every machine that answers.
5. **remote-start-mailbox:** `startTask` to another machine through the
   mailbox, and the clone on the target with its folder and key check. The
   folder it verified is reserved, and `arrive` uses it. Also the MCP
   fallback's lock and log.
6. **repo-name-titles:** T3 titles in repo by name, with the confirm rule.
   It removes task.md's `--new-thread` step. (Changed by repo-name-titles:
   that step stays. Its removal moves to the child where `startTask` picks
   the machine itself; see "What repo-name-titles shipped".)

**4. parent-signal** (new), after 1 and 3; its sends to another machine
use child 0's mailbox. It moves `launchOn`, which stays as the MCP
fallback, to the code-written start line. (remote-start-mailbox did this
first for every remote start but a child's and a moved task's: see "What
remote-start-mailbox shipped".) Then it removes the producer
`relayedGo` together with its receivers: `RELAYED_HERE`,
`approveRelayedHere` and `relayedHereMessage`.

- "Parent run", parent arrival, and who records the parent's thread;
- `launchChild` through `startTask`;
- `started by`: when it is written, its format, when it is cleared, and
  its readers;
- the address at send time;
- the removal of `--from` and the new guard test;
- the PR-watch instruction;
- message records, sends through `t3Client`, the wake, and the serve retry.

(Changed by parent-signal: child 4 ships as four parts, each after the one
before:

1. **parent-signal:** the `started by` format, its readers, the address at
   send time, and the write floor, which stays off.
2. **parent-run-start:** the parent run through `startTask`, the parent's
   arrival records its thread, `--from` goes, and the guard tests the
   reservation. It sets `STARTED_BY_FLOOR`.
3. **retire-wake-messages:** the wake record, the CLI's send, the
   `#wake:` hook, the acknowledgement, the serve retry, and the R4 test.
4. **question-relay-messages:** relays through `t3Client`, their
   acknowledgements, the pending question dropped, and `ledger deploy`
   checks `t3`.

The removal of `RELAYED_HERE`, `approveRelayedHere` and
`relayedHereMessage` moves to start-anywhere, decided by the operator on
2026-12-15. The moved-task start and the local start with a runtime mode
still send `relayedGo`, so its receivers stay until then.)

**5. start-anywhere** (new), after 0 for the `move` request, and after 2,
3 and 4:

- moving an active task through `move` requests: the wait of 13 minutes,
  the deadline plus the grace, and the final result that `ledger task
  move` writes;
- the visualiser's routes and the start states;
- the removal of Copy;
- the removal of `RELAYED_HERE`, `approveRelayedHere` and
  `relayedHereMessage` (added by parent-signal).

### Left to the children

Review raised these points. Each is an acceptance criterion of its child,
not a decision here.

- **Child 0:**
  - the exact fields of requests and results, and who removes done ones;
  - a crash at each step of "At most once per start id" and of "Sends",
    as tests;
  - a session's write of the host record keeps serve's `mailbox` field;
  - how each named error in "Sends" is matched: the CLI prints only the
    error's message (thread.ts:163-168, 197-203), and
    `ThreadToolFailedError` also carries an unexpected result;
  - a `launched` result that lands after an `unknown` report is recorded
    with its thread id, and the operator's decision wins;
  - the requester's serve republishes its own requests whose push failed;
  - the path of a report's fallback record in the requester's host folder;
  - a `t3 thread send` to a thread that waits on exactly one question is
    taken as the answer to that question, not as a new turn
    (pingdotgg/t3code apps/server/src/cli/thread.ts:1104-1145, 1167-1180)
    [observed]; whether the prompt hook then still sees a mailbox send,
    a `#wake:` or a `#move:` line, and what serve does if not. For a
    `#move:` line, shipped in mailbox-move: serve opens a new thread;
  - when a start left `reserved` after `denied`, `missing-project` or a
    failed clone may start again;
  - which requests stay local after a failed push, for the republish;
  - whether a `failed` send with attempts left becomes `expired` at its
    deadline or stays `failed`;
  - a test that `t3Client` and serve never both deliver one same-machine
    relayed answer;
  - the move path when the requester or the owner has no `mailbox`
    (today's in-session path stays for it). Shipped in mailbox-move
    (`moveRoute`);
  - a claim pushed after another reader found the reservation absent: the
    push-latency bound is the only guard today;
  - a move that finishes on the owner after `startTask` returned
    `refused` with reason `unknown`, and the second move request a new
    start then writes. Accepted in mailbox-move, and open for
    start-anywhere (child 5);
  - when the target runs the lookup for its own `launching` claim, and
    how a new attempt fits the request's deadline;
  - how a takeover of an expired mailbox start asks the target for the
    lookup: the takeover keeps the start id, which is also the request id.
    The shipped `launchStart` would run the lookup with the requester's
    own `t3`, which is the wrong machine for a mailbox start;
  - step 7's relaunch has no deadline check like step 3's;
  - the lookup only covers a crash before the thread shows up, and nothing
    depends on the optional idempotency key: whether the lock, the launch
    log and the 2-minute wait cover the rest.
- **Child 1:**
  - Until child 3 ships `project add` by root, child 1's local launch
    keeps today's key-based project lookup. So it never launches by a path
    that could resolve to a parent project.
  - The reservation's push and the re-read after a rejected push. Two
    callers on different store views must not both launch. Shipped
    (#308).
  - A crash between each pair of the reservation states (`reserved`,
    `launching`, `launched`, arrived). Shipped (#308).
  - An operator choice may take over an `unknown` start, with a new start
    id.
  - A launched thread that never arrived gets a fresh `#start:` message.
  - The in-place case and the store that is not git, in "Offline and
    unreachable machines", as tests. Shipped (#308).
- **Child 2:**
  - the offer file's life: expiry, a superseded offer, two answers at once;
  - an answered offer that is finished after a crash.
- **Child 3:**
  - a target folder and repo key checked before a clone;
  - the verified folder reserved with the start, and used by `arrive`.
- **Child 4:**
  - a cross-machine retire, with a wake and a retry, as the R4 test
    (changed by parent-signal: in retire-wake-messages);
  - acknowledgements for questions as well as wakes (changed by
    parent-signal: a wake's in retire-wake-messages, a question's in
    question-relay-messages);
  - a pending question dropped once the operator's box is answered
    (changed by parent-signal: in question-relay-messages);
  - legacy addresses. (Changed by parent-signal: shipped there. Readers
    take both forms, and writers keep the old one until the floor.)
- **Child 5:**
  - a move under every task state in the table;
  - a move that lands on the owner after the wait returned `unknown`
    (see "What mailbox-move shipped");
  - the page following a start id through to arrival, refusal or expiry.
- **Each child** names a check, run before and after, for each R1–R4
  criterion it touches.

### What child 1 shipped

Child 1 landed on 2026-12-12. It made these calls within the decisions
above:

- **This machine only.** `startTask` starts a task only on this machine.
  Remote launches, and a parent run's child, keep the relayed `--here`
  until a later child replaces it. (Changed by remote-start-mailbox: see
  below.) A parent run's child now reserves first, through `ledger task
  reserve`, and its go arrives on that reservation by matching `--from`
  (see "Reservation and store sync").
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

### What store-mailbox shipped

Part 1 of child 0 landed with these calls within the decisions above:

- **Record fields, version 1.** A request holds `version`, `kind`, `id`,
  `from` (host and thread, or null), `to`, `at` and `deadline`. A start
  adds `repo`, `message` and either `root` or `clone` (`url`, `folder`). A
  send adds `thread`, `message`, `task`, `messageId` and an optional
  `relay` (parent and child task). A move adds `task`, `destination` and
  `operator`. A result holds `version`, `id`, `kind`, `host`, `at`, `state`
  and, by state, `attempt`, `thread`, `project`, `check`, `error` or
  `reason`. A message holds `version`, `id`, `kind` (`wake`, `question` or
  `ack`), `task`, `parent` and `revision`; an `ack` names the message it
  acknowledges in `of` and needs no revision.
- **A send's id** is `send-` and the first 20 hex digits of the SHA-256 of
  its task's repo and slug, the thread and the message id.
- **States by kind.** A result's state must be one the LLP's table gives
  its kind; a parser refuses the others. A parser drops fields it does not
  know and refuses any version but 1.
- **The pre-push check knows its host** from the labels ledger writes into
  the hook when it installs or repairs it, the same labels `otherOwner`
  takes as this host's. A merge counts only for what it changes against all
  its parents.
- **The send guard refuses a model's launch after a pick.** `/ledger:go`
  with any arguments is a start command, so the model's own launch of
  `/ledger:go <slug>@<key> --here` is denied; `/ledger:go <slug>
  --dispatch` launches it from code. The guard also covers T3's handoff,
  import and new-thread tools, which carry prompt text, and denies a Bash
  message it cannot read, such as stdin, a heredoc or a variable.
- **Who removes done records** is left to mailbox-report-move.

### What mailbox-start shipped

Part 2 of child 0 made these calls within the decisions above. Every
writer stays behind the `mailboxWriters` setting, off by default, until
part 4 turns it on.

- **The local folder.** `~/.claude/ledger-mailbox/` holds a lock and a
  launch log per id, outside git. The log is append-only, one JSON entry a
  line, flushed with the folder before each append returns. A torn last
  line is ignored; any other bad line stops the id for the operator.
  Its entries:
  - the path record, `mailbox` or `mcp`, set once;
  - an attempt, keyed by the time it began, each at least 1 ms after the
    last;
  - the thread an attempt opened;
  - `dropped`: an attempt that provably never reached `t3`, because its
    claim was refused before the launch;
  - a request push that was tried.
  An attempt also keeps the root it launched in and the SHA-256 of its
  message, and a thread entry keeps the project id. A lookup after a
  crash, local or mailbox, searches the logged root, and an attempt whose
  root or message differs from the start's launches nothing more.
- **Local starts use it too.** `launchStart` takes the lock, logs the
  attempt before it pushes `launching`, and logs the thread before
  `launched`. A logged attempt that is not dropped gets the lookup before
  any new launch. A start id that does not fit a mailbox id, made before
  this part, launches as before with no lock or log. New start ids always
  fit.
- **Records are pushed off HEAD.** A request, a claim and a result are
  each a commit built on the fetched remote tip, with only that record
  changed, pushed with no store lock held. The record enters the local
  clone only after its push landed or may have, with the text the remote
  holds. `syncClone` commits before it fetches, so a record written to the
  clone first would be pushed by any sync, and an offline requester could
  never refuse.
- **A push is refused only on git's word.** A failed push counts as
  refused only when git or the pre-push hook said so and the remote is
  unchanged. Every other failure after a push began is `unknown`.
- **The requester.** `requestStart`, in `t3Client`, records the path
  `mailbox` and a push attempt before it pushes. It returns `refused`, and
  puts the reservation back, only when this push was certainly refused and
  no earlier push of the id was tried. Otherwise a push in doubt gives
  `unknown` and keeps both. A retry sends the same request unchanged.
  With no `mailbox` field on this host or the target, or a request folder
  that is a link, it refuses, but only while no push of the id was ever
  tried. After one, the request may be on the remote, so a missing field
  no longer refuses: the retry pushes the same request again, and a link
  gives `unknown`.
  `checkMcpLaunch` records `mcp` for the fallback and refuses a `mailbox`
  id. It writes only the local log, so it is outside the switch. Neither
  is wired in yet: `startTask` targets only this machine, and `launchOn`
  carries no start id, until later children replace the relayed `--here`.
  (Changed by remote-start-mailbox: `ledger task start --on` calls
  `requestStart`, and the start path uses `claimMcpLaunch` in place of
  `checkMcpLaunch`, which only tests call now; see below.)
- **The pickup.** Serve runs `ledger mailbox pickup` at start and after
  each pull that works, never two at once. For each start request to this
  host with no final result, it takes the lock and reads the log first:
  - an id with a logged attempt or a claim in the store goes to step 7,
    so no refusal is ever written over a possible launch;
  - otherwise it runs Trust, `t3 project add`, the deadline check, then
    log, claim, launch and `launched`.
  A request with a `clone` gets `missing-project` until child 3. (Changed by
  remote-start-mailbox, which clones: see below.) The start
  line must equal the one `startTask` builds for that reservation. The
  deadline is the earlier of the request's deadline and the reservation's
  expiry; a request whose deadline is later is `denied`. The task, its
  reservation and the result are read again under the lock, before the
  claim and before any relaunch. "An active project already exists" from
  `t3 project add` counts as success.
- **A fresh launch needs a `reserved` block.** A `launching` or `launched`
  block takes the thread it names or the lookup finds; otherwise it is
  `unknown`. Such a block already holds the task, and this path launches
  nothing, so its `launched` or `unknown` may also go over no result.
- **The claim checks the reservation where it lands.** The claim reads the
  task's reservation in the same tip commit it builds on, and pushes only
  while that reservation is `reserved`, for this host, with the request's
  id. As the push is fast-forward only, the reservation it checked is the
  one on the remote when the claim lands. A reservation gone by then gives
  no push and no launch.
- **A result is written only over what it may replace.** `expired` and a
  Trust refusal only over no result; `launched` and `unknown` only over
  this host's own claim for the id, or over no result when the log proves
  the attempt. Anything else on the tip is `taken`, and nothing is written.
  After a lost push reply, a push counts as landed only when the record is
  on the tip, and once a push has landed or a branch vanished after a
  push, no later failure reads as not pushed. Only a ref that does not exist counts as an empty remote; a
  ref git cannot read stops the sync, and after a push it is `unknown`. A
  landed record is copied into the clone only over the exact text it
  replaced, so the copy never puts back an older state.
- **Step 7 launches only on its own log.** It first runs the lookup, in
  the logged root. A miss then takes the thread that the task's block for
  this start id names, in any state, `arrived` included; that only records
  a thread and never launches. A claim with no logged attempt, as a forged
  one would be, launches nothing: `unknown` when neither finds a thread. A
  request whose root or message differs from the log gets `unknown`. A
  relaunch first reads the result on the remote tip and stops at a final
  result or another attempt's claim; then reads the reservation on a
  freshly fetched tip and writes `unknown` if it has gone; then runs Trust
  again in full and the deadline check. With less than 2 minutes left it
  writes `unknown`, never `expired`, since a claim may have landed. The
  2-minute wait counts only this host's own logged attempts.
- **The absent rule** applies wherever a reservation is read: `reserveStart`,
  `startTask` and Trust. A `launched` or `unknown` result also holds a
  reservation past its expiry. A `denied`, `failed` or `missing-project`
  result releases it at its expiry; only `expired` releases it early.
- **A takeover elsewhere.** A takeover of an expired start that names
  another host launches nothing and looks for nothing here. The target's
  step 7 resolves it under the same id.
- **Serve's `mailbox` field** is written, committed and pushed when serve
  starts taking requests, and removed the same way when it stops, before
  serve lets go of its own lock. Only a git store with the switch on gets
  it. Serve also runs the pickup after a watched store change. A
  `launched` result carries the project id when `t3 thread start --json`
  gives one. `ledger list` shows a start released by an `expired` result
  as expired.
- **Left to later parts.** The target's `unknown` is final on the target;
  recording a later `launched` is the requester's, in mailbox-report-move.
  A claim takes nothing already on the tip, so mailbox-send needs its own
  re-claim of a `failed` send.

### What mailbox-send shipped

Part 3 of child 0 made these calls within the decisions above. Every
writer stays behind the `mailboxWriters` setting, off by default, until
part 4 turns it on. No caller uses sends yet: the retire wake and the
question relay keep today's path until children 4 and 2 move them.

- **One deliverer.** `deliverSend` delivers one send request, with at most
  one attempt a call, under the request id's lock. The target's pickup and
  `t3Client` on the same machine both call it, so the two share the lock,
  the log and every rule below.
- **The log of a send.** A send's log holds send entries only: each attempt
  with its number and the SHA-256 of the exact text, a `sending` entry
  flushed right before `t3 thread send` runs, and one outcome, `sent`,
  `failed` or `unknown`. An attempt with no `sending` entry never reached
  `t3`, so it becomes `dropped` and does not use up a number. A `sending`
  entry with no outcome gives `unknown`, and nothing is sent again. A
  logged outcome that the remote does not hold yet is pushed from the log,
  with no new attempt.
- **Claims and re-claims.** Attempt 1 claims `sending` over no result.
  Attempt n+1 claims over this host's own `failed` result of attempt n, up
  to 3 attempts. A send outcome replaces only this host's `sending` claim
  of the same attempt. A claim push that may have landed counts as not
  landed: the attempt is `dropped`. If the claim did land, the next call
  takes it over, since the log proves `t3` never ran for it: it is this
  host's `sending` claim, its number is one past the attempts that reached
  `t3`, and its time is that of a dropped attempt. With less than 2
  minutes left, such a claim becomes `failed`, with an error that says
  nothing was sent.
- **Deadline.** With less than 2 minutes left, a send takes no claim. With
  no result and no logged attempt it gets `expired`. A `failed` send with
  attempts left stays `failed` at its deadline; it does not become
  `expired`.
- **Named errors.** `t3 thread send --json` gives `failed` only when the
  whole of stderr, less its trailing newlines, is one of these, with exit
  status 1 [inferred from the CLI source; not run]:
  - `No running T3 Code server uses …. Start T3 Code, then retry.`;
  - `'…' is not a thread id.`, `The message is empty.`, `Thread … is
    waiting on N questions. Answer them in T3 Code.`, for N of 2 or
    more, as T3 raises it only then;
  - `This T3 Code server has no t3_thread_send tool. …` and the same for
    `t3_pending_request`;
  - `The server refused the arguments: …`;
  - the server's refusals before it dispatches: `The thread was not
    found.` or `Thread … was not found.`, and the three access refusals
    (a read-only client, a credential that cannot control threads, one
    without orchestration capabilities).

  A `t3` that cannot be spawned also gives `failed`, since nothing ran.
  Every other outcome is `unknown`, also text after a refusal line. Exit 0
  gives `sent`, with T3's `delivery` when stdout parses.
- **One pending question.** A thread that waits on exactly one question
  takes the send as that question's answer, and the CLI reports
  `delivery: answered`. The result is `sent` with `delivery: answered`; it
  is not sent again. Most such answers reach no prompt hook, so the
  receipt check does not run for them. A question in T3's message mode
  turns the answer into a new message, which the hook does see
  (Orchestrator.ts in pingdotgg/t3code) [observed by review]. How a wake
  or move line that arrived as an answer is reported is part 4's.
- **Trust runs in the deliverer**, after it reads the remote: in full
  before every new attempt, and as a refusal only when the remote holds no
  result and the log no attempt. So a same-machine send is checked as a
  pickup is. A retry also needs the text's SHA-256 to equal the one its
  earlier attempts logged. A retry that fails either check makes no
  attempt and writes nothing: a `failed` result, a dropped attempt's
  missing result, or a held claim stays as it was, and a held claim
  becomes `failed` at the deadline. Every request reaches the deliverer
  from a reader that refuses one whose `from` host is not the host of its
  folder: the pickup's reader, and `pushRequest`, which also refuses such
  a request at this host's own path. A send's thread counts as recorded
  on this host when a task ledger here names it as its thread or in its `started by`
  line, archived tasks included: a child can be the only record of its
  parent's thread. A relayed answer also needs its request in the folder
  of the host that holds the parent's record, a parent line on the child
  that names that parent (slug and repo), and the child's thread as its
  target.
- **Same machine.** `requestSend` writes the request, then delivers at once
  when the target is this machine, only when the request's log holds no
  attempt: retries are serve's. It then returns `tried`, with the last
  outcome that reached `t3` when there is one; when every attempt was
  dropped, nothing was sent, and only serve sends it. Part 4's callers
  handle that case. Its request must land in the store first,
  so the child's check can read it; a same-machine send is not made
  offline. A request for another machine needs the `mailbox` field on both
  host records while no push of the id was tried, as for a start.
- **Messages.** `pushMessage` writes a `wake`, `question` or `ack` record
  in this host's own `messages/` folder; the first write of an id wins.
  `acknowledgeMessage` writes `ack-<id>`, which repeats the task and parent
  of the message it acknowledges; a second one changes nothing.
- **Receipt.** The ledger mod's prompt hook runs the receipt check first,
  before any other prompt rule. It reads only the last line, so T3's note
  line before the text needs no removal. When that line is `#mailbox:<id>`
  with an id of the exact form a send id has, `send-` and 20 lowercase
  hex digits, it runs `ledger mailbox receive <id>`, with a 3-second
  limit. That command creates `~/.claude/ledger-mailbox/received/<id>`
  with an exclusive create, so the
  check and the mark are one step for every session on the host. It makes
  and checks each folder in turn and refuses a link, so the mark never
  lands outside the folder by mistake. An id seen
  before drops the prompt; any failure of the command lets it through, as a
  duplicate costs less than a lost message. The check reads only prompts, so
  it is not behind `mailboxWriters`.
- **Accepted gaps.** A send id does not name its requesting host or its
  relay. So a request in another host's folder, with the same id and text
  and no relay, passes Trust as a plain send. Any store writer may send to
  a thread that a ledger records (see "What a forger can do"), and without
  a relay the child never counts it as a relayed answer, so it gains
  nothing. The receipt checks only the folders ledger makes: a linked
  `~/.claude` is a normal setup. The receipt marks an id before later hooks accept the
  prompt, so a prompt refused after it would drop a resend; a mod loaded
  twice would drop a first delivery. The receipt is a second guard: a send
  is resent only after a named error. Files in `received/` are kept; their
  removal goes with the done records, in mailbox-report-move. The receipt
  allows trailing white space after the `#mailbox:` line; the byte-for-byte
  compare of a relayed answer is child 2's. T3 trims a message's leading
  white space when it decodes it (packages/contracts/src/orchestratorMcp.ts
  in pingdotgg/t3code) [observed by review], so that compare must allow it,
  or the sender must send no leading white space.

### What mailbox-report-move shipped

Part 4 of child 0 is the requesting machine's side. The `move` request went to
its own part, mailbox-move, and the switch that turns the writers on to the
last part, mailbox-switch. Every writer still stays behind `mailboxWriters`.
`ledger mailbox report`, which serve runs after each pickup that worked, runs
the republish, then the reports, then the tidy, in that order, and prints
their lines.

- **The request in the log.** The requester logs a request's exact text
  before its first push, then how the push ended: `landed`, with the text
  the remote holds, or `refused`. A push in doubt adds nothing. An id's
  request never changes: a retry pushes the logged text, and while the
  remote holds another text for the id, that text wins and is logged with a
  line. Only while no push was tried may a new request replace the logged
  one. A request logged after a refusal starts fresh.
- **Republish.** Serve pushes again, byte for byte, each request of this
  machine whose push was tried, neither landed nor refused, before its
  deadline. A refused request stays local and is never pushed: its
  reservation was put back. A request logged `landed`, or logged as removed,
  is never pushed again.
- **A claim serves a live request.** A claim, and any result written over no
  result, is pushed only onto a tip that holds the request it answers. So a
  stale clone never acts on a request the remote no longer holds. A claim
  that landed while its request was there may act once, though the request
  is removed after.
- **Reports.** The watcher reads this machine's launch logs, so a request
  removed from the remote is still known. It reports each request once, at
  the earlier of a final result on the remote or the deadline plus 3
  minutes. The report, with its text and its task, is logged before any
  delivery, and every later step uses only the logged task. A correction
  follows an `expired` report only for a result that shows a claim was
  taken: a claim, `launched`, `sent`, `unknown`, a `failed` send or a move
  outcome. The target's own `expired`, `denied`, `missing-project` or a
  start's `failed` never turns into a false correction. A correction is
  delivered only after its report.
- **The thread of a launched start.** A `launched` result, also one that
  comes after an `unknown` report, records its thread on the start block,
  only while that block holds the start id. A takeover with a new id is the
  operator's decision and wins. A record another host owns gets a line and
  no write.
- **Delivery.** A report goes to the requesting thread as a send to this
  machine, with the message id `report-<id>` or `correction-<id>`. A report
  send is known by a mark in its own log, written before its request, never
  by its message id. Its own result decides. `sent` counts only while the
  sent message is the report's text. A report send that is final and not
  `sent`, or not `sent` by its own deadline plus 3 minutes, goes to the
  fallback. One that ended `unknown` goes too, so a report may show twice
  but is never lost.
- **Fallback.** A task whose record this machine owns gets a note in its
  ledger, `Mailbox report: …`. Any other task, a note that cannot be
  written, and a report with no task or no requesting thread get a record:
  `messages/<host>/report-<id>.json` or `correction-<id>.json`, message
  kind `report`, with the task, the request id, the outcome, the thread
  when there is one, the text, and `at`, when the record was begun. The way
  is logged as begun before it is written. A begun note is written again
  only while no ledger of the task holds its exact text. Nothing reads the
  records yet; the page that shows a start id to its outcome is
  start-anywhere's.
- **Who removes done records.**
  - The requester removes its own request once the report is delivered and
    the outcome came from a final result, or the report is over a day old.
    A start's request waits while its start block still needs the result.
    The removal is logged before it is pushed. A begun removal is checked
    again, result and start block included, on every run before it is
    retried. A removal waits when the tip it would land on holds a result
    the run did not read. A report send's request goes once its report is
    delivered and it is final or past its own deadline plus 3 minutes.
  - The target removes its result once no request for the id is on the
    tip and the result is over a day old, a claim over 7 days. A day
    outlasts every deadline, so a request pushed again before its deadline
    still finds its final result.
  - A launch log is removed only when nothing in it can have reached `t3`
    or the remote, and its newest entry is over 7 days old. Every other
    launch log is kept for good: it is the only guard against a second
    launch or delivery under the same id. A receipt mark goes after 2 days,
    as a send is tried again only within its hour. A report record goes 30
    days after it was written.
- **One fetch a run.** The watcher fetches the remote once and reads every
  result from that tip; each write keeps its own check on the tip it lands
  on.
- **Rollout.** Old code reads the new log entries as broken and stops that
  id. The writers are off until mailbox-switch, which must wait until every
  host's `ledgerCommit` holds this part, and the `report` message kind.

The points of "Left to the children" for child 0, and where each is settled:

| point | settled in |
|---|---|
| fields of requests and results; who removes done ones | store-mailbox; removal here |
| a crash at each step of "At most once" and "Sends" | mailbox-start, mailbox-send; crashes in reports and removal here |
| a session's host record write keeps serve's `mailbox` | mailbox-start |
| how each named error is matched | mailbox-send |
| a `launched` after an `unknown` report, the operator's decision winning | here |
| the requester's republish of requests whose push failed | here |
| the path of a report's fallback record | here: `messages/<host>/report-<id>.json` |
| a send that answers the one question a thread waits on | mailbox-send; a `#move:` line, mailbox-move; a `#wake:` line, parent-signal |
| when a start left `reserved` after a refusal may start again | mailbox-start (the absent rule) |
| which requests stay local after a failed push | here: refused ones |
| a `failed` send with attempts left at its deadline | mailbox-send; reported `failed` at the grace here |
| `t3Client` and serve never both deliver one relayed answer | mailbox-send (one deliverer) |
| the move path with no `mailbox` on a side | mailbox-move |
| a claim pushed after a reader found the reservation absent | mailbox-start (the claim reads the reservation on its tip) |
| a move that finishes after `startTask` returned `unknown` | mailbox-move: accepted; open for start-anywhere |
| the target's lookup for its own claim, and the deadline | mailbox-start |
| a takeover of an expired mailbox start | mailbox-start on the target; re-sending its logged request, start-anywhere |
| step 7's relaunch deadline check | mailbox-start |
| the lookup, the lock, the log and the 2-minute wait | mailbox-start |

### What mailbox-move shipped

Part 5 of child 0 is the `move` request. Its writers stay behind
`mailboxWriters`, which mailbox-switch turns on. No caller writes a move
request yet. Start-anywhere (child 5) is the first.

- **The request.** `requestMove` writes a `move` request. Its id is `move-`
  and 20 random lowercase hex digits. Each request gets a new id, as the
  move before may have moved the task. A move request whose id has another
  form does not read. Its deadline is 10 minutes after its time. A
  request whose deadline is more than 10 minutes plus `CLOCK_SKEW_MS`, 1
  minute, after its time does not read. It is logged and pushed as a
  start request is.
- **The operator flag.** The request carries the operator flag, and so do
  its results and the report records of its requester. Nothing in this
  part acts on it.
- **The route.** `moveRoute` gives the mailbox only when this machine
  writes mailbox records and both host records have `mailbox`. Otherwise
  the move goes in session, as before.
- **Results.** Every move result names its `destination` and its
  `operator` flag, as its request names them. No other result names
  either. A `refused` result must name its reason.
- **Pickup.** Serve takes the request id's lock first, and runs every
  step below under it. It takes a move request with no result in this
  order:
  1. "Trust": the task must be active on this host. Its record names this
     host, or no other. Otherwise the result is `denied`, by the check
     `task`.
  2. The deadline: with less than 2 minutes left, the result is
     `expired`, and serve takes no claim.
  3. Serve logs the attempt.
  4. Serve pushes the `delivering` claim, fast-forward only, onto a tip
     that still holds the request.
  5. Serve delivers exactly `move <slug>@<key> #move:<id>` to the task's
     thread.

  A move with any result, or with a logged attempt, is never delivered
  again. Serve reads the tasks again for each move request. So after a
  move that one pickup delivered, the next request for that task is
  `denied`.
- **A new thread.** Serve opens a new thread in the task's project in
  three cases: the task has no thread; T3 says its thread is not found;
  or T3 took the line as the answer to the one question the thread waited
  on. An answer reaches no prompt hook, so the line must arrive as a
  prompt. Serve adds the project at the task's main checkout first. The
  new thread gets only the move line.
- **A failed delivery.** Any other failed or uncertain delivery writes
  nothing more. The `delivering` claim stays. At the deadline plus the
  grace, the requester reports it as `unknown`.
- **The prompt hook.** The ledger mod's prompt hook removes one T3 note
  and trailing white space first. When the rest is exactly the move line,
  with a slug and a repo key as the store reads them, the hook runs
  `ledger task move --request <id> --session <its session> --json --
  <slug>@<key>` in code, with the long timeout. The `--` keeps a slug
  that begins with a dash an argument. A key that the CLI would read as a
  relative path, such as `.`, is no move line. The hook gives the model
  the outcome as context, and tells it not to run the move itself:
  - a move says where the task went;
  - a refusal written for the requester (the JSON code `move-refused`)
    says that the task was not moved and that the refusal goes back;
  - anything else, a timeout included, says that the outcome is unknown.

  The mod keeps its own copies of t3-note.ts, the move id form, the slug
  form and the repo key check. tests/ledger-mod-receipt.test.ts holds the
  copies the same.
- **`ledger task move --request`.** It moves only for the one request of
  its id to this host, of this task, in its requester's folder. Two
  requests of one id, from two folders, move nothing. This host's claim
  of the id must be `delivering`, with the destination and operator flag
  of that request. It takes the destination from the request. `--to` is
  then optional; when given, it must match. The name `<slug>@<key>` of
  the move line names the task that serve found for the request. A wrong
  id, host or destination, or a request with no such claim, fails and
  writes nothing. So does a run while this machine writes no mailbox
  records.
- **At most once.** The command runs under the request id's lock. It
  waits up to 30 seconds for it, as serve holds the lock while it
  delivers the line. A run that does not get the lock fails, and says
  that the outcome is unknown. Before it moves the task, the command
  logs that the move began. A later run that finds that entry, with the
  claim still the last result, moves nothing. It fails with exit 6 and
  says that the outcome is unknown. The requester then reports `unknown`
  at the deadline plus the grace.
- **Its outcome.** `ledger task move` writes the final result over its
  own claim:
  - Each failure to find the task gives `refused`: a task that is not
    active on this host, that has no checkout here, or whose slug is not
    the request's, and any other failure of the lookup by name. Nothing
    has moved at that point. Its reason is the first line of the failure.
    The command fails as a refusal of the move does, below.
  - A request past its deadline gives `refused`.
  - A task with a live claim of another session gives `refused`. The
    claim of the session that runs the command, which `--session` or
    `CLAUDE_CODE_SESSION_ID` names, does not. The refusal says that the
    task is running there, names the session, and ends "Continue there."
    The check runs before the branch push, and again in the locked update
    of the record after it. So a session that takes the task during the
    push keeps it.
  - Each refusal of the move itself gives `refused`. Its reason is the
    first line of the refusal. The command still fails with the exit code
    of that refusal, and with the JSON code `move-refused` once the
    refused result is on the remote or waits in the clone.
  - A move gives `moved`. A move whose store sync failed gives
    `unsynced`, with the sync error as its reason.
- **A result that waits.** No later run writes the outcome again. So when
  its push fails, the result is committed in the store clone, over this
  host's claim. The next sync pushes it. This happens only where the
  clone holds the claim the command checked, so it never covers a newer
  result. The push, too, replaces only that claim. The result counts as
  kept only once the clone's HEAD holds it; a commit that fails is not
  kept.
- **The wait.** `waitForMove` reads the owner's result on the remote
  until a final one is there. So a `moved` result counts only once its
  push landed. It gives `moved` only for a `moved` result of its id and
  destination. Every other final result gives `refused`, with a reason:
  the refusal's reason, `denied`, `expired`, or, for `unsynced`, "moved,
  waiting to sync; start again once it lands". It waits until the
  deadline plus 3 minutes, 13 minutes in all. Then a claim or a result
  that cannot be read gives `unknown`. No result at all gives `expired`.
- **Reports.** The requester's report gives each move outcome its own
  words. `moved` names the machine the task moved to. `unsynced` reads
  "moved, waiting to sync; start again once it lands". `refused` gives its
  reason.
- **The window.** A move can land on the owner after the wait returned
  `unknown`. This happens when `ledger task move` starts before the
  deadline, and its result lands after the deadline plus the grace. This
  part accepts that window. Start-anywhere must handle such a move, and
  the second move request that a new start then writes.
- **The send guard.** The send guard of ledger-t3 still refuses a model's
  send or launch of a move line (mods/ledger-t3/hooks/start.test.ts)
  [observed]. Serve sends the line itself with `t3 thread send`. No model
  tool call carries it, so the guard does not see it [observed].

The points of "Left to the children" for the move, and where each is
settled:

| point | settled in |
|---|---|
| the `move` request, its own reservation, and its `delivering` claim | here |
| a `#move:` line that a thread takes as the answer to its question | here: a new thread; while the old thread's session holds a live claim, that new thread's move ends in `refused` with "Continue there" |
| the move path when the requester or the owner has no `mailbox` | here: `moveRoute` |
| a move that finishes after `startTask` returned `unknown` | accepted here; open for start-anywhere |

### What mailbox-switch shipped

Part 6 of child 0 is the switch that turns the writers on. It is still
`mailboxWriters` in `~/.claude/ledger-settings.json`, now with three values.

- **The setting.** `true` turns the writers on, with no check. `false` turns
  them off. Without the setting, the writers are on only while every host
  record in the store, as of the last pull, names a `ledgerCommit` that
  contains the floor.
- **The floor.** The floor is 92abf18, `MAILBOX_FLOOR` in
  mailbox-rollout.ts. It is the last change to the mailbox record formats:
  d134c1e changed the launch log, and cde682e added the move request. Older
  code reads those records as broken, and an older pre-push check refuses a
  pull with mailbox paths.
- **Contains the floor.** A commit contains the floor when `git merge-base
  --is-ancestor <floor> <commit>` exits 0 in this machine's ledger checkout;
  exit 1 says it does not. A process keeps those two answers for each
  commit. Any other outcome is asked again on the next check.
- **A commit this checkout lacks.** A host deployed after this machine names
  a commit its checkout does not have yet. So the check runs one quiet
  `git fetch` of the default remote, with a 10-second limit, and looks
  again. Without it, each staggered deploy would turn the mailbox off on
  the other machines until they deploy too. A process fetches at most once
  for each commit; a later unknown commit fetches again. A commit that the
  fetch does not bring, or a fetch that fails, stays unknown.
- **Old hosts.** A host record is old when it names no `ledgerCommit`, or
  one that does not contain the floor, that this checkout does not know, or
  that git could not check. This machine's own record counts too. One old
  host keeps the writers off on this machine. Nothing falls back or writes
  anyway: the rollout stops. A store with no host record keeps them off too.
  A host record file that cannot be read is skipped, as every reader of the
  records skips it; this part accepts that.
- **Why it waits.** `ledger mailbox pickup`, `ledger mailbox report` and
  `ledger task move --request` name each old host and why, such as "the
  mailbox waits for host-b, whose ledger commit abc1234 does not contain
  92abf18". With `false`, they say that `"mailboxWriters"` is off.
- **Serve.** Once it holds its lock, and before it first checks the
  writers, `ledger serve` writes the commit it runs from in this machine's
  record and keeps the rest, so a machine just deployed counts at its new
  commit before a session starts. A second serve, refused the lock, writes
  nothing. It checks the writers at its start, after each pull and after
  each change to the store. Its
  first check, and each change after, writes its `mailbox` field when they
  are on and removes it when they are off, so a field that a serve which
  stopped uncleanly left goes at the next start. After a write or a removal
  that failed, the field may be on the remote or not, so the next check
  writes or removes it again, whatever it finds; a push that failed is
  pushed then too.
  Only while the writers are on does it run the pickup and the reports. So
  a serve that starts while another host is old turns on once that host's
  new record arrives, with no restart.
- **Commit ids only.** A host's `ledgerCommit` counts only as a commit whose
  full id starts with it. A branch or a tag with that hex name resolves to
  some other commit, so it counts as unknown.
- **A gone machine.** A machine that no longer runs keeps its record, so it
  keeps the mailbox off, until `ledger hosts remove <name>` removes it.
- **What it turns on.** No caller sends a request yet; start-anywhere is the
  first. So the switch turns on serve's `mailbox` field, its pickup, the
  reports and the tidy. (Changed by remote-start-mailbox: `ledger task start
  --on` sends start requests; see below.)
- **The accepted gap.** `ledgerCommit` is the deployed commit, not the hooks
  a session runs. A session still on old hooks is a gap until it reloads,
  as "Rollout" accepts.

### What dispatch-one-checkout shipped

Part 1 of child 3 gives each repo key one checkout in this machine's host
record. It also gives `ledger go`, the start and `arrive` one checkout
order.

- **The rule.** `keptRepos` in this-host.ts merges the stored repos with
  the checkouts a write finds. A key keeps its stored checkout. A found
  checkout fills a key with none, and replaces one that is gone or that
  `isCheckoutOf` refuses. A stored key that nothing found stays while its
  folder exists. Only a key whose found checkout differs costs git calls,
  so a session start stays cheap.
- **Who replaces.** Only `addRepoToThisHost` replaces a checkout. Two
  callers use it: `arrive` in a clone, and `ledger hosts checkout`.
  `noteThisHost`, which the session start runs, never replaces one.
- **The clone.** `checkoutForGo` writes its clone as a first value through
  `noteThisHost`. So a clone into a fresh key is in the record at once,
  and a clone never replaces a checkout.
- **Arrival in a clone.** `arrive` takes its cwd when the record and the
  stored path name no checkout here and the cwd is a checkout of the key.
  After the task arrives, it names that clone in the record. (Narrowed by
  remote-start-mailbox for a clone a mailbox start asked for: see below.)
- **The order.** `checkoutHere` tries the host record first, then the
  stored path, then the checkouts the command passes. `checkoutOf` in
  start-task.ts, the start, `arrive`, the mailbox pickup and `ledger go
  --repo` use it. `checkoutToStart`, for a bare `ledger go <slug>`, uses it
  with no stored path, so a stored path that is another machine's
  checkout on a shared disk never wins over the cwd.
- **The command.** `ledger hosts checkout <repo> [path] [--json]` resolves
  the repo with `oneRepoNamed`. It refuses a folder that is no main
  checkout of the key, and a machine with no host label. A machine with no
  record yet gets a whole one.
- **The accepted gap.** The check ignores old keys (see "Aliases" in
  "Project and checkout").

### What launch-by-root shipped

Part 3 of child 3 opens every thread in the project whose root is the
target's checkout, the one its host record names.

- **Project add.** `launchOnce` runs `t3 project add` on the root, under
  the lock of the start id, only when it is about to open a new thread: after
  a thread recorded or logged, and after the lookup, which still looks where
  the last attempt launched. So a thread an earlier attempt opened in a
  project around the root is found, and the add never runs for it. A project
  already at the root counts as added. An add that fails launches nothing:
  it drops the reservation, as a failed start does, and `startTask` refuses
  with t3's error and the checkout. It drops only the block it saw (same
  owner, state and attempt, no thread), with or without the lock: a thread
  another launch recorded during the add stays, and the next try gives it.
  A block dropped or moved on during the lookup gets no add.
- **Picks.** Every pick carries a setup: its `workspaceRoot` is the checkout
  that machine's host record names, else the clone folder (`workspaceOn`).
  The record's checkout is looked up by the current key first, then by each
  alias in order, each in any case. A key that is a path matches only in the
  same case, as two such paths are two folders. One function,
  `checkoutNamedBy` (hosts.ts), does this for the pick and for the start's
  `recordedCheckout`, so both name one checkout; the start still skips it
  when it is stale here. A remote pick no longer carries the id of a
  project of the repo. The pick of this machine carries the setup from its
  own record, or a `problem` when it has no checkout and can clone none.
  `dispatch pick` names the root: `Pick: <host> (in the T3 project at
  <root>)`, with `, cloned there first` when it clones.
- **The hooks.** `localSite` is gone. A child of a parent run picked here,
  quick work picked here and the "Start here" of `--new-thread` build their
  site from the pick's setup. They reach the root's project through MCP, as a
  remote site does: `setupProject` lists the projects and, with none at the
  root, creates one there. The hooks run no `t3` command. A pick with a
  `problem` gives the "no project" message, with that problem as the reason.
  On any run, plain or `--new-thread`, that pick first uses up the
  operator's earlier pick and the offer, so a later `--dispatch` launches
  nothing. Each `/ledger:quick` first drops the quick offer of an earlier
  one, so an answer to the earlier question launches nothing.
- **Offers from before.** An offer stored before picks carried a setup names
  a project of the repo instead. Its launch opens nothing, says to pick
  again, and the offer is not kept.
- **The look.** `isProjectOf` only finds the project whose title, icon and
  favicon a new project copies. It never chooses where a thread launches.
- **By root only.** `setupProject` takes only a project whose root is the
  folder of the setup, a slash at the end aside. A project of the repo at
  another root is another checkout, and is never used. A project of another
  repo at the root still stops the launch. So does a create that T3 answers
  with a project at another folder; the setup removes it unless T3 listed it
  before. T3 must confirm the root of a created project: the read back gives
  it, else the create's answer. A root read back at another folder, or none
  at all, stops the launch, and the project goes the same way.
- **A model's own launch.** Every `--dispatch` approval names its host in
  `setupOn`, so a model's own `t3_thread_launch` after an approval is always
  refused. The refusal tells it to run `/ledger:go <slug> --dispatch`, which
  finds or sets up the project of that checkout first; a "Start here"
  approval is sent to `--here`. A `--dispatch` approval stored before
  `setupOn` counts as no pick: the refusal says to ask the operator again.
- **The mailbox pickup.** A relaunch after a crash runs `t3 project add` on
  the root first, as a fresh launch does, once no thread of the start is
  known. An add that fails there gives `unknown`, not `failed`, as the
  earlier attempt may have opened a thread; on a fresh launch it gives
  `failed`. A move whose task has no thread
  opens its new thread in the checkout `checkoutOf` finds, the host
  record's first; the ledger's `main` is only that order's fallback.
- **The accepted gap.** MCP does not list an archived project. An archived
  project at the root makes `t3_project_create` fail, so the launch fails
  with T3's error. It never opens in a wrong project.

### What pick-inputs shipped

The pick takes every input from the store, T3 and this machine's host
record. Nothing comes from the cwd.

- **Inputs.** The host records give reachability, Xcode lists, memory, disk
  and each machine's checkout. The fleet settings give `dispatch.hosts`,
  `heavyRepos` and `heavyLabels`. The live file gives fresh T3 readings,
  the readings cache gives the last good one, and the store's active
  claims give the load of mailbox machines. The task's record gives its
  repo, labels, `- requires:` line and parent.
- **Reachable by mailbox.** A host record with a `mailbox` is reachable.
  It is never stale, and a missing or unreachable T3 reading never leaves
  it out, as its start goes through the mailbox. (Changed by
  remote-start-mailbox: a hook start with a runtime mode goes over MCP
  there too; see below.)
- **The cache.** `writeLiveData` keeps the last reachable reading of each
  environment in `~/.claude/ledger-t3-readings.json`, with its `readAt`.
  An unreachable reading never replaces it. With no fresh reading, the
  pick uses the cached one, as the advice `no fresh T3 reading; last T3
  reading <readAt>`.
- **Advice and requirements.** A requirement refuses a start there, even
  one the operator chose. Advice only ranks a machine out of the pick.
  `excluded` holds requirements, `{host, reason, kind: 'requirement'}`,
  and `overridable` holds advice, `{pick, reason, kind: 'advice'}`.
  `--on` and `--here` override advice, never a requirement.
- **No machine.** When this machine fails a requirement and no other
  machine is eligible, the pick gives no machine: `{pick: null, reason,
  excluded, overridable}`, the shape the CLI already used for no pick.
  `--on` may still name a machine of `overridable`. With no such machine,
  a child of a parent run gets a line with the requirement, and a plain
  `/ledger:go` goes on to `ledger go`, which refuses with the same rule.
  With one, both name each such machine and its advice, and neither says
  that no machine can. Only the plain `/ledger:go` adds the `--on` the
  operator types to start it there. A child's line in a parent run gives
  none, as a start by `--on` would not link the child to its parent.
- **Accepted gap: a child's plain go.** A plain `/ledger:go` of a child,
  typed outside its parent run, still adds the `--on`. That start is not
  linked to the parent either, as a plain go of a child is not today.
  Linking it is left to parent-signal (child 4).
- **Heavy.** A task is heavy when its repo is in `heavyRepos`, one of its
  labels is in `heavyLabels`, or this machine's checkout of its repo, as
  its host record names it, holds an Xcode project. The operator chose
  this. The cwd never counts.
- **Load.** A mailbox machine's load is its claimed tasks: active records
  whose `- host:` names it, with a live claim. At capacity it is advice,
  `at capacity: <n> claimed tasks of <c>`. Machines on the MCP fallback
  keep their busy-thread count, which only orders them.
- **The parent's machine.** It is the host record whose environment is the
  parent's `- environment:`. A parent with none, or one no record names,
  sets no rule.
- **Active elsewhere.** A task active on another machine is still a
  refusal of the whole pick, as before. The parent's rule does not change
  that.
- **Where the parent's rule is checked.** The pick, for every machine.
  `ledger go`, for a backlog task and for a task a move handed here, before
  anything changes; after a clone the refusal says the clone stays. A
  refused moved task is not stuck: `ledger task move <slug> --to <host>`
  on the machine it arrived at hands it on.
- **The accepted gaps.** A cached reading never expires, and this LLP sets
  no expiry. A machine T3 has not reached for days still shows its last
  reading, with its time as advice.

### What remote-start-mailbox shipped

Part 5 of child 3 starts a task on another machine with no model step
there. That machine's serve clones the repo when it has no checkout.

- **Clone on the target.** The pickup takes a `clone` request only when
  this machine knows no checkout of the repo, and:
  - the folder is, as text, `cloneFolder` of its own `reposFolder` and the
    repo's current key;
  - the url is `cloneUrl` of that key;
  - the folder is absent, or already a checkout of the repo.

  A wrong folder or url is `denied`, by the check `folder` or `url`. No
  remote, a key that is a folder name, a key whose folder would fall
  outside `reposFolder`, a bad `reposFolder` setting, or a folder that
  holds something else gives `missing-project`. When this
  machine knows a checkout, a request that does not name it is `denied`, by
  the check `root`. That checkout launches by its own text, never cloned.
- **The clone.** It runs under the start id's lock, before `project add` and
  the deadline check after it. A failed clone gives `failed`, and removes
  only the empty folders this call made. `ledger go` shares the clone code
  and keeps its messages.
- **The reserved folder.** The start's own mailbox request reserves the
  folder, not a new field in the `- start:` line: the strict START pattern
  of older clients reads a block with a new field as no start. `arrive`
  takes the clone folder only when this host's result for the id is
  `launching`, `launched` or `unknown`, and a request to this host names
  exactly that folder. A session in another folder is refused.
- **`ledger task start --on <host> [--runtime-mode <mode>]`.** It plans the
  start from the store alone. These still refuse it: a task active here
  (with the `ledger task move` advice), a parent thread that runs the
  task's tree, a bad or unmet `- requires:` line, and the mailbox rule for
  a parent and a child. The thread opens at the target's recorded
  checkout, else at the clone `cloneOn` gives. The hidden `--runtime-mode`
  needs `--on` another machine.
- **Two statuses.** `requested`: the start waits in the target's mailbox.
  That path needs no runtime mode, a `mailbox` on both host records, and
  the writers on. `relay`: the calling T3 thread launches the start line
  there over MCP, at the root or clone it names. Outside T3, a start that
  cannot take the mailbox is refused, and the undo rule below says what
  stays reserved.
- **One relay per id.** `claimMcpLaunch` logs the path `mcp` and the relay
  under the start id's lock. Any attempt logged before, dropped ones
  included, gives `taken`, so a second caller gets `starting`.
- **`ledger task drop-start`.** This hidden command drops a relayed start
  that surely opened no thread. It drops only a block still `reserved`,
  whose relay is logged, held by the calling T3 thread.
- **Undo.** A reservation is `fresh`, `tookOver` or `resumed`. A start
  refused before it sent anything undoes only what this run wrote, so a
  resumed block stays. `requestMayBeOut` keeps the reservation once a
  request push was tried and not refused, or when the log cannot tell.
- **Runtime mode.** The operator decided this on 2026-12-14. Every remote
  pick carries a runtime mode, as `dispatch.hosts` requires one, and `t3
  thread start` and `configure` have no flag for it. So a hook start with a
  runtime mode goes by the MCP relay, on mailbox machines too. The mailbox
  path serves starts with no runtime mode until the t3 CLI can set one. So
  far only a start typed at a terminal is one: the visualiser starts no
  task yet.
- **The start line over MCP.** The operator chose this ahead of
  parent-signal. Every remote start but a child's sends the start line that
  code wrote. A child launched with `--from`, and a task that `startOn`
  moved first, keep `relayedGo`: the first until parent-signal, the second
  as `ledger task start` refuses a task active on another machine.
- **The hook.** It drops a reservation only when the project setup failed
  before any launch call; any other failure may hide a thread. Its
  self-launch pass names the session, environment, project, title and the
  message or target, and is taken from memory (`openPasses`, from #331 and
  #333), so only one launch takes it. The launch goes at the relay's root
  or clone. A start-line launch that T3 gives no answer to is marked, and
  looked for before a later start, as main's other launches are; the mark
  keeps the start line, so a found thread is reported with it.
- **R1 across machines.** Before: a remote start sent `/ledger:go
  <slug>@<key> --here`, which needed a model step on the target, and the
  requester held no reservation. After: the test "R1: task start --on
  host-b on host-a opens one thread on host-b whose first message is the
  start line, and its arrival there claims the task, with no other step"
  (tests/ledger-mailbox-start-on.test.ts) runs `task start --on` on host
  A, the pickup on host B and `arriveTask` on B, which claims with no
  model step. That test covers the mailbox path. The hook's MCP relay is
  covered in two parts: mods/ledger-t3/hooks/start.test.ts asserts its launch carries the start
  line, and the same `arriveTask` takes that line on the target. After
  deploy, a hook start from one machine to another must
  open one work thread that arrives holding the claim. go-after-t3-note
  shipped as #332 (513b630): the prompt hook removes T3's note before it
  matches `go … #start:`, so such a thread arrives.
- **Left to the children.** Both points for child 3 are settled here.
- **The accepted gaps.**
  - A forged `--session` naming another thread's id, from another machine,
    can resume a reservation (see "What a forger can do").
  - A model that runs `--on` by hand strands a reservation for up to 10
    minutes.
  - `drop-start` cannot tell the hook from a model in the same thread.
  - A crash after the relay claim gives `starting` until the reservation
    expires.
  - Resending a mailbox start that never arrived is start-anywhere's.
  - A restart compares its root with the logged one by text.
  - Of two requests with one id in two requester folders, the first in
    sort order wins.
  - The pick counts a mailbox machine as reachable with no T3 reading, but
    a hook start to it goes by MCP, as it carries a runtime mode. So such a
    start fails at launch when T3 cannot reach that machine.

### What repo-name-titles shipped

Part 6 of child 3 lets a new task's `--repo` name a T3 project title.

- **What matches.** `ledger task new --repo <name>` and `ledger task start
  --new --repo <name>` also match each T3 project title of a fresh live
  file, ignoring case and only as a whole. A title names the repo of its
  project, by the current key its `repoKey` has through the aliases. It
  names only a repo the ledger knows, as a typed key must be one. A
  project with no title or no repo names nothing. With no fresh live file,
  no title counts. A known key named exactly still wins alone. Otherwise
  the title hits join the key, alias, last segment and label hits. A name
  shaped like an address may still match a title.
- **The confirm rule.** The live file lacks a machine when a host record
  has a T3 environment that the file does not list, or lists as not
  reachable. A project there may have the same title. So when one key is
  matched, only by titles, and the live file lacks a machine, the match is
  confirmed first:
  - `task start --new` gives `asks`, with one question and the key as its
    one option. go.md adds a second option, "None of these", which starts
    nothing.
  - `task new` is refused with exit 1, naming the key. Rerunning with that
    key matches it exactly, so it needs no confirm.

  A host record of a machine that is gone keeps every title-only match
  asking, until `ledger hosts remove` drops that record.
- **Not after `@`.** A `<slug>@<repo>` name, the `@<key>` of the tree
  commands and `ledger go --repo` read no title.
- **task.md's `--new-thread` step stays.** `ledger task start` picks no
  machine without `--on`. The machine pick lives only in the `--new-thread`
  path of the ledger-t3 hook. The operator decided on 2026-12-15 that the
  step goes in the child where `startTask` picks the machine itself.

### What parent-signal shipped

Part 1 of child 4 gives a child one parent signal, and sends to the parent
only by it. Who writes `started by` does not change yet.

- **What is read.** `- started by:` in either form. The new form is
  `<repo key>/<parent slug> <thread>@<environment>`. The old form is
  `<thread>@<environment>`, and its parent slug is the slug of the task's
  `- parent:` line. `parseStartedBy` in tools/ledger/parent-thread.ts reads
  both. `parseThreadAt` stays, for `--from`.
- **The slug check.** `parentSignal` gives a task's signal. A task has none
  when its line does not read, when it has no `- parent:` line, or when
  the line names another parent. The slug must match the parent line's.
- **The repo key check.** It applies only to a new-form line, and only
  when the parent's repo is a key the store knows: one it files ledgers
  under, or an alias. Then the keys must match, each through the aliases.
  The parent's repo is the task's own for a parent line with no main.
  Otherwise it is the key of that main, or the main itself when a lookup
  in the store alone finds none: a repo with no remote goes by its main
  checkout's path. A parent's main on a machine this one is not gives a
  key no store knows, such as the path itself. Then only the slug counts.
  Decided by the coordinator on 2026-12-15.
- **Finding the parent.** A new-form line names the parent's repo, so the
  parent's ledgers are looked up in that repo and its aliases only, by
  slug alone: the main and children a parent records may be another
  machine's paths. A parent of the same slug in another repo never stands
  in for it. An old-form line looks in the parent line's repo, as before.
  Beyond it, only a parent at the line's main counts, not one that only
  lists the child, as that may be a namesake of another tree. With no
  parent found, the address is the thread in `started by`. Decided by the
  coordinator on 2026-12-15.
- **The address rule.** `signalledParent` resolves where a message to the
  parent goes, when it is sent. It is the parent's current `- thread:` and
  `- environment:`, when the parent records a thread. Otherwise it is the
  thread in `started by`. A parent's thread with no environment that is
  the thread in `started by` takes that line's environment. A task with no
  signal has no address.
- **Who reads it.**
  - The question relay: `ledger session --json` gives the session's own
    task `parentAddress`, and `askParent` sends there. Its parent's
    `thread` comes from the same lookup, so the two agree.
  - The retire wake: it still goes only to the thread the parent records
    (`signalledParentThread`), now only for a task with a signal. A parent
    that records no thread gets the hand-back line, as before. The address
    rule reaches the wake in retire-wake-messages. Decided by the
    coordinator on 2026-12-15.
  - The PR-watch instruction: only a child with a signal gets it.
  - The send's "Trust" check: a task vouches for the parent's thread only
    by its signal.
  - The parent's wait: it reads the thread of either form, also on a task
    with no `- parent:` line. It still matches the thread and environment
    against the parent's own, with no slug check.
  - `ledger session --json` gives `startedBy` only for a task with a
    signal, so the T3 titles read only those.
- **The floor.** A writer writes the new form only when every host record
  names a ledger commit that contains `STARTED_BY_FLOOR`. It uses the
  mailbox floor's check (`hostsBelow` in tools/ledger/mailbox-rollout.ts).
  A writer that does not know the parent's key and slug, as with
  `--from`, writes the old form. It reads the host records only for the
  new form, so records it cannot read stop no start that writes the old
  one. `arrive` writes nothing from a reservation's parent link that no
  `started by` value holds. The floor is unset in this part, so every
  writer writes the old form. A host before this part reads the new form
  as no signal, and would send its parent nothing. parent-run-start sets
  the floor. Tests set it with `LEDGER_TEST_STARTED_BY_FLOOR`.
- **What clears it.** `tree remove` deletes it with the parent line and the
  order. Nothing else does.
- **Accepted gaps.**
  - A child with no signal gets no relay, no wake and no PR-watch, though
    its parent records a thread. This includes a child the operator
    started (R3).
  - An old-form line takes its slug from the parent line, so the slug
    check cannot catch it. A line written before this part, on a child
    whose parent line changed by hand, still names the old thread.
  - A task below a backlog child, which `ledger tree run` starts from the
    parent's thread: its reservation's parent link names its own parent,
    the backlog child, with the run's thread (`parentRun` in
    tools/ledger/child-launch.ts). So its line, in either form, names the
    backlog child, and its signal holds. Its questions go to the run's
    thread, as the backlog child records none, and the parent waits on it.
    Its retire hands back to the backlog child, which records no thread,
    until retire-wake-messages.
  - After a retire, the T3 title is redone for the thread in `started by`,
    not for the address.
  - When the reservation's parent link does not read, `arrive` writes the
    `--from` thread instead, as before this part (`arriveAt` in
    tools/ledger/start-task.ts). `--from` goes in parent-run-start.
  - `ledger session`, which the question hook runs on every question,
    still runs git per ledger to find the repo of the parent's main, as
    before this part.
  - Two machines that record one checkout path for different repos can
    make the "Trust" check take the wrong repo for a parent's main. The
    lookup is `storedRepoOf` in tools/ledger/tasks.ts, from before this
    part.
  - The retire wake of an old-form child finds the parent as before this
    part. Beyond the parent line's repo, a namesake that lists the child
    still counts, so the wake can go to the parent of another tree, where
    the relay goes to the thread in `started by`. retire-wake-messages
    moves the wake to the address.
  - A new hook with an old CLI on one machine relays no question, as the
    old `ledger session` gives no `parentAddress`. Deploy installs the
    mods from the checkout whose `bin/ledger` it links, so one deploy
    updates both.
  - A parent line whose main, on this machine, is a folder inside an
    unrelated checkout resolves to that checkout's repo, as `repoKey`
    does before this part. An old-form line may then relay to a namesake
    there, and a new-form line may read as no signal.
  - The floor counts only host records that read (`Hosts.list`), as the
    mailbox floor does. A machine with a broken or missing record does not
    hold it back. Once parent-run-start sets the floor, records that
    cannot be read stop a go after its claim. parent-run-start decides
    both.

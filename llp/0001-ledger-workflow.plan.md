# LLP 0001: Ledger workflow

**Type:** Plan
**Status:** Draft
**Systems:** ledger CLI, ledger plugin, hooks, rules, subagents
**Author:** Christian Falch / Claude
**Date:** 2026-11-19
**Revised:** 2026-11-24
**Related:** LLP 0000

Some decisions are built. Section 14 lists the decisions; none is open.
Section 15 says, for each part, what is built and what is left.

## 1. Goal

The operator and the agent work through tasks with no missed steps. One CLI
tool, `ledger`, owns all task state. A Claude Code plugin exposes the same tool
as `/ledger:` commands, hooks and skills. Rules explain the workflow. Hooks
enforce the parts that must never be skipped.

The agent:

- always knows which task it works on, where that task sits in its tree, and
  what comes next;
- runs every task through plan, tests, code, verification and review, with
  subagents, before it offers a pull request (PR);
- at the end of a task, offers to retire it and to start the next one, or says
  that the tree is done; a child task offers no sibling to start and hands
  back to its parent;
- writes task state only through the tool;
- asks every question with fixed answers in the question widget, and always
  offers a way to stop;
- saves the ledger and clears the session often, so each session stays small.

## 2. Terms

- **Task**: one unit of work with a goal and a ledger. It ships as one PR, or
  as no PR (an investigation, a parent).
- **Ledger**: the task's notes: goal, plan, decisions, constraints, reports,
  open questions, report to the parent, next step. They are part of the task
  record; the Markdown a person or agent reads is a view of it (D29).
- **Task record**: one structured record per task in the store. It holds the
  task's fields and the lists of its ledger (D29).
- **Parent task**: a task whose work is split into child tasks. It has no
  worktree and no PR of its own.
- **Tree**: a root task and all tasks below it. A tree can span repos.
- **State**: where a task is in its life (section 5.1). The tool stores it.
- **Stage**: where an active task is in the build loop (section 5.2). The tool
  stores it.
- **Gate**: a point where the agent stops for the operator's answer.
- **Close**: save the ledger, clear the session and stop. Nothing else changes.
- **Store**: where the tool keeps every ledger, evidence file and the task
  list. Its type (file, SQLite, git) is a setting (section 4).
- **Repo address**: how the store identifies a repo: its remote address, or the
  path of its main checkout when it has no remote (D10).
- **Quick work**: work the operator declares does not need a task (D2).
- **Clear point**: a point where the ledger is saved, the session is cleared,
  and work goes on in a new session (D13).
- **Claim**: the mark that one session works on a task (D5).

## 3. Principles

1. **The tool is the source of truth.** State, stage, plan, decisions and the
   next step are read and written with `ledger`. The agent never infers them
   from conversation.
2. **Hooks enforce; rules explain.** A rule is advice. Anything that must
   never be skipped has a hook that blocks the wrong action and says the right
   command. A hook that fails lets the action through, and the failure is
   logged and reported at the next session start (D11).
3. **The tool proposes; the agent asks.** At each gate the tool prints the
   valid next actions. The agent shows them in the widget. The operator never
   types a command that the agent already knows. The widget is for questions
   with fixed answers. In an open discussion the agent asks in plain text.
4. **Stop is always one choice away.** Every widget at a gate has a Close
   option. The finalize gate's Retire or Keep question has Keep instead,
   which stops just as Close does (D60).
5. **Small context.** The ledger stays under about 4k tokens. Subagent output
   goes into the ledger as a short report, not a transcript. Frequent clear
   points keep each session small
   ([Sessions and clear points](#sessions-and-clear-points)).
6. **The command first; the plugin adds no logic.** Everything the plugin does
   is a `ledger` command that a person can run in a terminal, with the same
   result. The plugin adds widgets, hooks and slash commands around those
   commands, and keeps no task logic or data of its own.

## 4. Storage

All tasks of all repos live in one store on the machine. The store holds:
every ledger (backlog, active and archived), evidence files, and the task list
with parent links, order, state and stage.

**Decision D8 (2026-11-19, revised):** the store holds every task record,
active ones included. No copy of the ledger is kept in the worktree:
`.claude/ledger.md` no longer exists. Hooks, the agent and people read a task
through the tool (`ledger show`; with no slug it finds the task from the
current folder, by the worktree path the store records, D9). Every store type
(file, SQLite, git) keeps active tasks the same way, so the full tree is in one
place and, with the git store, on every machine. The store is always local
(SQLite is a file; the git store keeps a local clone), so reads work offline.
This depends on section 10: the two ship together, or D8 ships after it.

The worktree's `.claude/evidence/` folder stays: agents write evidence files
there during the work, and retire copies it into the archive, as today.

**Decision D29 (2026-11-19):** each task is one structured record. Its fields:
title, kind, state, stage, parent, order, dependencies, claim, PR, repo
address, worktree path and design refs (the LLP numbers the task touches,
D46). Its lists: plan steps, decisions (text, reason, tag,
date), constraints, open questions, step reports, the report to the parent,
general notes, the goal and the next step. Each write command (section 10)
writes one typed item and checks it on write. The task list is a query over
the records, not a separate cache. The Markdown a person or agent reads is a
view the tool renders from the record. How each store type keeps a record is
a technical choice (for example tables in SQLite; one file per task with a
header block of fields for the file and git stores). Existing Markdown ledgers
are converted once with today's parser; text that fits no list goes into
general notes.

**Decision D9 (2026-11-19):** the store records each task's repo and worktree
path. The task list is a view of the store; the tool no longer scans folders
such as `~/repos` and `~/issues` to rebuild it. `ledger store repair` finds tasks
whose recorded folder is gone or moved, and prints the command that fixes each.
`--to <folder>` points the task to a new folder, and `--lost` marks it lost.
A lost task keeps its active record, and its old folder is free for another
task. Only this command searches the disk, with `--search`, in folders the
operator names.

**Decision D10 (2026-11-19):** the store identifies a repo by its remote
address, such as `github.com/chrfalch/ledger`, not by its folder name. The
address is that of `origin`, else of the only remote. Normalize it: drop the
scheme, the user, a `.git` suffix and a trailing slash, and lowercase the whole
address, host and path, because GitHub paths and the default APFS volume ignore
case. It keeps a port that is
not the scheme's default, such as `host:2222/team/app`, so two servers on one
host stay apart. A repo with no such remote, or one whose address names no
host or repo path or has a port that is no number, falls back to the absolute
path of its main checkout. Two checkouts of one repo
share its backlog and archive. A task in a worktree belongs to the checkout that
holds the worktree; each task records its own worktree path (D9). People see a
short label: the address without its host, such as `chrfalch/ledger`, or the
last folder of a path. The store keeps an alias map from old keys to current
ones. `ledger store migrate --repo-ids` converts existing tasks once: it moves
each task filed under a folder name to its repo address, only on the same disk,
by a link at the target and then a removal at the source, which never replaces
a task, and records the folder name as an alias once a task moved there. It
moves nothing it is not sure of. A task whose main checkout is gone or not
known for sure, a task whose name the address already has, and a task on
another disk stay where they are. The command lists each such conflict and
exits 1, and a person fixes it by hand. `ledger store repair` detects a renamed
remote (D9). `ledger store repair --remote <old-key>` moves its tasks the same
way and keeps the old address as an alias. Neither command resolves a saved
main checkout against the folder it runs in: a relative one, such as `.`,
names no checkout, and the task stays with a reason that says so. A saved main
under `~` is read against the home the command runs with.

**Decision D65 (2026-12-04):** a path that a ledger stores, such as a
`- main:`, a parent line or a child line, may come from another machine. The
repo of such a path is that of the live ledgers of its slug that name it as
their main. A `<slug>@<path>`, and a parent or child line that `ledger go`,
`ledger task retire` or a `ledger tree` command reads, keep a path that is a
checkout of that repo here; a path that no such ledger names keeps a checkout
that holds it. Any other path is mapped to this machine's checkout of the
repo. When the ledgers of several repos name the path, the command exits 6.
The command tries these in order:

1. The stored path, if it is a checkout of the repo here.
2. The checkout that this machine's host record (D63) names for the repo.
3. The checkout the command runs in, or the one `--repo` names, if it is a
   checkout of the repo.
4. For a repo with no remote only: the checkout the command runs in, or the
   one `--repo` names, if it also has no remote and has the same folder name.

A child line that maps to no checkout keeps its path, and its child shows as
missing. A `<slug>@<path>` that maps to none exits 6; `ledger go` and
`ledger task retire` only warn for a parent line. Retire still updates a parent
whose ledger the store keeps under exactly the stored path. No disk is searched and no
alias is written. `ledger go` without `--repo` starts a backlog task whose
`- main:` is no checkout of its repo here in the checkout of step 2, when the
host record names one. `ledger task retire` writes this machine's paths in the
`- main:` and parent lines of the archive copy, where they map to a checkout
here.

The tool takes a repo to have had no remote when a ledger of it names its key
as its main checkout. This is a heuristic, not proof: by D10 a repo with two
remotes and no origin gets the same key, so a checkout with the same folder
name can take its task. Recording the fact in each ledger is deferred to task
cross-machine-same-slug-edges. A key that is a path proves nothing alone: a remote that is a folder or a
file:// URL gives one too. A checkout with no remote that files no task of a
slug finds the tasks of other repos with no remote and its folder name, if
their paths hold no git checkout here. A deleted checkout with no remote on this machine also matches:
a new checkout here with the same folder name finds its tasks. When several
such repos have the slug, a command that acts on one task exits 6 and asks for
`--repo`; `ledger go --repo <key>` picks the repo of that key. When
`ledger go` finds no checkout of the task's repo, or of the repo
that `--repo` names, it clones the repo (D66), or exits 3 when it cannot. The messages of `ledger go` and of a
`<slug>@<path>` that maps to no checkout name the repo by its label or the
slug, and do not print the stored path. When `ledger go` starts such a task,
the task's ledger and its parent's child line get this machine's paths.
Reason: the same repo often sits at different paths on different machines.

**Decision D66 (2026-12-05):** when `ledger go <slug>` finds no checkout of
the task's repo on this machine by the steps of D65, it clones the repo. This
holds too for `--repo` with a key, alias or label of a repo that has a live
task of that slug. The clone goes to `<reposFolder>/<repo label>`, under the
`reposFolder` setting, `~/repos` by default. A `host/owner/name` key gives
the label `<owner>/<name>`, and a key that is a path its last folder name. The
address comes from the repo key (D10): a key that is a path is cloned from
that path, and a `host/owner/name` key from `https://<key>.git`. git runs with
no password prompt. A folder already at the target is used when it is a
checkout of the same repo, and exits 3 otherwise. A key whose folder would
fall outside `reposFolder`, such as the path key `/`, exits 3 and makes no
folder. When tasks of more than one such repo share the slug, nothing is
cloned and it exits 6, asking for `--repo <key>`. A failed clone exits 6 with
the end of git's error and removes the folders it made. The host record (D63) then names the new checkout,
and `ledger go` goes on as usual. A repo with no remote exits 3, and the
message names the hosts whose record has a checkout of it. There is no clone
for a task active on another machine, for a key that is a bare folder name
from before D10, or for a `--repo` key that no live task of that slug has.
Reason: the store keeps no remote URL, only the key, so the address is built
from the key. https needs no key on the machine, and git's
`url.<base>.insteadOf` maps it to ssh where that is wanted. A clone fails for
reasons only a person can fix, such as access or the network, so it exits 6
and is never retried.

**Decision D1 (2026-11-19):** the store is a technical setting, outside this
spec. The tool supports Markdown files and SQLite, and GitHub support is in
progress. Every rule in this spec must work the same with each store.

**Decision D63 (2026-12-04):** each machine keeps a record of itself in the
store, one per host: `hosts/<host>.json` in the git clone. The record holds
the host label, the T3 environment or why it has none (D64), the free disk
space in whole GB, its own low-disk warning level in GB, its chip, its
performance cores and its memory in GB, the version of each Xcode it has
(D86), the slug of each of
its active tasks that a session holds a live claim on, the main checkout of each repo it works in by repo key, and
when it was written. A hardware field that cannot be measured is left out.
The record also carries `ledgerCommit`, the short commit of the ledger
checkout the machine runs, so the Machines view shows which machines a deploy
has reached. A commit that git cannot read is left out. A ledger from before
the field drops it when it writes its record again, so the field is complete
only once every machine is deployed.
It can carry `shortName`, the name views of the machines show in place of the
host label (D83).
The session start writes the record after its pull, so
the record costs the pull no time. It runs no extra git call in the store
clone for it. It runs one in the ledger checkout, `git rev-parse --short
HEAD`, for the commit. Closing
the store commits the record, and the push takes it to every machine. It
writes only when there is no record yet, when the host, environment, reason
for no environment, warning level, hardware, Xcode versions, ledger commit, short name, claims or repos changed, when free space
moved by 5 GB or more or came or went, or when the record is more than a day old. The
time of writing alone is never a change. `ledger hosts` lists
every record with its age, and only reads the store. `ledger hosts remove
<name>` removes the record of a machine that is gone. It refuses a host
label of this machine, as the next session start would write that record
again, and a name with no record. No store writes a record
in which the pre-push scan would find a secret, or one that would not read
back, so the earlier record stays, and a migration that meets one stops. A
write that fails goes to the hook failure log, with no part of the record in
it, and never stops the session start. Reason: every write is a commit with git
storage, so a record written at every session start would fill the history
with noise. File and SQLite storage keep the record too, but only git
storage shares it between machines. `ledger dispatch pick` reads the records
to choose a machine for a backlog task (D68). A ledger from before D63
refuses a pull
that holds `hosts/`, as that is outside its allowlist. So every machine must
run a ledger with D63 before any machine pushes a record: deploy them
together.

**Decision D75 (2026-12-07):** the `dispatch` settings (D68) are fleet
settings, kept once in the store for every machine: `fleet/settings.json` in
the git clone, which holds `writtenAt` and `dispatch`. `ledger dispatch pick`
reads them from the store when it holds them, else from the `dispatch` key of
this machine's `~/.claude/ledger-settings.json`, else it uses the defaults.
The store copy replaces the local key whole. `ledger fleet show` prints the
settings in effect and where they came from. `ledger fleet set <key> <value>`
sets one key, a dotted path under `dispatch` such as `hosts.mini.away`, to a
JSON value; `ledger fleet unset <key>` removes one. Both start from the
settings in effect, check the whole result before they write, and write
nothing when it breaks a rule. Both need root mode, so they exit 6 unless the
operator switched it on. An agent changes them only when the operator asks.
`ledger store migrate` copies them only in root mode too, and only into a
store that holds none. Without root mode it copies the rest and prints
`ledger store migrate --fleet-only` with the same `--from`, `--to` and
`--remove-source`, so a `--remove-source` leaves them in the source until that
runs. `--fleet-only` copies the fleet settings alone, in root mode, and no
ledger, so the ledgers copied before do not stop it.
No store writes settings in which the pre-push scan would find a secret.
When two machines changed them before either synced, the sync keeps the copy
with the later `writtenAt`. Reason: these settings concern the whole fleet,
so the operator had to edit the file on every machine, and the copies drifted
apart. A ledger from before D75 refuses a pull that holds `fleet/`, so every
machine must run a ledger with D75 before anyone runs `ledger fleet set` with
git storage.

Every machine that can push to the repository of git storage is trusted to
write `fleet/settings.json`. A pull that fast-forwards takes the remote copy as
it is: nothing checks it on the way in, and a copy that breaks the dispatch
rules fails each read until someone fixes it. In a conflict, the copy with the
later `writtenAt` wins, even a time in the future. Root mode guards only what
the agents on this machine run, not what another machine pushes. Reason: a
machine that can push can already change every ledger in the repository.

On this machine too, root mode is a guardrail against the agents, not a lock.
Only the `ledger` commands check it, and the pre-tool-use hook keeps an agent
from writing the files of the store by hand. The store itself does not check
it, so another program that the same user runs can change the fleet
settings, and git storage pushes that change with its next sync. Reason: such
a program can write the files of the store directly, so a check in the store
would stop nothing.

Known edge cases, accepted:
- Two machines that write the fleet settings with the same `writtenAt`, to
  the millisecond, and change lines far apart merge cleanly in git. The result
  holds both changes, not one copy whole.
- `ledger store migrate` checks that the target holds no fleet settings before
  it copies the ledgers, and writes its copy after them. Settings that another
  session writes to the target in between are overwritten.
- The file store checks that its settings file is no symbolic link, then opens
  it. A link put there in between is followed.
- A lock held for more than 60 seconds can be reclaimed by another writer. A
  write of the fleet settings that stalls that long can then overwrite what
  that writer wrote.

Closing git storage records no sync problem when its commit runs out of time,
hits a network error or waits too long for the clone lock. It only warns, and
the next command commits what is left. Reason: each of these clears by
itself, and the session start's commit of the record shares five seconds with
its pull, so it can run out of time. A recorded problem would show *Ledger
sync needs attention* at each session start until the next sync, though no
person has to act.

**Decision D76 (2026-12-07):** each task has a meter log, kept apart from its
record by repo key and slug: `meter/<repo folder>/<slug>.jsonl` in the git
clone, `~/.claude/ledger-meter/<repo folder>/<slug>.jsonl` with file storage,
and the `meter_events` table with SQLite storage. The log holds raw events,
not totals: a stage call with its outcome, a question the operator was asked,
and a clear point the operator was offered, each with its time. A question
and a clear point also carry the time of the answer, once a hook tells it.
A report counts the time, cost and questions of a task from these events.
Each event names the session that acted, when one is known. The session start
writes nothing to the log. A stage call appends its event only after the store
has committed the stage, so git storage never keeps an event for a stage that
a failed commit left out; this costs git storage a second commit for each
stage call. Hooks add the other events with the hidden command `ledger task
meter question` or `clear-point`, which exits 0 for any command line it takes
and says on stderr why it added nothing. Run without `--task` outside a task
worktree, where a hook has no task, it says why only with `--json`. The hook
meters only a question box of the main session that the operator answered,
or that answered itself while the operator was away; a box the hook denied,
a refused permission prompt or a tool error adds nothing, as the operator was
never asked. A box that offers the clear-point option adds a clear point and
no question, as a report counts the two apart. The hook waits at most 3
seconds for the command, so a slow store never holds up a box. With git
storage a question or clear point is not committed on its own: its line waits
in the clone for the next commit the ledger makes anyway, as a commit for each
question would fill the history as a session-start write would. A `ledger
store pull` refuses a changed clone, so it first sets these waiting logs
aside in a folder under the clone's `.git`, and after the pull writes each
back as the union of its lines and the pulled ones. Only `ledger store pull`
takes back a set-aside log a killed pull left behind, so a `ledger store
sync` before it pushes the log without those lines; no line is lost, as the
next pull adds them back, and `ledger serve` pulls every minute. One
event told twice counts once, and a question counts with the earliest answer told of it. A log only grows: a
sync keeps every line of both sides, and only `ledger store migrate
--remove-source` takes a log out of its store. A migrate also copies an event
appended to the source while it copied, and keeps in the source a log that
holds an event the target lacks. A task that took up a retired slug again with
`--revive` stamps each of its events with the archive copy it revived, so the
events of that copy and of the new task stay apart. A log that cannot be read
is an error, never an empty log, and no store reads or writes a log through a
symbolic link. Reason: a report needs each task's time, cost and questions;
kept apart from the record, the log leaves the record as an older ledger reads
it, and no start, retire or move of a task touches it. With git storage every
write is a commit, so a write at every session start would fill the history
with noise, as D63 found. A ledger from before D76 refuses a pull that holds
`meter/`, as that is outside its allowlist. So every machine must run a ledger
with D76 before any machine pushes a meter log: deploy them together, as for
`hosts/` in D63.
The log also holds one session event for each session that worked in the
task's folder. At the end of each turn of the main session the hook runs the
hidden command `ledger task meter session`, which finds the task by the
session's folder, as for a question. The hook runs it once for each session
and folder. It runs it again at the next turn end after a failed write, a
failed start or a timeout, but not for a folder with no task. Told again, the
event counts once, at the time first told. So a session that started in
another folder and entered the worktree later, with EnterWorktree or `go
<slug>`, is still a session of the task, also when it asked no question. A
session that works in two task folders is a session of both tasks, so each
counts its whole cost. The event carries no tokens or cost: these still come from the transcripts (D77).
Known windows: an event appended to the source after a migrate read it the
second time stays in the source until the next migrate copies it. With
`--remove-source`, the migrate prints a "kept" line for that log. Some races and edge cases are known and
left for later work: a migrate that takes back its copy while another command
appends to the target, a log replaced between its check and its commit, edge
cases of the revived stamp, a repo key that moves on another machine, and a
folder above a log swapped for a symbolic link.

**Accepted risks of the meter log (D76).** Each is rare, and closing it costs
more than it saves:

- A migrate that stops takes back the events it appended to the target. It can
  also take back an event another writer appended to the same log during the
  copy. Only a second migrate, or a command whose storage setting names the
  target, writes there then. Closing it needs a compare-and-swap on the log.
- A task revived, discarded and revived again stamps its events with the same
  archive copy name, so the second task's meter shows the events of both. It
  needs a discarded task that had meter events. A fix needs a stamp of its own
  for each revive, which changes the event format.
- With file storage, a folder above a log swapped for a symbolic link between
  the check and the open is not caught. Node has no `openat` to close it, and
  only the same local user can make the swap.
- A process killed between a stage's commit and its meter append loses that
  stage event without a word. An append that fails and returns is already
  printed as a warning.
- A meter line with fields only a newer ledger knows is not copied by a
  migrate. It stays in the source log, which the migrate then keeps.

A migrate whose copy is checked but whose switch of the setting fails says the
copy is complete and the source untouched, and asks to set `storage` to the
target by hand.

**Decision D77 (2026-12-07):** `ledger report` counts each task's cost and
time from Claude Code transcripts, and its questions from the meter log
(D76). A task's sessions are those its meter names. A session no meter names
goes to the task whose worktree is the longest folder that holds the
session's first working folder, so the main checkout does not count a
worktree's session twice. Each session counts with the subagent runs it
started. Cost is in USD: every message is priced once, by its message id, from
its input, output, cache read and cache write tokens, at a fixed table of
prices per model, taken from the Claude API price list on the date in
`defaults.pricesAsOf`. The table and the cache write factors are in
`tools/models.json` (LLP 0006), not in `tools/ledger/cost.ts`. A retired
model keeps its price. A cache write costs 1.25 times the input price when
it lives 5 minutes and twice the input price when it lives an hour. A model
with no price has its tokens counted and no cost. A Haiku message whose prompt holds more
than 100,000 tokens costs five times every rate. Agent time is a main session's time in
the window less its operator wait. The operator wait runs from each question
box to its answer, and from the end of a turn to the next message the
operator typed; time two waits share counts once. A subagent's messages
never end a turn or start a wait. A task whose meter holds no question or
clear point counts its question boxes from the transcripts and leaves its
clear points unknown. A task whose meter holds one also adds the question
boxes of the sessions in its worktree that its meter does not name, and the
report marks that source `meter+worktree`. A
lane is an agent type and a model; the main session is the orchestrator's
lane. Codex runs leave no Claude transcript and are not counted. Reason:
the transcripts already hold every token and time, so storing totals would
copy them, and events with times let the report change its definitions later
without new data.

## 5. Task model

### 5.1 States

| State | Meaning | Next states |
|---|---|---|
| backlog | Defined, not started. No worktree. | active, retired |
| active | Work in progress in a worktree. | parked, lost, blocked, waiting, done |
| parked | Stopped on purpose, with a date and a reason. | active |
| lost | Its worktree folder is gone, marked by `ledger store repair` (D9). | active (pointed to a new folder), retired (today `ledger task retire` still needs `--force` for a lost task) |
| blocked | Cannot continue: waits for an operator answer or another task. Names what it waits for. | active |
| waiting | PR open; waits for checks, review or merge. | active (fixes needed), done |
| done | PR merged, or no PR and the goal is met. | retired |
| retired | Ledger archived, worktree and branch removed. | — |

A parent task's state follows its children: active while any child is not
retired; done when all children are retired.

A parent task has no worktree, so its stored status stays backlog. Its shown
state is derived, for display only. An open child is one that is neither
retired nor lost. A started child is an open child that is not in the backlog.
A backlog parent with at least one started child shows as `in progress (S of O
open children started)`, or `(1 of 1 open child started)` for one open child.
`ledger list`, `ledger tree show` and the open trees of the session start show
it. The JSON of `ledger list` and `ledger tree show` keeps `status` and
`place`, and adds
`"progress": {"state": "in-progress", "started": S, "open": O}`. Any other
parent shows its stored status, with no `progress` field.

**A backlog task of a repo that is gone.** `ledger task retire <slug> --repo
<repo>` retires a backlog task of the repo `--repo` names, by its key, an alias
or its label, from any folder. It needs no checkout of that repo and runs no git
or gh. It archives the ledger under the repo's key and marks it retired in its
parent, both found by repo key. It refuses an active task; one whose worktree
is gone is marked lost first (D9).

**How the state is stored (D7).** The location of the ledger still decides the
three basic states: backlog (in the store's backlog), active (in a worktree)
and retired (in the archive). A `- status:` line in the ledger holds the detail
inside active: active, parked, blocked, waiting or done. Only the tool writes
it. The status line is not kept in the task list alone, because the tool can
rebuild the task list from the ledgers.

When a task names its PR, the tool checks the line against GitHub. A waiting
task whose PR is merged becomes done, and the tool offers to finalize it.

**A task with no PR (D15).** The agent never marks it done alone. When the
last stage passes, it asks: *Goal met / Not yet / Close*. Goal met makes the
task done.

### 5.2 Stages of an active task

| Stage | Work | Who | Gate at the end |
|---|---|---|---|
| plan | Investigate, write the plan and the acceptance criteria | orchestrator, `researcher` | **Plan approval** |
| red | Write tests for the criteria and see them fail | implementer | — |
| build | Make the tests pass | implementer (lane per routing rule) | — |
| verify | Full test suite and type check; confirm a non-zero test count | `runner` | — |
| review | Review against the spec and criteria | `reviewer` (+ `astra-reviewer` on critical work) | — |
| pr | Offer the PR | orchestrator | **PR approval** |

**Task kinds (D14).** A task has a kind, set when it is made
(`ledger task new --kind <kind>`, default `code`). The kind says which stages
apply, so no stage is skipped by hand:

| Kind | Stages | PR |
|---|---|---|
| code | plan, red, build, verify, review, pr | yes |
| docs | plan, build, review, pr | yes |
| investigation | plan, investigate, report, review | optional |

A code task that cannot have a test for one change still records why:
`ledger notes stage red --skip "<reason>"`.

### 5.3 Child order

A parent lists its children in order. A child may name the siblings it depends
on. The next child is the first one in order whose dependencies are done.
Stacked PRs use the same dependency field.

A dependency may name a task in another repo, by repo address and slug (D10,
D16). The tool reads its state from the store like any other task. A
dependency written before that repo's remote was renamed keeps the old
address. Once `ledger store repair --remote` records the old address as an
alias of the new one, the dependency names the same task. So `ledger tree
depends` counts a task named by an old address of its own repo as itself,
refuses a cycle through such a dependency, and keeps one dependency where an
old address and the new one name the same task.

Children with no dependency between them may run at the same time. `ledger
tree ready <parent>` lists every backlog child whose dependencies are retired
or done, in order, and each child already running. It only reads. It works
outside T3. In T3, `/ledger:go <parent>` chooses what to start the same way
(D71).

### 5.4 Claims

A task is claimed by one session when the session starts work on it: at the
`go <slug>` prompt that starts each session in a task. Another session that
tries to start the same task gets a warning and a question with three
options:

- **Take over** ends the other session's claim, and this session continues
  the task.
- **Pick another task** lists the repo's tasks and asks which one to continue.
- **Stop** changes nothing.

The model may take over only the held task, right after the operator picks
"Take over" for it. The claim ends at close, park, retire and session end. In a
T3 thread, every run ends its process and the next run resumes the session, so
there only a `/clear` ends the claim with the session; otherwise it lasts until
release, park, an armed switch or its expiry.

The claim is a line under `## Location` in the task's ledger:
`- claim: session <id> since <iso>, active <iso>`. The claim is taken once,
at `go <slug>`. After that, each finished turn counts as activity and
refreshes the `active` time, at most every 15 minutes. Claiming the task
again as its owner also refreshes it. Activity and release act on every claim
the session holds in the repo, however it took each one.

**Expiry (D17).** A claim whose session shows no activity for a set time ends
by itself. The time is the setting `claimExpiryMinutes` in
`~/.claude/ledger-settings.json`, with a default of two hours. A later session
then takes the task with no warning. This covers a session that crashed or was
closed without `/ledger:close`.

### 5.5 Labels

**Decision D53 (2026-11-27):** a task may carry labels, such as `sdk-59`, so
the operator can group tasks across trees and repos. A label is 1 to 40
lowercase letters, digits, dots, underscores and hyphens, and starts with a
letter or digit; the tool lowers and trims what it is given, drops repeats,
and refuses anything else with nothing written. The labels are a line under
`## Location`, `- labels: a, b`, in the order they were added, and the line is
left out for none. `ledger task new --label <l>` (repeatable) and
`ledger notes label add|remove <l...>` set them; removing a label the task
lacks fails.

Each label has one colour in the whole store, so it looks the same in every
listing and on every machine. The registry maps each label to a palette index
and the time a task first got it. The first time a label is added to a task,
it gets the palette colour that the fewest labels have, the lowest index on a
tie, and keeps it; removing a label leaves its colour registered. Reading a
list never writes the registry: a label missing from it, as one whose ledger
reached this machine before its entry did, is shown in the colour a hash of
its name gives. The palette has ten colours. Each has a 256-colour and a
true-colour code for a terminal, and a square drawn only from 🟦 🟪 🟧 🟫 ⬜ ⬛,
never 🟩 🟥 🟨, which mark results (`rules/20-writing.md`). So the ten
terminal colours map onto six squares, and the pairs 0 and 6, 1 and 7, 2 and
8, and 3 and 9 look alike outside a terminal.

`ledger list`, `task archive`, `tree show` and `worktrees` show a task's
labels after its name: in colour when stdout is a terminal and `NO_COLOR` is
unset, else as `<square> <label>`. The session-start report goes to the
model, so it always uses the squares. Each of those listings takes a
repeatable `--label <l>`, which keeps only the tasks that carry every label
named; `tree show` keeps the parent row and filters its children. The plugin
commands pass `--label` through unchanged (principle 6).

**Decision D54 (2026-11-29):** a tree carries its parent's labels, so
`--label` on a tree finds every part of it. `ledger tree add` gives the child,
and each of its live descendants, every label of the parent it lacks, after
its own. `ledger notes label add|remove` on a task does the same to each live
descendant, active or backlog, in any repo; an archived or retired task is
left alone. Remove still fails, with nothing written, when the named task
lacks the label; a descendant that lacks it is skipped. `ledger tree remove`
changes no labels, because no record says which labels were inherited. A
descendant on another machine is never written. It is named under `skipped`,
with the reason `elsewhere`, only when its copy here shows its labels would
change. The JSON fields `added`, `descendants` and `skipped` are left out when
empty. An agent changes labels only when the operator asks; the naming
guidance is in `rules/50-labels.md`, and the CLI checks only the characters.

On git storage, the registry is one file a label, `labels/<label>.json` in
the clone, committed and pushed with the ledgers. Two machines can each give a
label its first colour before either syncs. The sync then meets two versions
of one file, and keeps the entry with the earlier first use, the lower colour
on a tie, so no person has to merge it. Reason: with one file a label, two
machines only ever meet on a label both first used, and choosing one whole
entry is a merge with no text to join.

### 5.6 Autonomy

**Decision D59 (2026-12-02):** a task may carry an autonomy level. It is a
line under `## Location`, `- autonomy: <level>`, set with
`ledger notes autonomy <level>`. The levels are `ask`, `commit`, `push` and
`pr`. A task without the line is unset, which asks as `ask` does.
`ledger notes check` names any other value. Changed 2026-12-08: `ask` is now
stored like every other level, so an explicit `ask` is told apart from no
level. The operator picks the level at plan approval (section 11, step 3). The level applies only at stage
`pr`, and only when the last line of verify and of review is a pass, or of
review alone for a docs task. A skipped stage does not count. An investigation task has no `pr` stage, so its level never applies.
Otherwise an agent changes the level only when the operator asks, as with labels.
Section 11 says what the pr gate does with it.

## 6. When a task is required

A task is required before the agent edits files, unless the operator says the
work is quick.

**Decision D2 (2026-11-19):** the operator declares quick work in plain words,
for example "this is a quick one" or "no task required for this". Then the
agent may edit files with no task. Nothing is blocked.

When quick work grows, the agent reminds the operator and offers to make a task
for it, with a goal written from the conversation. Signs of growth: a plan is
needed, more than two files change, or the work runs past a few exchanges.

Without such a statement, the agent offers to make a task before its first
edit.

The agent runs `/ledger:quick <request>` for quick work. Without an add-on,
the work happens in this session. In T3, it runs in a new thread on the
picked machine (D81).

## 7. The lifecycle

Each step names the command the tool provides and the widget the agent shows.
Every widget also has **Close**.

1. **Create.** `ledger task new <slug> --goal … [--parent <slug>] [--after <slug>]`.
   A split plan makes the parent first, then each child, in order. In a repo
   with an `llp/` folder, the agent reads the document titles, picks the LLPs
   the task touches and passes their numbers with `--design-refs`; with none,
   the record says none (D46). `/ledger:task <request> --start` writes the
   task and starts it at once with `/ledger:go <slug> --new-thread`, which
   in T3 starts it in a new thread (D81).
2. **Start.** `ledger go <slug>`. A backlog task gets its worktree and branch.
   A parent starts its next child (section 5.3). The start also (D18):
   - installs the repo's packages in the worktree, so the first test run
     does not fail. A worktree with a lockfile at its root and no
     `node_modules` runs the first match of `bun install --frozen-lockfile`
     (`bun.lock`, `bun.lockb`), `pnpm install --frozen-lockfile`, `yarn
     install --frozen-lockfile` or `npm ci` (`package-lock.json`,
     `npm-shrinkwrap.json`). A failed install exits 5 and keeps the worktree,
     the ledger and the claim, so the same `ledger go` installs again;
   - claims the task for this session (D5), and with `--take-over` takes the
     claim from the session that holds it. A task in another repository is
     not claimed, because this session's release covers only its own repo. After the clear, the new session's
     `go <slug>` claims it with `--from <old session>`, which takes over the
     claim of that session only;
   - records the task's repo and worktree path in the store (D9).
   
   The session moves into the worktree.
3. **Plan.** The agent reads the task's design refs first. A lasting design
   decision the task makes goes into an LLP document (an existing one or a new
   one) in the same PR, and the reviewer checks that it did (D47).
   The agent writes the plan with `ledger notes plan`. For a task with more
   than three files or a design choice, widget: *Approve plan / Change plan /
   Close* (D3). For a task with no autonomy level, the approval also picks
   it: *Approve, open the PR / Approve, push only / Change plan / Close*. The
   agent then runs `ledger notes autonomy pr` or `push` (D59). A task with a
   level gets the first widget, and its question names the level. So does an
   investigation task, which has no `pr` stage.
4. **Red, build, verify, review.** Delegated to subagents. After each, the
   agent records the outcome with `ledger notes stage <stage> <outcome>` and the
   report with `ledger notes report --step`.
5. **Clear point.** After each review verdict with work left, the agent
   updates the ledger and goes on. When the session grows large, it suggests
   `/ledger:next` in one line (see
   [Sessions and clear points](#sessions-and-clear-points)).
6. **PR.** Widget: *Commit, push and open the PR / Not yet / Close*. The
   task's autonomy level can run some of these actions first; the widget then
   asks only about the rest. When level `pr` applies, the gate prints no
   question, and the agent asks nothing (D59). The agent records the PR link
   with `ledger task pr <url>` (D19). The task moves to waiting.
7. **Waiting.** At each session start, the tool checks the PR of every waiting
   task in the tree and reports what changed (D20). In a main checkout, it
   checks every waiting task of the repo. It asks gh about all PRs at once and
   waits at most 3 seconds. Each outcome below that has a line goes under
   *Needs you:* in the session-start report (section 9):
   - PR merged, here or elsewhere: the task becomes done and step 8 runs;
   - checks failed or review asked for changes: the task goes back to active
     at stage build;
   - checks and review passed: the PR is ready to merge; widget *Merge now /
     Not yet / Close* (D4);
   - PR closed without merging: a line, and nothing changes;
   - gh failed or did not answer in time: a line, and nothing changes;
   - checks still running or review still required: no line. A check whose
     conclusion is STALE, or a commit status that is EXPECTED, counts as
     still running.
   
   A child whose PR is stacked on its parent's branch is rebased onto the
   default branch after the parent merges. Stacked PRs merge bottom-up.

   In T3 Code, a child task does not wait for a session start. When it
   records its PR, the ledger-t3 add-on tells the agent to watch the PR with
   T3's `watch_pull_request` until it merges, and to end the turn. T3 wakes
   the thread when the PR changes. A failed check, a review that asks for
   changes or a merge conflict sends the task back to build; the agent fixes
   it and pushes, and the watch stays on. Checks and review passed: the
   *Merge now* widget. Merged by someone else: the task becomes done and
   step 8 runs. Questions go through the widget as usual and reach the
   parent thread. The session-start check stays as the fallback.
8. **Finalize.** Triggered when the task becomes done. The tool lists the
   valid actions: retire this task, retire other done tasks, or start the
   task's own next child. A child task offers no sibling to start and no
   parent to finalize: it hands back to its parent (D70).
   `ledger task gate finalize` prints one or two questions for one widget.
   When this task can be retired, the first is single-select:
   *Retire <slug> / Keep <slug>*. Keep leaves the task done, with its
   worktree, branch and record. The second, when other actions remain, is
   multi-select: those actions + *Close* (D60). When this task cannot be
   retired, one multi-select question holds the actions + *Close*. The other
   done tasks are one action, so a question keeps to three actions plus
   *Close* (D49). Other done tasks whose worktree is on
   another machine are left out, as they cannot be retired here. Before each
   ticked retire, the agent runs a retire dry run, as the operating-model rule
   says, and stops on any problem. When the session is inside the worktree it
   retires, the session leaves the worktree first (D21). Before the finalize
   question, the agent asks the retro question when the operator corrected
   it, a decision changed the workflow, or a mistake was costly (D56).
9. **Up the tree.** A child task hands back to its parent. It retires
   itself, sends the printed wake line to the parent's thread, and stops.
   The parent starts its next child, and runs step 8 itself once it is done.
   At the top of the tree, the agent says that the tree is done (D70).

### Sessions and clear points

One task runs over many sessions. A session ends at a clear point: the ledger
is saved, the session is cleared, and work goes on in a new session. The
reason is cost: everything a session has read is paid for again on every
turn, so small sessions are cheap sessions. A ledger that is saved often is
also a ledger that is never far behind.

**Three ways to end a session.** Each one saves the ledger first.

| Command | After the clear |
|---|---|
| `/ledger:next` | The new session continues the same task from its next step. |
| `/ledger:go <slug>` | The new session continues in another task. |
| `/ledger:close` | Nothing. Work stops. |

**When the agent offers a clear point (D13):** only when the session grows
past a set size, by default 300,000 tokens. The size is a setting; 0 turns it
off. The agent learns it in the middle of a turn, never while a subagent runs,
finishes the step it is on and ends its turn with the offer. After
a review verdict with work left, a rejected review included, the agent
updates the ledger and goes on, with no question.

**The offer (D13).** Advice, not a question: the agent ends its reply with one
plain line. It says the session has passed the size and that the operator can
type `/ledger:next` to save, clear and continue. The offer comes again after
each further growth by the same size.

**The clear-point question.** The agent asks it only when the operator asks to
stop or clear, with one widget:

- *Save, clear and continue* (recommended): the agent saves the ledger
  through the tool, then starts `/ledger:next`. The session clears and the new
  session starts from the next step by itself, with no typing.
- *Not now*: the work goes on.
- *Close*: save and stop.

**What the next step must be.** Something a new session can do with no memory
of the old one: the action, the agent and effort, and the files or reports to
read. The new session also gets the tree, state and stage (section 9).

**Change needed in the plugin.** Today only the operator may type
`/ledger:next`, `/ledger:close` and `/ledger:park`, because they clear the
session; the plugin refuses them from the agent. D13 needs the agent to start
`/ledger:next` after the operator chose *Save, clear and continue*. How the
plugin confirms that choice is a technical decision for that task.

**Measuring size.** The plugin reads the session's context size after each
tool call of the main session. Past the size, it adds the news to that tool's
result, which the agent reads before its next step; a subagent's tool calls do
not count. It reads the ledger only then, at most once a turn. A turn that
crosses the size with no tool call left gets the news with the operator's next
plain message instead, so each crossing is told once.

## 8. When a step fails

| Failure | Next |
|---|---|
| Plan not approved | Stay at plan; revise. |
| Tests do not fail at red | Stop: the test does not test the criteria. Fix the test. |
| A test seems wrong at build | The implementer does not change it. It becomes an open question; the task goes to blocked. |
| Verify fails | Back to build with the runner's verdict. |
| Review rejects | Back to build with the findings. After two rejected rounds, the next round runs at higher effort and the agent tells the operator. After a third rejection, the task goes to blocked and the agent asks the operator what to do (D22). `ledger notes stage review fail` counts the rounds and blocks the task; from the third on, a task that is blocked already keeps its block reason, and one that is parked, waiting or lost is refused, as it cannot move to blocked. |
| A subagent fails, times out or returns an empty report | The agent tells the operator what failed and asks what to do. It does not retry on its own (D23). |
| PR checks fail or review asks for changes | waiting → active, stage build. |
| Merge conflict when the branch is updated | Back to build. The agent resolves the conflict; verify and review run again (D24). |
| The task is no longer needed | Abandon: the operator confirms in a widget; the ledger is archived with the reason "abandoned"; nothing is merged. `--force` stays for emergencies (D25). The widget comes from `ledger task gate abandon`; `ledger task abandon --reason` archives. |
| Work outside the goal appears | `ledger task new` makes a new backlog task. The current task goes on. |

## 9. Awareness

At session start, after a clear and after a compaction, a hook gives the agent
a report in this fixed order (D26):

1. **What needs the operator:** blocks and open questions; waiting PRs that merged, failed checks
   or got review comments (D20); tasks in this tree that another session
   holds (D5); hook failures since the last report (D11).
2. **Where the agent is:** the tree as a short path, root › parent ›
   **current task**, with each sibling's state; the current state and stage.
3. **What comes next:** the next step, then one line on what follows this
   task: its own next child, or "hand back to <parent>." (D70).

The report stays under about 20 lines, because it is read again on every turn.
Details come from `ledger show`.

**A session outside any task (D27).** In a main checkout, the agent lists the
open trees of the repo and asks: continue one of them, make a new task, or
quick work (section 6). A parent whose thread waits on a task it started
says so after its line: `⏳ waiting for <thread>/<task> doing <reason>`
(LLP 0004, "A parent shows what it waits on").

**The status line** shows the current task and stage. It reads only the store,
never GitHub or the network, because it refreshes often (D28). For a waiting
parent it adds the first wait, then ` +N` for the rest.

**The session name** is always the slug of the task the session works on. The
name changes each time the session creates, enters or switches to a task, so
the session list shows which task each session holds (D43). It shows no state:
a name refreshes only from its own session, so a state changed elsewhere would
leave it wrong. A T3 parent thread that waits on a task below it is no
exception: its title is its slug too. Its agent instead ends each turn
with a child open with one `⏳` line per open child, which
`ledger task waiting --save` prints and saves as its next step (LLP 0004,
"A parent shows what it waits on"). A child may rename its parent's
thread for it, to the parent's slug: at its claim, each prompt and turn
end, and its retire, abandon or park. One writer gives a T3 thread its
title, and it renames only after fresh reads that worked. In T3 Code, the
thread title follows the same name; a thread rename that fails is tried
again at the next chance. How the tool sets
the name is a technical choice; the operator never renames by hand.

A plain "go" lists the claimable tasks. With one, the agent continues. With
more, it asks in a widget.

**The thread status view.** In T3 Code, `/ledger-t3:status` lists the
threads of every reachable machine with what needs the operator first, each
beside its task. It only reads (D51).

## 10. Writing the ledger

The agent changes a task only through `ledger` commands. **Decision D30
(2026-11-19):** the commands are grouped by what they change.

| Group | Command | Changes |
|---|---|---|
| `ledger task` | `new <slug> --goal … [--kind <kind>] [--label <label>…] [--parent <slug>] [--after <slug>]` | Makes a task (D14, D53) |
| | `go <slug>` | Starts a task (section 7, step 2) |
| | `park <slug> --reason …` / `unpark <slug>` | Parked state |
| | `block <slug> --on …` / `unblock <slug>` | Blocked state (D7) |
| | `move <slug> --to <host>` | Hands an active task to another machine: pushes its branch, then names that machine as its host; `ledger go` there makes the worktree (D87) |
| | `retire [<slug>] [--dry-run]` | Archives a done task (D21) |
| | `abandon [<slug>] --reason …` | Archives a task with no merge (D25) |
| | `show [<slug>]` / `list` | Reads a task, or the live tasks |
| | `pr <url>` | Records the PR link (D19) |
| | `done [<slug>]` | Done state: a task with no PR on *Goal met*, or one whose PR is merged (D4, D15) |
| `ledger notes` | `plan` | Plan steps and owners |
| | `stage <stage> <outcome>` | Stage and step status |
| | `decide "<text>" --because "<reason>" --tag <tag>` | Decisions |
| | `constraint "<text>" --source "<where>"` | Constraints |
| | `question "<text>" [--blocks <n>]` / `question --resolve <id>` | Open questions |
| | `report --step <n> --file <path>` / `report --parent "<text>"` | Step reports; the report to the parent |
| | `note "<text>"` | General notes (D29) |
| | `next "<text>"` | Next step |
| | `label add <label…>` / `label remove <label…>` | Labels of the task and its live descendants, and the colour of a label first used (D53, D54) |
| | `autonomy <level>` | How far the agent goes at the pr gate without asking (D59) |
| | `check` | Structure and size check |
| | `batch` | Several of the items above in one write and one check, from a JSON array on stdin; not `stage`, `label` or `check` |
| `ledger tree` | `show [<slug>]`, `add`, `remove`, `start`, `order`, `depends`, `next` | Parents, children, order, dependencies; `add` copies the parent's labels (D16, D54) |
| `ledger store` | `migrate`, `repair`, `check`, `sync` | The store (D1, D9) |
| `ledger worktrees` | as today | Worktree and build folders |
| `ledger hosts` | `[--json]`, `remove <name> [--json]`, `short-name [<name>] [--clear] [--json]`, `checkout <repo> [<path>] [--json]` | Reads the record each machine keeps of itself; `remove` removes the record of another machine (D63); `short-name` shows, sets or clears this machine's short name (D83); `checkout` shows or sets this machine's one checkout of a repo (LLP 0004 "Project and checkout") |
| `ledger fleet` | `show [--json]`, `set <key> <value> [--json]`, `unset <key> [--json]` | Shows or changes the dispatch settings every machine shares; `set` and `unset` need root mode (D75) |
| `ledger dispatch` | `pick <slug>[@<key>] [--repo <path>] [--json]`, `pick <slug> --move [--json]`, `pick --quick [--repo <path>] [--json]` | Picks the machine to start a backlog task on, with `--move` the machine to move an active task to, naming in `movedTo` the other machine a move already handed it to (D87), or with `--quick` the machine for quick work in the repo of the current or `--repo` checkout (D81); `<slug>@<key>` finds the task by its key as `ledger go` does, but neither pulls nor clones, else tries a folder of that name (D68). A slug no task has, or a `<slug>@<key>` whose repo has no checkout here, picks no machine and gives the reason |

`ledger go`, `ledger list` and `ledger show` stay as short forms of the `task`
commands. `hook` and `session` are for Claude Code and stay out of the normal
help. The old `ledger task <slug>` is now `ledger task new <slug>`, and the old
`ledger parent` is now `ledger tree`. Every caller (plugin prompts, rules,
tests, hook settings) changed at once; no old names are kept.

There is no ledger file to edit (D8). A PreToolUse hook catches an agent that
tries to write `.claude/ledger.md` from habit and names the command to use.
The same hook blocks any hand write to the ledger store, by a file tool or a
shell command, and names `ledger show`, `ledger notes` and `ledger store`.
`ledger notes check` runs after each write. Retire refuses a child task with no
report to its parent.

**Decision D31 (2026-11-19):** the ledger stays small by itself. When a step
passes review, the tool shortens its step report to one line. When the ledger
is still over the size limit, `ledger notes check` fails and names what to
shorten.
Added 2026-12-08: past the ~4k-token target, the agent first moves bulky
parts, such as long reports, logs and lists, to the worktree's
`.claude/evidence/` and cites them there. It splits the task into child tasks
only when the work itself splits into separable parts. Reason: a split made
only to save room turns one piece of work into several tasks, each with its
own plan and review.

**Decision D32 (2026-11-19):** deploy adds the `ledger` commands to Claude
Code's allowed commands, so the agent can write the ledger often with no
permission prompt for each write. Commands that only the operator may run
(today `TYPED_ONLY` in the plugin, changed by D13) keep their own check.
The same list allows `--help` for `ledger`, `ledger task` and `ledger tree`,
the T3 Code tools that only read, and `mcp__argent`. A rule the policy no
longer grants goes on the retired allow list, and deploy removes it from
each Mac. An agent Mac also gets the agent overlay: the gate hook and the
mac-use mod. A human Mac loses the gate hook. A Mac with no kind keeps the gate
hook as it is, so a deploy before the kind is set cannot strip it off an agent
Mac.

2026-12-06: each Mac has a machine kind, agent or human. `bin/deploy --kind`
saves it, and every later deploy uses it. The mac-use mod goes on agent Macs
only. The policy sets no permission mode: each Mac keeps its own, and the
drift check names it.

**Decision D11 (2026-11-19, revised):** a hook that fails still lets the action
through, because a crashed hook cannot tell which file an action targets. A
failing hook writes one line to a log file. The next session start reports how
many hook failures happened, and since when. (The drift check of the first
version is gone: with no worktree copy, nothing can drift.)

## 11. Questions to the operator

- The tool prints the valid actions for the current gate as JSON. The agent
  turns them into a widget. The first option is the recommendation.
- Each widget at a gate includes Close. The finalize gate's Retire or Keep
  question has Keep instead (D60).
- At most four questions per widget and four options per question. More
  choices are split across widgets.
- A subagent cannot show a widget. It returns the options as text, and the
  orchestrator asks.
- A question with an open answer (a name, a value) is asked as text and
  starts with ❓ (D37).
- A gate gives at most three actions; Close is the fourth option (D33).
  The finalize gate's Retire or Keep question has two options and no Close
  (D60).
- In a multi-select widget, Close ticked with other actions runs those
  actions, then closes. Close ticked alone runs nothing and closes (D34).
  In the finalize gate's second question, Close does not undo the answer to
  the first (D60).
- The widget can hide the text above it. Each action in the tool's JSON has a
  label and a one-line description in plain words of what it changes. Each
  question makes sense alone. The recommended label ends with
  "(Recommended)" (D35).
- The retro gate asks which lessons of a finished task to save. The agent
  proposes the lessons, at most three, as a tick list. Close saves only the
  ticked lessons, then goes on to the finalize question instead of stopping
  (D56).
- The pr gate follows the task's autonomy level. The question ends with the
  level, such as "Autonomy: ask.", or "Autonomy: unset." for a task with no
  level, which asks as at `ask`. Before the level applies, it also says
  why it is not used, and asks as at `ask`. Once it applies, the JSON has
  `autonomy.run`: the actions the agent runs first, in order. At `commit`
  the question then asks to push and open the PR. At `push` it asks to open
  the PR. At `pr` the JSON holds no question, and the agent asks nothing
  (D59).
- Every plan starts with a plain summary of at most two sentences, stored
  in the ledger. The plan gate's question carries that summary and the step
  count, and the gate refuses a plan with no summary or no steps. The full
  plan is sent with a host tool that shows a message in full, or shown in
  full, before the widget (D52, D67).
- During an operator walkthrough of a document, questions are plain text, one
  point at a time. The widget returns at the next gate (D36).
- In T3, `/ledger:go <parent>` runs a parent's children in T3 threads. A
  child it started sends its questions to the parent's thread. The parent
  answers a question that has a recommended option with that option, plan
  and PR approval included, and logs the answer in the parent ledger. A
  question about a merge, about a machine, or about a command that exited 6
  goes to the operator, and so does a question with no recommended option.
  A permission prompt cannot be answered this way and stays with the
  operator (D71).

## 12. Enforcement

| Requirement | Hook | Tool | Rule |
|---|---|---|---|
| A task exists unless quick work is declared | — | `ledger task new` | offer a task before the first edit; remind when quick work grows (D2) |
| Ledger written only through the tool (D38) | blocks Edit/Write and shell commands that change the store; `ledger` itself is allowed; a failed hook lets the action through and logs it (D11) | write commands | names the commands |
| Stages in order | — | `ledger notes stage` refuses to skip a stage without `--skip` | explains the loop |
| Plan and PR approval (D33, D35, D52) | — | gate actions as JSON: at most three plus Close, each with label and description; the plan question refused without a summary and steps | widget wording; walkthrough exception (D36) |
| PR link before waiting (D39) | — | refuses to set a code task to waiting until `ledger task pr` recorded the link | — |
| Report to parent before retire | — | `ledger task retire` refuses | — |
| Tree awareness (D26–D28) | session start, compaction, prompt submit | `ledger session --tree` | — |
| Close always offered | — | every gate action list includes close | widget wording |

## 13. Proof that it works

- Unit and end-to-end tests for every command and hook.
- Scripted agent runs (`claude plugin eval`) that take a sample task through
  the full lifecycle: create, plan, red, build, verify, review, PR, finalize,
  retire, next child, tree done. Each run checks the commands called, the
  widgets shown and that no ledger file was edited by hand.
- Two more scripted runs cover failure: a review fails and the agent returns
  to build (section 8); the operator picks Close mid-run and a new session
  continues with `go` from the right step (D40).
- The scripted runs also check that each widget has at most three actions
  plus Close (D33), that waiting is refused before a PR link exists (D39),
  and that a shell write to the store is blocked (D38) (D41).
- A test run counts only when it ran more than zero tests. Scripted agent
  runs are not part of `npm test`; they run on demand and before each
  release, and they check the commands called, not the agent's wording (D42).

## 14. Decisions

Decided 2026-11-19:

- **D1** Store: a technical setting, outside this spec (section 4).
- **D2** (revised by D81 on 2026-12-10: the agent runs `/ledger:quick` for
  quick work, and in T3 the work may run in a new thread) Quick work: the
  operator declares it; the agent reminds when it grows; nothing is blocked
  (section 6).
- **D3** Plan approval only for tasks with more than three files or a design
  choice. Other tasks go from plan straight to red. Amended 2026-12-08 by the
  operator: the trigger was any second file, which asked for approval of small
  routine plans.
- **D4** The agent merges only when asked: after checks and review pass, it
  asks "Merge now?" and merges on yes. Then step 8 runs.

- **D5** Claims: a second session is warned, sees who holds the task and
  since when, and is asked to take it over or pick another task (section 5.4).
- **D7** State storage: the ledger's location gives backlog, active and
  retired; a tool-written `- status:` line gives the detail inside active;
  GitHub is a check for waiting and done (section 5.1).
- **D8** (revised) The store holds every task record, active ones included;
  no ledger copy in the worktree; `.claude/evidence/` stays (section 4).
- **D9** No folder scan: the store records each task's repo and worktree
  path; `ledger store repair` handles moved or missing folders (section 4).
  Result (2026-11-22): `--to` and `--lost` check again under the record's
  lock. Every write of `ledger store repair`, `--to`, `--lost` and
  `--remote`, also takes the lock `~/.claude/ledger-repair.lock`, as a
  record's lock covers one record: without it two `--to` runs could give two
  tasks one folder, and a second `--remote` run could take back the alias the
  first recorded. `--remote` holds it from before it lists the old key's
  ledgers, as it plans its moves by what it lists. No run takes the lock over
  while the process that holds it runs, however long. `--search` refuses a folder
  whose path, part by part as named and before any `..` is dropped, goes
  through a symbolic link. It skips a named `.git`, `node_modules` or
  `.claude/worktrees/.build` folder, and a named folder inside one, by the rules of a folder found in the
  search, and by the name the folder has on disk, so another case of it is
  skipped too on a disk that ignores case.
  Result (2026-11-25): a backlog task whose repo folder is gone is retired
  with `ledger task retire <slug> --repo <repo>`, from the store alone
  (section 5.1). A saved main checkout that is a relative path names no folder
  to repair (D10).
- **D10** Repos are identified by remote address, with the main checkout's
  path as fallback; `ledger store migrate --repo-ids` converts existing tasks
  once and keeps each folder name in an alias map; renamed remotes come with
  `ledger store repair` (section 4).
  Result (2026-11-22): the normalization is built. `remoteKey` drops the
  scheme, the user, a `.git` suffix and a trailing slash, lowercases a network
  address, and keeps a port that is not the scheme's default. A remote that is
  a local path or a `file://` address gives its absolute path, with its case
  kept.
  Result (2026-11-22): `ledger store repair --remote` writes the old → new
  alias before it moves anything, as the record of what the run is for, and
  takes it back when a move leaves anything under the old key. A failed git
  commit keeps it, as an alias is never committed and the next sync commits
  the moves. Without it, a run that
  moved every task and then failed to write the alias left nothing under the
  old key and no alias, and a rerun could not tell that key from one that
  never had a task. A rerun that finds the alias recorded already still moves
  evidence left under the old key whose archive copy is under the new key, so
  a run stopped after the alias write finishes on rerun. A dependency on a
  task finds it under any key of its repo, aliases included.
  Result (2026-11-23): a file store move links each file at the target, then
  removes it from the source, in place of a rename. A link never replaces an
  entry, so a ledger another command made at the target after the check
  stays; the move then removes its own links and gives false. A move that
  stops between the two steps leaves the ledger under both keys, never under
  neither. A move onto another disk fails at the link, with nothing changed,
  and is left to do by hand.
  Result (2026-11-23): the move takes the record locks under both keys in
  path order. Creates, writes and archive copies take the same locks.
  A symbolic link among the ledger files fails the move. A source folder
  the move emptied but cannot remove no longer fails the move, so the alias stays and a rerun finishes. A
  failed git commit keeps the alias also when a move failed. A rerun that
  finds the alias recorded commits whatever a killed run left uncommitted, or
  exits 1 with the sync message.
  Result (2026-11-23): a rerun finishes a move killed between its link and its
  removal. A file at the target that is a link of the source file, the same
  device and inode, counts as linked, so the move only removes the source.
  Markdown left under the old key by a run killed between removing a record
  and the Markdown it hid, a link of the Markdown the moved record hides, is
  removed without a look at the checkout it names, which may be gone. An old
  key that is the same repository folder as the new key in a file or git
  store, as a key and its URI encoding are, makes `--remote` refuse before it
  writes anything, and a move between such keys gives false, as it would
  remove the ledger it moves.
  After the commit, repair checks HEAD holds each moved path as the disk
  does. A removal git left out exits 1 on every rerun. A dry run fails for a
  symbolic link, as the move does. A repo folder of the old key that cannot be read fails the run, where it read
  as empty; every other command still passes such a folder over. The
  search skips `node_modules`, `.git` and `.claude/worktrees/.build` in any
  case, and any folder named inside one. `--to` records the main checkout by the record it reads under the
  lock.
  Result (2026-11-23): repair names an unreadable old-key evidence folder
  and exits 1. A record or Markdown linked under both keys finishes moving
  even if its checkout has gone. Before removing a source or taking back a
  target link, the move sets it aside and checks its inode. A writer that
  takes over a lock after 60 seconds keeps its replacement, except in the
  limits LLP 0000 records. Repair, ordinary commands and sync recognise a
  pending git move by the old → new alias, an old path in HEAD that is gone on
  disk, and a new file with the exact spelling of the new path and the same
  blob. HEAD may hold the new path only with that same blob and that spelling;
  the old path's removal is then still committed as the move's last half.
  2026-11-23: rollback, case-variant HEAD paths, a committed move's late
  removal, the half-moved slug check and case-variant evidence folders were
  fixed; three crash-and-takeover windows are recorded as accepted limits.
  The half-moved slug check now compares each ledger against every other
  ledger. It leaves out only the ledger's own half-moved copy, found by the
  file its name resolves to. Three layouts are recorded as limits in LLP 0000:
  JavaScript lower-casing as the case test, a symbolic link used as a store
  folder inside the clone, and a destination staged in one case spelling and
  on disk in another.
  Result (2026-11-25): a saved main checkout is read as a person may have
  damaged it. A lone backtick at either end is dropped, and `~` is the home the
  command runs with. A relative one, such as `.`, is never resolved against the
  folder the command runs in: `migrate --repo-ids` and `repair --remote` leave
  the task with the reason "its saved main checkout "." is a relative path, so
  its repo folder cannot be recovered", in the old task list too, unless an
  alias or another ledger of its folder name places it. A finished task left
  so counts as accepted, as one whose folder is gone does. A new ledger refuses
  a main checkout that is not an absolute path.
- **D11** (revised) Hooks still let actions through when they fail; a hook
  failure log reports them at session start (section 10).
- **D12** LLP 0000 stays current: a PR that changes how the system works
  updates it (CONTRIBUTING; the reviewer checks it), and `npm run llp` warns,
  without failing, when a PR changes a file with an `@ref LLP 0000` comment but
  not LLP 0000.
- **D13** (revised) Clear points: offered only when the session grows past a
  set size, by default 300,000 tokens, as one line of advice that suggests the
  operator type `/ledger:next`; no question after a review verdict. The agent
  learns it mid-turn, from a tool result, and finishes its step before it
  ends the turn with that line. Before,
  the agent asked the clear-point question after each review verdict with work
  left and past 150,000 tokens. When the agent does ask, one widget choice
  saves, clears and continues; the agent may start `/ledger:next` after that
  choice (section 7, Sessions and clear points).
- **D14** Task kinds: code, docs and investigation; the kind sets the stages
  (section 5.2).
- **D15** A task with no PR becomes done only when the operator answers *Goal
  met* (section 5.1).
- **D16** A dependency may name a task in another repo by repo address and
  slug (section 5.3).
- **D17** A claim expires after a set time with no activity, default two hours
  (section 5.4).
- **D18** Start installs packages, claims the task and records its repo and
  worktree (section 7, step 2).
- **D19** The PR link is recorded with `ledger task pr <url>` (step 6).
- **D20** Waiting tasks are checked against GitHub at each session start
  (step 7).
- **D21** Finalize runs a retire dry run first, and leaves the worktree before
  retiring it (step 8).
- **D22** Review limits: higher effort after two rejected rounds; blocked and
  the operator is asked after the third (section 8). Each verdict is also
  logged (D71).
- **D23** A failed subagent is reported to the operator, who decides what to
  do; no automatic retry (section 8).
- **D24** A merge conflict sends the task back to build; verify and review run
  again (section 8).
- **D25** Abandon: a confirmed retire without merge, archived with the reason
  "abandoned" (section 8).
- **D26** The session-start report has a fixed order (needs the operator,
  where, next) and stays under about 20 lines (section 9).
- **D27** A session outside any task lists the repo's open trees and asks:
  continue, new task or quick work (section 9). A waiting parent's line ends
  with its waits.
- **D28** The status line reads only the store (section 9); for a waiting
  parent it shows the first wait.
- **D29** One structured task record per task; the task list is a query over
  records; Markdown is a rendered view; existing ledgers are converted once
  (section 4).
- **D30** Commands are grouped: `task`, `notes`, `tree`, `store`,
  `worktrees`; `go`, `list` and `show` keep short forms; every caller changes
  at once (section 10).
  Added 2026-12-08: `ledger notes batch` writes the items of one ledger update
  at once, with one check, and writes none when one is wrong. Reason: an
  update took 4 to 8 `ledger notes` commands, each a turn of the agent. A
  batch item takes the same options as its command, as both are defined
  once. `stage` and `label` stay on their own: `stage` also writes the meter
  log and may reinstall packages, and `label` changes other tasks too.
- **D31** Step reports shrink to one line when the step passes review; `ledger
  notes check` fails over the size limit (section 10). Past ~4k tokens, bulky
  parts move to `.claude/evidence/` first; a split into child tasks follows
  only when the work splits.
- **D32** Deploy allows the `ledger` commands, so writes need no permission
  prompt, and a few read-only tools; it removes retired rules; agent Macs
  also get the agent overlay (section 10).
- **D33** A gate gives at most three actions, plus Close (section 11).
- **D34** Close in a multi-select widget: with other actions, run them and
  close; alone, close only (section 11).
- **D35** Gate actions carry a label and a plain-words description; each
  question stands alone; the recommendation ends with "(Recommended)"
  (section 11).
- **D36** Operator walkthroughs use plain-text questions, no widget
  (section 11).
- **D37** Open-answer questions start with ❓ (section 11).
- **D38** The write hook guards the store, not worktree files, and checks
  shell commands as well as Edit/Write; `ledger` is allowed (section 12).
- **D39** A code task cannot become waiting without a recorded PR link
  (section 12).
- **D40** Scripted runs include a failed review and a Close-then-resume run
  (section 13).
- **D41** Scripted runs check D33, D38 and D39 (section 13).
- **D42** A zero-test run is not a pass; scripted agent runs are on demand
  and before release, not in `npm test`, and check commands, not wording
  (section 13).
- **D43** The session name is always the slug of the current task (section 9),
  set on every task change; the T3 thread name follows, and a failed thread
  rename is retried. Amended 2026-12-12: a child may rename its parent's
  thread for it, at its claim, each prompt and turn end, and its retire,
  abandon or park. A thread that two live tasks record keeps the title it
  shows (LLP 0004, known limits). Amended 2026-12-13: a waiting parent's
  T3 thread title is its plain slug, with no wait; the parent's agent ends
  each turn with a child open with the lines `ledger task waiting --save`
  prints and saves as its next step.
- **D6** (decided 2026-11-19) Worktrees live in one folder next to the main
  checkout, `<repo>.worktrees/<slug>`, not inside it; the tool finds the main
  checkout through git, not the folder path. Reason: a test runner that
  ignores `.claude` collects zero tests in a nested worktree and reports
  success (D42 makes that a failure but does not remove the cause).
  Condition: Claude Code switches between worktrees only under
  `.claude/worktrees/`, so the first step of this work is a test that
  `/ledger:go` moves a session from one sibling worktree to another through
  the main checkout. If that test fails, worktrees stay in
  `.claude/worktrees/` and D42 is the safeguard. Own task.
  Result (2026-11-19, Claude Code 2.1.328): the test failed, so worktrees
  stay in `.claude/worktrees/`. The switch itself works through the main
  checkout, but every `EnterWorktree` outside `.claude/worktrees/` asks for a
  "permission-root relocation" confirmation, and no settings allow rule
  removes it. Headless sessions cannot answer it, and an interactive session
  would ask on every task switch.
- **D44** (decided 2026-11-19, revised the same day after D6 failed) Xcode
  build folders move out of Xcode's DerivedData to
  `<main checkout>/.claude/worktrees/.build/<name>/<configuration>`, where
  `<name>` is the worktree folder's name and `.main` stands for the main
  checkout. Reason: DerivedData folders are named by a path hash, so a
  removed worktree's folders are hard to match and pile up. A folder named
  after its worktree is easy to match. The folder sits next to the
  worktrees, not inside one, because the React Native bundler (Metro), Jest,
  editor file watchers and Spotlight ignore `.gitignore` and would walk a
  build folder inside a worktree. `bin/cc-dd-path` hides the folder from git
  through the repo's shared `info/exclude`. `bin/cc-dd-path`, the build rule
  and the build-path hook change with it, and retire deletes the task's
  folder. Old `cc-*` folders in Xcode's DerivedData are deleted once, by
  hand, after the change merges.
  Result (2026-11-21): DerivedData on the operator's machine holds no `cc-*`
  folders. Other machines were not checked.
- **D45** With D44, `ledger worktrees derived-data` is removed with its docs
  and tests. `ledger worktrees prune-orphans` keeps its name but deletes the
  `.build/<name>` folders that no linked worktree matches, instead of
  DerivedData folders.
- **D46** In a repo with `llp/`, the task record keeps the LLP numbers the task
  touches (design refs), picked when the task is made; none when no LLP
  matches (section 4, step 1). Keeps today's `--design-refs` behaviour.
- **D47** The plan stage reads the design refs; a lasting design decision goes
  into an LLP in the same PR; the reviewer checks it (step 3). Replaces the
  LLP line in the operating-model rule.
- **D48** Deploy runs the one-time moves of stored task data, so the operator
  does not have to remember them. The `bin/deploy` wizard has a Migrate entry
  beside Deploy and Revert. Every deploy runs the `--active` move without
  asking, because the installed ledger reads active ledgers only from the
  store. After that the wizard asks whether to run the other pending moves,
  and asks nothing when none are left; it shows the tasks that need a person,
  with the reason, either way. A plain `bin/deploy` names the other moves.
  `bin/deploy --migrate` runs them without asking and deploys no files; with
  `--dry-run` it only lists them. It skips the check for new upstream commits,
  so it never asks to pull. The list comes from
  `ledger store migrate --pending`: the existing `--repo-ids`, `--active` and
  `--records` moves report each item through a callback during a dry run.
  Reason: one implementation, so the list follows the moves' own rules. The
  list is a preview: each move checks again when it runs, and can leave a task
  the list showed as movable, so deploy checks again before each kind it
  runs. Deploy runs `bin/ledger` as a separate process, because deploy supports
  Node 20.12 and the SQLite store needs Node 22.13. An item a move would leave,
  such as one whose name is taken, is never run automatically; it waits for a
  person, and is not a failure: `--migrate` exits 1 only when a check fails, a
  move cannot start or breaks, or a move it could have made is still left.
  A store switch from the wizard previews the `--to` dry run and keeps the
  source; a preview that opens git storage may put back the clone's pre-push
  hook (LLP 0000).
- **D49** The finalize question offers the other done tasks of the repo as
  one action that names each, not one action per task. Reason: the widget
  then keeps to three actions plus Close (D33). Retire does not yet refuse a
  task that is not done. Reason: no tool sets a task waiting until
  `ledger task pr` exists, so most finished tasks are not marked done yet
  (section 7, step 8).

Decided 2026-11-24:

- **D50** (revised by D57 on 2026-12-02: an agent may start it, and a
  retire wakes it, in place of a person typing it; replaced by D71 on
  2026-12-06) `/ledger-t3:fleet <parent>`
  starts each child that `ledger tree ready` lists in its own T3 thread, up
  to `fleetParallel` in
  `~/.claude/ledger-settings.json` at a time (default 2). It holds back a
  child that may touch the same files as a running one, and tells the
  operator. It answers child questions as section 11
  says. Only the operator starts it: it is in the hook's typed-only list, as
  `/ledger:close` and `/ledger:park` are, so an agent cannot run it through
  the Skill tool, and nothing changes until a person types it. It runs in the
  main session, because only the main session can show the operator a widget.
  It stops when every thread it watches waits for a person (review, merge, a
  permission prompt), and the operator types it again after a retire. Each
  thread it starts is a note `fleet started <child> in thread <id>` in the
  parent ledger, so a later run picks the threads up. Reason: a watch loop
  that never ends would hold the session while children wait for a merge.
  Since D68, fleet may start a child on another machine. It records
  `fleet dispatching <child>@<key> to <host>` before the launch, then
  `fleet dispatched <child>@<key> to <host> in thread <id>`, or
  `fleet dispatch failed <child>@<key> on <host>`, with the key of the
  child's repo. It writes `fleet dispatch failed` only when the hook
  refused the launch, as a refusal proves that no thread started. After
  any other `t3_thread_launch` error, such as a timeout, it writes no note.
  A child whose latest
  note is `fleet dispatching` is never launched again on fleet's own: the
  launch may have started a thread, so fleet reports its launch result as
  unknown to the operator. It does not watch that thread. A note
  `fleet dispatched <child> to <host> in thread <id>` without `@<key>`, as
  #225 wrote it, counts as dispatched too.

Decided 2026-11-26:

- **D52** A plan has a summary of at most two sentences: one `Summary:`
  line under the plan heading, set with `ledger notes plan summary`, which
  refuses an empty text, a line break or a third sentence. `ledger task gate
  plan` asks `Approve the plan for <slug>? <summary> (<n> steps)`, with the
  step count taken from the plan rows, and refuses without a task, a summary
  or a step. Reason: the widget hides the plan written above it, so the
  operator approved a plan they could not see (section 11). D51 is the
  thread status view, decided later.

Decided 2026-11-27:

- **D53** Tasks carry labels, set with `ledger task new --label` and
  `ledger notes label add|remove`, and listed and filtered with `--label`.
  Each label has one store-wide colour, given at its first use to the palette
  colour the fewest labels have; a terminal shows it in colour, anything else
  as a square that is never a result mark. Git storage keeps one registry
  file a label, and a sync keeps the earlier entry when two machines first
  used a label at once (section 5.5).

Decided 2026-11-29:

- **D54** A child gets its parent's labels. `ledger tree add` copies the
  labels the child and its live descendants lack, and `ledger notes label
  add|remove` reaches every live descendant; `ledger tree remove` changes no
  labels. A descendant on another machine is not written and is named as
  skipped. Reason: `--label` on a tree should find every part of it
  (section 5.5).

Decided 2026-12-01:

- **D55** A task frees its disk while it waits for review. `ledger task pr`
  runs `ledger worktrees shed` on the task's worktree. Shed deletes the
  git-ignored build folders and the task's `cc-dd-path` folder. Of the
  package folders, it deletes only those that come back: the root `ios/Pods`,
  and, when a lockfile at the root picks an install, the root `node_modules`
  and in a workspace repo the `node_modules` of each package. It keeps
  everything else, such as `example/ios/Pods` and the evidence under
  `.claude/`. `ledger go` and a send-back to red or build bring
  the packages back. They are cloned from the main checkout with `cp -c` (APFS clonefile)
  when the lockfile, or `Podfile.lock`, is byte-identical. The clone goes into a
  temporary name and is renamed into place when it finishes. A workspace repo
  (`workspaces` in `package.json`, or `pnpm-workspace.yaml`) installs instead,
  because a root clone cannot restore the nested `node_modules` that shed
  removed. The PR check's send-back runs inside session start, so it restores
  nothing: packages come back on the next `ledger go`. Low disk space never
  deletes anything: below `LEDGER_DISK_WARN_GB` free (default 20; 0 turns it
  off), session start and each prompt add one warning line. It gives the free
  space and the commands that free space, without running `du`.
  Reason: a task can wait a day or more for review. Measured on 2026-12-01,
  `node_modules` was 92% of each ledger worktree (section 7).

Decided 2026-12-02:

- **D56** The retro is its own multi-select question before finalize, built
  by `ledger task gate retro --lesson`. It proposes at most three lessons.
  Each ticked lesson goes to auto memory or a rule file, never the ledger.
  Finalize keeps its three actions (D33).
  Reason: a task's lessons were lost when it ended, and finalize has no room
  for a fourth action (section 7).
- **D57** (replaced by D71 on 2026-12-06) An agent may start
  `/ledger-t3:fleet <parent>` through the Skill tool: when the operator asks for a fleet on a parent, or does a
  `/ledger:go` of a parent with several children ready, and when its thread
  is woken after a child is retired. It is no longer in the hook's
  typed-only list. At its start, the fleet records its own T3 thread as a
  note `fleet thread <id>` in the parent ledger, from `$T3CODE_THREAD_ID`;
  the latest such note counts. When the latest note names another thread
  whose run is still active, it starts no second fleet and gives the
  operator that thread's link. A retire of a child whose parent has such a
  note prints one line: send `Child <child> of <parent> was retired. Run
  /ledger-t3:fleet <parent>.` to that thread with `t3_thread_send`, in mode
  `queue`. The line is plain text, so the woken agent runs the command
  through the Skill tool. A retire run in that thread itself prints no
  line, and an abandon prints none. The `fleetParallel` limit, the overlap
  check and the answers to recommended options stay as D50 says. Reason:
  the operator had to type the command again after each retire, so a fleet
  stood still until a person came back.
- **D58** Cleanup runs at fixed moments, not only on a warning. A turn that
  opens a PR with `gh pr create` or `pull_request_create` records the open PR
  and sheds, as `ledger task pr` does (`ledger task auto-pr`). Each clear
  point (`/ledger:next`, `go`, `/ledger:close`) makes one
  `ledger worktrees auto-clean` call: it prunes the finished task's build
  folders and orphan build folders in every repo the store knows with a
  checkout here, and starts a background clean of Claude session scratch
  folders untouched for 7 days that are not the current session's, hold no
  live claim and belong to this user. What that background clean frees is
  reported at the next clear point. Each retire deletes orphan build folders.
  Each run prints at most one line saying what it freed. Automatic cleanup touches only the
  session's own task or folders that belong to no task. The warning level
  default becomes 10% of the disk (D55's 20 GB was silent on a 927 GB disk
  at 95% used). Simulator data and package caches stay manual.
  Reason: measured 2026-12-02, a MacBook had 50 GB free, 23 GB of it held by
  orphan build folders of another repo.
- **D59** A task's autonomy level lets the agent commit, push or open the PR
  without asking. The levels are `ask`, `commit`, `push` and `pr`. Each
  level runs the actions before it too. A task with no level is unset and
  asks as at `ask`. Approving the plan of such a task sets `push` or `pr`;
  an investigation task has no `pr` stage and picks no level. An explicit
  `ask` is stored and keeps asking. The level applies only
  once verify and review have passed, at stage `pr`. A docs task has no
  verify stage, so it needs only a passed review. The last pass, skip or
  fail line of each check in the notes decides, and only a pass unlocks the
  level. A check with no line does not unlock it either. Only the task's
  own notes count, not a section copied from a child task. An archived
  task gets no grant. The pr
  gate prints the actions to run first, and asks only what is left. Action
  `pr` means: open the pull request, then record it with `ledger task pr
  <url>`. Once a PR is recorded, the gate runs nothing again. The operator
  sets the level, at plan approval or by asking; an agent never changes it
  unasked.
  Reason: on a trusted task, the approval question for the commit and push
  only adds a wait (sections 5.6 and 11).
- **D60** Retire <slug> and Keep <slug> are one single-select question of
  the finalize gate, so the operator cannot pick both. Keep leaves the task
  done, with its worktree, branch and record; `/ledger:retire <slug>` retires
  it later. The other finalize actions form a second, multi-select question
  with Close. When Retire is not offered, the finalize question is unchanged.
  Other gates keep Close unchanged. Reason: decided 2026-12-02, the operator
  could not tell Close from not retiring, and could tick Retire and Close
  together.
- **D61** (revised 2026-12-12: settles go through a queue that the hooks
  drain, and a thread on another machine is settled through its
  environment) A retire or an abandon settles the T3 Code thread that
  worked on the task. A claim in T3 records its thread as `- thread: <id>`
  under ## Location, from `$T3CODE_THREAD_ID`; a later claim from another
  thread replaces it. Once it has deleted the active ledger, and before any
  hint or fleet wake, the retire prints `settle-thread <id>` and adds one
  file, `{thread, environment, nonce}`, to `~/.claude/ledger-t3-settle/`;
  `--dry-run` queues nothing. The ledger-t3 hooks drain that folder after
  every Bash call, after `/ledger:retire`, and at each turn end, whatever
  the shell line or exit status of the retire. Each drain runs after the
  hook that asked for it has returned, one after another in the session,
  so no hook waits on it, except a claim, which waits up to 5 s for this
  session's drain; a request while one waits to start adds no second
  one. They take each entry by
  renaming it, so it settles once, and settle its thread with
  `t3_thread_organize`. They pass the entry's environment as
  `environmentId` only when it is not this machine's, so a local settle
  goes to T3 exactly as it did before. A session outside a T3
  thread leaves the queue alone. A claim in a thread drops any queued
  settle of that thread before it unsettles it. Each settle, its result,
  each skipped entry and each drop go to `~/.claude/ledger-t3.log`. A
  retire settles none when another active task of the repo records the
  same thread, and says so in that log. A task claimed in the thread later
  unsettles it. Subagent threads are not settled on their own. Reason:
  decided by the operator on 2026-12-02. Settle, not archive, because a
  settled thread stays findable and `unsettle` undoes it. The queue
  replaced reading the retire's output on 2026-12-12: that missed a retire
  run in a pipeline or after `;`, and skipped threads on other machines
  because nothing then mapped a host to its T3 environment (D62 records it
  now). Limits: a claim waits up to 5 s for this session's own drain to
  end before it drops and unsettles, so a settle that drain took lands
  first; one still in flight after that can land after the claim. A claim
  cannot take back an entry that another session's drain has already
  taken, so that settle may land after the claim. A drain
  in another session settles a thread at once, not at that thread's turn
  end; a later claim in the thread unsettles it again. A failed settle is
  not retried. A call to T3 that gets no answer in 5 s is logged and not
  waited for, so a stalled T3 delays the session's later drains by at most
  5 s per call, the machine lookup and each queued entry; when the clock
  cannot set a timer, the call has no limit. A taken file that a crashed session
  left stays in the folder. A claim made in Bash, by `ledger task claim`,
  `ledger task start` or `ledger task arrive`, and not by a `go <slug>`
  prompt, `/ledger:go` or a start's first message, drops no queued settle
  and unsettles nothing. Two writers
  that rewrite the log at once can lose a line.
- **D62** A claim in T3 also records the T3 environment of its machine as
  `- environment: <id>` beside `- thread:`, read from
  `$T3CODE_HOME/userdata/environment-id`; when that file cannot be read or
  is not one word, the claim drops any earlier `- environment:`. `ledger list --json` gives each
  task its `thread` and `environment` when it records them, and so does the
  task server, which serves the list rows. A `go <slug>` prompt counts when
  its first paragraph is `go <slug>` alone, after dropping a first line
  `[T3 Code: … sent this message, not the user.]`. Decided on 2026-12-03.
  Reason: T3 puts that line, and the sender's other text, into a message
  an agent sends a thread, so a thread started with `go <slug>` never
  claimed its task and the task kept the thread that started it. The
  first-paragraph rule holds for a typed prompt too, so `go <slug>` followed
  by a blank line and more text claims the task. A link to
  a thread, `t3-thread://v2/<environment>/<thread>`, needs both ids; the
  environment is recorded at claim, so no setting maps a host to it.
- **D63** Each machine keeps a record of itself in the store, with its
  hardware, written at session start only when it changed. `ledger hosts`
  lists them, and `ledger hosts remove` removes the record of a machine
  that is gone (section 4). Decided on 2026-12-04. Reason: a record written at every
  session start would make a git storage commit each time.
- **D64** The T3 environment id is read from
  `$T3CODE_HOME/userdata/environment-id` when `T3CODE_HOME` is set and not
  empty, with no fallback. Otherwise it is read from
  `~/.t3/userdata/environment-id`, the folder T3 Code uses when
  `T3CODE_HOME` is not set. This holds for claims (D62) and host records
  (D63). A host record with no environment says why in
  `environmentMissing`: `no-t3` when there is no environment-id file, and
  `unreadable` when the file cannot be read or does not hold one word. A
  record never has both fields; a record from before D64 has neither.
  `ledger hosts` shows `env — (id unreadable)`, and `env —` for any other
  record with no environment (D67). Decided on 2026-12-05. Reason: T3
  sessions often run with `T3CODE_HOME` unset, so every machine listed
  `env —`, and the list did not tell a machine without T3 from a broken id
  file.
- **D65** A path that a ledger stores maps to this machine's checkout of the
  same repo: the path itself, the host record, the current or `--repo`
  checkout, and for a repo with no remote, the folder name (section 4).
  Decided on 2026-12-04. Reason: one repo can sit at different paths on
  different machines.
- **D66** `ledger go` clones a repo this machine has no checkout of into
  `<reposFolder>/<repo label>`, from the address its key gives: https for a
  remote key, the path for a path key (section 4). A repo with no remote, a
  folder there that holds another repo, or a folder outside `reposFolder`
  exits 3; a failed clone, or a slug of several such repos, exits 6.
  Decided on 2026-12-05. Reason: the store keeps only the repo key, git's
  `insteadOf` can map https to ssh, and only a person can fix a failed clone.
- **D67** The core rules, commands and `ledger` output name no T3 tool.
  The plan goes to the operator with any tool the host has
  that shows a message in full, and a retire's printed wake line is sent
  by any host. Everything that names T3 lives in the ledger-t3
  add-on and its docs. Decided on 2026-12-05. Reason: after the add-on
  split, a machine without T3 Code still read T3 tool names in its rules,
  and T3 Code already shows its own tools to the agent.
- **D68** (revised by D71 on 2026-12-06: the fleet command is gone, and
  `/ledger:go` of a parent picks a machine for each child; its question
  keeps "Close", and it launches the child itself; a `t3_thread_launch`
  the model calls needs the operator's answer, also with `dispatch.auto`;
  revised by D81 on 2026-12-10: in a `--new-thread` run, "Start here" opens
  a new T3 thread on this machine, and nothing starts in this session;
  revised by D84 on 2026-12-10: a machine with no T3 project for the repo
  is a candidate when T3 can set one up there, and the add-on sets it up
  before the launch; partly replaced by LLP 0004 on 2026-12-12: a launch on
  this machine runs `ledger task start` and relays no
  `/ledger:go <slug>@<key> --here`; a launch on another machine, and a
  child a parent run starts, still relay it as below)
  `/ledger:go` and
  `/ledger-t3:fleet` may start a backlog task on
  another machine. In T3, the ledger-t3 add-on's hook first asks T3 Code
  what runs on this machine and on each linked one: `t3_environment_links`,
  then `t3_thread_list` and `t3_project_list` for each environment that
  answers.
  It writes the result to `~/.claude/ledger-live.json`, the live file:
  `{writtenAt, here, environments: {<id>: {reachable, busy, projects:
  [{id, repoKey, title?, projectIcon?, faviconPath?}]}}}`. `busy` counts threads that are running, starting,
  preparing or queued; a waiting thread waits on a person and does not
  count. The link status `reachable` marks a machine reachable, and
  `unreachable` marks it not reachable; any other status leaves its
  environment out. The live file counts for 5
  minutes after `writtenAt`. Go does not refresh it when the target is this
  session's own task or carries `--take-over`.
  `ledger dispatch pick <slug> --json` reads the host records (D63), the
  `dispatch` setting and the live file, and picks for a backlog task only.
  This machine is always a candidate. Another machine must pass each of
  these checks, in this order:
  1. Its record is at most 48 hours old. A running machine writes it again
     at half that age. An older record passes when the live file lists the
     machine's environment as reachable.
  2. Its record has a T3 environment.
  3. `dispatch.hosts` in the fleet settings (D75) names it with a
     `runtimeMode`.
  4. The live file is fresh and lists its environment as reachable.
  5. It has a T3 project whose repo key is the task's key or an alias, or
     T3 can set one up there (D84).
  6. `dispatch.hosts` does not mark it `disabled` (D82).
  7. Its record's free space is above its own warning level, `diskWarnGb`.
  8. For a heavy task, its record has at least `dispatch.heavyMinMemoryGb`
     of memory. The default is 32 GB.

  A task with a `- requires:` line adds the checks of D86: right after
  check 5, its record does not fail a requirement, and after check 8, its
  record has an Xcode list.

  Each machine left out gets the reason of the first check it fails. A task is heavy when its repo key or an alias is in
  `dispatch.heavyRepos`, in any case, or when its main checkout here has an
  `ios/*.xcworkspace`, an `ios/*.xcodeproj` or a `*.xcodeproj` at its root.
  Each candidate has a capacity: its `capacity` in `dispatch.hosts`, else
  half its performance cores or one thread per 8 GB of memory, whichever is
  less, and at least 1. A record without both counts 1. Its load is its busy
  threads over its capacity. The pick is the candidate that is not low on
  disk, then with the lowest load, where an unknown count goes last, then
  with the most free space, where an unknown amount goes last; a tie goes
  to this machine, then to the first host label. For a heavy task, this
  machine without the memory ranks after every candidate that has it. When
  no machine has it, this machine is the pick, and the pick asks, even with
  `dispatch.auto` true, with the reason in `askReason`. In T3, go then
  starts nothing and shows that reason. The operator may then type
  `/ledger:go <slug> --here`. When the pick is another machine, go asks the
  operator: "Start on <host> (Recommended)", "Start here", "Close"; fleet
  offers "Skip <slug>" in place of "Close". With `dispatch.auto` true, it
  starts there without asking, and drops the session's earlier offer and
  answer, so an earlier "Start on <host>" answer starts no second thread,
  also after a new offer of that host. It starts
  there with `t3_thread_launch`,
  using the pick's environment and project, `dispatch.provider` and
  `dispatch.model`, the host's `runtimeMode` from `dispatch.hosts`, and the
  message `/ledger:go <slug>@<key> --here`, so the new thread does not
  pick a machine again. `<slug>@<key>` is the `task` of the pick, the
  child for a parent, with the key of its repo: a key names the repo on
  every machine, where the path of a checkout differs between machines.
  The receiving machine's `ledger go <slug>@<key>` finds its own checkout of
  that repo as `--repo <key>` does, pulling the store first when it finds
  none. It looks the key up before a folder of that name and never takes it
  as another repo's label, so it starts or clones no task of the same slug
  in another repo.
  Every machine must run this ledger-t3 version: an older receiving machine
  refuses `/ledger:go <slug>@<key> --here`, as its relay check reads no key,
  and this version refuses a relayed `/ledger:go <slug> --here`, which names
  no repo. A pick that names no task offers nothing and starts nothing,
  here or there, and drops the session's earlier offer.
  `<slug>@<path>` keeps working, a path that is no checkout there mapped
  through the ledgers that name it (D65). This machine claims nothing, and the new thread claims the
  task there. T3 delivers the message as a plain prompt after its relay
  line, so the receiving machine accepts the relayed
  `/ledger:go <slug>@<key> --here` as the pick for that task for that turn.
  The new thread then goes on in a fresh session by itself. At the end of
  that turn, the add-on queues `go <slug>` in the same thread with
  `t3_thread_send`, in mode `queue` and with `freshContext`, from a hook.
  The model is still told to queue it, as a fallback. The add-on sends only
  when it recorded no send from the model. When the add-on's send fails,
  the session is not cleared, and the log says to run `/clear`, then type
  `go <slug>`. The
  model may answer the question only with the option the operator picked,
  and an offer ends with the turn. A "Start on <host>" answer approves that
  host's environment, for the task the pick resolved, only: when a newer
  offer for the same task names another environment or resolves to another
  task, or the saved approval names no task, the start is refused and the
  operator is asked again. An answer approves the offer as it stood when the question box
  was called, so a new offer before the answer leaves it approving
  nothing, and so does an answer to a question that does not name the
  offer's slug, or names it as `<slug>@<repo>` that is neither the target
  the pick got nor the `<slug>@<key>` it launches. The hook refuses a `t3_thread_launch` of
  `/ledger:go <slug>@<key> --here` that the model calls, as fleet does,
  unless it names the task of the pick and goes to the environment the
  operator approved for it, or with
  `dispatch.auto` the one the latest `ledger dispatch pick --json` names,
  and each such launch uses that approval up. A subagent's pick in Bash
  changes no offer, and the hook refuses a subagent's launch of
  `/ledger:go <slug>@<key> --here` without using up the main session's approval.
  A pick in Bash starts without asking only when it printed `ask` as
  exactly false; a missing or other `ask` asks the operator. Fleet never answers a
  child thread's question that offers "Start on <host>" or "Start here",
  and passes it to the operator, because the child's hook cannot tell an
  answer sent with `t3_pending_request` from the operator's.
  A live file dated later than now is not fresh. When a
  `/ledger:go <slug> --here` run stops for the
  operator, an "I fixed it" answer approves that same `--here` run once
  more. Only the stop of the latest `/ledger:go` counts: a later run
  replaces or clears it, and the stop of a `--here` run names its exact
  retry command, `--here` included. A task active on a host whose
  environment a fresh live file lists as not reachable shows
  `host offline` in `ledger list` and `ledger show`;
  `ledger go` refuses it and never moves it. A machine with no T3 project
  for the repo gets one before the launch, as D84 says. The core plugin runs no pick and knows neither
  `--dispatch` nor `--here`. It hands each `/ledger:go` to the add-on in the
  state key `ledger.goStart` (the `GoStart` type): once after its checks,
  before `ledger go`, where the add-on may stop the run with go.md lines or
  a text; and once after a stop for a person, where the add-on may name the
  retry command. The add-on takes the token off before the core reads the
  arguments, and keeps the offer, the approval and the stop in its own keys.
  So `--dispatch` and `--here` run only after the core's own checks and its
  session lookup, and the pick is used up only at the start of the run: a
  run the core refuses or stops before then launches nothing and keeps the
  pick, and a stop for a person asks the operator.
  Decided on 2026-12-05. Reason: the operator works on
  several machines, and a task should start on the one with the most room.
  Everything that names T3 lives in the add-on (D67), and a plugin cannot
  write another plugin's state, so the core hands the run over in its own key.
  The allow list stays on each machine and is not synced, because which
  machines this machine may start work on, and with what runtime mode, is
  this machine's choice. A task never moves off an offline host, because its
  worktree and claim are there. The hook queues `go <slug>` because a model that skipped that
  step left a dispatched thread stopped, with no person there to type it.
- **D69** (revised by D71 on 2026-12-06: a child that its parent's run
  started sends the question itself to that thread; any other child sends
  nothing; `parent.thread` comes from the first live copy of the parent
  that records a thread, with no `fleet thread` note fallback) Before a
  child session asks with AskUserQuestion, a ledger-t3
  hook queues `Child <child> of <parent> asks a question.` to the parent
  task's own T3 thread with `t3_thread_send`. `ledger session --json` gives
  that thread as `parent.thread`, read from the `- thread:` and
  `- environment:` bullets of the parent's Location, also of a read-only
  copy of another machine's task, and, until the fleet goes, from the
  latest `fleet thread` note when the Location names no thread. The send
  names the environment when it is not this machine's. Decided on
  2026-12-06. Reason: `t3_thread_wait` returns only when a run ends, so a
  parent never learned that its child waited on the operator.
- **D70** A finished child task hands back to its parent. Its finalize
  question offers no sibling to start and no parent to finalize; a child
  that still has a child of its own starts that child. The session start
  says `Then: hand back to <parent>.`, and `/ledger:next` says that control
  goes back to the parent and names no other child. Its retire prints a
  line to wake the parent's thread, found as in D69, also for a parent on
  another machine; with no thread it says to continue the parent in its
  own session. Decided on 2026-12-06. Reason: the parent runs its own tree,
  so a child session never starts a sibling or finalizes the parent.
- **D71** Every review verdict is logged. A review pass or fail adds an
  event with its time, its verdict, the implementer runs since the review
  before (`--runs`, 1 by default), and whether those runs were planned
  parts of a split (`--split`). A skipped review adds none. The Failure
  gate in `rules/10-operating-model.md` tells the agent to pass `--runs`
  and `--split` on every verdict, a pass too. Decided on
  2026-12-06. Reason: `reviewRounds` counts only failures. With the log, a
  change to model routing can be judged by how often a review rejects the
  work of a single run, of a planned split, and of a retry.
- **D51** `/ledger-t3:status` lists the T3 Code threads of this machine and
  of every reachable linked machine in one answer, built by a hook, not by
  the model. It leaves out subagent threads and settled threads. It keeps a
  thread changed in the last 24 hours, and one that waits, failed or is
  quiet at any age. Each thread gets one state from its `t3_thread_list`
  item: waiting for the operator, with the question that
  `t3_pending_request` lists; probably a permission prompt, when it waits
  and lists no question; running, or running and waiting on another thread;
  quiet, when it runs and has not changed for 30 minutes; failed (failed,
  interrupted, cancelled or rolled back); finished. The list puts *Needs
  you* first (waiting, permission prompt, failed, quiet), then running, then
  finished, then the offline machines, and ends with a count. A thread shows
  its task from `ledger list --json --no-pr-check`, matched by thread and
  environment. The command only reads: `t3_environment_links`,
  `t3_thread_list`, `t3_pending_request` list and read, `ledger list` and
  `ledger hosts`. Decided on 2026-12-05. Reason: the operator works in many
  threads on several machines and needs one place that shows which need
  them. T3 lists no permission prompts, so a waiting thread with no question
  is the best signal there is. Remembering what the operator has already
  heard, parking, notifying and answering need saved state or sending, and
  stay with the control room.

Decided 2026-12-06:

- **D71** (revised by D85 on 2026-12-10: when a child's pick asks with no
  reason, the orchestrator may start it with `/ledger:go <child>@<key>
  --dispatch` and no operator answer, unless the operator told it to ask;
  partly replaced by LLP 0004 on 2026-12-12: `ledger go --from` writes
  `- started by:` only when the child has none, and no go removes it, so a
  re-run keeps the first parent; the relayed `--here --from` launch of a
  child still holds; since parent-signal, `started by` has a second form
  that names the parent, and the relay and the retire wake go only to a
  child whose line names its parent: see LLP 0004 "What parent-signal
  shipped")
  In T3, `/ledger:go` of a parent runs its children, and the
  separate `/ledger-t3:fleet` command is removed. It runs
  `ledger tree run <parent> --json`. That command records the parent's
  `- thread:`, `- environment:` and `- main:` Location bullets, also for a
  backlog parent. It returns the ready children to start, in order: at most
  `fleetParallel` in `~/.claude/ledger-settings.json` (default 2), minus the
  children running now. A child runs when it has started, or when the
  parent's notes hold `launched <child> in thread <thread>@<environment> at
  <ISO time>` for it. Tree run counts such a note for 60 minutes. After
  that, a child that has not claimed its task is ready to start again. A
  note in the old format, with no `at` time, is not counted. A task with no
  children fails with the code `not-a-parent`, and a slug that names no
  task fails with the code `no-such-task`. On either code the add-on goes
  on with the usual `/ledger:go`, so a single task starts as before and a
  new slug reaches the new-task flow. The add-on picks a machine for each
  child with dispatch (D68). It launches a T3 thread with
  `/ledger:go <child>@<key> --here --from <thread>@<environment>`, which
  names the parent's thread, and then writes the `launched` note. When the
  pick needs the operator, the "Start on <host>" question asks, for one
  child per run. The run hands its result to go.md, as a text answer runs
  no model turn: the agent asks that question there and keeps the rules
  for the children's questions. Only a run that fails, or has no child to
  start and none running, answers with text. `ledger go --from` records
  `- started by: <thread>@<environment>` in the child's Location, and
  `ledger session --json` gives it as `startedBy`. A `ledger go` without
  `--from` removes that bullet, so a task the operator takes over no
  longer sends its questions to the thread that started it. The
  "Take over" retry of a held child keeps the `--from` of the go that
  found it held, in the same session (`heldTask.from`). A child with
  `startedBy` sends each AskUserQuestion to that thread, with the question,
  its options and the child's own thread, then ends its turn and waits for
  the reply. When the send fails, the box shows. A child the operator
  started shows the box and sends nothing, in place of the D69 wake. The
  parent answers a question that has a "(Recommended)" option with
  `t3_thread_send` and logs it as a parent note. A question about a merge,
  about the machine to start a task on, or about a command that exited 6
  goes to the operator, and so does a question with no recommended option.
  A retired child's wake says `Run /ledger:go <parent>.`, and that run
  starts the next ready children. The `fleet thread` note is no longer
  read. Reason: the operator has one command to learn, the parent records
  its own thread for the wake, and a child the parent started routes its
  questions to the parent.
- **D72** (partly replaced by LLP 0004 on 2026-12-12: on this machine the
  add-on's own start is `ledger task start`, which sends
  `go <slug>@<key> #start:<id>` from code, and a model's launch or send of
  a message with a `#start:` id is refused; the `--here [--from T@E]` form
  still holds for another machine and for a parent run's child)
  A ledger-t3 hook refuses a `t3_thread_launch` whose message
  starts a task (`go <slug>` or `/ledger:go …`) unless it is the mod's
  own `/ledger:go <target> --here [--from T@E]` form. The refusal names
  `/ledger:go <parent>` and `/ledger:go <slug> --dispatch`. A parent
  ends its turn after its children start and never polls
  `t3_thread_wait` or `t3_pending_request` for them. Decided on
  2026-12-07. Reason: on 2026-12-06 an orchestrator started each child
  by hand with `go <slug>`. No child recorded `started by`, so the D71
  question send never fired, the plan questions blocked unseen, and the
  parent polled about once a minute. A queued send also waits for the
  parent's turn to end, so polling in one turn blocks the wake itself.
- **D73** Retiring a task whose status is `done` is not blocked by an
  unmerged branch that still exists (a detached HEAD with unmerged
  commits still blocks, and a task that is not `done` still blocks),
  and the branch is kept. Retire and abandon also exclude an untracked
  `.claude/build-folders-pruned` from the worktree's dirty count; a
  staged or tracked copy counts like any other change.
  Decided on 2026-12-07. Reason: retire keeps an unmerged branch, so
  nothing committed is lost when a finished task has no PR, and
  `.claude/build-folders-pruned` is the ledger tool's own marker file.
- **D74** A parent run matches a T3 project with no repository
  identity (a repo with no git remote) to a task when the project's
  folder path equals the task's key, which for such a repo is its
  real path. The match is exact: a project registered through a
  symlink or with other letter case does not match, and a path with a
  space cannot be named in the `/ledger:go <slug>@<key> --here` launch
  message, so such a repo still cannot start a child. Decided on
  2026-12-07. Reason: hook modules cannot read the file system to
  resolve a path, and resolving it in the ledger CLI is a larger
  change than this gap needs.
- **D75** The `dispatch` settings live in the store as fleet settings,
  shared by every machine, and the `dispatch` key of the local settings
  file counts only while the store holds none. `ledger fleet set`,
  `unset` and the copy of `ledger store migrate` change them in root mode
  only, and a sync conflict keeps the copy written later (section 4). Decided on 2026-12-07. Reason: the
  settings concern the whole fleet, and editing them on each machine let
  the copies drift apart.
- **D76** Each task has a meter log of raw, dated events, kept apart from
  its record by repo key and slug: stage calls, questions and clear points,
  each naming its session, and no write at the session start (section 4).
  Decided on 2026-12-07. Reason: a report needs each task's time, cost and
  questions, and the record must stay as an older ledger reads it.
- **D77** `ledger report` prints each task's and each lane's cost in USD,
  agent time, operator wait, questions and clear points. Cost and time come
  from the transcripts at fixed prices per model; questions and clear points
  come from the meter log (section 4). Decided on 2026-12-07. Reason: the
  transcripts already hold every token and time, and raw events keep the
  report's definitions changeable.
- **D78** A child whose clear-point question went to its parent's thread
  (D71, "In T3, `/ledger:go` of a parent runs its children") may start
  `/ledger:next` once when the parent's reply picks "Save, clear and
  continue". The guarantee: no clear happens without the parent
  thread's reply to the clear-point question this session relayed. It is
  not the operator's consent. The child's model writes the question box,
  and under that D71 the parent's model picks a recommended option
  itself, so the child's model can obtain a clear by asking. That is
  acceptable because `/ledger:next` saves the ledger first and destroys
  nothing. When ledger-t3 relays a box that offers the option, it keeps
  the parent's thread, the question and the session in memory. The next
  question box, of any origin, or the next prompt ends that note. When
  that prompt's first line is T3's relay line for that thread, and the
  prompt has exactly one line `Answer to "<question>": <label>` for that
  question, whose label is "Save, clear and continue" with or without
  " (Recommended)", ledger-t3 keeps the pick in memory and tells the
  model to run `/ledger:next`. The host refuses a write of another
  plugin's state, so ledger-t3 answers the ledger mod's read of
  `clearApproved` with true while the pick stands for this session.
  Every read uses the pick up, and so do the next question box, the
  next prompt and each write of `clearApproved`: an answer, a use, or
  the turn's end. Any
  other prompt, another thread's relay, another answer, or two answers
  to the question approve nothing. The note and the pick live in memory,
  not in state, so ending them cannot fail, and a reload of ledger-t3
  drops them, which approves nothing.
  Decided on 2026-12-07. Reason: the parent answers the child's
  questions, but only the operator's own pick in a box set the
  approval, so the child stopped at every clear point. T3 writes the
  relay line, not the model, so only the parent thread can send the
  reply.
- **D79** `ledger show --section <name>`, repeatable, prints only the named
  sections, each from its `## ` heading, in the order given and each once,
  without the title line. A name is a heading in any case, with hyphens for
  spaces and without its note in brackets; `next` is short for `next-step`.
  A known section the ledger lacks prints nothing. Any other name fails with
  exit 1 before anything prints, and lists the names. With `--json`, only
  `text` changes. Decided on 2026-12-08. Reason: everything a session reads
  stays in its context, and a session often needs only the plan or the next
  step.
- **D80** A machine the operator names overrides soft exclusions; hard ones
  still refuse; `--on` is operator-only. `ledger dispatch pick` lists each
  machine left out only for a soft reason, such as an away window, low disk
  or too little memory, as `overridable`, with its full pick. A typed answer
  to the question where to start a task names a machine when exactly one
  known host is a whole word of it, it has no question mark and no word
  turns a machine down; it then
  starts there, and the reply says the reason it overrode. A machine left
  out for a hard reason, which T3 cannot launch on, is never started. The
  operator's `/ledger:go <slug> --on <host>` starts the task there with no
  question, or here as `--here` does when `<host>` is this machine; the
  model's is refused. Decided on 2026-12-09. Reason: only the operator may
  choose a machine, and a machine the operator names should win unless it
  physically cannot launch the task.
- **D81** (partly replaced by LLP 0004 on 2026-12-12: a `--new-thread`
  pick of this machine runs `ledger task start`, which goes on in this
  session when it sits in the task's checkout and holds no task; a pick of
  another machine still opens a new T3 thread there)
  A plain request for a new task gets one widget question. "Start
  now (Recommended)" runs `/ledger:task <request> --start`. "Backlog" runs
  `/ledger:task <request>`, which only writes the task. `/ledger:task` never
  starts a task, also with no current ledger; only `--start` and
  `/ledger:go <slug>` start one. Quick work runs
  `/ledger:quick <request>`. `--start` writes the backlog task, then runs
  `/ledger:go <slug> --new-thread`. `--new-thread` sets `newThread: true` on
  the goStart hand-off, and go refuses it beside `--here`, `--dispatch` or
  `--on`. `/ledger:quick` hands a `quickStart` record to the add-ons. An
  add-on may stop it with a message, or with lines for the command to read.
  `ledger dispatch pick --quick [--repo <path>]` picks a machine for quick
  work, which has no task. The core names no T3 tool (D67). Without an
  add-on that stops the hand-off, `--new-thread` switches in this session as
  `/ledger:go` did before, and quick work happens in this session. In T3,
  ledger-t3 starts a `--new-thread` task and quick work in a new T3 thread on
  the picked machine. When the pick is this machine, the new thread opens on
  this machine too. It asks where to start only when `dispatch.auto` is off.
  A launch that fails or cannot happen stops with a plain message. The work
  never falls back to this session. A session outside a T3 thread has no
  `T3CODE_THREAD_ID`; there ledger-t3 sets no stop. In a T3 thread, a
  `--new-thread` run of a parent stops and tells the operator to run
  `/ledger:go <parent>` in the thread that should run its children. The
  relayed `--here` launch cannot carry a parent run, so ledger-t3 opens no
  thread for it. The quick-work message tells the new thread to do the work
  itself. A session that got that message as a prompt does its own
  `/ledger:quick` in this session. With `dispatch.auto` on, a model's
  `/ledger:quick` launches the request text with no operator question. The
  `t3_thread_launch` guard (D72) lets ledger-t3's own quick-work launch
  through and refuses one from a subagent. It checks only the quick-work
  first line: other free-text launches were never guarded.
  Two limits are accepted. First, core's quick hand-off fails open. A throw
  in the session id or cwd lookup, or a failed `quickStart` write, runs the
  work in this session. Core cannot tell T3 apart (D67). Second, in a T3
  thread, quick work outside a git checkout gets no pick, so it runs here.
  `--start` with `--stack` is refused: a stacked task is active at once,
  and a new session starts only a backlog task.
  Quick work keeps the rules of D2, but may run in a new thread. Decided on
  2026-12-10. Reason: a new task took two steps, one to write it and one to
  start it. A new thread keeps the asking thread free for the next request.
  A silent start in this session would take that thread after the operator
  asked for a new one.
- **D82** The operator can disable a machine for new tasks.
  `dispatch.hosts.<host>.disabled` in the fleet settings (D75) is true or
  false; a host entry may hold only it. `ledger hosts disable <host>` sets
  it, adding the entry when it is missing, and `ledger hosts enable <host>`
  removes it, and the entry when it is then empty. Both need root mode, and
  refuse a host with neither a host record nor an entry in
  `dispatch.hosts`; this machine may be disabled. Disabled is a soft reason
  (D80): `ledger dispatch pick` leaves the machine out as `disabled by the
  operator` and lists it as overridable, before an away window, low disk or
  too little memory, and after every hard check. A disabled machine here
  ranks after every eligible remote, and is the pick, with a question, only
  when none is. Running tasks are unaffected, and `ledger hosts` marks a
  disabled host. Known risk: an older ledger version fails validation on a
  host entry that holds only `disabled`, and drops `disabled` when it
  writes the fleet settings, so the new version must run on every machine
  before a host is disabled. Decided on 2026-12-10. Reason: the operator had
  no way to keep one machine out of new work short of removing its
  dispatch entry, which also loses its runtime mode and capacity.
- **D83** Each activity entry names the machine that made the change, and a
  machine can have a short name for views. `ledger hosts short-name
  [<name>] [--clear]`, run on the machine, sets `"shortName"` in its own
  `~/.claude/ledger-settings.json` and on its host record (D63), which other
  machines get with their next sync. A command entry names this machine's
  host label. Each commit of ledger changes carries a `Ledger-Host: <host
  label>` trailer, and a sync entry names the machine of the newest pulled
  commit that changed the ledger; a commit with no trailer, one that is no
  host label, or this machine's own label, names none. The activity console of `ledger serve`
  shows the short name, else the host label (LLP 0000, Activity log; LLP
  0003). Decided on 2026-12-10. Reason: the console did not say which
  machine changed a task. Each machine keeps its own activity log, and its
  entries are tagged, not merged into one log: the log stays outside the
  store, so it is never synced and an append never reloads the task list
  (LLP 0000). The short name lives in local settings, not in the fleet
  settings (D75), because the session start builds the host record from
  the machine's local facts.
- **D84** A machine with no T3 project for the task's repo can still take
  the task, when T3 can set one up there. `ledger dispatch pick` then gives
  that machine a `setup` in place of a project: the repo's keys, the
  folder, whether to clone, the clone address when it clones, and a title
  and icon. The folder is the checkout the machine's host record names,
  else `<reposFolder>/<repo label>` there, the folder `ledger go` would
  clone to. Each host record now carries its `reposFolder` for this. The
  title and icon are those of the repo's project on another machine, this
  one first; the title falls back to the repo name. Such a machine ranks as
  any other. It stays out, with a reason, when it has no checkout and the
  repo has no remote or one that is a local path, when its record has no
  `reposFolder`, or when the key names no folder inside it. Right before
  `t3_thread_launch`, ledger-t3's own code lists that machine's projects
  again. A project of the repo there, in any folder, is used as it is. A
  project in the folder is used only for a repo with no remote, when T3
  names no repo for it. Any other project there, of another repo or of
  none, launches nothing, as that folder is no checkout of the repo. A
  list that is not whole launches nothing too. Otherwise it registers the
  folder with `t3_project_create`, then reads the new project back, for up
  to 3 seconds until T3 names its repo, and checks that the repo is this
  one, or none for a repo with no remote. A setup that clones registers
  first, and clones with `t3_project_clone` only when that fails, then
  registers and checks again. A folder that T3 reads as anything but a
  checkout of the repo loses the project the register made, unless the
  list showed that project, and launches nothing. It sets the icon with
  `t3_project_update`. A failed clone or register launches nothing, says
  which machine and why, with both errors when the clone followed a failed
  register, and tries no other machine. A failed icon still launches and
  says so. Only `/ledger:go <slug> --dispatch` launches the operator's pick
  of such a machine: the hook refuses the model's own `t3_thread_launch`
  for it, and keeps the pick. The approval records that its pick needs a
  setup, so a later offer of the task cannot turn that refusal off. Each
  host record names its `reposFolder` on every write, the hub address's
  too. Decided on 2026-12-10. Reason: a task could start only on
  a machine where someone had already made the project by hand, so a free
  machine sat idle. The setup runs in hook code, not in text the model
  follows, so it happens the same way every time and only for the machine
  the pick chose; the model's own launch would name a project of its
  choosing. Ranking it the same keeps the pick about room, not about what
  was set up before. A setup failure usually needs a person, such as for
  access to the repo, and a silent move to another machine would hide it.
  The host record names only the repos of active tasks, so the folder may
  hold a checkout from an earlier `ledger go`, or from a clone whose
  register failed. A clone into it would fail every time, so the register
  comes first, and the next launch after such a failure uses that checkout.
  A partial list could hide the repo's project, and a setup beside it would
  make a second one. T3 answers a create before it names the new project's
  repo, so only the read-back can tell what the folder holds; it also
  catches a host record whose folder now holds another repo. A project with
  no repo in the folder of a repo with a remote is no checkout of it, so it
  is never used. An approval read against the latest offer could let a
  hand-made launch through after a newer pick of the task named a machine
  with a project.
- **D85** In a parent run, the orchestrator may approve a child's pick of
  a machine itself when the pick asks with no reason, that is only because
  `dispatch.auto` is off. This revises D71. `startChild` marks the offer it
  writes for such a pick with `orchestratorMayStart`. The model's
  `/ledger:go <child>@<key> --dispatch` for this session's offer, with the
  same target and that mark, then runs with no operator answer. It
  launches as the operator's pick does: on the offered machine, with any
  project setup there first (D84), the `launched` note in the parent
  ledger, and the offer used up. The `child:` line tells the agent to run
  it itself, and to ask the "Start on <host>" question only when the
  operator told it to ask about machines, or named another machine for
  that child. Any operator answer to that question, "Close" included,
  removes the mark, and the operator's pick then applies as before. A pick
  with an ask reason stays the operator's: a remote one asks the question,
  and one of this machine still says only the operator can start it. A
  plain `/ledger:go <slug>` offer, a `--new-thread` offer, any `--on` and
  any `--here` from the model are refused as before, and a parent run
  still offers one child at a time. The model's own `t3_thread_launch`
  still needs the operator's pick. Decided on 2026-12-10. Reason: the
  operator wants an orchestrator to push a task tree through with no
  touches, and overrides it by telling the orchestrator, so the widget
  path stays. A pick with an ask reason, such as an away window or too
  little memory, still needs a person.
- **D86** A task can name what a machine must have to start it: a
  `- requires:` line under `## Location`, such as `xcode>=27.3`, with a
  comma between two or more. A requirement is `xcode`, then `>=` or `=`,
  then a version of dotted numbers. Versions compare part by part as
  numbers, and a missing part is 0, so 27.3 equals 27.3.0. Any other name
  or shape is refused, and nothing is written. A line a person wrote that
  does not read, such as `xcode >= 27.3` or `<oops`, and a second
  `- requires:` line are kept as written, and the task fails closed: no
  machine is known to meet it until it is fixed. A whole placeholder,
  `<...>`, and an empty line are no requirement. `ledger task new --requires
  <requirement>`, repeatable, writes the line, and `ledger task requires
  <slug> [<requirement>...]` sets it, or clears it when none is given. The
  host record (D63) holds `xcode`, the version of each Xcode the machine
  has, from the version.plist of each `/Applications/Xcode*.app`; Xcodes.app
  does not count. A machine with no Xcode has an empty list; a record with
  no list is of a machine whose Xcodes are unknown. A requirement is met
  when one installed Xcode meets it. `ledger dispatch pick` leaves out a
  remote machine that fails a requirement for a hard reason, such as
  `needs xcode>=27.3, has 27.2`, and one with no list for the soft reason
  `xcode unknown` (D80). This machine is never left out: when it fails,
  or has no list, it ranks last and the pick asks, as for a heavy task
  (D68). A line that does not read excludes no remote, ranks this machine
  last and makes the pick ask, wherever it falls, with a reason that names
  the line. `ledger go` checks the backlog task it starts, a parent's child
  included, right before it makes the worktree. Before it clones a repo,
  also one named by key, it checks a task with no children, only to save a
  needless clone; it skips a parent, whose child the clone may show, as a
  wrong refusal is worse than a needless clone.
  It reads the Xcode versions this machine has now, not its stored record,
  which may be older than an install. It exits 6 when this machine fails a
  requirement, and names the hosts whose records meet them all, or says
  that no known host meets it. It exits 6 for a line that does not read
  too, and names the line and `ledger task requires`, which replaces every
  `- requires:` line. When the Xcode versions of this machine cannot be
  read, it prints a warning once, before the worktree, and the task starts.
  `ledger task new --requires` with `--stack` or `--here` runs the same
  check before it writes anything. A task with no `- requires:` line works
  as before. A ledger from before D86 refuses a record that holds `requires` or `badRequires`, as its
  record check refuses a key it does not know, so every machine must run a
  ledger with D86 before any task uses `--requires`: the same rule as for
  labels (#182), not D76's, whose record an older ledger still reads.
  Decided on 2026-12-10. Reason: a task started on a Mac with
  Xcode 27.2 when it needed 27.3, and this showed only after `ledger go`
  had made the worktree.
- **D87** `ledger task move <slug> --to <host>` hands an active task to
  another machine. It runs on the machine the task is on, because only the
  machine in `- host:` may write the record. It refuses a worktree with
  uncommitted or untracked files, and lists them. It refuses a record with
  no branch, a detached HEAD, and a worktree on another branch than the
  record names. It refuses a parent task, and so does
  `ledger dispatch pick <slug> --move`: a parent's work is in its child
  tasks, and each child moves on its own. It never makes a commit of
  its own. It pushes the task branch to origin first. Only after the push
  does it change the record: `- host:` names the new machine, a
  `- moved: from <old> at <time>, branch <commit>` line marks the move, and
  a note says to run `ledger go <slug>` there. The claim, worktree, thread and
  environment lines stay as they are. Then it syncs git storage before it
  returns. A failed sync leaves the move as it is, and the result gives the
  reason in `unsynced`. On the new machine, `ledger go <slug>`
  sees the mark. When its copy still names another machine as the host,
  go pulls the store once and looks again before it refuses. It pulls for
  no other elsewhere task: a lost task, one whose worktree is gone, and one
  whose record names no host are refused as found. A go that clones the
  repo of the task does not pull a second time.
  Go refuses, and changes nothing, when `origin/<branch>` lacks the commit of
  the mark. It makes the worktree from `origin/<branch>`. A git failure after
  the folder is made, such as a failing post-checkout hook, removes it
  again. Then one record write names the worktree, main, thread and
  environment of that machine, removes the mark, and takes the claim over
  with no `--take-over`. With no session known, that write leaves the old
  claim as it is. A branch of that name
  there is used when it has no commit the pushed one lacks. Until that go,
  the task counts as not on the new machine either, and its commands say to
  run `ledger go <slug>` there; `ledger store repair` does not list it as
  missing. A machine with no host label is never the new host. Go by
  `<slug>@<key>` there tries that machine's own checkout of the repo before
  the `- main:` of the record, and clones the repo when it has none. The
  old worktree stays on the old machine.
  A move checks the requirements of the task (D86) three times. The move
  pick leaves out a machine as the plain pick does. The move refuses with
  exit 6, before the push, a host whose record fails them or a
  `- requires:` line that does not read; a record with no Xcode list only
  warns. Go on the new machine checks the Xcode versions it has now before
  it makes the worktree; a refusal leaves the mark and the old claim.
  When the task comes back to a machine it was on, go there uses the old
  worktree again, at any path, if it is a linked worktree of the repo on
  the task branch: it fetches and fast-forwards it. Uncommitted or
  untracked files, commits the pushed branch lacks, or another task whose
  record names that worktree make go refuse, and the record stays as it
  was.
  Before go on the new machine, `ledger task move` there hands the task on
  again, the machine it came from included. It skips the worktree checks
  and the push, as the branch is on origin, and rewrites the mark with
  itself as the machine the task left, and the same commit.
  In T3, `/ledger:go <slug> --on <host>`
  of an active task here runs the move, then starts a T3 thread on that
  machine as for a backlog task. `ledger dispatch pick <slug> --move` gives
  the hook that machine; a refused move is shown as it is, and nothing
  starts. When the plain pick finds no backlog task, or fails, as for a
  task active on another machine, and the move pick gives a reason, the
  hook shows that reason; when both picks fail, the machine check failed.
  When only the move pick fails, the message says so and gives its error.
  A task moved to this machine and not yet taken up by go is one to move
  on: the hook moves it to the named machine with no push, then starts the
  thread there. A move on a store with no remote (file or SQLite storage)
  still starts the thread; its result notes `localStore`, as the other
  machine sees the move only if it shares that store.
  A move whose store sync failed starts no thread, as the thread there
  could not see the move; the message says to sync and type the same
  `--on` again. A move that gives no answer, as when it times out, starts
  no thread either; the message says the move may stand, and that
  `ledger show <slug>` tells. The hook gives the move the longest timeout,
  as the go hook gives `ledger go`. For a task already moved to that
  machine, it starts the thread
  with no second move. The session's own task moves too, when `--on` names
  a machine known to be another one. The message then tells that session
  to stop work on the task, as its worktree is stale. The session needs no
  other change: once the record names the other machine, the task is no
  longer the session's own, and its claims are no longer touched from
  here. Decided on 2026-12-10. Reason: a task could only
  continue on the machine that started it. The old machine writes the move
  because a record written by any other machine is put back at the next
  sync. A commit made for the operator could hold work they did not mean to
  commit, so they commit or remove it first. The push comes first so that
  no record names a machine that cannot get the branch. T3 can report a
  new thread as started that never runs. So the ledger never depends on
  the thread: the record alone tells the new machine what to do, and
  `/ledger:go <slug>` there by hand does the same as the thread. The move
  syncs the store at once, and go pulls once, because the `--on` thread on
  the new machine starts before a background push of the store would land.
  Go ends the move and takes the claim in one write, so a go that stops
  midway never leaves a record with no mark that the old session still
  holds. A move can be undone before go, as a move to a machine that is offline or
  wrong would otherwise stay stuck: only the new host may write the record.

## 15. From today to this spec

| Area | Today | Work |
|---|---|---|
| States | backlog, active, parked, blocked, waiting, done, lost, retired; the moves of section 5.1 inside active are one table (`checkTransition` in `tools/ledger/states.ts`), which `ledger task park`, `unpark`, `block` and `unblock`, `ledger store repair --to` and `--lost`, the done mark of a merged PR (`markMergedDone` in `tools/ledger/write.ts`) and `ledger task done` (`doneTask` in `tools/ledger/write.ts`) check before they write; `ledger task block <slug> --on <text>` writes the blocked status line and keeps the claim, and `ledger task unblock` removes it; `ledger store repair` names only `--to` for a blocked, waiting or done task whose folder is gone, as `--lost` refuses it, and `--to` of a lost task removes the lost mark and keeps its status line | set waiting with `ledger task pr` (PR waiting row) |
| Stages | free text in the plan table | `ledger notes stage`, ordered and checked |
| Child order (D16) | `ledger tree order` and `ledger tree depends` set the order and dependency fields; a dependency may name a task in another repo as `<slug>@<address>`; `ledger tree next` and `ledger go <parent>` pick the first child in order whose dependencies are retired or done (`firstToStart` in `tools/ledger/write.ts`) | none |
| Parent runs (D71) | `ledger tree ready <parent> [--json]` lists every ready backlog child in order and each running child (`changeParent` and `startable` in `tools/ledger/write.ts`); `ledger tree run <parent> --json` records the parent's thread, environment and main, and gives the children to start within `fleetParallel`, counting a `launched` note for 60 minutes (`treeRun` in `tools/ledger/write.ts`); it fails with the code `not-a-parent` for a task with no children and `no-such-task` for an unknown slug (`FailureCode` in `tools/ledger/failure.ts`); in T3, `/ledger:go <parent>` launches them and notes each launch (`runParent` in `mods/ledger-t3/hooks/dispatch.ts`); a child with `- started by:` sends its questions to that thread (`askParent` in `mods/ledger-t3/hooks/register.ts`), and since LLP 0004 a go writes that bullet only when the child has none and never removes it; a retire of a child prints the line that wakes the parent's thread, from its Location (`wake-parent` in `tools/ledger/retire.ts`, D70) | none |
| Ledger writes (D38) | `ledger notes` writes each item; the PreToolUse hook denies Edit, Write and MultiEdit of a store path and shell commands that write one: a redirect, tee, sed -i, cp, mv, rm, rmdir, touch, truncate, mkdir, ln, sqlite3 without -readonly on the database, git commands in the clone other than reads, and a git clone, a log, show, diff, diff-tree, diff-index or archive --output, or an archive -o into the store; a `--help` or `--version` before the first operand of cp, mv, rm, rmdir, touch, truncate, mkdir, ln or tee, with only options before it, counts as no write, and one after an operand as a file name, as the BSD tools of macOS read it; rm, rmdir and an mv source also count when they name a folder above the store, and a glob counts when it could match a store path; `ledger` itself is allowed unless it redirects into the store (`storeWriteReason` in `tools/ledger/hooks.ts`). The operator resolves a sync conflict in a terminal; the hook's reason and the sync's conflict messages tell an agent to ask them. The hook catches habit, not an adversary, so it misses interpreters, bash -c, eval, dd, rsync, install, chmod, find -delete, xargs from stdin, GIT_DIR=, variables other than HOME, pushd, where `cd -` leads, a command after a `case` pattern's `)`, symlinks through missing folders, git init with an explicit destination, git clone with no destination run inside the clone, `git config --file` on the clone's config, a target that starts with a command substitution (one that ends in `.claude/ledger.md` is still denied), cp -R of a folder's contents (`<src>/.`) over the store's parent, sqlite3 `file:` URIs with `mode=rw`, a `#` inside `$(...)`, which it reads as a comment as bash does, cp with a process substitution `<(...)` as a source, the arguments after a process substitution (`tee < <(printf x) .claude/ledger.md`), `git clone --separate-git-dir` into the store, and sqlite3 dot-commands that name another file (`.backup`, `.save`, `.output`); it counts a `cd` behind `&&` or `||` as run (`false && cd /tmp`), and of the cds in the branches of an `if` it counts the last in the text (`if true; then cd .claude; else cd /tmp; fi`), and it counts a cd inside a function definition as run even when the function is never called (`f() { cd ..; }`); it expands each brace group of a word without a cap on the words that makes, as habit commands hold few; it reads a shortened git apply long option (`--cach`, `--ind`, `--app`) as no option and does not count the file that `git apply --stat --build-fake-ancestor=<file>` writes; it does not unquote a quoted redirect target such as `>> $'ledger.md'`; it does not read `git archive -o<file>`, with the file attached to `-o`, as an output, counts every `-o` of a git archive, so one that names a store path denies even when a later `-o` wins, and counts an `-o` after `--` as an output; it does not check git `--output` targets outside the store root, such as the legacy .claude/ledger.md (`git diff --output=.claude/ledger.md HEAD`); it reads an option value of `--` as the end of options, so it does not see a `--dry-run` after it (`git fetch --server-option -- --dry-run`), and it reads a `--list` or `-l` after `git branch --format` or `--sort` as list mode, though git takes it as that option's value and creates the branch named after it (`git branch --format --list <name>`, `git branch --sort -l <name>`); it denies `git branch -a <name>` and `git branch -r <name>` in the clone, though git rejects both and creates nothing; it resolves a redirect on a `cd` command in the folder the cd leads to, though bash makes it in the folder it starts in (`cd .claude >ledger.md`); it matches a bracket class in a glob as the C locale does, and an unknown class (`[[:foo:]]`) as any one character; it keeps the folder unchanged after a cd to a path that is no folder, or that does not exist when the hook runs, so it denies a write that a failed cd skips (`cd /dev/null && printf x >> ledger.md`) and one into a folder an earlier command makes (`mkdir x && cd x`); it reads a `--help` after touch -d, -r or -t, truncate -s or -r, or mkdir -m as that option's value, so it denies the command though the tool rejects the value, and when it looks for that `--help` it does not skip the value of a long form (`--date`, `--reference`, `--size`, `--mode`); it reads a `{` after a process substitution as opening a group (`echo <(true) {`); it decodes a `$'...'` here-document delimiter one character per escape, so a delimiter of non-ASCII byte escapes (`$'\xC3\xA9'`) does not match the line bash ends on; and it does not join a here-document body that holds a command substitution with a line after it that ends in `&&` | none |
| Gates and widgets (D3, D33–D37, D52, D59, D60) | `ledger task gate plan`, `pr`, `merge`, `goal`, `abandon` and `finalize` print the question as JSON (`finalize` prints a list of one or two, see the Finalize row): at most three actions, each with a label and a one-line description, the first ending in "(Recommended)", then Close (`buildGate` in `tools/ledger/gates.ts`); the plan question carries the plan summary and step count and is refused without them (`planQuestion` in `tools/ledger/gates.ts`, `setPlanSummary` in `tools/ledger/notes.ts`); the pr question ends with the task's autonomy level and, once that applies, has `autonomy.run` and asks only what is left (`prQuestion` in `tools/ledger/gates.ts`, `setAutonomy` in `tools/ledger/notes.ts`, D59); the plan-approval condition is in `rules/10-operating-model.md`, and the multi-select Close rule, the ❓ rule and the walkthrough exception are in `rules/20-writing.md` | none |
| Awareness (D26–D28) | the session start in a folder that owns a task gives a report of at most 20 lines in a fixed order: the task with its state, stage and kind; what needs the operator, in this order (what the PR check found, done tasks of its tree and of the task's own descendants, a merged PR named as such only when the task has one, open questions, blocked tasks of its path and siblings, tasks another session holds), at most 5 items; the path from the root; up to 8 siblings with their state; the Next step; and, for a task with a parent line, what the finalize question offers next in the tree, from the one decision function the report and the gate share (`nextInTree` in `tools/ledger/finalize.ts`; `sessionReport` in `tools/ledger/awareness.ts` maps its result to the line): the report asks it about the session's task at the session's checkout, as the gate does, with a `repoOf` that reads the store alone, so two checkouts whose repo key the store does not know are not one task; while the task has a child not retired, a child line with no ledger included, the child to start, else no line; otherwise `Then: hand back to <parent>.`, also when the parent's ledger is not found or does not list the task (D70); a child's report never advises to finalize an ancestor; a bare child line marked started names a child even when no ledger has its slug, so it is such a line, not prose, while a bare line marked retired with no ledger left is a child whose archive copy was deleted and blocks nothing (`namedChildren` in `tools/ledger/tasks.ts`); a child counts as open by its ledger, not by the mark on its line under Children, as finalize counts it; the walk down a tree resolves each child line against the main its parent was resolved at, as finalize does, never against the main a child's record names, which may be relative, and a parent or root is walked at the main it was found at; a main checkout, or a folder that owns no task, gets what the PR check found, then the open trees of its repo, at most 12 and fewer when the PR lines need the room, each live task under a tree its parent lists it in or else heading its own, with lost children not counted as open, and the question to ask the operator, a new task or quick work alone when no tree is open (`openTreesReport`); a parent whose thread waits on tasks below it that it started, at any depth, gets ` — ⏳ waiting for <thread>/<task> doing <reason>` after its line, several joined by `; ` (`waitingOn` in `tools/ledger/waiting.ts`); the report reads every task from the store alone, with no git call per task (`storedTasks`), and finds a task in another repo by the main its record names, never by git there, so one the store cannot place counts as not found (`storedRepoOf`); a done task's line points to `ledger task gate finalize <slug>`, with `--` before a slug that starts with `-`, and for a task of another repo with `@<main>` only when the store knows a checkout of its repo: the checkout the walk down the tree found the task at, not the main its record names, which may be stale; for a task of another repo whose checkout the store does not know, the line says to ask that gate, with the slug alone, from a checkout of its repo (`finalizeAdvice` in `tools/ledger/awareness.ts`, which names the gate with `gateCommand` in `tools/ledger/write.ts`); hook failures, the sync notice and migration hints stay outside the report; `ledger statusline <folder>` prints `<slug> · <stage>`, with the state when it is parked, blocked, waiting or done, from the store alone: no pull, no gh (`statusLineText`); for a waiting parent, the first wait and ` +N` for the rest, read from the live tasks, active and backlog, with no git call, and `hooks/statusline.sh` shows it after the branch | `ledger session --tree` and the refresh at prompt submit (section 12) are not built; the session start gives the report itself |
| Finalize (D21, D49, D60) | `ledger task gate finalize [<slug>]` prints a JSON list of one or two questions: when the task has no child left, a single-select Retire or Keep with no Close, then a multi-select question of the other actions plus Close; else one multi-select question. The other actions are the other done tasks of the repo as one action, except those on another machine, then start the task's own next child; a child task offers no sibling to start and no parent to finalize (D70); the retire says the session leaves the worktree first when it runs inside it (`finalizeQuestion` in `tools/ledger/finalize.ts`, `nextToStart` in `tools/ledger/write.ts`, `buildGate` in `tools/ledger/gates.ts`); the dry run before each retire is in `rules/10-operating-model.md`; retire updates the parent and prints the line that wakes the parent's thread, else says to continue the parent in its own session (`parentActions` in `tools/ledger/retire.ts`) | none |
| Retro (D56) | `ledger task gate retro [<slug>] --lesson "<label> — <description>"` prints the retro question as JSON: a multi-select tick list of at most three lessons, the first recommended, and a Close that saves only the ticked lessons and goes on to finalize; a lesson on two lines, a label used twice or a label named Close is refused (`retroQuestion` in `tools/ledger/gates.ts`, the `--lesson` option in `tools/ledger/cli.ts`); when to ask it, before the finalize question, and where ticked lessons go are in the End of task bullet of `rules/10-operating-model.md` | none |
| PR waiting (D19, D20, D39) | not tracked | `ledger task pr`; waiting state refused without a PR link; GitHub check at session start |
| Proof (D40–D42) | unit tests (see [LLP 0000, Checks](0000-ledger-architecture.explainer.md#checks)); the rule in `rules/10-operating-model.md` that a run of zero tests is not a pass | scripted agent runs: full lifecycle, failed review, Close-then-resume; run on demand and before release |
| State storage (D7) | the location gives backlog, active or retired; inside active, the tool-written Location line `- status: <value>[ <date>][ — <detail>]` gives parked, blocked, waiting or done, and none is active (`parseStatus` and `statusText` in `tools/ledger/format.ts`, `toTask` in `tools/ledger/tasks.ts`); an old `Parked: <date> — <reason>` line under `## Next step`, or a `- state:` line with one of those values, reads as that status, and the next write saves it as the status line (`withStatus` in `tools/ledger/record.ts`); `ledger show` and `ledger list` mark a waiting task that names its PR done when `gh pr view` says the PR is merged, and say to finalize it with the question from `ledger task gate finalize <slug>`; they skip a task that has no live git worktree of its repo on this machine, such as one of another machine, one whose folder is gone, or one whose folder git does not list as a worktree, and a write of the done mark that fails is a warning on stderr (`markMergedDone` in `tools/ledger/write.ts`, `prState` in `tools/ledger/git.ts`); lost line (`- lost: <date> — folder <path> not found`, or `- lost: <date>` when no worktree is recorded; any other `- lost:` line is a note) | none |
| Task records (D8, D29) | Markdown files are the source; task list is a cache parsed from them; active ledger only in the worktree | one structured record per task in the store; Markdown rendered by `ledger show`; no worktree copy; one-time conversion |
| Task list (D9) | a query over the store: `findTasks` in `tools/ledger/tasks.ts` reads every task from it each time, scans no folders, and nothing caches the result; each active record names its repo and worktree; `ledger store repair` (`tools/ledger/repair.ts`) points a task whose folder moved to its new folder, or marks it lost | none |
| Repo identity (D10) | remote address, normalized by `remoteKey` in `tools/ledger/repo-key.ts` as D10 says, else the main checkout's path; a remote that is a local path keeps its case; `ledger store migrate --repo-ids` converts old tasks once and keeps an alias map; `ledger store repair --remote` files a renamed remote's tasks under the new key and keeps the old address as an alias; before a move starts, a task stays under the old key when its main checkout is gone or belongs to another repo, when it names no main and no alias exists yet, or when the new key has a live task with its title's slug; it refuses the whole command, moving nothing, when an alias of the old key files a live task whose slug the new key has, or when the new key is an alias of a third key already, as that would chain two aliases; it also moves evidence left under the old key whose archive copy is under the new key, and leaves an unreadable record there, names it and exits 1; it writes the aliases before the moves when the plan moves everything, so a run that stops after the moves leaves the alias a rerun finds, and takes them back when a move fails; evidence whose archive copy is under neither key stays and does not block the alias; on git storage a failed commit exits 1, keeps the aliases, which are never committed, and says to run `ledger store sync`, also when a move failed too; repair, commands and sync recognise pending moves when the alias points to the new key, the old HEAD path is gone on disk, HEAD has nothing at the new path or the same blob there under the same spelling, and the new file matches the new path by exact spelling and has the same blob; repair names an unreadable old evidence folder and exits 1; a rerun finishes a record or Markdown linked under both keys without checking the checkout again; it refuses an old key that shares the new key's store folder; file moves check the inode before removing a source or taking back a target, so a writer can reclaim a stale lock and keep its update, except in the limits LLP 0000 records; a dependency that names the old key names the task filed under the new one | none |
| Hook failures (D11) | allowed, error not visible | failure log at session start |
| LLP 0000 upkeep (D12) | the rule in `CONTRIBUTING.md`; the reviewer check in `agents/reviewer.md`; the `npm run llp` warning (`llp0000Warnings` in `tools/llp-refs.ts`); the other `npm run llp` checks, in [LLP 0000, Checks](0000-ledger-architecture.explainer.md#checks) | none |
| Labels (D53, D54) | `labels`, a field of the task record (`tools/ledger/record.ts`), checked by `labelsOf` in `tools/ledger/labels.ts`; the colour registry is the `Labels` interface in `tools/ledger/store.ts`, kept as `~/.claude/ledger-labels/<label>.json`, the `labels` table of `~/.claude/ledgers.db`, or `labels/<label>.json` in the git clone, where `resolveLabelConflicts` in `tools/ledger/sync.ts` keeps the earlier entry during a rebase; `labelPainter` renders them; `--label` filters `list`, `task archive`, `tree show` and `worktrees` (`tools/ledger/cli.ts`); the plugin passes it through (`withoutLabels` in `mods/ledger/hooks/register.ts`); a parent's labels reach its live descendants through `relabelDescendants` in `tools/ledger/write.ts`, from `tree add` and `notes label add|remove` | none |
| Design refs (D46) | `designRefs`, a field of the task record (`tools/ledger/record.ts`), set by `ledger task new --design-refs` with the LLPs that `/ledger:task` and `/ledger:go` pick | none |
| LLP decisions (D47) | the Plan gate in `rules/10-operating-model.md` reads the design refs before the plan and puts lasting decisions in an LLP in the same PR; `agents/reviewer.md` checks that they reached one | none |
| Deploy migration (D48) | `ledger store migrate --pending` lists the one-time moves from their own dry runs (`tools/ledger/pending.ts`); `bin/deploy` offers them after Deploy, has a Migrate menu entry, and runs them with `--migrate` (`tools/deploy.ts`, `tools/wizard.ts`) | none |
| Task kinds (D14) | none; every task is treated as code | `--kind`; stages per kind |
| Claims (D5, D17) | `ledger task claim` with expiry; `ledger go` claims on start | none |
| Thread settle (D61) | a claim in T3 records `- thread: <id>` (`inThread` in `tools/ledger/claims.ts`); a retire or abandon queues the thread and its environment as a file in `~/.claude/ledger-t3-settle/` and prints `settle-thread <id>` after it deletes the active ledger, before any hint or parent wake (`settle-thread` in `tools/ledger/retire.ts`, `queueSettle` in `tools/ledger/settle-queue.ts`); the ledger-t3 hooks drain the queue in the background, one drain after another, after every Bash call, after `/ledger:retire` and at each turn end, so no hook waits on it except a claim (`drainSettleQueueLater`, which chains `drainSettleQueue`, in `mods/ledger-t3/hooks/register.ts`); when a `go <slug>` prompt or `/ledger:go` claims a task, they wait up to 5 s for that drain (`drainsEnded`), then drop any queued settle of the calling thread and unsettle it (`dropQueuedSettlesHere` in the same file, `settleT3Thread` and `unsettleT3Thread` in `mods/ledger-t3/hooks/t3.ts`) | none |
| Thread links (D62, D64) | a claim in T3 records `- environment: <id>` from `userdata/environment-id` of `$T3CODE_HOME`, else of `~/.t3`, beside `- thread:`, and drops it when there is no id (`readT3Environment`, `t3Environment` and `inThread` in `tools/ledger/claims.ts`); `ledger list --json` rows carry `thread` and `environment` (`listed` in `tools/ledger/cli.ts`); a go prompt is the first paragraph after an optional T3 relay line (`goSlug` in `mods/ledger/hooks/register.ts`) | none |
| Host records (D63, D64) | the `Hosts` interface in `tools/ledger/store.ts`, kept as `~/.claude/ledger-host-records/<host>.json`, the `hosts` table of `~/.claude/ledgers.db`, or `hosts/<host>.json` in the git clone (`tools/ledger/hosts.ts`); each store refuses a record that would not read back or in which the pre-push scan would find a secret (`hostRecordToWrite` in `tools/ledger/hosts.ts`, `holdsSecret` in `tools/ledger/secret-scan.ts`); the session start writes this machine's record after its pull when `needsWrite` says so, and closing the store commits it (`noteThisHost` in `tools/ledger/this-host.ts`, `noteHost` in `tools/ledger/hooks.ts`), with only a warning and no recorded sync problem when that commit runs out of time, hits a network error or waits too long for the clone lock (`close` in `tools/ledger/git-store.ts`, `clearsByItself` in `tools/ledger/clone.ts`); `ledger store migrate` copies the records the target lacks and, with `--remove-source`, removes them from the source (`tools/ledger/migrate.ts`); a record with no environment keeps why in `environmentMissing`, `no-t3` or `unreadable` (`readT3Environment` in `tools/ledger/claims.ts`, `parseHostRecord` in `tools/ledger/hosts.ts`); `ledger hosts` lists them, with the reason in the env column (`hostsText` in `tools/ledger/hosts.ts`, `tools/ledger/cli.ts`) | none |
| Requirements (D86) | the `- requires:` bullet and `requires` field (`tools/ledger/record.ts`, `parseLocation` in `tools/ledger/format.ts`), parsed and compared in `tools/ledger/requires.ts`; `ledger task new --requires` and `ledger task requires` (`createTask` and `setRequirements` in `tools/ledger/write.ts`); the host record's `xcode` list (`installedXcodes` in `tools/ledger/this-host.ts`, `parseHostRecord` in `tools/ledger/hosts.ts`); the pick leaves out a remote that fails a requirement, and ranks this machine last (`remoteSelection` and `pickMachine` in `tools/ledger/dispatch.ts`); `ledger go` exits 6 right before the worktree, and before a clone for a task with no children (`requirementsHere` and `checkBeforeClone` in `tools/ledger/write.ts`) | none |
| Clear points (D13) | rule text; operator types `/ledger:next` | one line of advice past the size, no question after a review; agent starts `/ledger:next` after the widget choice |
| Start step (D18) | `ledger go` installs packages, claims the task, and files its active record under the repo's key, naming its worktree (`promote` in `tools/ledger/write.ts`) | none |
| Session start list | can be out of date when another session changes tasks | read the tree from the store at session start (D8, D9) |
| Failure handling (D22–D25, D71) | each `ledger notes stage review pass` or `fail` adds an event with its time, verdict, `--runs` and `--split` to the record's `reviews`, the `- reviews:` line under `## Location`, and a sync merge keeps the events each side added (`tools/ledger/record.ts`, `tools/ledger/record-merge.ts`); each `ledger notes stage review fail` adds one to the record's `reviewRounds`, the `- review rounds: <n>` line under `## Location` (`tools/ledger/record.ts`); the second asks for the next round at higher effort and for the operator to be told, and from the third on the task is blocked on "review rejected three times" and the output says to ask the operator, while the stage moves as given (`recordStage` in `tools/ledger/notes.ts`); from the third on, a task that is blocked already keeps its block reason, one that is parked or waiting is refused, as it cannot move to blocked, a lost one is refused as by every `ledger notes` write, and a backlog task is not blocked, nor does the output say it is; `ledger task abandon [<slug>] --reason <text>` retires a task as retire does, but lets an unmerged branch through and keeps it; its first step adds the note `<date> abandoned: <reason>` to the live ledger, as the last line of its own `## Notes`, never under a child report copied into it, so the ledger is archived with it; a dry run and a check that stops the abandon write no note, and a ledger that holds an abandon note already gets no second one; when a retire archived the ledger already, it adds no note, leaves that copy as it is, finishes as a retire run again does and warns that the reason is not saved (`abandonTask` in `tools/ledger/retire.ts`); `ledger task gate abandon` asks the operator to confirm first; the Failure gate in `rules/10-operating-model.md` states the review limits, that a failed subagent is reported and not retried, and that a merge conflict goes back to build | none |
| Command groups (D30) | `task`, `notes`, `tree`, `store`, `worktrees` groups, with `go`, `list` and `show` as short forms (`tools/ledger/cli.ts`); the old names exit as unknown commands | none |
| Report size (D31) | every `ledger notes` write shortens the report of each reviewed or done step to one line; `ledger notes check` fails over 16,000 characters and names the three largest sections (`tools/ledger/notes.ts`); past ~4k tokens, `notes/ledger-checkpoint.md` has the agent move bulky parts to `.claude/evidence/` first and split into child tasks only when the work splits | none |
| Deploy permissions (D32) | `settings.policy.json` allows `ledger notes`, `go`, `list`, `show`, `tree show`, `tree next`, `tree ready` and every `task` command except `retire` and `abandon`, the `--help` of `ledger`, `ledger task` and `ledger tree`, the read-only T3 Code tools and `mcp__argent`; deploy merges the list into `~/.claude/settings.json` and removes each rule of `RETIRED_ALLOW_RULES` (`tools/apply-policy.ts`); `bin/deploy --kind agent\|human` saves `machineKind` in `~/.claude/ledger-settings.json`, and on an agent Mac deploy links `hooks/agent/` and merges `settings.policy.agent.json` after the base policy, a human Mac loses those hooks, and a Mac with no kind keeps them as they are (`tools/deploy.ts`); `ledger drift` names where a Mac differs (`tools/ledger/drift.ts`) | none |
| Merge and goal gates (D4, D15) | `ledger task gate merge` asks *Merge now* and `ledger task gate goal` asks *Goal met* (`tools/ledger/gates.ts`); the PR check's line for a PR whose checks and review passed names the merge gate (`tools/ledger/pr-check.ts`); `ledger task done [<slug>]` marks a task done: one with no PR at once, one with a PR only once gh says it is merged, and it refuses a backlog task and every move the state table refuses (`doneTask` in `tools/ledger/write.ts`); the Merge and Goal met bullets in `rules/10-operating-model.md` run it, then End of task | none |
| Session name (D43) | renamed to the task's slug on every task change: the prompt hook titles each `go <slug>` the session does not already claim, unless the title is already that; the turn end renames to the worktree's task, else to the task the session claimed, whenever the title differs from the last one it set, and retries a T3 thread rename that has not yet succeeded; a T3 parent thread is titled with its plain slug, waits or not, as `ledger task title` gives it for the thread and its environment, failing while a record it needs cannot be read (`threadTitled` in `tools/ledger/cli.ts`); its agent ends each turn with a child open with the lines `ledger task waiting [<parent>]` prints, one per open child, `⏳ waiting for <thread>/<task> doing <reason>` or `⏳ waiting for <task> to start` (`knownOpenChildren` in `tools/ledger/waiting.ts`), which `--save` also makes the parent's next step, joined by `; `, as `parentRunInstructions` in `mods/ledger-t3/hooks/instructions.ts` and `rules/60-subagent-mechanics.md` say; in a session that knows its own thread, that title work is the one writer of the thread's title and renames only after fresh reads that worked, so a thread that no one task records keeps its title, as every thread does while no T3 environment is known, and a session that cannot read `T3CODE_THREAD_ID` renames none (`titleOwnThreadLater`); the parent's hooks rename it after a dispatch, at each prompt submit and turn end, and where the session takes a task, and the child's hooks after a claim a mod runs, at each prompt submit and turn end, and after each retire, abandon or park of it in a Bash script, chains included, each only when T3 shows another title and never while a hook waits (`retitle` and `titleThreadsLater` in `mods/ledger-t3/hooks/title.ts`); each call gives up after 5 seconds, and a read that fails, exits non-zero or gives no whole answer renames nothing | none |
| Worktree location (D6) | inside the main checkout | unchanged: the session-switch test failed (confirmation on every switch); D42 is the safeguard |
| Build folders (D44, D45) | `.claude/worktrees/.build/<name>/<configuration>`, from `bin/cc-dd-path`; `rules/90-builds.md` and `hooks/derived-data-gate.sh` use it; retire deletes the task's folder; `ledger worktrees derived-data` is gone; `prune-orphans` matches folder names to worktrees (`tools/ledger/worktrees.ts`) | none |
| Disk budget (D55) | `ledger task pr` sheds the worktree (`shedWorktree` in `tools/ledger/worktrees.ts`); `installPackages` clones from the main checkout (`tools/ledger/install.ts`); the disk line comes from `tools/ledger/disk.ts` in the session start and prompt hooks (`tools/ledger/hooks.ts`); `ledger worktrees` shows free space and marks shed rows | none |

# Ledger Everywhere 0.54.0

Run `ledger-v2 subscriptions` to see which Claude and Codex accounts are
signed in on this machine, how much is used and when each login ends. It works
in any terminal, needs no T3 or canvas host and uses no model tokens. It
reads the default profiles, the one your shell selects and T3's provider
instances. Add others with `--claude DIR` or `--codex DIR`. The same
`account` value on two profiles or machines is one shared allowance. Only
`status: ok` carries limits. A null percentage is unknown, never free.

Claude shows an account from its profile and reads usage with a saved login.
The two can differ. A profile is `unknown` when the saved login belongs to
another organization, when a file login is newer than the Keychain login, or
when two accounts show the same usage. Sign in again on that machine to clear
it. These checks catch known mix-ups. They cannot prove every match.

Claude readings are reused for 5 minutes and marked `cached`. `checkedAt` is
when the usage was read. Use `--fresh` to read again. Claude refuses frequent
requests. `lastKnown` then holds the previous reading and is never current.

See every machine at once from one that can reach the others over SSH.

```sh
ledger-v2 subscriptions all --on agent@mini-1,agent@mini-2
ledger-v2 subscriptions all
```

`--on` remembers the hosts. Each account appears once with its newest reading
and the machines that can use it. A terminal gets a table of what is left.
Agents get JSON with `usedPercent`. Choose with `--table` or `--json`. Other
machines may answer with readings up to an hour old, to limit requests. If
one machine's weekly reset differs from the others for the same account, its
login is reported as doubtful. Every machine needs version 0.38 or newer.
A Codex or Claude login held only in the Keychain can look signed out over
SSH and is then `unknown`. Antigravity reports limits per model group without
naming its account, so its rows stay per machine and are never added up.

Before starting a new session, ask which account to use.

```sh
ledger-v2 subscriptions suggest claude --model Fable
ledger-v2 subscriptions suggest codex
```

It names one account on this machine, says why and gives the command that
starts it. It skips accounts that are signed out, unknown or used up for the
model. It prefers those with at least 20% of the 5-hour limit and 5% of the
week left. Among them it picks the one with the most weekly allowance left
per day until the reset, since that is lost first. Percentages do not show
how large a plan is. Nothing is started or reserved, so two sessions started
together can get the same answer. `t3` lists the T3 instances that use the
account. If it is empty, T3 cannot start a session with it yet.

To use several accounts, give each its own directory and sign in once.

```sh
ledger-v2 subscriptions add claude ~/.claude-team --label Team --share-instructions
ledger-v2 subscriptions login
ledger-v2 subscriptions login --on mini-m5-2,mini-m4
```

`add` remembers the directory in `~/.config/ledger/subscriptions.json` and
links the Ledger skill into it. `--share-instructions` also links your
`~/.claude/CLAUDE.md` and `rules`. Existing files are kept. Use the
directory `default` to label the CLI's own profile.

`login` runs the provider's own sign-in for each listed account that is
signed out or ends within 7 days. Name labels to sign in again earlier.
It reports `different-account` or `same-account-as-LABEL` if the browser
was signed in to the wrong one. `--on` repeats it over SSH, one machine at
a time, adding the accounts there first. It needs SSH access as the user
who runs the agents and this version of ledger-v2 there. Otherwise run the
same two commands on that machine. Each machine gets its own login. No
token, code or password passes through Ledger. Over SSH Claude stores the
login in a file in that account's directory. A login already in the Keychain
would stay in use, so Ledger refuses that sign-in and reports
`needs-local-terminal`. Run it in a terminal on that machine instead.
`forget LABEL` removes the entry only.

To add an account to T3 as well, create a provider instance with the same
directory. Ledger matches the two.

Before creating or updating a tree, compare the [six planning examples](../canvas/graphExamples.md)
with the requested outcome. Use `create-tree --dry-run` or `update-tree --dry-run`.
A supporting host returns `quality.findings` alongside `result`. Inspect the
affected IDs and the reason for each suggestion. If `quality.truncated` is
true, split the preview into smaller edits. A missing quality field means the
host did not run this check. A clean preview cannot establish operator intent.
Only an authorised write saves the plan.

All-spaces planners can run `reviews [PARENT_ID]` for pending requests, including folded tasks. New Review reports require a reviewer, check and evidence as shown in the skill.

From 0.47.0 a report can carry `needs`, one line that says what the operator must do. `inbox` lists these requests, tasks that are ready to start and stuck tasks in all spaces. Both need a host with the same support. Reports without `needs` work with every host.

From 0.53.0 `show`, `tree`, `find`, `selected`, `selected-changes` and `prepare` download only the tasks they need, not the whole space. The output is the same. An older host does not know this and answers 404. The client then reads the whole space, as before. `recap` and `doctor --online` always read the whole space.

0.54.0 adds `save-draft`, `save-decision` and `read-saved` for drafts and decisions on a task, and the on-call round that drafts first and asks one question for each pull request. Both need a host of the same release, so update the host first. An older client can still do everything else, and a round tells it to update.

When planning Ledger work, cite the relevant sections in `description.links`.
See `schema apply set-description` for a canonical GitHub URL example.
Task reads return `llps` with each document's number, title, URL and source
task ID. Children inherit the nearest placed ancestor's references per
document. Review `missingLlps` for named documents without links. Links
never change delivery conditions.

The pilot gives agents an on-demand canvas reader and a short skill.
M5 Pro 1 keeps the database. No checkout, secret, background service,
startup hook or harness-specific SDK is required on the client.

Use `spaces` to inspect configured repositories. All-spaces planners can
stage named roots with `--space SPACE stage-v1 JSON` and
preview a [staged multi-repository history](../migration/import-tree.md)
from any project with `ledger-v2 --space SPACE import-v1 --dry-run`.
Use `schema stage-v1` for selection, `schema import-v1` for approval and `schema v1-history` for evidence.

With all-spaces planning, run `ledger-v2 --space sdk-on-call on-call-round expo/expo`
to start a [shared round](../rounds/README.md). Each answer says what comes
next. The first scan covers 24 hours. Later scans start where the last completed
scan stopped. The agent drafts each review before it asks about it. Update the host
first and then every client. A client that does not know the drafts is told to update.
Run `ledger-v2 --space sdk-on-call on-call-round expo/expo history` (with
optional `--pr REF` or `--issue REF`, `--round ID`, `--cursor CURSOR`,
`--limit N`) to read indexed round history without GitHub calls or active-round
changes.

Preview an on-call round from any profile against a compatible host.
Use `ledger-v2 schema on-call-round` offline for the required arguments.
For example, `ledger-v2 --space trial on-call-round example/app --since 2026-02-01T09:00:00Z`
reads one registered repository and the space's unread changes. The host
may reuse GitHub arrivals for 60 seconds. Check the returned upper bound
and coverage gaps before drawing conclusions. No decision or checkpoint
is saved and no task, notification or GitHub object is changed.

Every profile includes an offline JSON reference. Run `ledger-v2 schema`
to list actions or `ledger-v2 schema update-tree edit-row` for a single
operation. See `schema report` for the Waiting stage and corrections,
and `schema apply set-description` for task repository, branch and PR fields.

All-spaces planners can register a PR or issue without first following it
in a browser. See the [agent commands](skill/SKILL.md) and the
[host budget](../follow/README.md). Use an explicit space and a registered
repository. Run `ledger-v2 schema link-pr`, `schema link-issue` and
`schema changes` for offline help. A pending operation needs an authorised
retry to finish. The existing low-level `apply` commands still require
fresh evidence and an explicit repository ID.

After a merge, `ledger-v2 --space SPACE refresh-pr TASK REF` queues one new
read of a PR linked to that task. The host observer runs once a minute. The
answer says whether it was queued and when the PR was last read. This needs
a host with the same feature. An older host refuses it with a clear message.

For delivery PRs, `link-pr` accepts `--wait` for one bounded retry.
`link-status OPERATION --wait` can finish an interrupted registration and
requires the original authority. If still pending, retain the operation ID.
Use read-only `ledger-v2 --space SPACE reconcile TASK_ID` at handoff, even
for past work. Check the actual report, parent, requirements and local
completion. A pending request or description URL cannot satisfy a PR gate.
Use `stage` and `parent.stage` for effective state. The last report has
`reportedStage` and `reportRevision` (null and 0 if absent). Check
`completion.reasons` for outstanding work and `completion.needsLocalWork`
for independent work. A group or checklist can finish automatically.
Record required checks as rows before handing off. A read writes no report.

## Images on tasks

```sh
ledger-v2 --space SPACE images TASK
ledger-v2 --space SPACE add-image TASK before.png after.png --caption 'Seed list'
ledger-v2 --space SPACE get-image TASK IMAGE --out before.png
ledger-v2 --space SPACE caption-image TASK IMAGE 'Seed list, one column'
ledger-v2 --space SPACE remove-image TASK IMAGE
ledger-v2 --space SPACE restore-image TASK IMAGE
```

PNG, JPEG, WebP, GIF, AVIF, SVG and HEIC work at any size and number. Task
reads list each image with its ID, caption, type and dimensions, never its
bytes. `get-image` never overwrites a file. Any profile can read. Changes
need all-spaces planning and a host with the same feature. See
[LLP 0022](../../llp/0022-task-images.decision.md).

## Drafts and decisions on tasks

```sh
ledger-v2 --space SPACE save-draft TASK [--head SHA] TEXT|-
ledger-v2 --space SPACE save-draft TASK --posted ID|--dropped ID
ledger-v2 --space SPACE save-decision TASK TEXT|-
ledger-v2 --space SPACE read-saved TASK [--history [COUNT]]
```

A task keeps one current draft of up to 20000 characters of Markdown and a list
of the operator's decisions, up to 1000 characters each. Saving a draft again
replaces it and keeps the older one in the history. `--history` shows the newest
10 saves, or `COUNT`, and `older` says how many more there are.

`--posted ID` and `--dropped ID` mean that this draft no longer waits. The ID is
`operation` in the answer to the save and `draft.id` in `read-saved`. If a newer
draft has replaced it, nothing is marked and the command says so. Add `--agent NAME` to say who reports it,
`--operation ID` to repeat a save safely and `--dry-run` to try it.

All of them need all-spaces planning and a host with the same feature. `show`
and `recap` give only dates. Saving never allows posting. See
[LLP 0012](../../llp/0012-agent-owned-execution.decision.md#save-drafts-and-decisions-on-the-task).

## Public npm releases

Inspect `ledger-v2 --space SPACE npm-links TASK_ID` and `ledger-v2 schema apply link-npm`.
Use an exact version, including an explicit prerelease when appropriate.
The host queries registry.npmjs.org for the public package name. Use tracking
for visibility or delivery to require publication. All delivery requirements
share local handoff. The host automatically verifies the task when publication and all other gates clear.
Refresh requests respect the host budget. No client publishes packages.

## Order delivery steps

Use `ledger-v2 schema apply set-delivery-order` for the offline example.
With all-spaces planning, first read `ledger-v2 --space SPACE reconcile fix`
and the owning tasks' `pr-links` and `npm-links`. Given an existing merge
link and public release link, preview this example with
`ledger-v2 --space SPACE apply --dry-run -` on stdin.

```json
{"action":"set-delivery-order","operation":"release-after-merge","revision":0,"source":{"type":"npm","taskId":"fix","name":"@team/cli","version":"1.2.3"},"prerequisites":[{"type":"pr","taskId":"fix","repoId":"42","number":7}],"fulfilment":"agent-with-approval"}
```

Use the source's order revision from `deliverySteps` (zero on first creation).
Apply the complete rule, then reconcile again. To clear, send an empty list
and omit fulfilment. The revision survives clearing. Each rule applies to
one task's delivery link in this space. Read `nextAction` and check evidence
before acting. The rule never grants permission or triggers publication.

## Space hierarchy

Use `spaces` to follow `parentSpaceId` links. A missing parent means top
level. Use stable IDs for repeated names. Paths are display text. Never
infer a parent from a repository, prefix or checkout. Nesting does not
share tasks, settings, repositories or permissions. To create a child, add
`parentSpaceId` to `create-space`. To move a branch, target the moving
space with `--space ID apply --dry-run` and the following shape.

```json
{"action":"rename-space","operation":"move-sdk","spaceId":"sdk","revision":2,"title":"SDK duty","parentSpaceId":"expo"}
```

Preserve the observed title unless renaming. Use the latest space revision,
a fresh operation ID and the requested parent's ID. Use null to return to
the top level. Omitting the parent preserves it on rename. Recheck the
preview before applying an authorised change. Move active children out
before removing a space and restore removed ancestors first.

## Operator preferences (experimental)

Use `ledger-v2 schema prefs` for supported choices and the
[confirmation protocol](guides.mjs). All-spaces
planners share an operator-private library through the authenticated host.
For global commands the configured space supplies the signed transport.
For repository-specific changes, supply the space and registered repository.
Project history includes inherited defaults. Apply a project override on
explicit lookup. Only approved global presets can be distributed to provider files.

For example, `ledger-v2 prefs global propose questions widget` previews
the wording. Show the exact diff and obtain an explicit decision. Then
use `ledger-v2 prefs global decide TICKET OK` or substitute `Cancel`.
A saved version does not modify local files. Run
`ledger-v2 prefs global preview-install` on each intended machine. Review
the exact block and target paths before authorising
`ledger-v2 prefs global install DIGEST`. Recheck for three unchanged
targets and test a fresh conversation. No separate agent service runs.

These account-level rules also affect tools outside T3. Check alternate
provider homes first. The command refuses ambiguous Gemini rules, symlinks,
unrecognised managed edits and stale previews. A failed write attempts
local rollback. After interruption, inspect each target before retrying.
Restore with a confirmed `rollback VERSION` followed by a fresh, approved
distribution. Version 0 removes managed rules. The client installer and
its rollback never change these preferences. They manage only the separate
[task rule](#keep-tasks-updated).

## Named guidance

Give a presentation preference a name and the narrowest relevant scope.
For example, preview a rule for SDK duty from any project.

```sh
ledger-v2 --space sdk-on-call prefs expo/expo guidance workflow reviewer sdk-duty propose triage-details "Include the full PR URL and label unknown checks."
```

Show the exact scope, wording and inherited fallback. After an explicit
decision, use the same prefix with `decide TICKET OK` or `decide TICKET Cancel`.
Use `effective` for current rules and `history` for earlier versions.
An override applies by name. Removing it reveals the inherited value.
Every removal and restore needs its own preview and approval.

Shared rounds return current guidance with each question. Other Ledger tasks can
read guidance on demand. Suggestions rely on the active agent noticing
repeated corrections in the current conversation. Ledger has no background
transcript reader. Guidance cannot change permissions or grant GitHub access.

## Manage saved choices in the canvas

Open **More options → How agents work with me** and choose who it is for:
Everywhere, a repository of the current space, or one saved review workflow.
The page shows which value counts there and where an inherited one comes from.

Your own click saves a choice at once, with Undo. **Same as everywhere** makes
a repository follow the global choice again. Rules in your own words are saved
with **Save rule**. A workflow can go over a repository rule with the same
name, and a repository can go over a global one. **Earlier versions** shows
what a restore changes before it does.

Saving does not install rules on machines. That needs a separate preview and
confirmation. Agents still show each change and ask before they save one.

## Repeatable tasks

Use **More options → Workflows** to discover local and inherited trees. The [workflow
guide](../procedures/README.md) covers conversion, versioning and run history.
All-spaces planners can start with these read-only commands.

```sh
ledger-v2 schema workflow
ledger-v2 --space ledger workflow catalog
ledger-v2 --space ledger workflow runs ID --open --limit 20
ledger-v2 --space ledger workflow run RUN_ID
ledger-v2 --space ledger workflow versions ID
ledger-v2 --space ledger workflow insights ID
```

For Disk cleanup use `workflow runs ID --machine "MBP M4 Max" --open`.
When machine is the only input, a confirmed start resumes the matching
unfinished run in the same space for that operator and workflow. Names
ignore ASCII case and trailing spaces. Use the same name across sessions.
Recheck the physical target and candidates. After completion, a new run
has fresh decisions. Omit `--open` to include completed runs, then read
`workflow run RUN_ID` for the latest root report with any recorded totals.

`workflow runs` returns bounded indexed summaries newest first (default 20, cap
100) without loading plan bodies. Filter by optional workflow ID, `--open`, or
exact `--pr REF` / `--issue REF` (number, `#number`, `owner/repo#number` or
exact GitHub URL). Pass `--cursor` for the next page; restart from page one if
membership changes. Load one full run on demand with `workflow run RUN_ID`.

Preview `workflow save TASK_ID` on an ordinary task tree. For machine-bound
cleanup, add `'{"fields":["machine"]}'` after the task ID. Preview a new
run with `workflow start ID '{"machine":"MBP M4 Max"}'`. Use the registered
reviewer tree for SDK duty. Direct `start` is resume-aware: if a preview
returns an open matching review in `resume`, confirming resumes that existing
run without creating duplicate tasks. Only after approval of each preview repeat
that exact command with `--confirm DIGEST`. Starting creates tasks. It grants no
execution permissions. Resume an existing run via `plan-tree TASK_ID`.

For [direct revisions](../procedures/README.md#improve-a-saved-definition),
read `workflow versions ID` for versions and pending proposals and
`workflow insights ID` for recurring patterns.
`workflow propose ID REVISION_JSON` saves a private draft immediately.
`workflow revise ID REVISION_JSON` previews a new version. Confirm only
after explicit approval. The signed request must fit 16 KiB.

## Show this machine on the canvas

Machines in the canvas toolbar shows who is reporting, the installed version,
T3 runs and what each account has left. Each machine sends its own report.

```sh
ledger-v2 machine preview
ledger-v2 machine install
ledger-v2 machine status
ledger-v2 machine remove
```

Each `add` sets the whole adapter list for that repository. Name
`--adapter` once per adapter, such as `--adapter cli --adapter t3`.

`preview` prints the exact report and sends nothing. `install` needs operator
approval. It creates two files and starts one launchd job.

- `~/Library/LaunchAgents/local.ledger-v2.machine.plist` runs
  `ledger-v2 machine report` every 5 minutes and at login. It keeps no log.
- `~/.local/share/ledger-everywhere/report-key.pem` is a private key that can
  only send reports. The last readings are kept beside it in
  `machine-state.json`.

On the canvas host, back up `planning-grants.json` and add the printed
`keyId`. The name shown in the canvas comes from here, not from the machine.

```json
"KEY_ID": { "access": "machine-report", "name": "Mini M4", "publicKey": "-----BEGIN PUBLIC KEY-----...", "expiresAt": 1830000000000 }
```

Write the file beside the original and rename it. No restart is needed. The
host keeps only the latest report per machine, in `machine-reports.json`.
Until the key is allowed, a machine sends one refused request per run and
reads no usage. An offline or sleeping machine does the same or nothing.
Usage is read with the official CLIs at most every 30 minutes. No agent or
model runs. A machine counts as reporting for 15 minutes and a reading as
current for 45. `remove` stops the job and deletes all three files. Remove
the key from the host too, which also hides the machine. Run `remove` before
rolling back to a version older than 0.43.0.

## Run a dispatcher on this machine

A dispatcher lets the canvas start agents here when the operator presses
Start ([LLP 0023](../../llp/0023-dispatched-actions.decision.md#the-dispatcher)).
There are three adapters. `record`, the default, writes each call to a local
file and starts nothing. `cli` ([LLP 0025](../../llp/0025-cli-dispatch-adapter.decision.md))
starts Claude in the background in a new worktree on the attempt's branch,
with the account that `subscriptions suggest claude` names. It offers the
modes `acceptEdits`, the default, and `dontAsk`, and it is offered only for
a Claude version that passed its qualification (2.1.358). `t3`
([LLP 0024](../../llp/0024-t3-dispatch-adapter.decision.md)) launches a new
T3 thread in its own worktree, in the T3 project whose root is the checkout.
It is offered only after `machine dispatch t3 approve`, for a T3 server
version that passed its qualification (0.1.16 or 0.1.18).

```sh
ledger-v2 machine install --dispatch [--space SPACE] [--days 90]
ledger-v2 machine dispatch add owner/name /path/to/checkout [--adapter record|cli|t3]...
ledger-v2 machine dispatch forget owner/name
ledger-v2 machine dispatch t3 approve [--ceiling approval-required|auto-accept-edits|auto|full-access]
ledger-v2 machine dispatch t3 status
ledger-v2 machine status
ledger-v2 machine remove
```

`install --dispatch` needs operator approval for each machine. It creates
`dispatch-key.pem`, an installation ID and the launchd job
`local.ledger-v2.dispatch`, which has `KeepAlive` and `AbandonProcessGroup`,
so agents it starts keep running when it exits. It prints the grant entry
to add to `planning-grants.json` on the canvas host, with `access:
"dispatch"`, the `installation`, `expiresAt` and `spaceId` if `--space` was
given. Add the same `installation` to this machine's `machine-report` entry.
Run it again to renew: it keeps the key and prints a new entry. `status`
warns 14 days before the printed `expiresAt`.

The job polls the host every 15 seconds with what it offers: the
repositories it serves and, for each, the adapters with their providers,
models and modes, and whether an adapter call is in flight. It never sends
a path. Start is offered only for a machine whose dispatcher reached the
host in the last 2 minutes and offers the choice. Each claimed attempt gets
one local record under `dispatch/`, written once, before the single adapter
call. The worktree branch is `ledger/<action>.<attempt>`. If it exists
locally or as a remote-tracking ref, the attempt fails with `branch
exists`. After a restart, a record whose call is still open is reported in
flight, and one whose process died is looked up and reported, never called
again. When a new client is installed, the dispatcher stops claiming, waits
for its adapter call and exits, and launchd starts the new version.
`remove` stops both jobs and deletes their keys and files, but keeps the
local attempt records.

With `cli`, the worktree goes under `dispatch/cli/worktrees/` and Claude's
stdout and stderr under `dispatch/cli/logs/`, named by an opaque log ID. The
receipt is the session ID, the mode Claude reports in its `init` event, the
account label and that log ID. If Claude does not answer within 30 seconds,
or the dispatcher stops before it does, the adapter looks for the session
file under the account's `projects/` and matches its working directory. It
never starts Claude a second time for an attempt.

With `t3`, the dispatcher calls the T3 MCP server on this machine as an
outside MCP client. `t3 approve` needs the operator: it registers the
client "Ledger dispatcher <installation>", prints a `/connect-agent` URL to
open in a browser on this machine, and waits for the approval. Approve it
in T3 with the same mode as `--ceiling` (default `approval-required`). The
token, its expiry and the ceiling are stored in `dispatch/t3/session.json`
with mode 0600, never in a host record, and never printed. The adapter
offers only modes up to the ceiling and never asks for one above it. The
approval lasts 30 days and has no refresh: after that the adapter offers
nothing until `t3 approve` runs again. The receipt is the thread ID, the
mode T3 reports for the thread and the provider instance as the account,
with the hosted thread link only when T3 Connect is on. After a lost reply
or a crash, it reads the thread whose ID T3 derives from the attempt's key,
and never launches a second time.

## Prepare and install

Use Node 22+ on a trusted operator account with Tailscale access to the
canvas. From this directory, package the release with

```sh
COPYFILE_DISABLE=1 tar -czf ledger-everywhere-0.54.0.tgz install.mjs client.mjs spaces.mjs rules.mjs distribute.mjs subscriptions.mjs machine.mjs agent-rules.mjs guides.mjs dispatcher.mjs record-adapter.mjs cli-adapter.mjs t3-adapter.mjs skill/SKILL.md README.md PILOT.md
shasum -a 256 ledger-everywhere-0.54.0.tgz
```

Transfer the archive privately. Compare its SHA-256 with the approved
value from a separate trusted channel before extracting it in an empty
directory. From the extracted directory run

```sh
node install.mjs --url https://mac-mini-m5-pro-1.tail0e98ab.ts.net:8444 --space ledger-v2
```

This installs the same skill at ~/.agents/skills/ledger-everywhere and
~/.claude/skills/ledger-everywhere. Other compatible harnesses can read
the bundled skill/SKILL.md. A model name alone doesn't establish discovery.
The command and both skill links follow a shared current pointer under
~/.local/share/ledger-everywhere. The installer refuses conflicting files.
It leaves earlier local planning skills and Quick Work alone. Check for
overlapping instructions when qualifying each harness.

## Short skill, detailed guides

A chat keeps the copy of a skill that it loaded first, also after an update.
A compaction can bring that old copy back, keep only the start of it or drop
it. The skill is therefore short and points to `ledger-v2 schema guide TOPIC`,
which works offline and always matches the installed version. The texts are in
[guides.mjs](guides.mjs). The rule below asks agents to load the skill again
after a compaction. Put new details in a guide and keep each skill under
15,000 characters.

## Keep tasks updated

An install with `--all-spaces-planning` also gives the agents on the account
one fixed rule. It asks them to keep a chat's existing Ledger task updated
and never to look for one. Other profiles cannot report progress, so they
do not get it. The wording is in [agent-rules.mjs](agent-rules.mjs).

| Agent | Where it goes |
|---|---|
| Claude Code | Its own file, `~/.claude/rules/ledger.md` |
| Codex | A marked section in `~/.codex/AGENTS.md`, or in `AGENTS.override.md` if that file has text |
| Antigravity | A marked section in `~/.gemini/AGENTS.md` |

Codex reads only one global file. Antigravity supports separate rule files,
but T3 Code gives it a home that links only `AGENTS.md`. An agent without a folder in the home directory is left out. Run the same
install command again after adding one. Alternate provider homes are not
covered.

The installer changes only its own section and keeps everything around it.
It skips a linked file, an edited section and a `ledger.md` it did not
create, and prints the path and reason under `agentRules`. A skipped file
never stops the install. `ledger-v2 doctor` shows the same list, where
`unchanged` means the rule is in place.

Add `--no-agent-rules` to install without the rule or to remove it. Repeat
the flag on each upgrade. Rollback restores the earlier version's rule, or
removes it if there was none. New sessions pick up a change.

## Conditional work

Use `schema apply set-step` to author workflow rules and `schema workflow`
for run decisions. Check `reconcile TASK_ID` for step state and revision.
Agents can evaluate only assigned agent conditions. The canvas handles
operator choices and approvals. Declining leaves the task waiting.
When a step applies and awaits approval, use its current `stepState.revision`
and an exact list of candidates. For example, preview a request with

```sh
ledger-v2 --space ledger workflow request-approval TASK_ID REVISION '{"summary":"Remove one finished worktree","targets":["/repo/worktrees/finished-123"]}'
```

Use 1–50 distinct targets. Each entry and summary must be a trimmed single
line of at most 240 characters. Keep the signed request under 16 KiB. Review
the preview, then repeat with `--confirm DIGEST` to record the request.
If the confirmation response is lost, retry the identical confirmation
before a decision to recover the same link. Reconcile if the request changed.
Send the resulting `approvalLink` in chat and pause. Opening the link grants
nothing. A chat reply cannot approve the step.

After the operator decides on the canvas, run `reconcile TASK_ID`. Require
`ready`, `approved`, and the same request ID, run, machine and targets.
Recheck actual candidates and execution authority before acting. Changed
targets require another request. Respect a decline. If work already happened,
record what happened and avoid repeating it.

See [conditional steps](../procedures/README.md#conditional-steps).

## Verify or revert

- Run `~/.local/bin/ledger-v2 doctor` offline. Compare the version, space,
  origin and four hashes with the approved files. Local integrity checks
  can detect drift but do not authenticate the publisher.
- Explicitly run `~/.local/bin/ledger-v2 doctor --online` from the target.
  Check [pilot criteria](PILOT.md) before wider use. M5 Pro 2 reached
  the development canvas in preflight. M5 Pro 1 failed its self-connection
  before TLS completed. Keep its existing local tools until qualified.
- Repeat the install command from a verified newer bundle to upgrade.
  Run `node install.mjs --rollback` from the extracted bundle to restore
  the previous release or remove the managed links on first installation.
  Release files remain private on disk. Restart agent sessions to refresh
  discovered skills. After an interrupted install inspect the current link,
  managed paths and install.lock before retrying.

## Read by date and check usage

Use `ledger-v2 recap yesterday` or `ledger-v2 recap 2026-12-17` for a
local calendar day. Output includes the machine time zone and UTC timestamps.
At most five reports per task reach this client. An empty result cannot
establish that no work took place.

Use `ledger-v2 usage TASK_ID` for a single placed task and its inclusive
tree. Only the usage endpoint is queried. Keep estimates separate and
treat unpriced usage, unknown quota and missing data explicitly. An empty
hub returns `no-data`. It cannot establish zero usage.

## Boundaries

Commands and examples are in the [skill](skill/SKILL.md). The default profile uses
GET only. Append `--canvas-control` to the install command for addressed
`open`, `focus`, `highlight`, `select` and `deselect` commands. This profile
requires no signing key and refuses `prepare` and `submit`. Check the
profile with `ledger-v2 doctor`. No profile follows redirects. Tailscale Serve supplies the operator's
identity. Reads may target any space visible to the trusted account.
They cannot restrict other tools available to the same account. Deploy
only to accounts already trusted to use the canvas. There is no proof of
agent identity or task ownership. Never inject identity headers.

Most commands fetch the configured space into memory, then return a compact
answer. No board cache is written. Reports are limited to the most recent
observations. The canvas can omit folded details and external parents.
An incomplete view cannot establish permission to proceed. Keep canonical
continuation, Quick Work, build and execution skills
outside this pilot.

## Planning across all spaces

Install with `--all-spaces-planning` on each approved machine. Use a separate
private key per installation as described below. The host grant for each
verified fingerprint contains `"access":"all-spaces"`, `publicKey` and
`expiresAt`. Omit `spaceId`. Never infer full access from a missing scope.
Revocation takes effect on the next request. Use `planning-check` to test
the signature and current grant without changing the board.

The remote CLI uses the host planner for `apply`, `report`, `create-tree`
and `update-tree` in any existing or future space. Direct requests use a
60-second signature and the planner's operation IDs and revisions. Use
`plan-tree` for full planning inspection. Follow the [skill](skill/SKILL.md)
for explicit targets. Selection-based requests still use the numbered tab
and draft checks. Neither route permits execution or merging.

With a compatible host, preview any of the four direct writes using
`--dry-run`. For example, pipe the proposed report JSON to
`ledger-v2 --space ID report --dry-run -`. The host checks the same
permissions and revisions, then rolls back and returns
`{"dryRun":true,"result":...}`. The preview does not guarantee a later
write will succeed. HTTP validation failures display known fields and
safe diagnostics. Unrecognised response text stays private.

## Selected planning pilot

On a trusted installation, generate an Ed25519 key once and keep the PKCS8
PEM private at `~/.local/share/ledger-everywhere/planning-key.pem` (0600).
Verify the public key fingerprint independently. Install with the extra
`--planning` flag. The canvas host maintains a private `planning-grants.json`
in the fixture directory keyed by lowercase SHA256 of SPKI DER. Each value
contains `spaceId`, `publicKey` (SPKI PEM) and `expiresAt` (epoch milliseconds).
Remove a key by atomically replacing the file to revoke future submissions.
Rollback of client files alone does not revoke a key.

For a task selected for the agent, `prepare child ID 'Title'` creates a local
draft. Use `rename` or `row` for a title or checklist entry. The agent submits
the exact draft with `submit DRAFT_ID` after a clear instruction or chat
confirmation. Retry the same ID on uncertainty. Private drafts expire in
15 minutes and files older than one hour are removed on the next prepare.
The old `propose` command and manual canvas review remain available.

The signature binds the origin and complete change to the installation.
The server checks the grant, space, selection, placement and item revisions
on the signed planning route. Shared edits affect other views of the task.
A key identifies an installation, not a particular conversation or human.
Chat confirmation is a skill instruction. The existing operator canvas
route remains available to the trusted account. This grants no execution role.

## Address one tab

The three digits in the toolbar address one tab. When the operator says
“use canvas 042”, run `use-canvas 042`. This remembers the exact tab for
this conversation on this machine. Use `status` on demand to recover the
target after a context reset and `forget-canvas` to clear it. A one-off
`--canvas 017 selected` leaves the default unchanged. Without a stable
conversation ID, pass `--canvas NUMBER` each time. For a sequence use
`--canvas NUMBER@UUID` with the reference returned by `status`.

Require a target for selection, selected changes, proposals and view commands.
If missing, unavailable or reassigned, ask for the visible number. Never guess,
scan for another tab, broadcast, or retry a remembered number without its
identity. Changing a selection never wakes an agent. A number grants no new
permissions. Confirm the current space before acting on selected tasks.

Conversation defaults use T3CODE_THREAD_ID or CODEX_THREAD_ID and an
origin-scoped private file. LEDGER_CANVAS accepts a pinned NUMBER@UUID.
An explicit flag takes precedence. Regular space queries keep the installed
default unless the caller explicitly supplies a space or canvas.

## Follow up on a selection

`ledger-v2 selected-changes` reads up to three recent work and three PR
updates for each of five selected tasks. Use `selected-changes ID` for
remaining selected tasks or up to twenty updates per source. A `more` flag
indicates older entries in the task sheet. The command rechecks the selection,
includes seen updates, and neither acknowledges changes nor contacts GitHub.

## Space switching and tree batches

Run `ledger-v2 spaces` to discover IDs. For example,
`ledger-v2 --space 'Canvas workshop' recap` reads that space once.
Exact IDs take precedence over unique full titles. An unknown or ambiguous
name fails without changing the default. Use `tree ID` for a scoped view.

Single-space grants require an explicit `"tree": true` field to apply tree
batches in the granted space. Follow the [skill examples](skill/SKILL.md).
The signed JSON envelope is limited to 16 KiB. A selected, placed task
anchors each transaction. Both endpoints of a dependency must be inside
the subtree. Retries return the stored created IDs for the same signed input
while the grant, selection and draft remain valid. Independent new roots and
cross-space placement changes require the direct planning route.

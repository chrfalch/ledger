# Decisions

Why this setup is shaped the way it is. `rules/` holds the rules, `README.md`
holds the mechanics, this file holds the reasons. Add to it when you change
something and the reason is not obvious from the diff.

## 2026-09-17 — Source of truth

**A git repo, not Claude project knowledge.** Project files are static uploads.
They have no diff, no history and no rollback, and every change needs a manual
re-upload. A repo gives all four.

**Symlinks for what the repo owns.** The agents and the ledger template are
symlinked into `~/.claude/`; the rules and notes are copied per machine (see
"The contract ships as rules"). Editing the repo is deploying the symlinked
ones, so there is no second step to forget.

**A policy merge for what it does not own.** `~/.claude/settings.json` and
`~/.codex/config.toml` hold state the apps write for themselves: plugins,
marketplaces, first-run flags, project trust levels, MCP servers. An earlier
`deploy.sh` copied those files whole, which would have reverted anything the app
wrote between deploys. Deploy now sets six named keys and leaves the rest alone.

**Codex is optional.** Four of the seven agents wrap the Codex CLI. The other
three and the whole orchestrator contract work without it, so deploy applies
Codex policy only when its config exists.

## 2026-09-17 — Security posture

**`approval_policy = "on-request"` and `sandbox_mode = "workspace-write"`.**
Neither key was set, so the setup relied on an undocumented CLI default.
CLAUDE.md demanded `untrusted`, which Codex CLI 0.153.4 does not accept; the
only values are `on-request` and `never`. `workspace-write` is the strictest
sandbox that still lets implementers write, and reviews pass `-s read-only` per
call anyway.

**The blanket trust entry was removed.** A `[projects."<home>/repos"]` entry
granted `trust_level = "trusted"` to every repository under the tree. It made
the other 33 specific entries meaningless and silently covered repos that take
outside contributions. Removing it leaves those 33 as the real list.

**Two permission prompts restored, one usage notice kept.**
`skipDangerousModePermissionPrompt` and `skipAutoPermissionPrompt` suppressed
the prompts the gates depend on. `skipWorkflowUsageWarning` is a usage notice
rather than a safety gate, so it stayed.

**Always pass `-m` to codex.** The config default model is not the one the
routing table names. Relying on it routes work to the wrong model with no error.

## 2026-09-17 — The ledger

**The ledger lives at `.claude/ledger.md` relative to the session's working
directory.** The rule used to forbid a ledger in the main checkout, but both
hooks read the current directory, and that is where the loop actually runs.

**Resume is `/clear` then `go`.** The SessionStart hook prints the ledger, so no
task name is needed. The old wording asked the user for `continue <task name>`.

**The hooks glob two worktree layouts.** Repos here use both
`.claude/worktrees/` and `.worktrees/`. The hooks covered only the first, so
some ledgers were invisible at session start.

## 2026-09-17 — the contract

*(This section predates the rules split. What it calls CLAUDE.md now lives as
the files under `rules/`.)*

**One source per rule.** Compact Instructions restated the ledger's own
contents, and the routing bullets restated the Fleet reference table. The
duplicates went. The point was not size — the saving was one line — but that a
future edit cannot make two copies disagree.

**A green run can be an empty run.** A repo whose Jest `testPathIgnorePatterns`
ignores `.claude` collects zero tests inside a `.claude` worktree and exits 0.
That is a silent false green straight past the Test-first gate, so it is
recorded there.

**References to skills that do not exist were removed.** CLAUDE.md and three
agents pointed at `codex-implementation`, `codex-review` and
`codex-computer-use`. None of them are installed.

## 2026-09-17 — History

**Squashed to a single commit.** The first commits carried one machine's entire
Codex config: absolute paths, 33 project trust entries and a private MCP server.
Deleting the file at the tip does not remove it from history, and this repo is
meant to be shareable.

## 2026-09-22 — Context discipline

**Measured: 86.4% of the bill is context, not generation.** Eight weeks of main-thread
transcripts (131 sessions, 13,247 turns) came to $2,328 at list prices: $1,432 cache
reads, $580 cache writes, $317 output. The fleet reads 257 tokens for every one it
writes. Every earlier attempt to cut spend targeted what the model writes, which is
13.6% of the total.

**UI automation dominates per call.** `mcp__argent__*` results average ~14,000 tokens
and cost $0.64 a call, against Bash's $0.0096 — 70x. One twelve-minute run in August
cost roughly $59 because 35k-token view hierarchies were re-read 130-155 times by the
turns that followed. Hence the rule to run argent work in a subagent, where the results
die on return.

**Whole-file reads are real but small** ($18 across 169 `Read` calls), and briefs are
fine as they are — every lane returns more output than its brief costs (researcher
0.27x, reviewer 0.44x, runner 0.68x, opus-implementer 0.92x). The rules added to
CLAUDE.md are aimed at what stays in context, not at what gets written.

**Concentration, not average, is the problem.** Ten sessions out of 131 are 57% of all
cache reads; three are 40%. The worst ran 1,389 turns at 469,345 tokens per turn.
Splitting long sessions is the largest available lever, and the ledger plus `/clear`
is already the mechanism for it.

**Rejected on measurement:** per-task model routing (worth $0.25 over eight weeks), a
model to perform verification (the checks are deterministic), and a model to classify
verification output (there are almost no verification clusters). The rule that replaces
them: exit code, then parse a known format, then a model — and only when the first two
are impossible.


## 2026-09-22 — Opus 5.5 across the Opus lanes

**All four Opus lanes move to `claude-opus-5-5`.** Model string verified against the
CLI before the change. Anthropic published Opus 5.5 the same day at $4/$20 with cache
reads at $0.20/M, against Opus 5's $5/$25 and $0.50/M.

**Cache read is why this matters, not the headline rate.** The eight-week measurement
put cache read at 61.5% of a $2,328 bill and generation at 13.6%. A 60% cut on the
dominant component is worth an estimated $900 over an equivalent window — roughly 15x
every applied token-reduction rule combined, and 3,600x the per-task routing question
that was closed on measurement.

*Basis of the $900.* The per-model read/write/output split is not in the data, so the
corpus-wide split (61.5 / 24.9 / 13.6) was applied to the Opus 5 lane total of
$2,026.71. Opus is 92.6% of turns, so the approximation is close — but this is an
estimate, not a measurement. Fable's mix runs the other way: its cache writes exceed
its cache reads. Treat the figure as an order of magnitude, not a forecast.

**Routing-table cost score raised 4→5.** Opus 5.5 now pays Sonnet 5's cache-read rate
exactly. It stays 2x Sonnet on input and output, but that covers 13.6% of spend. The
practical cost gap between the Opus and Sonnet lanes is now small.

**"Move main-thread turns to Sonnet" is withdrawn.** It was the one intervention that
traded quality for cost, estimated at ~$270. With cache-read parity its value largely
disappears. Do not re-raise it as a cost finding.

**Fast mode rejected.** $8/$40 for 2.5x output speed. This fleet is context-bound, not
latency-bound; doubling the rate to write faster buys nothing.

**Unverified, carried forward:** that Opus 5's API behaviour (thinking on by default,
400 on `thinking: disabled` at xhigh/max) is unchanged on 5.5, and that 5.5 holds Opus
5's prompt-injection robustness. Both are assumed by the `ui-runner` and untrusted-input
rules. Confirm before relying on either.

**Measurement warning.** The 14-day matched-window control in the token-reduction work
is priced at Opus 5 rates. Re-price both windows at 5.5 rates before the next
comparison, or the price cut will be credited to `ui-runner` and the context-discipline
rules.

## 2026-09-25 — The contract ships as rules

**The repo stopped owning `~/.claude/CLAUDE.md`.** It is a file people already
have and already edit. Replacing it, even with a backup, is hostile when the repo
is shared. The contract now deploys as topic files into `~/.claude/rules/`, which
Claude Code loads for every project on the machine. A `CLAUDE.md` left as a
symlink by an earlier version is retired on the next deploy, and reported.

**Gating is invisible to the model.** A whole file is gated by a `needs:` field
in YAML frontmatter; a block by an HTML comment. Claude Code reads only `paths`
from a rule's frontmatter and ignores other fields without an error, and it
strips block-level HTML comments before the content enters context. So the
markers cost nothing when nothing is filtered. `tools/build-rules.ts` holds the
filter and the vocabulary.

**Symlink by default, generate only when narrowed.** With no selection flag the
rule files are symlinked, so an edit in the repo is live at once. `--models`,
`--agents`, `--no-codex`, `--no-argent` and `--no-stacks` make deploy write
filtered copies instead, and it says so. That trade is the price of selection,
not a default anyone pays. Superseded: every deploy now renders the rules
(2026-12-05) and the notes (2026-12-08) and writes them as copies.

**Gates name no lane.** Three gates pointed at an agent inside the rule itself,
so a narrowed deploy left an instruction aimed at nothing. Each gate now states
the rule, and a gated block names the lane after it. A test deploys one agent and
asserts no backticked lane name survives anywhere.

**Cowork: accepted, not fixed.** A Cowork session on the desktop skips a
symlinked `~/.claude/rules/` file whose target sits outside the session's working
directory, so the fleet rules do not load there. This was already true of the
`~/.claude/CLAUDE.md` symlink the earlier design created, so it is not a
regression. Copying instead of symlinking would fix it and would cost live
editing. Christian's call, 2026-09-25: live with it, and say so in the installer.

**Compaction: verified, 2026-09-25.** Rules were suspected of not surviving
`/compact`, since the docs promise re-injection only for a project-root
`CLAUDE.md`. Tested with a canary line in a rule file. After `/compact` the rule
files were still listed under Memory files and the canary still answered. They
reload. Do not re-raise. Still untested: automatic compaction, which with
`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=30` fires far later than a manual one.

**Trimmed, 2026-12-08.** Every session pays for the always-loaded rules, so
they are cut to at most 1,500 rendered words. They keep the facts a session
needs at runtime and the rules no hook enforces. The reference text moved to
`notes/*.md`, which a rule points to and a session reads when it needs it.
Deploy renders the notes with the same feature gates as the rules and writes
them to `~/.claude/notes/`. Tests hold this: the word budget, every note a rule
points to exists, and the gates in rules and notes alike.

## 2026-09-25 — Prices re-checked

**Anthropic rates are now in one dated table** at the top of
`notes/model-routing-rationale.md`, checked 2026-09-25. Opus 5.5 $4/$20 with
$0.20/M cache reads and $5/M cache writes; Opus 5 $5/$25 and $0.50/M; Sonnet 5
$2/$10, $0.20/M and $2.50/M; Fable 5.1 $10/$50 and $0.25/M; Haiku 4.5 $1/$5 and
$0.10/M. Nothing in the routing table had to change: every figure already in the
repo was current.

**The Sonnet 5 promotional trap did not happen.** Earlier work assumed Sonnet 5's
$2/$10 was introductory pricing that ended on 31 August 2026, and that the rise to
$3/$15 made it dearer on cache reads than it looked. Anthropic cancelled that
increase; $2/$10 is the standard rate and cache reads stay at $0.20/M. Any cost
comparison built on the increase is wrong. One price tracker still labels the
Sonnet 5 row as effective through 31 August, which is a stale row rather than a
second rate.

**The lesson survives its example.** Checking effective dates before routing on a
launch price is still right. This particular scare was unfounded, and the note now
says so, so nobody re-derives it from the old wording.

**Codex model prices are not verified.** `gpt-5.6-sol` and `gpt-6-astra` are
OpenAI models billed through the Codex plan. The figures in the rationale are
their release-note list prices and were not re-checked.

## 2026-09-25 — A filtered deploy could overwrite the repo

**Found while verifying the price update.** Deploying with a selection flag wrote
the filtered rules straight into `~/.claude/rules/`. Those paths were symlinks
into the repo from the previous unfiltered deploy, so the write followed the link
and overwrote the source file. Four rule files lost every gating marker. Caught by
`git status`, restored with `git checkout`, and nothing reached the remote.

**Three fixes, all of them narrow.** `build-rules.ts` unlinks a destination before
writing it. `deploy.sh` builds filtered rules into a temp directory and copies them
in, so its own glob can no longer pick up files an earlier deploy left behind. A
file the last deploy generated is recognised from the manifest and replaced without
asking, but only under `~/.claude/rules/` — a real file at any other path is still
treated as the user's.

**Why it hid so long.** The original code deleted every rule up front, which
masked the symlink-following bug and made every deploy relink. Removing that
deletion to make the dry run honest is what exposed it.

**Two tests now cover it.** One asserts that a filtered deploy leaves the repo
sources byte-identical. The other walks full, filtered, full, repeat, revert and
checks the rule set at each step.

## 2026-09-30 — New models: Sonnet 5.5, GPT-6.1 Sol, GPT-6 Luna

**`runner` moves to `claude-sonnet-5-5`.** Released 28 Sep at Sonnet 5's rates
($2/$10, cache read $0.20/M). Model string taken from the Anthropic models page.

**`sol-implementer` moves to `gpt-6.1-sol`.** Released 29 Sep at $2/$10, cached
$0.10/M. GPT-6 Sol (22 Sep) was skipped: same list price, twice the cached rate.
Codex's model list no longer shows `gpt-5.6-sol`. Label prefix is now `gpt-6.1:`.

**`gpt-6-luna` enters the routing table without a lane.** $0.10/$0.50. One route:
trivial batch work on trusted text. It does not reopen the 2026-09-22 rejection of a
model that classifies verification output.

**Gate names changed.** `gpt-5.6-sol` → `gpt-6.1-sol`, `sonnet-5` → `sonnet-5.5`, new
`gpt-6-luna`. A teammate who passes `--models sonnet-5` or `--models gpt-5.6-sol` now
gets "unknown feature" and must use the new names.

**Kept, on purpose.** The ban on untrusted input for Sol stays: 6.1's injection
robustness is not published. Main-thread and judged lanes stay on Opus 5.5. Mythos
5.1 is not added: access is limited to vetted US organisations.

**Open: Astra implementer.** OpenAI claims 6.1 Sol matches Astra on DeepSWE v1.1 at a
fifth of the cost. Trial it on hard well-specified tasks before moving that lane.

**Prices verified this time**, for OpenAI too: launch posts and OpenRouter. Cached
rates for Sol and Luna come from OpenRouter only. Plan coverage in Codex is assumed
from the launch posts, not measured.

## 2026-09-30 — Docs split into README plus docs/

The README had grown into an install manual. Install detail was first, usage was
scattered, and the two things a new reader needs — what this is, and what a day
with it looks like — were not in it at all.

The README now carries the project, the reason it is shaped this way, the happy
path install, the daily loop, and a first explanation of the ledger and the
`/clear` then `go` cycle. Everything longer moved to `docs/`: `installation.md`
(flags, what deploy owns, hooks, revert, tests), `usage.md` (a worked task with
the ledger shown at each stage), `fleet.md` (agents, models, routing, Codex
mechanics), and `customizing.md` (models, gates, adding rules and agents).

`docs/` rather than flat files at the root, so the root stays readable. The rule
files remain the contract; `docs/` explains it to a person and is never loaded
into a session.

## 2026-10-01 — Deploy runs on Node, not bash and Python

**The problem.** Deploy needed two runtimes: bash for the deploy script and
Python for `tools/*.py`. Python had to be 3.11 or later, for `tomllib`. There
was no interactive mode, so a new user had to read the flag table first.

**TypeScript on Node 20.12 or later, run through `tsx`.** Not Node's native type
stripping and not Bun: `tsx` runs on Node 20, and native type stripping needs a
newer Node. The floor is 20.12 because `@clack/prompts` imports `styleText` from
`node:util`, which Node added in 20.12. `tsx` alone needs 20.6, for
`module.register`. One floor covers deploy and the wizard.
The wizard uses `@clack/prompts`, not Ink, because it is lighter.
`package-lock.json` is committed. Nothing is published to npm.

**`bin/deploy` is the entry point.** It is a plain JavaScript file. It checks
the Node version, runs `npm ci` when the install is missing, and loads
`tools/deploy.ts` through `tsx`. It replaced `deploy.sh`, a bash shim that did
the same. There are no existing users who need the old name, and the change
drops bash as a launcher. `bin/package.json` makes the file CommonJS. Node 18
before 18.19 and Node 20 before 20.10 refuse an extensionless ES module file
before they run it, so the version check could not print its error.

**The contract.** Flags, stdout and exit codes are byte-identical to the bash
version. A differential run against 17ad18f checked this. Stderr from a crash is
not part of the contract. Tool usage text now names the `.ts` files.

**Accepted differences.** A dry run no longer creates `~/.claude/rules`. Under a
`HOME` with a trailing slash, hook paths now use a single slash. Help text and
the wizard name `bin/deploy`.

**Cost.** The first run of `bin/deploy` runs `npm ci`, so it needs network
access.

## 2026-10-09 — Ledgers are found through git

**Ledger discovery asks git, not a fixed layout.** The SessionStart and
PreCompact hooks used fixed globs: `.claude/worktrees/*` and `.worktrees/*`.
They did not find worktrees in a sibling folder such as `expo-worktrees/`, so a
session did not see those tasks. The globs were extended once before, for
`.worktrees/`. Now `hooks/ledger-list.sh` reads `git worktree list`, so it
finds a worktree in any location. Both hooks call the same script, so they
cannot disagree.

**No rule about where worktrees live.** If all worktrees were under `.claude/`,
the old globs would work. But Jest can collect zero tests under `.claude/` and
still exit 0 (see `rules/10-operating-model.md`). That trades a visible listing
gap for a hidden test gap.

**A linked worktree sees only its own ledger.** A session that starts in a
worktree is almost always for that task. The main checkout shows all ledgers.

## 2026-10-09 — Haiku 5.5 enters routing; Codex wrappers move to it

**Codex wrappers move from `sonnet` to `claude-haiku-5-5`.** `sol-implementer`,
`astra-implementer` and `astra-reviewer` only write a Codex prompt, run it and relay
the report. Haiku 5.5 (7 Oct) lists at $0.10/$0.50 and $0.01/M cache read: 20x under
Sonnet 5.5 on input and output, 10x on cache read.

**`haiku-5.5` enters the routing table.** Cost 8, intelligence 5, taste not scored.
One route: trivial batch work on trusted text when gpt-6-luna is not available.

**"Never use Haiku" narrowed.** It was written for Haiku 4.5. Now: never Haiku 4.5;
never Haiku 5.5 for code, review, verdicts or untrusted input. The 2026-09-22
rejection of a model that classifies verification output still stands.

**Kept, on purpose.** `runner` stays on Sonnet 5.5 until a shadow trial on the same
logs. Judged lanes stay on Opus 5.5. No injection figures are published for Haiku 5.5.

**Price step.** A Haiku 5.5 request whose prompt passes 100k tokens, cache reads
included, pays 5x on every rate. Wrapper prompt sizes are not measured.

**Correction: Sonnet 5.5 cache read is $0.10/M, not $0.20/M** (pricing page,
2026-10-09). That is half of Opus 5.5. Cost score not changed yet. Whether it reopens
the 2026-09-22 withdrawal of "move main-thread turns to Sonnet" is open.

**New gate name `haiku-5.5`.** It gates the routing row and line only. The wrapper
agents pin Haiku in frontmatter regardless, as `runner` pins Sonnet.

## 2026-10-09 — The ledger mod ships through a folder marketplace

**The problem.** The `/ledger` command is a Claude Code plugin in
`mods/ledger`. Claude Code must find the plugin in every session, and the plugin
must find the same ledgers as the SessionStart hook.

**A folder marketplace, not `CLAUDE_CODE_PLUGIN_DIRS`.** That variable would
have to be set in the shell profile, and deploy does not own the shell profile.
Deploy adds this repo as a marketplace named `agent-config` and installs
`ledger@agent-config` at user scope. Both steps are skipped when already done.
Repo edits reach a session through `/reload-plugins`.

**One lookup rule.** The mod runs `hooks/ledger-list.sh paths`, the script the
SessionStart hook uses. So the command and the hook cannot disagree. The
consequence: in a linked worktree, `/ledger` shows only that worktree's ledger.

**The flag is `--no-mods`.** It follows the `--no-codex` convention. Deploy
also skips the mod when `claude` is not on `PATH`. `--revert` does not remove
the mod. It prints the two `claude plugin` commands that do.

## 2026-10-16 — A new task starts with `/clear`, then `go <slug>`

**The problem.** `bin/cc-task-new` printed `cd <worktree> && claude`. The
operator had to leave the session, open a terminal and start Claude Code again.

**`go <slug>` picks the task and moves the session.** The slug is the task
name and the worktree folder name. After `/clear` in the main checkout, the
SessionStart hook lists every ledger and the agent must ask which
one to continue. The name answers that question. The agent then calls
`EnterWorktree` with the worktree path from the ledger, so files and subagents
work in the task's folder, not in the main checkout.

**Not tested yet:** whether the session stays in the worktree after a later
`/clear`. If it goes back to the main checkout, `go <slug>` moves it again.
Also not run by hand yet: `EnterWorktree` with `path` to an existing worktree.
The tool description documents that parameter. The first new task checks it.

## 2026-10-20 — `/worktrees` moves into the ledger mod

**The problem.** The ledger commands and `/worktrees` came from two plugins.
The operator had two names to remember, and deploy had two plugins to keep
installed.

**One plugin, one prefix.** The command is now `/ledger:worktrees`, a markdown
command of the ledger mod. A hook answers it, so it runs no model turn. The
same holds for the new `/ledger:help`, which prints one line per `/ledger`
command.

**No alias.** `/worktrees` is gone. An alias would keep the second name alive,
and the second plugin with it.

**Deploy uninstalls the old plugin.** When `claude plugin list` shows
`worktrees@agent-config` at user scope, deploy runs
`claude plugin uninstall worktrees@agent-config --scope user`, after it
installs the ledger mod. A second run finds nothing to uninstall. An install
at another scope is the operator's own, and deploy leaves it alone. Removed 2026-11-17: no machine has the old state.

**`/ledger:go <slug>` always runs a model turn.** A mod cannot clear the
session from a `command.run` hook, and a command that a hook answers ends no
turn, so `turn.complete` never fires. The command prompt therefore always runs.
When the session has no ledger, the prompt writes nothing, and the end of its
turn clears the session and sends `go <slug>`.

## 2026-10-20 — `go <slug>` names the session from a UserPromptSubmit hook

**The problem.** After `/ledger:go` or `/ledger:next`, the new session kept
the title of the previous task. `/clear` carries the old title over, and
Claude Code ignores a SessionStart hook's `sessionTitle` when the source is
`clear`.

**UserPromptSubmit sets the title.** Claude Code applies `sessionTitle` from
this hook. `ledger-list.sh prompt-submit` acts on a prompt that is exactly
`go <slug>`, and only when an active ledger in the repo has that slug.

**A title from `/rename` stays.** The hook replaces a title only when it is
empty, or when it is the slug of an active or archived ledger. Any other
title was given by the operator.

**Since 2026-11-21, every `go <slug>` is a task change (D43).** The hook gives
the title `<slug>` unless this session already claims that task. It finds the
claim by the `session_id` of the hook input. With no session id, the task is
a change. The task of the worktree the session is in does not count. After a
clear into that worktree, the title of the previous task is still there. A
title from the operator's `/rename` now gives way on a task change too. The
guess that an unknown title came from `/rename` is gone.

**Since 2026-11-07, the ledger mod also runs `/rename`.** In VS Code, a title
from a hook changes only the local title. The Claude app (Remote Control)
keeps the old one. `/rename` reaches both. At the end of each turn, the mod
runs `/rename <slug>` when the session's task differs from the task it last
named. A task change replaces a title from the operator's `/rename`. While
the task stays the same, the operator's title stays. The turn that clears
the session does not rename; the turn of `go <slug>` does.
The mod keeps the last named task in `$.state`, which lasts only as long as
the host session. After a resume, the first turn renames once, even when the
operator named the session for the same task. A rename that fails is tried
again at the next turn end, with no message.
Since 2026-11-21, the mod keeps the last named task per session id. A new
session after a clear renames once, even when the session before it had the
same name. The turn end prefers the task of the worktree the session is in.
In a folder with no task of its own, it names the task this session last
claimed with `go <slug>`. The mod keeps that claim in `$.state` when
`ledger task claim` succeeds.
Since 2026-12-12, a cd into another task's worktree no longer renames the
session. A session can cd there only to run a check, and the rename made it
look as if it took that task over, in T3 too. The turn end now names the
session after the worktree's task only in the folder where the session ended
its first turn, in a folder it entered with EnterWorktree, or in the worktree
of the task it claimed.

**Since 2026-11-17: T3 Code follows `/rename` from version 0.1.10. No mod
change.** T3 0.1.8 kept its own thread title: it ignored the
`session_title_changed` event that Claude Code sends after `/rename`. T3 fixed
this upstream in pingdotgg/t3code#36879 (merged 2026-11-14, in v0.1.10, closes
#34342). On a successful `/rename` result, T3 now sets the thread title to the
new name. The fix is in the T3 server, so updating the desktop app also fixes
the title on the iPhone app that connects to it. Checked by hand on
2026-11-17 with a typed `/rename` in T3 0.1.10. Ruled out: a model call to
T3's `t3_thread_update` tool on each task change, a direct write to T3's
database, and a T3 pull request of our own (the fix exists, and T3 accepts
only bug fixes from outside its team). A session in T3 has
`CLAUDE_CODE_ENTRYPOINT=t3-code`.

## 2026-10-20 — The ledger stays out of the main checkout; resume goes through `/ledger:next`

**This replaces two points of the 2026-09-17 ledger entry.** That entry put
the ledger relative to the working directory and dropped the main-checkout
ban. It also made resume `/clear` then `go`.

**The main-checkout ban is back, as a hook.** An agent asked to update the
ledger with no task open wrote `.claude/ledger.md` in the main checkout. Since
2026-10-16, `hooks/ledger-gate.sh` denies that write. A ledger lives only in a
linked worktree. `/ledger:task` creates the worktree and the ledger together,
when the task starts. Since 2026-10-25, the hook also denies ledger text that
cites a session folder path: macOS deletes those files, so cited files go in
`.claude/evidence/` in the worktree.

**Resume is `/ledger:next` or `/ledger:close`.** `/ledger:next` updates the
ledger, clears the session and sends `go <slug>`. `/ledger:close` updates the
ledger and clears without continuing. `/clear`, then `go`, is the fallback
when one of them reports that it could not clear the session.

## 2026-10-20 — `/ledger:task` writes a backlog ledger; `/ledger:go` makes the worktree

**This replaces one point of the entry above.** `/ledger:task` no longer
creates the worktree and the ledger together. A task gets its worktree only
when work on it starts.

**A backlog ledger lives outside every worktree.** `/ledger:task` without a
flag writes `~/.claude/ledger-backlog/<repo>/<slug>.md`, the same layout as
`~/.claude/ledger-archive/`. There is no branch or worktree yet. The registry
entry in `~/.claude/ledgers.json` has the status `backlog` and a `main` field:
the path of the repo's main checkout. Session start does not show backlog
tasks. `/ledger:all` lists them in their own section. Since 2026-11-18, these
files are the default storage; SQLite storage keeps the same data in
`~/.claude/ledgers.db` instead.

**`/ledger:go <slug>` promotes a backlog task.** It runs
`bin/cc-task-new --promote <slug>`, which makes the branch and the worktree,
moves the ledger into the worktree and sets the status to `active`. The
branch starts at the `--base` given when the task was written. Without one,
it starts at the commit that `origin/HEAD` points to, or at the branch the
main checkout is on when there is no `origin/HEAD`. Nothing fetches first.
Then the go continues as for any task. The main checkout ban stays: the
ledger is never in a main checkout.

**A backlog task of another repo is refused.** `/ledger:go` compares the
entry's `main` with the session's main checkout. When they differ, it names
the repo and says to run the command from a session in that repo. The fresh
session moves into the worktree with `EnterWorktree`, which accepts only
worktrees of the session's own repo.

**`--stack` and `--here` are unchanged.** Both still give the task a worktree
at once. There is no `--now` flag to skip the backlog: `/ledger:go <slug>`
right after `/ledger:task` has the same result.

**With no current ledger, `/ledger:task` promotes at once.** There is no old
task to clear, so the backlog step has no use. The command writes the backlog
ledger, runs `bin/cc-task-new --promote <slug>`, and moves the session into
the new worktree with `EnterWorktree`. The work still continues in the same
session when no task is open, and the script keeps one way to make a
worktree. Superseded on 2026-12-10 by D81 in LLP 0001: `/ledger:task` never
starts a task. `/ledger:go <slug>` or `--start` starts it.

## 2026-10-21 — Backlog parents in `/ledger`, retiring a backlog task, and deeper trees

**`/ledger` shows the backlog parents of the tasks it lists.** A parent task
often stays in the backlog: its work happens in its child tasks. Before, a
child task in a worktree showed only `- **Parent:** <parent>`, and the parent
was hidden. Now `/ledger` follows each `parent` line upward. When the parent
is not listed, it looks for a backlog ledger of this repo with that name and
lists it as `<parent> (backlog)`, with its child tasks under it. It stops at a
name with no ledger, or at a name it has seen, so a cycle cannot hang it.
Other backlog tasks stay hidden. `/ledger <name>` can match a backlog parent.
The lookup is a new `backlog` mode of `hooks/ledger-list.sh`, the same rule the
SessionStart hook uses, so the two cannot disagree.

**`/ledger:retire` retires a backlog task of this repo.** A parent task whose
work shipped in its child tasks never gets a worktree, so it could not be
retired before. Now `bin/cc-worktree-retire` also takes a backlog ledger. It
archives the ledger the same way, checks the copy, deletes the backlog file and
marks the registry entry archived. A parent task with child tasks that are not
retired still needs `--force`. A backlog task of another repo is not found.

**A retired child task's parent can be in the backlog.** Before, the script
looked for the parent ledger only in the worktrees, and printed a warning when
the parent was in the backlog. Now it looks in this repo's backlog too, marks
the child task retired there, and prints the line that names the parent task to
retire.

**A tree can be deeper than one level.** `cc-ledger-parent add` no longer
refuses a parent task that has a parent, or a child task that has children. It
refuses a cycle: a task that is already the parent of `<parent>`, or of one of
its parents, cannot become its child. A child task still has one parent at
most. `/ledger` and `/ledger:all` indent each level. `/ledger:parent`,
`--force` and the `parent of <n>` count still look at direct child tasks only.

## 2026-10-27 — New model: GPT-6.1 Terra, no lane

**`gpt-6.1-terra` enters the routing table without a lane.** Released 26 Oct at
$1/$5, cached $0.05/M. The Codex plan covers OpenAI models, so a lower list price
saves little. 6.1 Sol is stronger for code: Artificial Analysis gives Terra 48 and
6.1 Sol 52. No agent uses Terra, and no route sends work to it.

**Long UI runs stay on `gpt-6-astra`.** Terra's system card gives an
unauthorized-action rate of 13.75%. 6.1 Sol has 1.25%. A UI run acts on a device
for a long time, so that rate matters most there.

**New gate name: `gpt-6.1-terra`.** It needs `codex`, like the other OpenAI
models. Removed 2026-11-17: Terra never got a lane, so its table row, its rule
bullet and the gate are gone.

**Kept, on purpose.** The ban on untrusted input for Sol stays. No Anthropic model
or price changed since 2026-10-09.

**Prices verified** from the OpenAI model page. Index scores come from Artificial
Analysis.
Benchmark figures are secondary: kingy.ai copied them from OpenAI's charts, and the
launch post returned 403.

## 2026-10-27 — A parent task and its child task can be in two repositories

**A link to another repository names that repository by the absolute path of
its main checkout.** The child ledger gets `- parent: <slug> @ <main>`, and the
parent ledger gets `- <slug> @ <main>` under `## Children`. A link inside one
repository keeps its old format, so old ledgers stay valid. The main checkout
path is what `cc-task-new` and the backlog `- main:` line already use to tell
repositories apart. The folder name is not enough: two clones can have the same
name. A remote URL is not enough either: a repository can have no remote, and
two clones of one remote are two places to work. Every worktree of a
repository finds the same main checkout, so the link does not depend on where
the command ran. Equal slugs in two repositories are two tasks.

**A command names a task in another repository as `<slug>@<path>`.** The path
is any folder in that repository, so the operator does not need to know where
its main checkout is. The argument splits at the first `@`, because a slug
cannot hold one. A path in this repository is the same as the bare slug. One
word per task keeps `/ledger:parent <parent> add <child>` at three words.

**`add` refuses a link when a main checkout path has whitespace.** `cc-ledger-parent
next` prints one task per word, the `/ledger:go` hook splits that output on
whitespace, and the ledger lines are read with one-word patterns in bash and
TypeScript. Quoting in each of them costs more than it gives. A link inside one
repository does not hold a path, so it is not refused.

**`/ledger:go` does not move the session to another repository.**
`EnterWorktree` enters only worktrees of the session's own repository. So when
the next child task is in another repository, `/ledger:go` promotes it there
with `cc-task-new --repo <main> --promote`, marks it started, and names its
worktree. The session is not cleared. The entry of 2026-10-28 says how the
parent session works in that worktree.

**Retire is cautious for now.** Retiring a child task does not edit a parent
ledger in another repository. It prints the line to change by hand. A parent
task counts each child task in another repository that is not marked retired
as active, so its retire needs `--force`. A later change makes retire edit the
other repository; until then, a warning is safer than a write to a repository
that the retire did not check.

## 2026-10-27 — Retire and the task lists work across two repositories

**This replaces one point of the entry above: "Retire is cautious for now".**
Retire now edits a parent ledger in another repository, and checks the child
tasks there.

**A child task marks itself retired in the other repository.** Retire runs
`cc-ledger-parent mark` there. It changes one line, the child's line under
`## Children`, and only after the worktree is gone, the same as for a parent
in this repository. When the parent does not list the child, retire prints a
warning with the line to add and the command to run.

**A parent task looks up each child task in another repository.** Only a
child that is retired there lets the parent retire. A child that is active, in
the backlog, parked or missing blocks it, the same as a child in this
repository that is not marked retired. `--force` overrides.

**Session start shows the status from the other repository.** It asks
`cc-ledger-parent status`, which reads that repository. A lookup that takes
more than 3 seconds shows `unknown`, so a slow disk cannot stall the session.

**`/ledger:all` and the dashboard group a family by main checkout.** A child
task goes under its parent in another repository. Two repositories with the
same folder name are two families. A registry entry without a main checkout,
from before this change, still finds its parent by repo name.

## 2026-10-28 — A child task reports back to its parent task

**This replaces one point of the 2026-10-27 entries: the parent session sends
a subagent to the worktree of a child task in another repository. The operator
no longer needs to open a session there, but still can.** The message of
`/ledger:go <parent>` says so.

**A ledger has a `## Report` section, directly before `## Next step`.** A
child task writes three to five lines there when it is done. Both sections
change when a task ends, so they sit together. The template's hint line in
angle brackets is not a report, so a new ledger has none.

**Retire copies the report under `## Child reports`, not under `## Children`.**
`## Children` stays one line per child task, because `cc-worktree-retire` and
`cc-ledger-parent` read it line by line. A report has several lines. Each copy
gets a `### <child>` heading, or `### <child>@<main checkout>` for a child task
in another repository. `cc-ledger-parent report` replaces the copy. `/ledger:parent`
reads a retired child task's report from this copy, because its ledger is gone
and a new task can have its slug.

**Retire reads the report from the archive copy, after the removal.** This is
the same point as the retired mark, so a refused removal leaves the parent as
it was. The archive copy has the same text, also for a backlog task, whose
ledger retire deletes.

**Retire warns about a missing report, and never refuses.** A ledger from
before this change has no `## Report`. A refusal would stop the cleanup of a
merged task for a few lines of text. The operator can still write them in the
parent ledger.

**The parent session sends one subagent per child task, by the path of its
worktree.** The session does not switch. `EnterWorktree` cannot enter a
worktree of another repository, and a session per repository needs the
operator for each one. The parent session promotes each child task in another
repository with `/ledger:go <parent>`. The alternative is
`bin/cc-task-new --repo <path> --promote <slug>`. The subagent gets the absolute
path of that worktree, works only there, and writes `## Report` when it is
done.

## 2026-10-28 — Split work needs a parent task at plan time

**A plan with two or more parts that ship separately now requires a parent
task.** Before, the rules only limited parent tasks, and asked for a split late,
when a ledger grew past ~4k tokens. An orchestrator could split the work into
separate PRs with no parent task. Then no ledger held the split and the order.

**The parent task and its child tasks exist before any child work starts.** The
Plan gate is where the split becomes known, so the rule sits there.
`/ledger:task` makes the parent task first when the request already holds the
split. It never promotes the parent task, and replies with `/ledger:go <parent>`.

**The current task becomes the first child task.** Its worktree already exists
and holds the plan, so it should hold real work. A new parent task in the
backlog, with no worktree, ties it to the other parts.

**A finished child task names the next child task.** Before, `/ledger:next`
showed only the retire line, so the operator was not told that another child
task was waiting. It now shows one more line, from `cc-ledger-parent next`: the
child task that `/ledger:go <parent>` would start, or that none is left. The
line is advice, like the retire line, so a failed lookup shows nothing. The
Resume rule asks the agent to say the same. Nothing starts the next child task
by itself; the operator decides.

## 2026-10-28 — Sol needs Codex CLI 0.165.0

**Codex CLI 0.153.4 cannot run `gpt-6.1-sol`.** It printed "Model metadata for
gpt-6.1-sol not found", then the server answered `model_not_found` (HTTP 400)
for a ChatGPT account. The account could use Sol: a 0.165.0 client had listed
it in `~/.codex/models_cache.json` the same day. After `brew upgrade codex` to
0.165.0, `codex exec -s read-only -m gpt-6.1-sol "Reply OK"` printed `OK`.
0.165.0 is the minimum we name because it is the only newer version tested.

**The config default is no longer "not sol".** This machine's
`~/.codex/config.toml` now sets `gpt-6.1-sol`. The rule stays the same: always
pass `-m`, because the default can be any model.

## 2026-10-28 — Ledgers link to LLP documents

**Ledgers stay local.** They are never committed. In repos with `llp/`, LLP
documents hold durable design decisions and ship in the same PR as the code.

**The agent picks; the script validates.** `/ledger:task` reads LLP file names
and likely titles, then passes the relevant numbers with `--refs`.
`bin/cc-task-new` checks that each number matches exactly one document and
records it under `design refs`.

**Claims carry tags.** Reports mark each claim `[observed]`, `[confirmed]`, or
`[inferred]`. Ledger Decisions and Constraints keep those tags.

## 2026-10-30 — The project is called ledger

**The name is `ledger`, not `agent-config`.** The task ledger is what the
project is for, and a planned command-line tool will carry the word. The
marketplace, the plugin id (`ledger@ledger`), the deploy manifest
(`~/.claude/.ledger-manifest`), the package name and the clone URL use the new
name.

**The checkout folder keeps its name.** Ledger backlog and archive folders,
`cc-dd-path` build folders and the deployed symlinks are keyed to the folder,
not to the project name. Renaming the folder is a separate step: deploy again
from the new path, then move the backlog and archive folders.

**Deploy moves an old install.** When a marketplace named `agent-config`
points at this repo, deploy uninstalls `ledger@agent-config` and
`worktrees@agent-config`, removes that marketplace, then adds `ledger`. The old
plugins go first so a session never loads two ledger plugins. The old
marketplace goes before the add so two marketplaces never share one folder.
An `agent-config` plugin at local or project scope is also uninstalled before
the marketplace goes, with the project's folder (`projectPath` in
`claude plugin list --json`) as the working directory, because the CLI is
assumed to act on the project of its working directory. That is not yet
checked against the real CLI. Without that folder, deploy prints the
fix instead. A project-scope uninstall edits the project's
`.claude/settings.json`, which that repo may track. A
marketplace `agent-config` that points elsewhere is not ours and stays. Deploy
reads `~/.claude/.agent-config-manifest` when the new manifest is missing, so
generated rule copies are still replaced without a prompt, and deletes it after
it writes the new one. Removed 2026-11-17: no machine has the old state.

**Where the old name stays, and why:**

- `tools/deploy.ts`: `OLD_MARKETPLACE` and the old manifest path. Deploy must
  find an install made under the old name. Removed 2026-11-17.
- `tests/deploy-rename.test.ts`: the tests of that move. Removed 2026-11-17.
- `README.md`: an older clone can still be in a folder named `agent-config`.
  The description of the move in `docs/installation.md` was removed 2026-11-17.
- Dated entries above in this file: they are history.

## 2026-10-30 — Every Codex run goes through a wrapper

**The orchestrator never runs Codex itself.** The rule asked for a wrapper only
in workflows, and the routing rule sent Sol investigation and Luna batch work
straight to `codex exec`. So the orchestrator often ran Codex through Bash, in
the background. The VS Code extension then showed "0 agents" while Codex ran,
and no agent owned the run. Now every Codex run goes through a wrapper agent.
In an Agent call, the engine prefix starts `description`, because `label` is a
workflow option only.

**A wrapper waits on a done-file.** The wrappers ran Codex in the background
and polled. A low-effort Haiku wrapper can return before Codex ends. A
background command keeps running after its subagent returns, and the docs do
not say that a finished subagent wakes when the command ends. Now the Codex
command touches a done-file when it exits, even on failure. The wrapper arms
Monitor on the done-file, arms it again at each deadline notice, and returns
only after the done-file exists.

**`codex-runner` is the read-only wrapper.** Sol investigation and Luna batch
work had no wrapper. `codex-runner` runs them with `codex exec -s read-only`
and relays the answer. It never writes code, edits, reviews or gives verdicts,
and it takes no untrusted input.

## 2026-11-05 — Retire gets ten minutes and deletes build folders in the background

**The retire script may run for ten minutes.** The ledger mod ran
`cc-worktree-retire` with the default limit of 30 seconds. In a big repository
the script ran longer, and the mod stopped it after `git worktree remove`. The
branch and a 14 GB build folder were not deleted. A second retire cannot finish
them, because the worktree is gone. Ten minutes is the longest limit
`$.process.run` allows.

**Build folders are deleted in the background, after the branch.** Deleting a
big build folder is the slowest step. The script now moves each build folder
into one `.cc-trash-*` folder in DerivedData, which takes no time. A separate
process then deletes that folder, and the script does not wait for it. The
leading dot keeps the trash folder away from the build folder names that
`cc-dd-path` and retire use. It has no `info.plist` at its top level, so
`/ledger:worktrees prune-orphans` never counts it as an orphan. When the move
fails, the script deletes the build folder at once, as before. The branch is
now deleted before the build folders, so it is gone even if the script is
stopped during a slow delete.

## 2026-11-16 — Fable 5.2 enters routing as `fable-implementer`

**`fable-5.2` replaces the retired `fable-5` row.** Cost 4, intelligence 10,
taste 9. Claude Fable 5.2 (9 Nov) lists at $8/$40, twice Opus 5.5. Its cache
read is $0.20/M, the same as Opus 5.5, and cache read is most of the measured
bill. So the real gap is smaller than the list price. Intelligence 10 rests on
vendor figures only: it leads Opus 5.5 on FrontierCode 2.0 at xhigh (49.1 vs
45.5), FrontierSWE v2 (69.9 vs 62.3), OSWorld 2.1 (89.3 vs 87.2) and
AA-Briefcase v1.1 (66.1 vs 61.2). Taste is not measured and stays at 9.

**A new lane, `fable-implementer`.** It takes judged or taste work at the
hardest tier, where `opus-implementer` at max is expected to fall short:
long-horizon or taste-critical work. The orchestrator chooses it when it plans
the work, never as a retry after an Opus failure. A retry escalation would make
it a step up the effort ladder, and rule 10 keeps model switches for a shape of
work.

**xhigh or max only.** At high effort Fable 5.2 scores 45.3 on FrontierCode
2.0 and Opus 5.5 scores 45.5. Below xhigh it buys nothing at twice the price.

**Kept off the lane.** Untrusted or externally-sourced input stays on opus-5.5:
no prompt-injection figures are published for Fable 5.2. Security- and
biology-adjacent work stays off: the classifiers block about 55% less than on
Fable 5.1, but they still block. Routine work, architecture and review stay
where they were.

**Usage pace.** When the pace line routes work away from Claude, Fable work
moves to `opus-implementer` at max.

**API limits.** Adaptive thinking is always on. Setting `thinking` to enabled
or disabled, or forcing tool use, returns HTTP 400. The rule on subagent
mechanics carries this.

Sources, read 2026-11-16: anthropic.com/claude-fable-and-mythos-5-2,
platform.claude.com/docs/en/models/fable-5-2/whats-new-fable-5-2,
platform.claude.com/docs/en/about-claude/pricing. Details are in
`notes/model-routing-rationale.md`.

## 2026-11-17 — Buttons above the prompt box for a finished task

**A click fills the prompt box and does not run the command.** `/ledger:retire`
removes a worktree. A button that ran it would delete files on one click, past
the rule that only the operator runs it. So the button only puts the command in
the prompt box, and the operator presses Enter. The guard that refuses
`/ledger:retire` from the Skill tool does not change. When the prompt box does
not take the text, for example under a dialog, the transcript names the command
to type.

**The trigger is a next step that starts with `Done`.** The row reads the first
line under `## Next step`. Finished ledgers already write their next step this
way, for example "Done. Operator retires with /ledger:retire <slug>". The plan
table can show every step done while a commit or PR is still open, so it would
offer a retire too early. The text hint after a clear still uses the plan
table. The two triggers can differ.

**Not probed in T3 Code.** Whether T3 Code draws the row above its prompt box
was not checked. Hosts without a prompt box, such as SDK hosts, keep the text
hint.

## 2026-11-17 — The agent retires a task after a ticked box

**Problem.** At the end of a task the operator typed `/ledger:retire` and the
next task by hand. T3 Code draws no button row above its prompt box, so the
buttons from the entry above do not reach it.

**A multi-select question replaces the typing.** When a task is done or merged,
the agent asks one question with check boxes: retire this task, retire each
other finished task, start the next task. A ticked box is the operator's
approval. This changes the earlier rule that only the operator runs
`/ledger:retire`. The button row stays for hosts that draw it.

**Fixed order.** The agent runs each dry run and fixes its problems while it
is still in the worktree. Then it leaves the worktree (`ExitWorktree` keep),
retires this task, retires the others, and runs `/ledger:go` last, because it
clears the session.

**The mod's retire, not the script.** The Skill tool now runs `/ledger:retire`
through the same function as the typed command. The mod also deletes a merged
branch and marks the child task retired in its parent; `bin/cc-worktree-retire`
alone does not.

**No `--force` from the agent.** The hook refuses `--force` from the Skill
tool. The agent runs `--dry-run` first and fixes each problem: it commits task
work or asks before it discards a change, it leaves an unmerged branch alone,
and it retires finished child tasks before their parent.

## 2026-11-17 — Sol and Astra move to gpt-6.2

**`gpt-6.2-sol` replaces `gpt-6.1-sol`.** Scores stay at cost 7, intelligence
8, taste 6. The list price is the same, $2/$10. The system card puts it ahead
of 6.1 Sol on SEC-Bench Pro (88.34 vs 78.8) and ExploitBench (50.5 vs 21.5). It
engaged with external agent messages in 0% of runs (6.1 Sol 1.25%, 6.1 Terra
13.75%). It resisted 99.76% of prompt-injection attacks in benchmark
environments and 91.65% in model-generated ones.

**`gpt-6.2-astra` replaces `gpt-6-astra`.** Cost 3→4, intelligence 8→9, taste
stays 6. The list price drops from $10/$50 to $8/$40. Chart reads put it near 77
on Terminal-Bench-Science 0.1 at about $7 per task, against about 68 at about
$24 for 6 Astra. Injection resistance in model-generated environments rose from
44.98% to 84.67%.

**Untrusted input stays on opus-5.5.** The operator decided this on 2026-11-17.
The rule "Untrusted or externally-sourced input → opus-5.5 only" is unchanged.

**Engine prefix.** Sol and Astra wrappers use `gpt-6.2:`. Luna keeps `gpt-6:`.

**Codex CLI.** Version 0.167.0 lists both models. The lowest version that runs
them was not found, so the rules no longer name one. Removed 2026-11-17: the
rules and agents no longer name 0.167.0 either.

Sources, read 2026-11-17: deploymentsafety.openai.com/gpt-6-2-astra-sol,
developers.openai.com/api/docs/models/gpt-6.2-sol,
developers.openai.com/api/docs/models/gpt-6.2-astra,
officechai.com/ai/gpt-6-2-sol-gpt-6-2-astra-benchmarks/ (chart reads). Details
are in `notes/model-routing-rationale.md`.

## 2026-11-17 — Policy files are written with native JSON

`tools/pycompat.ts` and `tools/python-json.ts` kept the byte output of the old
Python deploy script. They are deleted. `tools/apply-policy.ts` and
`tools/build-rules.ts` now use native JSON and string functions. The written
values are the same. These details change:

- Non-ASCII characters are written as they are, not as `\u` escapes.
- `JSON.stringify` puts integer-like keys first and writes `1.0` as `1`.
- Lines split on `\n` only, not on the other Python line breaks.
- Trim and sort use JavaScript rules: `\s`, and UTF-16 order.
- A value compare is strict: `true` no longer equals `1`.

Our policy, settings and rule files contain none of these cases. Old and new
output parsed equal in every test case, and the rule markdown was
byte-identical.

## 2026-11-18 — The old ledger scripts are deleted

The `ledger` command and the `ledger hook <event>` hooks do the work of the old
scripts. No setting or command ran the old scripts. They are deleted:
`bin/cc-task-new`, `bin/cc-worktree-retire`, `bin/cc-ledger-parent`,
`bin/cc-ledgers`, `bin/lib/` and the hooks `ledger-gate.sh`, `ledger-list.sh`
and `worktree-gate.sh`. Their tests are deleted too. The worktree removal gate
no longer lets a command that names `cc-worktree-retire` through.

Deploy links each `hooks/*.sh` into `~/.claude/hooks`. A deleted hook left a
broken link there. Deploy now removes a link in `~/.claude/hooks` when its
manifest lists the link, the link points into the repo's `hooks/`, and this
deploy did not write it. A file or a link of your own stays. The drift hook
reports such a link as stale.

`tools/apply-policy.ts` keeps its list of the old hook commands. It removes
them from a `settings.json` that an earlier deploy wrote.

## 2026-11-18 — Ledgers can be kept in one SQLite database

The backlog ledgers, the archive copies with their evidence, and the registry
can now be kept in one SQLite database, `~/.claude/ledgers.db`. Files stay the
default. A person chooses with `~/.claude/ledger-settings.json`:

```json
{ "storage": "sqlite" }
```

No settings file, or no `storage` key, keeps the files. Any value other than
`file` or `sqlite`, or a file that is not valid JSON, stops every `ledger`
command that uses the storage with exit 1 and a message that names the
settings file. `ledger --help` still works. A hook prints the message to
stderr and exits 0, so a bad setting never blocks Claude Code.

**The active ledger stays a file.** Agents and hooks read and edit
`.claude/ledger.md` in the task's worktree with file tools. Only the ledgers
outside a worktree move.

**Evidence goes into the database.** The archive keeps the bytes of each
evidence file, and each folder and symbolic link, so a retire can still
compare the copy with the worktree's `.claude/evidence/` before it deletes
the worktree. `ledger show <slug> --evidence` lists and prints the files.
With the database, an archive copy has no file path to open, so
`ledger show` is the way to read one.

**The engine is Node's built-in `node:sqlite`.** It adds no dependency. It
needs Node 22.13 or later, and 23.4 or later on Node 23: earlier versions load
`node:sqlite` only with `--experimental-sqlite`, which `ledger` does not set.
Measured on 2026-11-18: 22.12 and 23.3 cannot load it without the flag, and
on 22.5.1 a query that matches no row returns an object instead of
`undefined`. The file storage keeps working on Node 20.12, because
`node:sqlite` loads only when the setting asks for SQLite. On an older Node,
that setting stops `ledger` with a message that says so.

**A `ledgers.db` from an earlier build of this change must be deleted.** That
build stored the ledger text as `TEXT`; the text is now a `BLOB`, because
`node:sqlite` on Node 22 cuts a `TEXT` value short at a NUL byte. There is no
migration, so delete `~/.claude/ledgers.db` before the first run of this
build.

**A location in the database is for display only.** Messages and JSON name an
entry as `<database>:<place>/<repo>/<name>`, for example
`~/.claude/ledgers.db:archive/app/2026-11-18-fix-login`. Nothing opens it as a
file.

There is no migration between the two storages. Changing the setting starts
with an empty store; the ledgers in the other storage stay where they are.

## 2026-11-19 — Ledger commands that run at the same time

Two `ledger` commands could both check that a task name was free, then both
write it. One task was lost, and both commands said they made it. The same
happened to the registry: each command read it, rebuilt it, and wrote it
back, so the last writer dropped the task another command had just added.
Two `ledger parent <p> add` runs on one parent kept only one child.

**The store does the check and the write as one step.** `Backlog.create`
writes a new ledger, or returns false when the name is taken.
`Backlog.update` and `Registry.update` take a function that gets the text as
it is now and returns the new text. No other write can come between the read
and the write. Callers never see a lock, so neither storage can be used
the wrong way, and each storage keeps its own way of doing it.

**Files use a lock file; SQLite uses a transaction.** The file store makes a
new ledger with a hard link, which fails when the name is taken. An update
holds `<file>.lock` while it reads and writes, and writes through a
temporary file and a rename. The database runs each update in
`BEGIN IMMEDIATE … COMMIT`, which other writers wait for, and makes a new
ledger with `INSERT … ON CONFLICT DO NOTHING`. WAL mode is not turned on: a
write transaction does not block readers in the default mode either, and
WAL would add two more files next to `ledgers.db`.

**The registry rebuild never runs under the lock.** A rebuild reads every
repo with git, which can take seconds. A first version rebuilt again under
the lock when another command had written the registry in between. With
eight commands at once, those rebuilds ran one after the other, and the last
commands gave up after five seconds. Now a command rebuilds, then takes the
lock only to compare and write. If the registry is still the text it read, it
writes its rebuild. If another command wrote it in between, it lets go,
rebuilds from the new text, and tries again, so the other command's task is
kept. Each failed try means another command wrote, so a command gives up,
with a message, only after 20 tries.

**A backlog ledger is deleted only while it is the text the command read.**
`ledger go` reads the backlog ledger, makes the worktree, and then deletes
the backlog ledger. `ledger retire` checks the ledger against its archive
copy, and then deletes it. `Backlog.remove` takes the text the command read,
and deletes the ledger only if it is still that text, under the same lock or
transaction as an update. If it changed, `ledger retire` stops, as it does
for a change it finds before. `ledger go` removes the new worktree and
branch, keeps the backlog ledger, and says to run it again. Keeping both
copies would leave one task twice, and with SQLite storage no command could
delete the backlog copy.

**A wait ends after five seconds, with a message.** Both storages wait the
same time: the lock file with short sleeps, the database with
`busy_timeout`. The message names the lock or the database and says to try
again. The lock file holds the pid and the time it was taken. A lock whose
process is gone, or that is older than a minute, was left behind, and the
next command takes it over. No write holds a lock that long, so the minute
also covers a pid that the system has given to another process since.

**A failed rollback does not hide the error.** In SQLite, every write runs
in a transaction, so a write that waits too long gives the same message as an
update. If the rollback after a failed write fails too, the command reports
the first error.

**Not covered.** A task's `.claude/ledger.md` in its worktree is still
written without a lock: agents and hooks edit it with file tools, which take
no lock. That is outside the goal of this change, which is the backlog and
the task list in the registry.

`LEDGER_TEST_DELAY_MS` makes a command sleep for a random time, up to that
many milliseconds, between a read and the write that depends on it. The
tests in `tests/ledger-core-concurrency.test.ts` set it, so the commands
they start together overlap every time.

## 2026-11-19 — `ledger migrate` moves the ledgers between storages

The SQLite entry of 2026-11-18 said there is no migration. Now `ledger migrate --to
<file|sqlite>` moves the backlog ledgers, the archive copies with their
evidence, and the registry from the other storage.

**It copies by default.** The other storage keeps every ledger. A person who
wants it emptied adds `--remove-source`. It removes only what it copied and
checked. A backlog ledger that changed after the copy stays, and so does its
registry entry.

**The setting changes after a checked copy.** The command reads every copy
back and compares the text and the evidence bytes. Only then does it write
`"storage"` to `~/.claude/ledger-settings.json`.

**A failed copy is undone.** A copy that throws or reads back different stops
the command with exit 1. It first removes each ledger it wrote to the target
and puts back the target's earlier registry. The setting stays as it was, and
nothing is removed from the source. A half copy would otherwise block the next
run as a conflict.

**It is safe next to other ledger commands.** It writes each backlog ledger
with `Backlog.create`, so a name another command took after the check fails
the copy, and the undo does not remove that ledger. The undo and
`--remove-source` delete a backlog ledger only while it is the text that was
copied. A copy another command changed in the target stays, and the message
names it. Both registry writes go through `Registry.update`, so an entry
another command added in between stays. A source copy that another command
removed after the copy is reported as already gone, and the run finishes.

Not covered: an archive copy is counted as written before its write, so the
undo can remove one that another command archived under the same name after
the check. `Archive.write` would need to report a taken name apart from
other failures. Two registry steps read and then remove the whole registry:
the undo when the target had none, and an emptied source registry after
`--remove-source`. A registry write between the two is lost. The registry is
a cache that the next command rebuilds, so this loses no ledger.

**It needs node:sqlite, also for a dry run.** One side is always the
database. The dry run loads node:sqlite but does not make the database file.
So a dry run fails where the real run would, with its own message, not the
one that says to set `"storage"` to `"file"`.

**A conflict refuses the whole run.** When the target already has a backlog
ledger or archive name to copy, the command lists each one and changes
nothing. A ledger with identical text counts too. One rule is safer than a
compare that decides which copy wins.

**The registry is merged, not rebuilt.** The registry is a cache, but it
also names the repos to look in. Without it, a load finds the repos under
`~/repos` and `~/issues`, the repo you are in, and the repos that backlog
ledgers name, but no other active task. The merge adds each entry the target does not have,
and keeps each one it has. An entry for a moved ledger gets the copy's
location, so the next load keeps its created time. An archived entry with no
archive path names no ledger. The merge skips it and counts it, and
`--remove-source` leaves it in the source.

## 2026-11-19 — Xcode build folders sit beside the worktrees

**`bin/cc-dd-path` prints a folder named after the worktree.** The path is
`<main checkout>/.claude/worktrees/.build/<worktree>/<configuration>`. The main
checkout's folder is `.main`. Before, the folder sat in Xcode's DerivedData,
named by a hash of the worktree path. A removed worktree's folders were hard to
match there, so they piled up. A folder named after its worktree is easy to
match.

**The folder sits next to the worktrees, not inside one.** Metro, Jest, editor
file watchers and Spotlight ignore `.gitignore`, so they would walk a build
folder inside a worktree. `cc-dd-path` adds `/.claude/worktrees/.build/` once to
the repo's shared `info/exclude`, so git does not show the folder in any
checkout. The build-path hook accepts only `<that folder>/<configuration>` for
the checkout the command builds, and its deny message names that path.

**Prune and retire delete the whole `<worktree>` folder.** `ledger worktrees
prune`, `auto-prune` and retire delete it, with the same safety checks as
before: a real folder, directly in `.build`, with the worktree's name.
`ledger worktrees prune-orphans` keeps its name. It now deletes each folder in
`.build` that is not `.main` and that no worktree in `git worktree list` is
named for. A worktree git still lists keeps its folder, also while its own
folder is missing. Trash folders, `.cc-trash-*`, are never orphans: a
background delete may still be working on them. `ledger worktrees derived-data`
is removed with its tests, as nothing else needs it. Old `cc-*` folders in
Xcode's DerivedData are deleted once, by hand.

## 2026-11-19 — Git storage shares the ledgers between machines

The backlog and the archive lived on one machine. A second machine could not
see a task, and a lost disk lost every task record. A third storage, `git`,
keeps them in a clone of a private GitHub repository, `~/.claude/ledger-data`.
`ledger store sync init <url>` sets it up, and `ledger store migrate --to git` moves the
ledgers into it. An October prototype in bash pushed only the archive; its
reviews gave most of the safety rules below.

**A third storage, not a sync of the file storage.** The git store is the file
store with other folders: `backlog/<repo>/<slug>.md` and
`archive/<repo>/<name>.md` in the clone. `fileStoreAt` takes those folders as
parameters, so both storages share one implementation. After a command's
writes, the store commits once, in `close`. One factory, `openStore`, opens
every storage for the CLI and for `ledger store migrate`.

**Evidence stays outside the clone.** Evidence is logs and screenshots, which
can be large and can hold tokens; the prototype found a live-looking token in
three logs. It goes to `~/.claude/ledger-evidence/<repo>/<name>/` and is never
committed.

**The registry stays local.** The registry is a cache of this machine's repos
and worktrees, by absolute path. Another machine would rebuild it anyway. Git
storage keeps it in its own file, `~/.claude/ledgers-git.json`: with the file
of file storage, a migrate between the two merged one registry into itself,
and `--remove-source` then removed the entries git storage kept.

**The push runs in the background.** A command commits, then starts
`ledger store sync --quiet` as a detached process, and exits. A command never waits
for the network. The clone lock, `~/.claude/ledger-data.lock`, covers every
write and every git call that changes the clone, a fetch too, so no other
fetch moves the remote-tracking branch before a sync reads the commit its
fetch found. Only the push runs outside it, so a slow push never makes a
ledger command wait; a slow fetch can, and a command gives up after five
seconds. A process that still runs keeps the clone lock however long it holds
it; only a lock whose process is gone is taken over. Every removal of a lock
runs under a second lock, `<lock>.reclaim`, made by an exclusive create, and
reads the lock again first, so no process removes or moves a lock another one
holds. One background sync runs at a time: a second one leaves a note and
exits, and the running one syncs once more for it. The whole session-start
hook has one five-second deadline: the pull ends a second before it, every git
step and the wait for the status lock included, and the git calls of the
ledgers that follow get what is left. A rebase that runs out of time is
aborted. A sync that stops writes the reason to
`~/.claude/ledger-data.status.json`, outside the clone, with a number that
counts up for each sync, so a sync that started earlier never clears or
replaces the record of a later one, also in the same millisecond. The next session start shows one line about it.
`LEDGER_TEST_NO_BACKGROUND_SYNC=1` turns the background push off, so a test
pushes when it chooses.

**Only an allowlist is pushed.** The `.gitignore` ignores everything but the
ledgers, the marker and itself. A nested `.gitignore` can un-ignore any file,
so the sync also checks each path itself: any changed path outside the
allowlist, staged or not, stops the commit, and one in a commit to push stops
the push. Before it rebases, a sync checks the tree it pulls: a path outside
the allowlist, a symbolic link or a mode other than 644 stops it before
anything is checked out. Setup checks a repository it clones the same way.

**The clone runs no hook from the repository.** The first version tracked its
pre-push hook in the repository and pointed `core.hooksPath` at it. Then a
commit from the remote could change a hook that the next sync runs. Now
`ledger` writes its own copy into `.git/hooks/pre-push` at setup and at each
sync when it differs, and sets the clone's own `core.hooksPath` to that
folder, in place of any other value. It never writes into the folder a global
`core.hooksPath` names, as that folder holds the hooks of every repository.
The clone's own setting wins over a global one, so a `git push` by hand in the
clone is scanned too; the global hooks do not run there.

**The secret scan runs in two places.** `ledger store sync` scans the lines that the
commits to push add, and their commit messages, before it pushes. The commits
to push are those HEAD has and the fetched remote branch does not; the push
goes to that same branch. The pre-push hook runs the same scan from the object
the remote has, as git passes it, so no local ref can hide a commit, and it
checks the same allowlist and plain-file rule as `ledger store sync`. Both read
objects as they are, without replace refs or grafts, which could show the scan
other commits than those pushed. Both read
one pattern list in `tools/ledger/secret-scan.ts`; each pattern is valid both
as a JavaScript and as a POSIX regular expression. The scan diffs a merge
against its first parent, so text added while a conflict was resolved counts,
and it reads binary files as text. It prints only `file:line` or the commit
and line of a message, and hides a file name that is itself secret-like, in
every message and in the status file. The hook is bash, so it runs where
`ledger` is not installed, and any error in it blocks the push. Accepted gaps:
a key split over two lines, a key in UTF-16 text, and a random-looking string
that matches no pattern; there is no entropy scan.

**Setup accepts only a private GitHub repository.** `ledger store sync init` asks
`gh repo view github.com/<owner>/<repo>` for the visibility and whether it is
empty, and stops when it is not `PRIVATE`, when `gh` and `git ls-remote`
disagree on empty, when `gh` fails, and for any URL but a plain github.com one:
https with no port, query or fragment, or ssh as the user `git`. A manual sync
asks again each time, and the background sync once a day. An answer that is
not `PRIVATE` leaves `~/.claude/ledger-data.not-private`, which only a later
`PRIVATE` answer removes; while it is there, every sync asks `gh`. It does not
depend on the status file, which a later problem of another kind replaces. A sync fetches from
and pushes to the URL of `origin` itself, so a `pushurl` is never used, and
stops when `url.<base>.insteadOf` or `pushInsteadOf` sends it anywhere but the
same GitHub repository. There is no flag to skip the check in this version.
Tests send the URL to a bare repository with `insteadOf`; `LEDGER_TEST_REMOTE`
names that one repository, the only rewrite the check lets through.

**A marker file names a ledger repository.** `.ledger-data` holds
`{"format":1}`. Init writes it into an empty repository: one with no ref at
all, as `git ls-remote` shows, not only one whose default branch is missing.
It refuses a repository with commits but no marker, so it never pushes ledgers
into an unrelated repository. It also refuses a marker of an unknown format,
so an older `ledger` never writes a layout it does not know. A lock lets only
one init run at a time, so a second init never removes the clone of the
first.

**`ledger store migrate --from`.** With three storages, "the other storage" no
longer names one. The source is now the storage the setting names. When that
is already `--to`, file and SQLite storage each default to the other, as they
did before, and git storage asks for `--from`. A move into git storage commits
the copies before the setting switches or `--remove-source` removes anything;
a commit git storage refuses stops migrate and removes the copies again. Then
migrate pushes in the foreground and reports a failed push without failing:
the ledgers are committed in the clone, so the setting switches. An archive
write that fails because another command took the name since the check throws
`NameTaken`, so migrate never removes that command's copy.

Not covered: a ledger names its repository by absolute path, so a command
such as `ledger task park <slug>` finds another machine's task only when the
repository is at the same path. A clone whose hook was deleted pushes by hand
without the scan until the next `ledger store sync` writes the hook again.

## 2026-11-19 — Git storage keeps read-only copies of the active ledgers

With git storage, a started task was invisible to the other machines: its
ledger, `.claude/ledger.md` in its worktree, never left the machine. Another
machine saw the task neither in its backlog nor as active. Git storage now
keeps a copy of each worktree ledger, `active/<host>/<repo key>/<slug>.md` in the
clone, with the same text.

**A copy, not a move.** The worktree ledger stays the one that changes: hooks,
agents and the plugin read and write it on disk, as before. The copy only
follows it. `ledger store mirror` writes each copy that differs and removes
each whose worktree git confirms is gone: a repo it cannot read, a worktree
list that fails, an unreadable ledger, or a task the registry lists as active
keeps its copy. A worktree ledger that is a symbolic link is not copied. The
mirror holds the clone lock from its first read to its commit, so a sync never
commits half of it, and a retire meanwhile cannot get its copy back. It pushes
in the background as after any other write. The
plugin runs `ledger store mirror --quiet` at the end of each answered turn of
the main agent, also in a session without a ledger, and the session-start hook
runs it after its pull. A failed mirror never stops a session: the hook logs
it as a hook failure and still injects the ledgers. `ledger task retire`
removes the copy in the commit that adds the archive copy, so no other machine
sees the task active and retired at once.

**A folder per machine.** `<host>` is `"host"` in
`~/.claude/ledger-settings.json`, else the host name up to its first dot, in
lowercase, with each character outside a-z, 0-9 and - as -, and no - at
either end. A `"host"` with any other character, or a host name that leaves
no name, stops only the copies until `"host"` is set: `ledger store mirror`
fails and asks for it, and the session start says so in one line. A sync, the
session pull and every other store write go on, and their commits leave all
of `active/` as HEAD has it; a copy of this machine not committed yet is
dropped, and the first mirror after the fix writes it again. A worktree task
cannot be retired until `"host"` is fixed: the retire must remove its copy
first, and it stops with nothing changed. The allowlist
and the pre-push hook take a host folder by the same pattern. A machine writes
only its own folder, so two machines never change the same file, and a
conflict between copies cannot happen. A machine ignores its own folder when
it reads: it reads its worktrees from disk.

**Read-only on the other machines.** The copies of other hosts are tasks of
place `remote`, with a host. `ledger list` shows them as `active on <host>`,
and `--json` adds `place` and `host`. A remote task hides a backlog ledger with
the same repo and slug, as that backlog ledger may only be a removal this
machine has not pulled yet. `ledger show` prints a line that names the host and
says the copy is read-only, then the copy. `ledger go`, park and retire refuse
a remote task and change nothing. The registry leaves remote tasks out, as the
plugin would take them for ledgers of this machine.

**The same allowlist and scan.** The `.gitignore`, the commit allowlist and
the pre-push hook allow `active/<host>/<repo key>/<slug>.md`, with the same rule
for each folder name. A clone set up before has its `.gitignore` and hook
written again at the next sync or session start. In-progress ledger text now
reaches the private ledger repository, so the secret scan before each push
covers it as it covers every ledger.

Not covered: a copy is only as new as the last answered turn or session start
on its machine. A mirror whose commit fails leaves the copies written but not
committed, records the problem for the next session start, and says so on
stderr unless `--quiet`. The next mirror commits them, also when nothing
changed since; so does the next sync. Two worktree ledgers of one machine with
the same repo key and slug share one copy, and so do two machines
with the same host name.

## 2026-11-20 — A machine never commits another machine's copies

Each machine owns its folder `active/<host>/` in git storage. A copy in the
folder of another machine could still change in this machine's clone: an
edit by hand, or a tool that rewrites files. A sync then committed and pushed
that change, and the owning machine's next copy overwrote it.

Every commit of git storage now leaves the other machines' folders as HEAD
holds them. Before it stages, it puts each changed file there back as
committed, and removes a file that HEAD does not hold. It prints one warning
on stderr for each file it put back; `ledger store mirror --quiet` and
`ledger store sync --quiet` print none. This machine's own folder is committed as before.

Put back, not refused: the copies are read-only here, and the owning machine
writes them again anyway. A refusal would stop every sync until a person
cleaned up a file that has no value.

## 2026-11-20 — A failed retire with git storage is undone in full

A retire writes the archive copy before it removes the worktree. When a later
step failed, the archive copy stayed. With git storage, the next commit then
pushed a task that was archived and active at once, because the retire had
also removed the active copy.

**Git storage undoes it.** When a retire fails before the worktree or the
backlog ledger is gone, it removes the archive ledger and the evidence that
this retire wrote, and puts the active copy back. All of this happens before
the store commits, so the commit holds neither the archive copy nor the
removal of the active copy. An archive copy of the same name that another
command wrote stays. When the undo itself fails, the retire names the path to
remove by hand, and its commit leaves that path out.

**File and SQLite storage keep the archive copy.** These stores have no
commit to protect, and no other machine reads them. A rerun finds the archive
copy, reports it as archived already, and continues from there.

## 2026-11-21 — Active copies follow repo keys and task records

The copies now sit in the folder of the repo key, as backlog and archive
ledgers do, so two clones of one repo with different folder names name a task
the same way. A copy stays Markdown, byte for byte the worktree ledger, in a
collection of its own: it is never read or written as a task record. A mirror
removes a copy of this machine filed under a key no task has, such as a folder
name from before repo keys, once it copied that worktree's ledger under its
key. A retire deletes a leftover worktree ledger only when its stored text is
the archive copy, the rule the rest of the retire uses, and holds the ledger's
lock while it checks and deletes. The copies are interim: D8 in LLP 0001 keeps
every task record, active ones included, in the store, and then no copy is
needed.

## 2026-11-21 — Active ledgers live in the ledger store

**The worktree keeps no ledger.** The ledger of an active task is a record in
the ledger store, as backlog and archived ledgers already were, in every
storage: files, SQLite and git. `.claude/ledger.md` is gone. One place for
every task means the task tree is whole, and with git storage it is on every
machine. Hooks, commands and people read a task with `ledger show` and write it
with `ledger notes`, one checked item per command, so a hand edit can no longer
break the record. A PreToolUse hook denies a write to any `.claude/ledger.md`
and names those commands. The worktree's `.claude/evidence/` stays where it
is: agents write evidence there, and retire archives it. See LLP 0001, D8.

**A one-time move.** `ledger store migrate --active` moves the
`.claude/ledger.md` of each linked worktree into an active record and deletes
the file. Until it runs, the session start says how many are left.

**`ledger notes step` is interim.** The slash commands must set a step's status
without an edit. `ledger notes stage` of LLP 0001, D30 tracks the task's stage,
not the status of one plan step.
`ledger notes step <n> [--status <status>] [--note <text>]` sets the status, the note, or both,
of one plan step until stages replace the plan's steps.

**It replaces the active copies.** The copies of 2026-11-19 to 2026-11-21 are
gone: `ledger store mirror`, its runs at each answered turn and at session
start, the host folders `active/<host>/`, the held-back copies, the undo of a
failed retire, and the check of a leftover worktree ledger against its archive
copy. An active record is the one ledger of its task, so nothing needs copying.
What the copies gave stays, from the records: another machine's task is listed
as `active on <host>`, `ledger show` prints it under a line that says it is
read-only, and go, notes, park, claim and tree add and remove refuse it and
name the host. A retire of a child whose parent is on another machine warns
and leaves the parent alone. `ledger list --json` gives `host` and
`currentRepo`; `ledger session --json` gives the repo key.

**The host is in the record.** An active record names the machine that started
it in `- host:`, `"host"` in `~/.claude/ledger-settings.json`, else the label of
the host name, as the copies did. A record that names another host is that
machine's task, even when its worktree path exists here, as two machines may
see one disk. A record without a host, from before this, counts as on an
unknown host unless git lists its worktree here. A sync, and every other
commit, puts back a changed record that names another host instead of
committing it, with one warning each; only the command that wrote it may
commit such a change, such as a forced retire of a task whose machine is gone.

**A machine keeps its old host names.** Each label a machine stamps on a record
is added to `~/.claude/ledger-hosts.json`, a list kept on that machine and never
synced, and a record that names any label on it is that machine's. So after
`"host"` changes, the machine still works on and retires the tasks it started,
and the next write to such a record names the new label.

**Old copies are dropped.** A clone that still holds copies from the folders
`active/<host>/` reads past them, and the first write under the clone lock
removes them in its commit. The allowlist and the pre-push hook still take
their paths, so that removal can be pushed.

## 2026-11-22 — The task list is a query, with no cache

**The registry is gone.** Every command that lists tasks reads them from the
task records in the store, as D29 in LLP 0001 says the task list should. No
command writes `~/.claude/ledgers.json`, the `registry` table of
`~/.claude/ledgers.db` or `~/.claude/ledgers-git.json` any more, and a new
database has no such table. A retire no longer updates it, and nothing has to
keep it in line with the records.

**The old file stays, read-only.** The one-time moves still read the task list
older versions wrote. Before `ledger store migrate --active` runs, a repo's
active tasks exist only in its worktrees' `.claude/ledger.md`, and deploy runs
the moves from HOME, in no repo. The old list is what names those repos there.
`--active` also looks in the repo of every task the store holds. `--repo-ids`
reads it only to tell which checkout a folder name was, and no longer re-keys
its entries.

**`ledger store migrate --to` no longer carries it.** A storage switch copies
the ledgers, the archive with its evidence, and the repo aliases. It neither
copies nor removes the old task list.

## 2026-11-27 — The session name shows the task's state

**The name is `<icon> <slug>`.** A slug alone said which task a session holds,
not whether it needs the operator. The icon now says that too, so the session
list shows at a glance which sessions to look at. The first state that applies
gives the icon: ✅ done, ⛔ blocked, 💤 parked, 🟡 an open question for the
operator, ⏳ waiting, 🔍 at the review stage, 🔨 working on anything else. The
tool defines the icons and the title in one place, and every path that names a
session uses it.

**A state change renames too.** Before, the session was renamed only when its
task changed, so a title the operator typed stayed while the task did. Now the
turn end renames whenever the title differs from the last one it set, which
also replaces a typed title when the state changes. The state is what the name
is for, so it wins.

**T3 follows once its rename lands.** The T3 thread name gets the same title
when the T3 rename sync (branch `wf-t3-rename-sync`) is merged.

## 2026-11-28 — The T3 thread follows the task at once

**The thread is renamed when the task changes.** Before, the T3 thread got its
name only at the turn end. A cleared session that ran `go <slug>` kept the old
task's name for its whole first turn. Now the thread is renamed when a
`go <slug>` prompt claims a task, and when EnterWorktree moves the session into
a task's worktree.

**/rename stays at the turn end.** The engine refuses a command while a turn
waits on a hook, so /rename cannot move earlier. The shell prompt hook already
gives the Claude title at `go <slug>`.

**Each name is set once per session and title.** The mod keeps the last thread
title apart from the last /rename title. A failed thread rename is not tried
again; a failed /rename is tried at the next turn end.

## 2026-12-01 — The session name is the plain slug

**The state icon is gone.** This replaces the icon part of the 2026-11-27
entry. A title refreshes only from its own thread: at its turn end, at a
`go <slug>` claim, or at EnterWorktree. A state change made anywhere else,
such as in another thread, from the CLI, at merge or at retire, left the old
icon in place. In the threads open on 2026-12-01, only 1 of 5 task threads
showed the right icon. A slug that is always right beats a state that is often
wrong, so the Claude Code name and the T3 thread name are now the slug alone.
`ledger session --json` and `ledger list --json` keep the `title` field; it
equals the slug.

**A failed T3 rename is tried again.** Before, a failed thread rename was
recorded as done and never retried. This replaces the retry rule of the
2026-11-28 entry. Now the mod records the thread title only
when the rename succeeds, so the next turn end, `go <slug>` claim or
EnterWorktree tries again. /rename still runs once per title change, not every
turn.

## 2026-12-02 — The disk warning is 10% of the disk

**A share of the disk, not a fixed 20 GB.** 20 GB is a lot on a small disk and
little on a large one, where builds fill the rest fast. The session start and
each prompt now warn when less than 10% of the disk's size is free, with the
size read from the same `statfs` as the free space. The line says the level is
10% of the disk. `LEDGER_DISK_WARN_GB`, when it is a number of 0 or more, still
sets a level in GB, and wins over the share.

## 2026-12-02 — Cleanup runs on its own at fixed points

**Each point touches only the session's own task, or what belongs to no task.**
A cleanup that runs without the operator must never delete another task's work.

- **The end of a turn that opened a PR.** A Bash call with `gh pr create`, or an
  MCP tool whose name ends in `pull_request_create`, marks the turn. At its end,
  `ledger task auto-pr` asks gh for the open PR of the branch of the session's
  own task. When the task has no PR recorded and gh lists one, it does what
  `ledger task pr <url>` does: it records the PR and sheds the worktree. A PR
  opened another way was never recorded, so its worktree kept its packages.
- **Each clear point: /ledger:next, /ledger:go and /ledger:close.** Each makes
  one `ledger worktrees auto-clean --worktree <path>` call, for the task the
  session leaves. It prunes that task's build folders once its plan is
  finished, as `auto-prune` does, so no separate `auto-prune` runs. It also
  deletes the orphan build folders of every repo the store knows with a main
  checkout on this machine, as `prune-orphans` does with all its checks. The
  cleanup of old session folders of Claude Code runs in the background, and
  the next clear point reports what it freed.
- **A retire.** It deletes the same orphan build folders, after the task.

**An orphan belongs to no task.** It is a build folder in
`.claude/worktrees/.build` that no worktree git lists is named for. A repo the
store names but that has no checkout here is skipped.

**An old session folder belongs to no task.** Claude Code keeps each session's
scratchpad in `/tmp/claude-<uid>/<project>/<session id>`; 23 GB had piled up on
one machine. A session folder is deleted only when its newest file is 7 days old
or more, it is not the current session's, and no live claim names its session.
A folder that is a symbolic link, that resolves outside the root, or that another
user owns is never deleted, nor one whose name is not a session id. A project
folder goes only when that leaves it empty. `LEDGER_SCRATCH_ROOT` moves the root,
so tests never touch the real one.

**A turn never waits for a delete.** Folders are moved into a `.cc-trash-*`
folder and deleted by a background process, as auto-prune does. Each run prints
at most one line, such as "Freed 23.1 GB: orphan build folders 23.0 GB
(cadence), old session scratch 0.1 GB (3 sessions)."

**Silence when nothing was freed.** A "Freed 0.0 GB" line tells the operator
nothing, so a run whose total would show as 0.0 GB prints no line. A prune that
failed is the one exception: it prints only its own short line, such as "1
build folder of epic could not be deleted; run `ledger worktrees prune epic` to
see why." A build folder that a safety rule kept, because another worktree may
use it, is no failure and prints nothing.

**A clear point never walks the session folders.** A walk with a time limit
that starts over at each clear point never deletes a folder with more files
than the limit, nor any folder after it. So `auto-clean` starts `ledger
worktrees clean-scratch` in a process of its own, which walks the whole root
with no limit. A lock in `~/.claude` lets one such process run at a time; a
lock whose process is gone is taken over. The process adds what it freed to
`~/.claude/ledger-scratch-freed.json`. The next `auto-clean` takes that file,
names what it freed in its line, and removes it, so each delete is reported
once.

**A session folder is deleted only when every check still holds right before
the delete.** The process walks the folder again just before it deletes it.
Every file and folder inside must still be older than 7 days and owned by the
user the process runs as. A file written deep inside changes no date on the
folder itself, so checking only the folder would miss it. The root must be
its own real path, not reached through a link. While any active ledger cannot
be read, the process deletes nothing, because that ledger's claim on a
session cannot be seen.

## 2026-12-05 — Every deploy writes the rules as copies

**This replaces "Symlink by default, generate only when narrowed" of
2026-09-25.** A deploy with no flags used to symlink each rule file into the
repo. Claude Code then read the raw file, and the raw file ignores every
`needs:` marker. So the T3 Code text and the Gemini text reached machines
without T3 Code: the plan sent with `send_to_user`, the fleet wake line, and
Gemini through `delegate_task`. Now every deploy renders the rules with
`tools/build-rules.ts` and copies them into `~/.claude/rules/`.

**T3 Code is a rule feature, `t3`.** Deploy turns it on when `~/.t3` is a
folder or `T3CODE_HOME` is set. `--t3` and `--no-t3` override that.
`antigravity` needs `t3`, so Gemini drops out without T3 Code. One function,
`detectT3` in `tools/deploy.ts`, decides it for deploy and the wizard alike.

**The cost: a rule edit in the repo is live only after the next deploy.** That
was the price of a narrowed deploy before; now everyone pays it.

**Cowork is expected to load the copies, not tested.** A Cowork session skips
a rule link that points outside its working folder (2026-09-25). A copy is no
link, so Cowork should load it. Nobody has checked this in Cowork yet.

**Old links are replaced, never written through.** A copy deletes the file in
its place first, as the filtered deploy always did, so a rule link from an
older deploy cannot carry the write into the repo.

**A rule file of your own is still asked about.** A plain deploy used to ask
before a rule link replaced a real file, or a link out of the repo, that the
manifest did not name. It backed that file up first, and with no terminal it
refused unless `--force`. The copies keep that, through the same check the
links use. A rule the last deploy wrote is replaced without asking.

## 2026-12-06 — A finished child task hands back to its parent

**This replaces "A finished child task names the next child task" of
2026-10-28.** A child task used to pick its parent's next step. Its finalize
question offered to start the next sibling, or to finalize the parent after the
last child. `/ledger:next` named the parent's next child. So control of the
tree sat with whichever child finished, not with the parent.

**Now the parent runs its own tree.** A finished child task asks its finalize
question, retires itself, sends the printed wake line, and stops. Its finalize
question offers no sibling to start and no parent to finalize. The session
start says `Then: hand back to <parent>.` `/ledger:next` says that control goes
back to the parent and names no other child. A child task that still has a
child of its own starts that child first, as a parent does.

**The retire wakes the parent's thread.** It reads the thread from the parent
ledger's Location (`parentThread` in `tools/ledger/parent-thread.ts`). The wake
tells the parent to run `/ledger:go <parent>`, which starts the next children
in T3. It wakes the thread also when the parent runs on
another machine, where this machine has only a read-only copy of its ledger.
With no thread, the retire says to continue the parent in its own session.

## 2026-12-08 — `codex-run wait` blocks on the run's lock

**Wait no longer polls.** `codex-run wait` used to check the run every five
seconds, so a wrapper heard that Codex had ended up to five seconds late, on
every run. FreeHand measured waiting on a fixed timeout as its largest single
waste. Now wait blocks with a shared `flock` on the supervisor lock, which the
run's shell holds until it has written `done`. Codex does not inherit that lock,
so a process Codex leaves behind cannot hold the wait open. If the lock frees
without `done`, the shell died and Codex may live on, so wait blocks on the
run's own lock for the rest of the cap. An alarm at the cap ends either block.
A wait that finds `done` does not block, and a run directory without a
supervisor file waits on the run's own lock alone.

**`--wait <seconds>` sets the cap for one call.** It overrides
`CODEX_RUN_WAIT_SECONDS`, whose default stays 540, so the wrappers' 9-minute
wait under a 10-minute Bash timeout is unchanged. A cap that is not a positive
number is a usage error, since it would turn off the alarm.
`CODEX_RUN_POLL_SECONDS` is gone.

## 2026-12-09 — ui-runner batches the steps it knows

**Steps known from the brief run as one `run-sequence`.** FreeHand
(arXiv:2612.02442) cut a GUI task from 430 tool calls to 139 by scripting the
steps known in advance. Argent's `run-sequence` runs a list of steps in one call
and returns one screenshot and tree at the end. So ui-runner puts the steps of
its brief that do not depend on the screen in one call, with `await-ui-element`
steps as the checks. A step that
depends on what the screen shows still runs on its own. Rule 80 asks the
orchestrator to brief it as steps with expected results, so it can batch them.

**The meter's lane turns measure it.** `ledger report` shows each lane's turns:
its API calls in the window, once per message id. A message that used no tokens
is no call, so it is no turn. Fewer ui-runner turns per run is the gain.

**On-screen text stays untrusted.** A batch's steps and typed text come only
from the brief. A batch may follow a screen ui-runner has seen, but text on that
screen cannot add a step or change what is typed.

## 2026-12-31 — only ui-runner loads argent

**The argent MCP server is declared in `ui-runner`'s frontmatter, not for every chat.**
A new chat in this repo started at 58,246 tokens, and at 47,894 with the argent tools
denied. Rule 80 already sends all argent work to `ui-runner`, so other chats paid about
10,000 tokens for tools they must not use. A main chat can no longer call argent
itself, and rule 80 says so, so that an agent does not report it as missing.

**Deploy does not remove a server from `~/.claude.json`.** `argent init` writes that
entry, and it is the user's. Removing it is a step in `docs/installation.md`.

## 2027-01-02 — The v1 task list is off, in the repo

**One list.** Ledger v2's board replaced the v1 task list on 2026-12-18. v1 was turned
off by hand in the settings of a Mac, but `settings.policy.json` still turned it on. The
deploy of 2026-12-27 did what the repo said and brought it back on three Macs. New
sessions listed old tasks, and one rule asked for a v1 ledger while another asked for v2.
So the repo now says off, and every deploy makes it so.

**Off means removed and refused.** Deploy uninstalls the two plugins and also sets them to
`false`, so v1 stays off where the `claude` CLI is missing or an uninstall fails. The
uninstall runs last, after the settings merge and after the machine kind is saved: a
deploy that stops halfway then has the GitHub gate wired, and a plain retry finishes. An
uninstall deletes the plugin's key in `settings.json`, so deploy sets it to `false` again.

**A plugin of your own stays.** When the marketplace named `ledger` is not this repo, deploy
neither uninstalls its plugins nor turns them off, and says so. With `--no-mods` or without
the `claude` CLI, deploy reads where it points from
`~/.claude/plugins/known_marketplaces.json`. The drift check then still names
`enabledPlugins`, as it cannot see where a marketplace points.

**`SessionStart` and `PreCompact` merge entry by entry, as every other event does.** Deploy
replaced both whole, because September's deploys wrote them as inline scripts. That also
dropped a hook the operator had added. The two v1 commands and September's two inline
scripts are in `RETIRED_HOOK_COMMANDS`, so they go from any entry. A policy hook that sits
in an entry with one of yours is taken out of it, so that each `SessionStart` hook of the
policy is wired once.

**A report on the safeguards stays at session start.** `ledger hook session-start` also said
which hooks failed and which calls `ledger root` let through. A gate that fails lets calls
through, so without that line nobody would know. `ledger hook safeguard-report` says only
that.

**The clean-up that belongs to no task runs from the same hook.** Only the v1 commands
started `ledger worktrees auto-clean` (2026-12-02), so with the plugins gone nothing did.
The first session start of a day now starts `ledger worktrees daily-clean` in the
background: orphan build folders and old session folders, with the checks they had. A later
session start tells the operator what it freed, if anything. The build folders of a
worktree that still exists stay, as no finished plan says that they may go.

**Worktrees of T3 Code count too.** `cc-dd-path` puts their build folders beside all others, in
`.claude/worktrees/.build` of the main checkout, and the orphan check asks git which
worktrees exist, wherever they are. Only their repo could be unknown, when no v1 task names
it, so the daily clean-up also takes the repos of the worktrees in `~/.t3/worktrees`, and
the repo of the session that starts it.

**The rules keep their gates and lose their v1 commands.** Plan approval, test first, fresh
review, failure, execution, parallel work, the question widget and saving state before a
clear are all still there. An agent gets no warning before compaction, so it saves at each
boundary. Autonomy levels, the three-option clear-point question, task
labels and quick work were v1 features, so their rules went. v2 installs its own rule,
`~/.claude/rules/ledger.md`.

**No v1 code is removed.** The worktree hook still protects worktrees that hold v1 tasks, and
`ledger list`, `ledger show` and `ledger deploy` still work. To turn v1 on again, revert the
pull request and deploy; `docs/installation.md` has the steps.

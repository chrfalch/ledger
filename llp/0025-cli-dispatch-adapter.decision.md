# LLP 0025: The CLI dispatch adapter

**Type:** Decision
**Status:** Accepted. Qualified on Claude 2.1.358: probes 1 to 6, the
adapter's tests against a fake `claude` for every item below, and real
dispatches through the dispatcher on a throwaway repository. See
[Qualification results](#qualification-results). Amended on 2026-12-25 with
the [report rule](#the-report-rule); see [Changes](#changes).
**Date:** 2026-12-25
**Related:** LLP 0011, LLP 0023

## Decision

The CLI adapter meets the [adapter contract](0023-dispatched-actions.decision.md#the-adapter-contract)
by starting Claude in the background, in a new worktree, with a preset
session ID. It is the fallback in [LLP 0023](0023-dispatched-actions.decision.md).
It is offered where the T3 adapter is not available, on every machine where
it has passed qualification for the installed Claude version.

Phase 1 supports Claude only. Codex gets its own section here later, with
its own probes, because its non-interactive mode differs in flags,
permission modes and session IDs. Until then the dispatcher does not offer
Codex through this adapter.

The probes show that the CLI can meet every item of the contract. Claude
records the session ID apart from the prompt, so this adapter does not
weaken W1a's launch correlation. Two findings change what the operator
should expect:

- **The default mode is `acceptEdits`.** With the account's current allow
  rules, which name only MCP tools, a `dontAsk` agent can read files and
  run read-only commands, but cannot edit a file or commit. The operator
  chose `acceptEdits` as the default on 2026-12-25: it edits inside the
  new worktree only and needs no allow list to maintain. `dontAsk` stays
  offered for read-only work. See [Runtime mode](#runtime-mode).
- **Claude's own check on repeated session IDs is per directory.** It
  refuses an ID only in the directory that already has it. The adapter's
  local record and lock are what keep a launch to one, as LLP 0023 already
  requires. See [Correlation and lookup](#correlation-and-lookup).

## What is known

Read on 2026-12-24 from the installed Claude CLI and the repository, and
checked by the probes on 2026-12-25:

- **Flags:** `-p` runs without a person. `--session-id` takes a UUID.
  `--permission-mode` takes `acceptEdits`, `auto`, `bypassPermissions`,
  `manual`, `dontAsk` or `plan`. `--output-format stream-json` writes
  events, and with `-p` it needs `--verbose`. `--setting-sources` limits
  which settings load. `--settings` and `--allowedTools` add allow rules
  for one run.
- **Account:** `subscriptions suggest claude` names an account on this
  machine and the command that starts it. That command can set
  `CLAUDE_CONFIG_DIR` (`v2/everywhere/subscriptions.mjs`). A session's files
  therefore live under that account's directory, which is not always
  `~/.claude`. For the default account the directory is `~/.claude`.

## Method

### Launch

The adapter first checks again that it is available (see [Receipt and
availability](#receipt-and-availability)) and that it offers the chosen
provider, model and mode. It resolves the attempt's base in the checkout,
as a local branch or else as `origin/<base>`, and fetches nothing. It
writes its launch data to the local record before anything starts: the
session ID, the account's config directory, the worktree path, the account
label, the log ID and the Claude version. From here on a crash can be
looked up.

It creates the worktree with `git worktree add -b` on the branch from
LLP 0023, under `dispatch/cli/worktrees/<action>.<attempt>` in the
dispatcher's directory. A worktree that already exists for the attempt
fails the call. It then starts `claude` with:

- `-p`, and the prompt on stdin, written in full and closed before the
  adapter waits;
- `--session-id`, a name-based UUID (version 5) made from the action ID and
  attempt number, so the lookup can derive it again;
- `--permission-mode`, the attempt's mode;
- `--allowedTools 'Bash(ledger-v2 --space SPACE report:*)'`, one allow
  rule for the agent's Ledger report in the task's space, and nothing
  else. See [The report rule](#the-report-rule);
- `--output-format stream-json --verbose`. Without `--verbose` Claude exits
  with code 1 before it starts a session;
- `--model`, unless the model is `default`, which leaves the account's own
  default. The models offered are `default`, `opus`, `sonnet` and `haiku`.

It starts Claude in a new session, so that it has its own process group and
no controlling terminal. macOS has no `setsid` command, so the adapter uses
Node's `detached` spawn option, which calls `setsid(2)` in the child. This
is required, not a precaution: a child left in the dispatcher's process
group is killed by launchd when the dispatcher's job exits (probe 5). The
process ID is added to the launch data once Claude has started.

Its environment comes from the account command, not from whatever process
called the dispatcher. A Claude started from inside another Claude session
inherits that session's variables, and the probes saw such children write
into the parent session's temporary directory. So the adapter builds the
environment: only `HOME`, `USER`, `LOGNAME`, `PATH`, `SHELL`, `LANG`,
`LC_*`, `TZ`, `SSH_AUTH_SOCK`, `__CF_USER_TEXT_ENCODING`, the `XDG_*_HOME`
directories, the proxy variables and `NODE_EXTRA_CA_CERTS` pass, and the
account adds `CLAUDE_CONFIG_DIR` when it is not the default. `TMPDIR`, every
`CLAUDE*` and `ANTHROPIC_*` variable and every T3 variable are dropped. The
account comes from `subscriptions suggest claude`, run in process with that
same built environment, and the adapter accepts only the three commands it
can print: `claude`, `env -u CLAUDE_CONFIG_DIR claude` and
`CLAUDE_CONFIG_DIR='<dir>' claude`. Anything else fails the call.

Stdout goes to `dispatch/cli/logs/<log ID>.out`, named by an opaque log ID.
Stderr goes to a separate `<log ID>.err`, because Claude writes plain-text
warnings there, such as the workspace trust warning, and launch errors.
Neither is ever sent.

The adapter reads stdout until the first JSON line, which is the
`system`/`init` event, then returns:

- **`init` arrives:** the attempt is `delivered`, with the receipt below.
- **Claude exits first:** the attempt is `failed`, with the exit code and
  the end of stderr, cleaned of paths, as its message. A bad flag or a
  session ID that is in use in that directory ends this way, with exit code
  1 and no session. The adapter then removes the empty worktree and its
  branch, since no tool ran.
- **Neither within 30 seconds:** the adapter runs the lookup and returns
  what it finds, `delivered` or `unknown`. A first line that is not the
  `init` event is handled the same way.

The local record stores the account's config directory and the worktree
path, and neither ever leaves the machine.

### The report rule

The agent's first fixed instruction is to report Working with the marker.
In `-p` mode nobody can approve a command, so Claude refuses every Bash
command that no allow rule names, in `acceptEdits` and in `dontAsk`. A
repository's own rules do not help on a checkout that has not been
trusted (probe 4). Without a rule the report is always refused, and the
attempt can only end in `no arrival`. Stage 2 of the LLP 0023
qualification showed exactly that in its first three runs.

So the adapter passes one rule at launch:

```
--allowedTools 'Bash(ledger-v2 --space SPACE report:*)'
```

`SPACE` is the task's space ID from the attempt's claim, which the
dispatcher hands to the adapter. It must match `[A-Za-z0-9_-]{1,128}`, so
it cannot end the rule or widen it; any other value fails the call before
anything starts. The rule is the same in both modes. No other command, tool
or settings file is added, and the account's hooks and gates still apply,
so a hook that denies or asks still refuses the report.

Claude matches the rule as a prefix of the whole command at a word
boundary, and checks each part of a compound command on its own
(probe 6). So the rule allows `ledger-v2 --space SPACE report JSON`, and
refuses the same command chained
with `&&`, `;`, `|` or `&`, one with `$(…)` or backticks, one with an
environment prefix, another space, another subcommand, and a command such
as `reportx`. A redirect of the report's output counts as a file write:
`acceptEdits` allows it inside the worktree, as it does every edit there,
and `dontAsk` refuses it.

The rule names the command `ledger-v2`, found on the agent's `PATH`. An
agent that runs the client by another path, such as
`~/.local/bin/ledger-v2`, which the Ledger skill names, does not match it,
and its report is refused as before. So the fixed prompt in
[LLP 0023](0023-dispatched-actions.decision.md#the-prompt) tells the agent
to send reports as `ledger-v2 --space SPACE report '<json>'`, exactly so,
and the agent's `PATH` must find the Ledger client as `ledger-v2`.

### Correlation and lookup

The session ID is set before the launch and recorded by Claude, in the
`init` event and in every record of the session file, so correlation does
not depend on the prompt text.

Claude writes the session to
`<config dir>/projects/<project dir>/<session ID>.jsonl`. The project
directory is the working directory's real path, with symlinks resolved and
every character other than a letter or digit replaced by `-`. A name longer
than 200 characters is cut to 200 and given a `-` and a short hash, which
the adapter cannot recompute.

So the lookup does not build the name. It is read-only:

1. List `<config dir>/projects/*/<session ID>.jsonl` under the stored
   config directory.
2. In each match, read records until one has a `cwd`, and compare it with
   the stored worktree's real path.

- **A match with that `cwd`:** the attempt is `delivered`. The first
  `user` record also carries `permissionMode`, which the lookup reports as
  the effective mode.
- **A match whose first records carry no `cwd` yet:** the attempt is
  `delivered`. Claude writes the file's header records first, and no other
  launch has this ID.
- **Only matches with another `cwd`, or none:** the attempt is `unknown`,
  with what was found as evidence, and whether the started process is
  still running when its ID was recorded. That is not proof that nothing
  started: the file appears about a second after the process starts, and a
  process killed before then leaves none (probe 5).
- **No launch data in the record:** the attempt is `unknown`. This is a
  crash between the record and the call, and nothing was started.

Claude refuses a `--session-id` that already has a file in the same
project directory, and accepts it in any other directory, where it starts
a second session with the same ID (probe 3). The adapter therefore never
relies on Claude to refuse a repeat. It launches only from a new local
record under the record's lock, and the lookup never launches.

### Runtime mode

Seen with project hooks that answered `deny` and `ask`, on a workspace
whose main checkout was not trusted (probe 4):

| Mode | What it allows | Here |
|---|---|---|
| `dontAsk` | Reading files and read-only commands, such as `ls` or `git status`, and the agent's Ledger report through the [report rule](#the-report-rule). Every other tool call is refused unless an allow rule names it, so with the account's rules it cannot edit files or commit. | Offered, for read-only work. |
| `acceptEdits` | Also file edits inside the worktree and simple file commands there, such as `touch`, and the same Ledger report. Edits outside the worktree are refused. | The default. |
| `auto` | A classifier decides each call. It allowed edits inside the worktree and a write outside it. | Not offered yet. It needs a separate opt-in for the machine, which does not exist yet. |
| `bypassPermissions` | Every tool call runs without a check, including writes outside the worktree. | Not offered yet, for the same reason. |
| `manual`, `plan` | Not offered. One needs a person to answer, and the other does no work. | — |

In every mode a hook that answers `deny` refuses the call, and so does a
hook that answers `ask`, since nobody can approve it. The operator's hooks
and gates, such as the GitHub gate, therefore hold in every mode.

Allow rules come from the account's user settings, from `--settings` and
from `--allowedTools`, and they apply under `dontAsk` and `acceptEdits`.
The adapter adds only the report rule. Allow rules in a
repository's `.claude/settings.json` are ignored, with a warning on stderr,
until the repository's main checkout has been trusted in the account's
config. Hooks from that file ran anyway. Trust follows the main checkout,
so a new worktree of a trusted repository is trusted.

The Start sheet says, for `acceptEdits`, that the agent can edit only
inside its new worktree and sends its report with `ledger-v2`, and for
`dontAsk`, that it sends its report with `ledger-v2` and can change nothing
else that the machine's allow rules do not name.

The adapter reads the effective mode from `permissionMode` in the `init`
event. In every probe it matched the requested mode. If the event lacks
the field, the receipt's mode is `null`, and the host flags the attempt
`mode not confirmed`, as it does for a mode that differs.

The adapter lists `acceptEdits` first, because the Start sheet picks the
first mode as its default. LLP 0023 says the default is an adapter's
narrowest mode, and `dontAsk` is narrower, so this is the one place where
the operator's choice on 2026-12-25 overrides it.

### Receipt and availability

The receipt is the session ID, the effective mode, the account label and
the log ID. It never holds a path. The account label is the account's name
from `subscriptions suggest`, or `claude-` and the start of its
fingerprint when the name looks like a path.

The adapter is available when all of these hold:

- `subscriptions suggest claude` names a usable account;
- `claude --version`, run with that account's environment, prints a
  version this LLP's qualification passed for. The list is in the adapter,
  as `qualifiedVersions`, and holds only 2.1.358.

When it is not available it offers nothing, so the Start sheet does not
list it and check 4 refuses it. The dispatcher checks again at most every
5 minutes, and only on a machine where a served repository uses the
adapter. Every launch checks again first. The operator chooses it per
repository with `machine dispatch add owner/name PATH --adapter cli`, or
`--adapter cli --adapter t3` to offer both.

## Probes

Run on a disposable checkout with a harmless task. Record the Claude
version with each result.

1. **Session file.** Where does Claude write a session's file for a given
   config directory and working directory, and how is the directory name
   encoded? Write the lookup from the answer.
2. **First event.** Does the first `stream-json` event report the session
   ID and the permission mode? Does `stream-json` with `-p` need another
   flag?
3. **Repeated session ID.** What does Claude do when it is started with a
   `--session-id` that already exists? The adapter never relies on it, but
   it has to be known.
4. **Modes.** What does each offered mode let the agent do without a
   person, together with the machine's allow rules and hooks? Fill in the
   table above from the answer.
5. **Detached run.** Does the agent keep running when the dispatcher exits
   and launchd restarts it?
6. **Report rule.** Which commands does the report rule let through in
   each offered mode, and which does it refuse?

## Probe results

Run on 2026-12-25 with Claude 2.1.358, account Main (config directory
`~/.claude`, `CLAUDE_CONFIG_DIR` unset), in a throwaway repository and its
worktrees under a temporary directory. Each run had a short prompt, a
budget cap and a timeout. `S` stands for that directory. The runs, their
session files and the throwaway repository were removed afterwards.

1. **Session file.** `cd S/wt1 && claude -p --verbose --output-format
   stream-json --session-id <uuid> --permission-mode dontAsk` wrote
   `~/.claude/projects/-private-tmp-…-scratchpad-probe-wt1/<uuid>.jsonl`.
   Started from `/tmp/…`, a symlink, it wrote to the same directory, so the
   path is resolved. A 235-character worktree path gave a 207-character
   name, cut and ending in `-rn273z`. The first records (`session-owner`,
   `queue-operation`) carry the session ID but no `cwd`, and the first
   `user` record carries `cwd`, `gitBranch` and `permissionMode`. The file
   appeared 0.89 s after the spawn, and the `init` event 0.91 s after it.
   *For the adapter:* glob by session ID and match `cwd`; never build the
   name.
2. **First event.** Without `--verbose`: exit 1, "When using --print,
   --output-format=stream-json requires --verbose", and no session file.
   With it, the first line on stdout was `system`/`init`, with
   `session_id`, `permissionMode`, `cwd`, `model` and
   `claude_code_version`. *For the adapter:* add `--verbose`, take the
   receipt from `init`, and keep stderr apart, because warnings go there.
3. **Repeated session ID.** The same ID in the same directory: exit 1,
   "Session ID … is already in use.", and the file was unchanged. The same
   ID in another directory: accepted, a second session file with that ID.
   *For the adapter:* launch once from the local record; the lookup must
   match `cwd`.
4. **Modes.** Each mode ran an eight-step prompt in a new worktree, with
   a project hook that denied one command and asked for another, and a
   project allow rule. The results are in [Runtime mode](#runtime-mode).
   The project allow rule was ignored ("this workspace has not been
   trusted"). A second `dontAsk` run with
   `--settings '{"permissions":{"allow":["Bash(touch <worktree>/allowed.txt)"]}}'`
   ran that command and refused Write, Edit, another `touch` and
   `git commit`. *For the adapter:* the table above, and the warning in
   the Decision.
5. **Detached run.** A dispatcher run as a launchd job started Claude,
   waited for the first line and exited. With `start_new_session` Claude
   kept running after the job exited and after `launchctl bootout`, then
   finished its 45-second task and wrote its file. Without it Claude was
   killed when the job exited, before it had written a session file.
   *For the adapter:* `setsid` is required, and a dispatcher killed in the
   first second can leave a started process with no session file, so
   that case is `unknown`.

6. **Report rule.** Four runs on haiku in an untrusted throwaway
   directory, with a fake `ledger-v2` first on `PATH` that only logged its
   arguments, and `--setting-sources project`, so that only the rule and the
   mode decided. Each prompt listed commands to run verbatim, one per call.
   With `--allowedTools 'Bash(ledger-v2 --space qp-s1 report:*)'` in
   `acceptEdits`: the plain report ran, and so did a report whose quoted
   JSON held `;` and `&&`, with nothing else run. Refused: the report
   followed by `&& node -e …`, `; node -e …`, `| node -e …` or
   `& node -e …`; an argument with `$(node -e …)` or backticks;
   `PATH=/tmp ledger-v2 …`; `--space qp-s10`; `show t` instead of `report`;
   and `reportx`. No file that the refused parts would have written exists.
   A redirect of the report's output to a file in the directory ran, and
   one outside it was refused. In `dontAsk` with the rule, the plain report
   ran and both redirects were refused. In `acceptEdits` without the rule,
   the plain report was refused, as in stage 2. The four runs cost $0.0156
   in all. *For the adapter:* the rule above, with the space checked as an
   ID.

Other observations: `--max-budget-usd 0.3` stopped a run only after its
first turn had cost $0.42, with result `error_max_budget_usd` and exit
code 1. The budget is checked between turns and is not a hard cap.

## Qualification

The adapter is offered for a Claude version only after these pass on it:

- the [protocol qualification](0023-dispatched-actions.decision.md#qualification);
- probes 1 to 6 (passed on 2.1.358, see [Probe results](#probe-results));
- one dispatch that gives exactly one session in the new worktree, in
  `acceptEdits`, with the mode read back or reported as unconfirmed, and
  an edit outside the worktree refused;
- one dispatch whose agent sends its Working report with the marker
  through the report rule, and whose report arrives as the attempt's
  arrival;
- every launch carries the report rule for the task's space, in both
  modes, and no other allow rule or settings;
- after a crash between the record and the call, the lookup and an
  `unknown`, with no second session;
- after a crash between the spawn and the `init` event, the lookup and a
  `delivered` or `unknown` that matches what is on disk, with no second
  session.

## Changes

- **2026-12-25, the report rule.** Stage 2 of the LLP 0023 qualification
  found that no dispatched agent could send its Working report: in `-p`
  mode Claude refuses every Bash command without an allow rule, and the
  adapter passed none. The first account of it blamed the account's gate
  hook, which in fact allows the command. The adapter now passes one rule
  for `ledger-v2 --space SPACE report`, the dispatcher passes the claim's
  space for it, and probe 6, the tests and two real dispatches show that
  it allows the report and nothing broader. The mode texts on the Start
  sheet now name the report. The decision stays Accepted, since this
  meets the contract the LLP already required; it does not widen either
  mode beyond the report.

## Qualification results

Run on 2026-12-25 with Claude 2.1.358, together with the protocol
qualification already in `v2/everywhere/dispatcher.test.ts` and the host's
dispatch tests.

**Against a fake `claude`** (`v2/everywhere/cli-adapter.test.ts`). The fake
is a script on `PATH` that answers `--version`, records how it was started,
and writes an `init` line and a session file the way 2.1.358 does, or
exits first, or hangs, as each test asks. It covers:

- the offer: Claude only, `acceptEdits` then `dontAsk`, and nothing before
  the check, for an unqualified version, without a usable account or
  without Claude; a launch on an unqualified version starts nothing;
- one launch in a new worktree on `ledger/<action>.<attempt>` from the
  base, its own process group, the preset session ID, the flags, the
  prompt on stdin, the built environment with none of a calling session's
  variables, stdout and stderr in separate local files, and a call that
  returns while Claude keeps running;
- what is not offered (another provider, `auto`, `bypassPermissions`,
  another model, a missing base) and a second launch for the same key,
  each refused without starting anything;
- the mode read back from `init`, and `null` when it is missing;
- the report rule: exactly one `--allowedTools`, whose value is
  `Bash(ledger-v2 --space SPACE report:*)` for the call's space, in both
  modes; no `--settings`, `--setting-sources`, `--add-dir`,
  `--dangerously-*` or other rule; a space that is not an ID (empty, with a
  space, `:*`, `)`, `;`, `*`, too long, or not a string) fails the call and
  starts nothing; through the dispatcher, the rule names the claim's
  space;
- Claude exiting first, and a session ID already in use in the directory,
  each `failed` with the exit code and stderr, with the empty worktree and
  branch removed;
- no `init` within the timeout, with and without a session file, and a
  first line that is not `init`;
- the lookup: by glob and `cwd`, a cut directory name it could not build,
  the same ID in another directory, a symlinked worktree, a file with only
  header records, no launch data, and that it starts nothing;
- through the dispatcher and a test host: the offer and check 4, one
  delivered session with the receipt and no path in any request, a mode
  that does not read back flagged `mode not confirmed`, and Claude exiting
  first as `failed`;
- a dispatcher killed between its record and the call: the restart looks
  up, reports `unknown` with "no launch data on this machine", and no
  Claude starts;
- a dispatcher killed between the spawn and `init`: Claude keeps running
  and finishes; when its session file is on disk the restart reports
  `delivered` with the receipt, and when there is none it reports
  `unknown` with "no session file with this ID" and "the started process
  is still running". No second Claude starts in either case.

**One real dispatch.** A fixture host, the dispatcher and the adapter as
shipped, with the real account command (account Main, default config
directory) and the real `claude` 2.1.358, model `haiku`, mode
`acceptEdits`, on a throwaway repository under a temporary directory. It
was started from inside a Claude session, so it also checked the built
environment. The call returned `delivered` 0.33 s after the claim. The
`init` event's session ID was the preset one, its `permissionMode` was
`acceptEdits` and its `cwd` was the new worktree. There was exactly one
session file with that ID, in the worktree's project directory, and the
lookup found it. The agent wrote `hello.txt` in the worktree, and its
Write to a file outside the worktree was refused (one permission denial,
no file). The run took 3 turns and cost $0.0102. No request to the host
carried a path. The session file, its file-history and session-env
entries, the project directories, the worktree and the throwaway
repository were removed afterwards.

**The report rule, real dispatches.** Stage 2 of the LLP 0023
qualification ran the same setup through the dispatcher with a fixture
host, the real account and `claude` 2.1.358 on haiku in `acceptEdits`,
and a local `ledger-v2` shim first on `PATH` that talked only to the
fixture host. Before the rule, all three runs had their report refused
(`permission_denials`). With it, in runs 4 and 5 the agent's first command
was `ledger-v2 --space … report` with the marker, it arrived as the
attempt's arrival, the result had no permission denials, and the worktree
stayed clean. The runs cost $0.0069 and $0.0075. See
`v2/qualification/0023-stages-1-2.md`.

**Not run against the real CLI:** the two crash cases ran against the fake
only. Probe 5 showed with the real CLI that a detached Claude outlives the
dispatcher and that one killed in its first second leaves no file, which
is what the fake reproduces. Stage 3 of the protocol qualification, real
machines with a real canvas host, has not run.

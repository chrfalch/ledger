# LLP 0025: The CLI dispatch adapter

**Type:** Decision
**Status:** Draft. Probes 1 to 5 have run on Claude 2.1.358, and the method
below follows them. The dispatch and crash checks in the Qualification have
not run yet.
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

The adapter creates the worktree with `git worktree add` from the
attempt's base, on the branch from LLP 0023. It then starts the command
from `subscriptions suggest`, with:

- `-p`, and the prompt on stdin, written in full and closed before the
  adapter waits;
- `--session-id`, a UUID made from the action ID and attempt number;
- `--permission-mode`, the attempt's mode;
- `--output-format stream-json --verbose`. Without `--verbose` Claude exits
  with code 1 before it starts a session.

It starts Claude in a new session (`setsid`, or `start_new_session` in a
spawn call), so that it has its own process group and no controlling
terminal. This is required, not a precaution: a child left in the
dispatcher's process group is killed by launchd when the dispatcher's job
exits (probe 5).

Its environment comes from the account command, not from whatever process
called the dispatcher. A Claude started from inside another Claude session
inherits that session's variables, and the probes saw such children write
into the parent session's temporary directory.

Stdout goes to a log in the dispatcher's own directory, named by an opaque
log ID. Stderr goes to a separate file, because Claude writes plain-text
warnings there, such as the workspace trust warning, and launch errors.

The adapter reads stdout until the first JSON line, which is the
`system`/`init` event, then returns:

- **`init` arrives:** the attempt is `delivered`, with the receipt below.
- **Claude exits first:** the attempt is `failed`, with the exit code and
  stderr as evidence. A bad flag or a session ID that is in use in that
  directory ends this way, with exit code 1 and no session.
- **Neither within 30 seconds:** the adapter runs the lookup and returns
  what it finds, `delivered` or `unknown`.

The local record stores the account's config directory and the worktree
path, and neither ever leaves the machine.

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
  with what was found as evidence. That is not proof that nothing started:
  the file appears about a second after the process starts, and a process
  killed before then leaves none (probe 5).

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
| `dontAsk` | Reading files and read-only commands, such as `ls` or `git status`. Every other tool call is refused unless an allow rule names it, so with no rules it cannot edit files or commit. | Offered, for read-only work. |
| `acceptEdits` | Also file edits inside the worktree and simple file commands there, such as `touch`. Edits outside the worktree are refused. | The default. |
| `auto` | A classifier decides each call. It allowed edits inside the worktree and a write outside it. | Needs a separate opt-in for the machine. |
| `bypassPermissions` | Every tool call runs without a check, including writes outside the worktree. | Needs a separate opt-in for the machine. |
| `manual`, `plan` | Not offered. One needs a person to answer, and the other does no work. | — |

In every mode a hook that answers `deny` refuses the call, and so does a
hook that answers `ask`, since nobody can approve it. The operator's hooks
and gates, such as the GitHub gate, therefore hold in every mode.

Allow rules come from the account's user settings, from `--settings` and
from `--allowedTools`, and they apply under `dontAsk`. Allow rules in a
repository's `.claude/settings.json` are ignored, with a warning on stderr,
until the repository's main checkout has been trusted in the account's
config. Hooks from that file ran anyway. Trust follows the main checkout,
so a new worktree of a trusted repository is trusted.

The Start sheet says, for `acceptEdits`, that the agent can edit only
inside its new worktree, and for `dontAsk`, that it can change nothing
that the machine's allow rules do not name.

The adapter reads the effective mode from `permissionMode` in the `init`
event. In every probe it matched the requested mode. If the event lacks
the field, the adapter reports the mode as unconfirmed.

### Receipt and availability

The receipt is the session ID, the effective mode, the account label and
the log ID.

The adapter is available when all of these hold:

- `subscriptions suggest claude` names a usable account;
- the installed Claude version is one this LLP's qualification passed for.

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

Other observations: `--max-budget-usd 0.3` stopped a run only after its
first turn had cost $0.42, with result `error_max_budget_usd` and exit
code 1. The budget is checked between turns and is not a hard cap.

## Qualification

The adapter is offered for a Claude version only after these pass on it:

- the [protocol qualification](0023-dispatched-actions.decision.md#qualification);
- probes 1 to 5 (passed on 2.1.358, see [Probe results](#probe-results));
- one dispatch that gives exactly one session in the new worktree, in
  `acceptEdits`, with the mode read back or reported as unconfirmed, and
  an edit outside the worktree refused;
- after a crash between the record and the call, the lookup and an
  `unknown`, with no second session;
- after a crash between the spawn and the `init` event, the lookup and a
  `delivered` or `unknown` that matches what is on disk, with no second
  session.

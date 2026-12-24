# LLP 0025: The CLI dispatch adapter

**Type:** Decision
**Status:** Draft. The probes below have to pass before acceptance.
**Date:** 2026-12-24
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

The task that builds the adapter runs the probes. It then rewrites the
method sections to match what they showed, before this LLP is accepted.

## What is known

Read on 2026-12-24 from the installed Claude CLI and the repository:

- **Flags:** `-p` runs without a person. `--session-id` takes a UUID.
  `--permission-mode` takes `acceptEdits`, `auto`, `bypassPermissions`,
  `manual`, `dontAsk` or `plan`. `--output-format stream-json` writes
  events. `--setting-sources` limits which settings load.
- **Account:** `subscriptions suggest claude` names an account on this
  machine and the command that starts it. That command can set
  `CLAUDE_CONFIG_DIR` (`v2/everywhere/subscriptions.mjs`). A session's files
  therefore live under that account's directory, which is not always
  `~/.claude`.

## Method

### Launch

The adapter creates the worktree with `git worktree add` from the
attempt's base, on the branch from LLP 0023. It then starts the command
from `subscriptions suggest`, with:

- `-p`, and the prompt on stdin;
- `--session-id`, a UUID made from the action ID and attempt number;
- `--permission-mode`, the attempt's mode;
- `--output-format stream-json`.

It starts Claude in its own process group, detached from the dispatcher.
Output goes to a log in the dispatcher's own directory, named by an opaque
log ID. The adapter waits only for the first event, then returns. The local
record stores the account's config directory and the worktree path, and
neither ever leaves the machine.

### Correlation and lookup

The session ID is set before the launch and recorded by Claude, so
correlation does not depend on the prompt text. The lookup is read-only: it
checks for that session's file under the stored config directory, for the
stored worktree.

- **Found:** the attempt is `delivered`.
- **Not found:** the attempt is `unknown`, with "no session file found" as
  evidence. That is not proof that nothing started.

### Runtime mode

| Mode | What it allows | Here |
|---|---|---|
| `dontAsk` | A tool call that the machine's settings do not already allow is refused, since nobody can approve it. | The default. |
| `acceptEdits` | To be filled in from the probes. | Needs a separate opt-in for the machine. |
| `auto` | To be filled in from the probes. | Needs a separate opt-in for the machine. |
| `bypassPermissions` | Every tool call runs without a check. | Needs a separate opt-in for the machine. |
| `manual`, `plan` | Not offered. One needs a person to answer, and the other does no work. | — |

Claude loads the account's normal settings, so the operator's hooks and
gates, such as the GitHub gate, keep working. The allow rules in those
settings also apply under `dontAsk`. The Start sheet says so.

The adapter reads the effective mode from the first event, if Claude
reports it there. Otherwise it reports the mode as unconfirmed.

### Receipt and availability

The receipt is the session ID, the effective mode, the account label and
the log ID.

The adapter is available when all of these hold:

- `subscriptions suggest claude` names a usable account;
- the installed Claude version is one this LLP's qualification passed for.

## Probes

Run on a disposable checkout with a harmless read-only task. Record the
Claude version with each result.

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

## Qualification

The adapter is offered for a Claude version only after these pass on it:

- the [protocol qualification](0023-dispatched-actions.decision.md#qualification);
- probes 1 to 5;
- one dispatch that gives exactly one session in the new worktree, in
  `dontAsk`, with the mode read back or reported as unconfirmed;
- after a crash between the record and the call, the lookup and an
  `unknown`, with no second session.

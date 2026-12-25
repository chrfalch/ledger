# LLP 0024: The T3 dispatch adapter

**Type:** Decision
**Status:** Draft. Probes 1 to 7 ran on 2026-12-25, probe 2 also from an
approved outside MCP client session. The dispatch to another machine and
the protocol qualification of LLP 0023 are still open (see
[Qualification](#qualification)).
**Date:** 2026-12-25
**Related:** LLP 0004, LLP 0011, LLP 0023

## Decision

The T3 adapter meets the [adapter contract](0023-dispatched-actions.decision.md#the-adapter-contract)
by launching a new thread through the T3 MCP server on the target machine.
It is the preferred adapter in [LLP 0023](0023-dispatched-actions.decision.md),
on every machine where it has passed qualification for the installed T3
version.

This LLP states what is known about T3, the method that follows from it,
and what the probes showed. The method sections below have been rewritten
from the [probe results](#probe-results).

## What is known

Read on 2026-12-24 from T3 v0.1.17, from the W1a notes on v0.1.16 in
[`v2/arrival/README.md`](../v2/arrival/README.md), and from the probes on
2026-12-25:

- **Versions.** The `t3` CLI on the probe machine was v0.1.17. The
  background service that answers MCP was v0.1.16, and its `initialize`
  reply names itself `T3 Code` v0.1.16. `t3 --version` reports the CLI
  only. A CLI command that opens the data directory, such as
  `t3 auth session list`, refuses to run against a server of another
  version with `ServerOwnsDatabaseError`. The binary of the running
  version, under `~/.t3/runtime/versions/<version>/t3`, runs it.
- **`t3 thread start`** takes a project, a message (or `-` for stdin),
  `--provider`, `--model`, `--option`, `--worktree` and `--branch`. It has
  no request ID and no runtime mode. The adapter does not use it.
- **`t3 mcp url`** prints the MCP URL of the running server on this
  machine. It is `http://127.0.0.1:3773/mcp`, loopback only, with
  `connect: false` in its `--json` output when T3 Connect is off.
- **`t3_thread_launch`** takes:
  - `title`, the one required field;
  - `projectId`;
  - `workspaceStrategy`, with `type: "worktree"`, `baseRef`, `branch` and
    `startFromOrigin`;
  - `modelSelection`, with `instanceId` and `model`;
  - `runtimeMode`, one of `approval-required`, `auto-accept-edits`, `auto`
    or `full-access`;
  - `clientRequestId`;
  - `message`, up to 120,000 characters.

  Its description says to reuse `clientRequestId` after an error or a lost
  reply, and that modes cannot exceed the caller's own.
- **Thread IDs.** A launch with a `clientRequestId` gets the thread ID
  `mcp:launch:` followed by the hex SHA-256 of the JSON array
  `[requestNamespace, clientRequestId]`. The namespace belongs to the
  caller's MCP session. For an outside client it is `client:` followed by
  the `sessionId` of its approved session in `t3 auth session list`, not
  the `mcp-session-id` header of the connection. For an agent inside a
  thread it is a random ID for that agent's session.
- **W1a, on v0.1.16:**
  - no read tool mapped a thread to its `clientRequestId`;
  - repeating a launch is an effect;
  - thread search has incomplete coverage;
  - `t3_thread_read` reports the project, the thread's mode, its messages
    and recent runs.

## Method

### Caller

The dispatcher runs outside any thread, so it calls T3 as an outside MCP
client. The `/mcp` endpoint takes only a bearer token from an MCP client
session. T3 issues that session through OAuth with PKCE, after the
operator approves the client in T3 with an approval code. A bearer token
from `t3 auth session issue` is refused there.

So the operator approves the dispatcher once on each machine. The approval
sets the session's mode ceiling. T3 also caps it with the managed policy's
highest mode, if there is one. The session lasts 30 days from approval
(`expires_in` 2592000, and `expiresAt` 30 days after `issuedAt`) and has
no refresh grant, so it has to be approved again when it ends. The
adapter keeps the token in the dispatcher's own store, never in a host
record. From the session's `expiresAt` it reports itself unavailable
until the operator approves it again.

The session list does not show the ceiling, so the adapter takes it from
the operator at setup and stores it with the token. It never asks for a
mode above that. A launch above it is refused anyway (see
[Runtime mode](#runtime-mode)), so a wrong stored ceiling costs a failed
attempt, never a wider mode.

At setup the adapter records its session ID: the `sessionId` of the
entry with `subject: mcp-client` whose `client.label` is the label it gave
in the OAuth flow, in `t3 auth session list --json`, run with the binary
of the running server's version. It needs the ID for the lookup and for
`expiresAt`.

### Launch

The adapter calls `t3_thread_launch` on the URL from `t3 mcp url` with:

- `title`: the task title, cut to fit;
- `projectId`: the T3 project whose root is the checkout;
- `workspaceStrategy`: `worktree`, with the attempt's base as `baseRef`,
  the branch from LLP 0023, and `startFromOrigin: true` when the base is a
  remote branch;
- `modelSelection` and `runtimeMode`: the attempt's choices;
- `clientRequestId`: the attempt's marker without the leading `#`;
- `message`: the prompt.

Before the call it checks that the branch exists neither locally nor on
the remote. T3 refuses a branch that exists locally, and starts no thread.
A branch that exists only on the remote is accepted, and T3 creates a new
local branch of the same name from `baseRef` without tracking the remote
one. The adapter ends the attempt as `failed` in both cases.

It calls this once per local record and never repeats it. That includes
a lost reply. Within one session, T3 answers a repeated `clientRequestId`
with the first thread and creates no second one. It does so even when the
title or message differ. The adapter still does not repeat, because LLP
0023 allows only one launch call per record. A session that has changed
would give a new thread.

A successful reply has `threadId`, `link`, `projectId`, `modelSelection`
(`instanceId` and `model`, filled in from the defaults when the call left
it out), `runId` and `status`, which was `preparing`. It has no runtime
mode, so the mode is read back as below.

After a successful launch the adapter checks that the returned thread ID
equals the ID it derives from its session ID and the key. If they differ,
it marks the derived lookup as unusable on this machine and uses only the
marker lookup until the session is approved again.

### Correlation and lookup

T3 does not return the `clientRequestId` in any read. It does build the
thread ID from it, so the key is recorded by T3 apart from the prompt.
The lookup has two steps and uses only reads.

1. **By key.** Derive the thread ID from the recorded session ID and the
   key, then call `t3_thread_read` with it. A thread that exists, in the
   right project, whose first item has the thread's ID as its message ID,
   is the launch.
2. **By marker**, only if step 1 cannot run because the session has
   changed since the launch, or the derived lookup is marked unusable:
   1. List the threads of the project with `t3_thread_list`, and take
      those created since 5 minutes before the attempt began. The margin
      allows for clocks that differ, as in LLP 0004.
   2. Read each thread's first item, with `afterPosition: -1` and
      `limit: 1`.
   3. Take the thread whose first item is its launch message, with the
      thread's ID as message ID and `creationSource` `mcp`, and whose text
      starts with the attempt's header and marker.

A thread that has the marker only in a later message is recorded as
evidence, never as the receipt. The lookup never uses `t3_thread_search`,
which did not find a launched thread by the marker in its message.

Step 1 meets the W1a requirement for correlation independent of prompt
text. Step 2 matches on prompt text, so it weakens it. LLP 0023's table
says each adapter's LLP states whether it meets that requirement. This LLP
states that it meets it while the session lasts, and weakens it after.
An attempt found by step 2 records that it was found by marker.

The thread ID formula is not documented by T3. Each version's
qualification checks it again.

A new thread was listed by the next call after the launch. T3 creates the
thread record before it prepares the worktree, so the lookup can run as
soon as the interrupted call is gone. It waits 60 seconds after the
call began, so that a call the server is still handling can finish. If it
finds nothing, it reports `unknown` as LLP 0023 says.

### Runtime mode

T3 maps each mode to the provider's own permission setting. The table
gives the Claude and Codex mapping read from T3 v0.1.16, and what a thread
did in the probe.

| Mode | What it allows | Here |
|---|---|---|
| `approval-required` | The agent asks in T3 before each file edit or command that needs it, and waits for the operator. Claude runs with `default` permissions. Codex runs in a read-only sandbox that asks for anything outside it. | The default. |
| `auto-accept-edits` | The agent edits files in its worktree without asking. Claude asks before other commands. Codex runs in a sandbox that can write only to the workspace, and asks the operator for anything outside it. | Needs a separate opt-in for the machine. |
| `auto` | A reviewer in the provider, not a person, approves or refuses each action. Claude uses its `auto` mode. Codex uses the workspace-write sandbox with its automatic reviewer. | Needs a separate opt-in for the machine. |
| `full-access` | The agent runs any command and edits any file the user account can reach, without asking. Claude bypasses permissions. Codex runs with no sandbox. | Needs a separate opt-in for the machine. |

A mode above the caller's ceiling is refused, and no thread starts. From
an outside session approved at `auto-accept-edits`, `auto` and
`full-access` each got a tool error (`isError: true`) whose text was
`OrchestratorMcpFailure` with code `runtime_mode_escalation_denied` and
the message "Child runtime mode auto is broader than parent mode
auto-accept-edits." (or `full-access`). The thread ID derived from each
key read as `thread_not_found`. A mode the provider does not offer is
refused too. Neither is lowered without notice. The adapter ends a
refused launch as `failed` and records the code.

After the launch, the adapter reads the thread with `t3_thread_read` and
records the `runtimeMode` it reports. In the probes it matched the request
for all four modes from an agent thread, and for `auto-accept-edits` and
`approval-required` from the outside session. It is T3's record, not
the provider's. When an
administrator has turned off Claude's bypass mode, T3 runs a `full-access`
thread as `auto` or `default`, and still reports `full-access`. The
effective permission can then be narrower than the reported mode, never
wider. The adapter does not take the reported mode as proof of
enforcement, which W1a found the thread mode cannot establish.

### Receipt and availability

The receipt is the thread ID, the reported mode, and the provider instance
label as the account label. It has no log ID.

Its `link` is the thread's `https://app.t3.codes/threads/<environment
ID>/<thread ID>` link, only when the launch reply carries one and
`t3 mcp url --json` reports `connect: true`. T3 gives outside clients
that hosted link in the launch reply, `t3_thread_list` and
`t3_thread_read`, also while Connect is off. It opens in a browser on
another machine only when that machine reaches this environment through
T3 Connect, so the reply's link alone does not decide. With Connect off
the receipt has no link, and the canvas shows the thread ID only. A
`t3-thread://` link, which T3 gives callers inside threads, opens only in
the T3 app, so it is never used.

The adapter is available when all of these hold:

- `t3 mcp url` answers;
- the dispatcher has an approved MCP client session whose `expiresAt` has
  not passed;
- a project matches the checkout;
- the version of the running T3 server, not of the CLI, is one this LLP's
  qualification passed for.

## Probes

Run on a disposable checkout and a throwaway T3 project, never on the real
board. Record the T3 version with each result.

1. **Key on read.** Do `t3_thread_read`, `t3_thread_list` or
   `t3_thread_search` return the `clientRequestId` of a launched thread? If
   so, switch the lookup to it.
2. **Outside caller.** A request to the MCP URL with no token gets 401
   and an OAuth resource description. A bearer token from
   `t3 auth session issue` with the orchestration scopes is refused too,
   because `/mcp` accepts only MCP client sessions. Those come from the
   OAuth flow with PKCE and need the operator's approval in T3. The
   operator approved a client labelled "Ledger dispatcher (probe 2)" with
   the ceiling `auto-accept-edits`. The token response had `token_type`
   `Bearer`, `expires_in` 2592000 (30 days), the scopes
   `orchestration:read orchestration:operate`, and no refresh token.
   `t3 auth session list --json` from the v0.1.16 binary listed the
   session with `subject: mcp-client`, `method: bearer-access-token`, its
   client label, and `expiresAt` 30 days after `issuedAt`. It did not
   list the ceiling. The v0.1.17 CLI refused to list it. From that
   session, a process outside any thread, on streamable HTTP with
   protocol version 2025-06-18:
   1. launched at `auto-accept-edits`, the ceiling. The reply had
      `threadId`, `link`, `projectId`, `modelSelection`, `runId` and
      `status: preparing`. The thread ID equalled the one derived from
      `client:` and the session's `sessionId`, and the key;
   2. asked for `auto` and for `full-access`. Each was refused with
      `runtime_mode_escalation_denied`, as quoted under
      [Runtime mode](#runtime-mode). Neither started a thread or was
      lowered;
   3. launched at `approval-required`. Its thread ID matched the formula
      too, and the thread reported `approval-required`;
   4. read both threads back with `t3_thread_list` and `t3_thread_read`.
      Each was in the right project with the requested mode and
      `creationSource: mcp`, and its first item had the thread's ID as
      message ID. `createdBy` was `agent`, also for this outside caller.
      Both replied "OK" and completed;
   5. got `https://app.t3.codes/threads/<environment ID>/<thread ID>`
      links in the launch reply, the list and the read. T3 Connect was
      off (`t3 mcp url --json` gave `connect: false`), so no link could
      open from another machine. Agent threads got `t3-thread://v2/...`
      links.

   After the throwaway project was deleted, both thread IDs read as
   `thread_not_found`.
3. **Mode read-back.** For each mode, does the thread report the requested
   mode? What does the mode let the agent do without approval? Fill in the
   table above from the answer.
4. **Lost reply.** Drop the launch reply. Does the read-only lookup find
   exactly one thread? Separately, and only as evidence, does a repeated
   `clientRequestId` create a second thread? The adapter never relies on
   the answer.
5. **Delayed visibility.** How long can a new thread take to appear in the
   list? Set the lookup's waiting time from the answer.
6. **Decoy.** A thread that quotes the marker in a later message is never
   chosen.
7. **Worktree.** Do `baseRef`, `branch` and `startFromOrigin` give the
   expected checkout? What happens when the branch already exists?

## Probe results

Run on 2026-12-25 on one machine. The T3 server was v0.1.16; the CLI on
`PATH` was v0.1.17. All calls went to a throwaway git repository with a
local bare `origin`, registered as a throwaway T3 project. The caller was
an agent thread, except where probe 2 says otherwise. Every thread,
worktree and project was removed afterwards. So were the probes' own
sessions, except the approved outside session of probe 2, which the
operator revokes.

1. **Key on read.** No read returns the key. `t3_thread_list` refuses a
   `clientRequestId` argument, although its server code reads one. The
   thread ID is derived from the key, as stated under
   [What is known](#what-is-known). Three launched threads matched the
   formula, with the namespace taken from a message ID that T3 returned.
   The lookup uses that ID first.
2. **Outside caller.** A request to the MCP URL with no token gets 401
   and an OAuth resource description. A bearer token from
   `t3 auth session issue` with the orchestration scopes is refused too,
   because `/mcp` accepts only MCP client sessions. Those come from the
   OAuth flow and need the operator's approval in T3, so the probe did
   not finish it. The server code sets the ceiling to the approved level,
   `approval-required` by default, and refuses a mode above it. From the
   code, outside clients get `https://app.t3.codes/threads/...` links.
   Agent threads got `t3-thread://v2/...` links. T3 Connect was off, so
   no link could open from another machine. Still open: a live launch
   from an approved outside session, its ceiling, its link and the
   session ID check.
3. **Mode read-back.** Four threads asked to write a file and run `ls`.
   Each reported the requested mode. The `approval-required` thread
   waited for approval of the file write. The other three wrote the file
   and ran `ls` without asking. The table's wording also uses the mode
   mapping read from the server code.
4. **Lost reply.** The lookup by derived ID and the lookup by marker each
   found exactly one thread. A repeated launch with the same key returned
   the same thread and run, and created no second thread. It did so even
   with a different title and message. A launch refused for an existing
   branch did not use up its key: a later launch with that key started a
   thread.
5. **Delayed visibility.** The thread was in the list on the next call
   after the launch reply. Its creation time came before its worktree was
   prepared.
6. **Decoy.** A thread whose first message had no marker, and whose
   second message quoted another attempt's marker, was not chosen. The
   real thread's first item had its own thread ID as message ID.
   `t3_thread_search` found neither thread by the marker.
7. **Worktree.** `baseRef` set the starting commit. With
   `startFromOrigin: true`, T3 fetched first: the worktree got a commit
   pushed to `origin` after the last local fetch. The new branch had no
   upstream. A branch that existed locally, or was checked out in another
   worktree, was refused with "No thread was created". A branch that
   existed only on `origin` was accepted and created from `baseRef`.
   Worktrees went under `~/.t3/worktrees/`.

Nothing here shows that T3 cannot meet the LLP 0023 contract. Three
conditions remain:

- the key holds only for the dispatcher's current MCP session;
- the dispatcher needs the operator's approval before it can call T3 at
  all, and again every 30 days;
- the receipt has a `link` only on a machine with T3 Connect on.

## Qualification

The adapter is offered for a T3 version only after these pass on it:

- the [protocol qualification](0023-dispatched-actions.decision.md#qualification);
- probes 2 to 7, with probe 1's answer recorded and the lookup set from it;
- probe 2 from an approved outside session: a launch, its ceiling, the
  `link` it returns, and the derived thread ID matching the returned one;
- the derived thread ID formula, checked again on that version;
- one dispatch to another machine that gives exactly one thread, in the
  right project and worktree, with the requested mode read back.

On T3 server v0.1.16, probes 2 to 7 passed from an agent thread, and
probe 2 passed from an approved outside session: the launch, the
ceiling, the `link` and the derived thread ID formula. Still to run
before this LLP is accepted:

- the protocol qualification of LLP 0023, which needs the adapter code;
- one dispatch to another machine.

On this version the probes show that T3 supports contract points 1, 2,
3 and 5 of LLP 0023 as the method uses them, and give what point 6's
receipt and point 7's description are made from. Points 4, 6, 7 and 8 are
the adapter's and dispatcher's own behaviour, which only the protocol
qualification can show. Point 9 is this section.

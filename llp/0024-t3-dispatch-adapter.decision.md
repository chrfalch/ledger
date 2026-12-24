# LLP 0024: The T3 dispatch adapter

**Type:** Decision
**Status:** Draft. The probes below have to pass before acceptance.
**Date:** 2026-12-24
**Related:** LLP 0004, LLP 0011, LLP 0023

## Decision

The T3 adapter meets the [adapter contract](0023-dispatched-actions.decision.md#the-adapter-contract)
by launching a new thread through the T3 MCP server on the target machine.
It is the preferred adapter in [LLP 0023](0023-dispatched-actions.decision.md),
on every machine where it has passed qualification for the installed T3
version.

This LLP states what is known about T3 today, the method that follows from
it, and the probes that must settle what is not known. The task that builds
the adapter runs the probes. It then rewrites the method sections to match
what they showed, before this LLP is accepted.

## What is known

Read on 2026-12-24 from T3 v0.1.17, and from the W1a notes on v0.1.16 in
[`v2/arrival/README.md`](../v2/arrival/README.md):

- **`t3 thread start`** takes a project, a message (or `-` for stdin),
  `--provider`, `--model`, `--option`, `--worktree` and `--branch`. It has
  no request ID and no runtime mode. The adapter does not use it.
- **`t3 mcp url`** prints the MCP URL of the running server on this machine.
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
- **W1a, on v0.1.16:**
  - no read tool mapped a thread to its `clientRequestId`;
  - repeating a launch is an effect;
  - thread search has incomplete coverage;
  - `t3_thread_read` reports the project, the thread's mode, its messages
    and recent runs.

## Method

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

It calls this once per local record and never repeats it. That includes
a lost reply: the repeat that T3 advises would be a second launch, which
LLP 0023 forbids.

### Correlation and lookup

T3 records the `clientRequestId`, but no read is known to return it. So
until a probe finds one, the lookup is read-only and uses the marker:

1. List the threads of the project created since 5 minutes before the
   attempt began. The margin allows for clocks that differ, as in LLP 0004.
2. Read each thread's first message.
3. Take the thread whose first message starts with the attempt's header and
   marker.

A thread that has the marker only in a later message is recorded as
evidence, never as the receipt. This matches on prompt text, so it weakens
the W1a requirement for correlation independent of prompt text. LLP 0023's
table says each adapter's LLP states whether it meets that requirement.
This LLP states that it does not, so it weakens it. If a probe finds a read that returns the
`clientRequestId`, the lookup uses that instead and the weakening goes.

### Runtime mode

| Mode | What it allows | Here |
|---|---|---|
| `approval-required` | The thread waits in T3 for the operator to approve each step that needs it. | The default. |
| `auto-accept-edits` | To be filled in from the probes. | Needs a separate opt-in for the machine. |
| `auto` | To be filled in from the probes. | Needs a separate opt-in for the machine. |
| `full-access` | To be filled in from the probes. | Needs a separate opt-in for the machine. |

After the launch, the adapter reads the thread with `t3_thread_read` and
records the mode the thread reports. It does not take that as proof of
enforcement, which W1a found the thread mode cannot establish.

### Receipt and availability

The receipt is the thread ID, the reported mode, and the provider instance
label as the account label. It has no log ID. Its `link` is the thread's
URL, but only if probe 2 shows that T3 returns one the canvas can open.
Otherwise the receipt has no link.

The adapter is available when all of these hold:

- `t3 mcp url` answers;
- a project matches the checkout;
- the installed T3 version is one this LLP's qualification passed for.

## Probes

Run on a disposable checkout and a throwaway T3 project, never on the real
board. Record the T3 version with each result.

1. **Key on read.** Do `t3_thread_read`, `t3_thread_list` or
   `t3_thread_search` return the `clientRequestId` of a launched thread? If
   so, switch the lookup to it.
2. **Outside caller.** Can a process outside any thread, such as the
   launchd dispatcher, call the MCP URL? Does it need a token? What is its
   mode ceiling ("modes cannot exceed yours")? Does the launch reply give
   a thread URL that opens from another machine's browser?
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

## Qualification

The adapter is offered for a T3 version only after these pass on it:

- the [protocol qualification](0023-dispatched-actions.decision.md#qualification);
- probes 2 to 7, with probe 1's answer recorded and the lookup set from it;
- one dispatch to another machine that gives exactly one thread, in the
  right project and worktree, with the requested mode read back.

# Trusted fleet lab

This is a separate, single-run rehearsal for [LLP 0011](../../llp/0011-ledger-v2-implementation.plan.md).
It does not connect to the development board or v1. Run from the Ledger
root with dependencies installed and Node 26.

## Local proof

```sh
node --import tsx --test v2/lab/*.test.ts
```

The joined test uses a private temporary Git repository, a loopback HTTP
server and real CLI subprocesses. It simulates operator approval and the
T3 calls. It runs an actual test, checks the pass count, makes one local
commit, collects its patch, restarts the server and reviews the same digest.
The reader sees eight events without the diff. Independent SQLite connections
race in the fault suite. None of these tests proves a remote launch.

## Operator setup

Keep the operator directory separate from both agent accounts. Provision
one isolated worker checkout with no remote or push target, a clean trial
branch and a fixed slot. Review all [Plan fields](types.ts) outside the
agent session. Use unique run and operation IDs, positive integer revision,
absolute worker root, a full base SHA, exact paths or trailing-slash directory
prefixes, one test command, a deadline in epoch milliseconds and a duration
in milliseconds. Give the parent and worker distinct installation IDs.
Use non-sensitive lab data only. Do not run two authorities for the same slot.

```sh
node --import tsx v2/lab/main.ts init NEW_PRIVATE_DIR APPROVED_PLAN.json
# After stopping the first process, reopen the same database
node --import tsx v2/lab/main.ts resume EXISTING_PRIVATE_DIR
```

The command prints a loopback origin and a private session directory.
Each restart changes port and tokens. Keep operator.json private. Give
each participant only its own 0600 config via a trusted channel. Forward
the loopback port through an authenticated encrypted tunnel for a remote
client, preserving the port and 127.0.0.1 origin. Do not expose the
listener directly. Open the origin and enter the reader token locally for
the read-only history card. Refresh to see new events.

Use the [CLI contract](contract.md). After checking the intended worker
session against the scratch test in LLP 0011, record operator preflight
using the exact approved plan and the time of the check. This is a trusted
assertion valid for five minutes. The parent reads preflightAt and consumes
the permit once. The effective deadline expiresAt includes the duration
from consumption onward. Neither reported account nor sandbox is attested.
Use the [parent](../skills/ledger-v2-parent/SKILL.md) and
[worker](../skills/ledger-v2-worker/SKILL.md) instructions in separate
sessions. Hooks are optional. Only the worker handles the checkout.
The trial supports small text additions and modifications. Inspect the
patch for private content before sending it.

On a lost consume reply, hold the slot and reconcile manually. Never
launch based on dispatched status. Revoke to stop further transitions,
confirm both agents have stopped and reconcile local changes before
retiring the lab. Preserve the local branch and redacted history. Do not
restart from a missing or restored database. There is no replication,
automated termination, automatic T3 launch, publication or merge.

### Optional execution history on the development canvas

Set `LEDGER_LAB_TIMELINE` for both `init` and `resume` to associate one lab run
with an existing task in a specific space. For example, for a canvas started
with `--fixture-dir /tmp/demo` use

```sh
export LEDGER_LAB_TIMELINE='{"directory":"/tmp/demo/timelines","space":"release","item":"shared-layout"}'
```

The lab publishes on startup and after writes. The task sheet shows the run
with the newest first event, keeping the current run on ties. Older runs
can still append events to their own snapshots. Use
`readRunTimeline(directory, space, item, run)` to read a specific run.
A per-item SQLite writer lock serializes publishers and releases on process
exit. Each snapshot is replaced independently. Resume with the same setting
to refresh the sheet after an interrupted publication.
The task sheet refreshes every two seconds while open. The basic snapshot contains
the run ID, event sequence, time, role, action, state and delivery commit.
Set an optional `"context":{"parentName":"Mini 1","workerName":"Mini 2"}`
inside the same JSON to publish the planned environment UUIDs, provider,
model and claimed T3 launch thread ID. These are run-level assignments,
not independent proof of the runtime. Only enable this for a trusted canvas.

On `decide`, the parent can report `tests` (`passed`, `failed` or `not-run`)
and `openIssues` (a nonnegative integer). Omission means unknown. These
are parent observations, never inferred from acceptance or command names.
The timeline binds the decision to the submitted head and shows the base,
patch SHA-256, file count and byte size. Only the parent can retrieve the
patch during review. Older decisions without a receipt remain readable.

For `progress`, `blocked` and `decide`, an optional `data.publicNote` shares
one plain-text line up to 320 UTF-8 bytes with canvas readers. Review this
text before sending. Never include secrets, transcripts or private paths.
The private reason, patch, full plan and credentials stay out of the projection. Removing a placement hides its
timeline. This display grants no lab access and cannot authorize work.

# Parallel coordination rehearsal

From the repo root run `node --import tsx v2/orchestration/demo.ts` to
replay the canvas search feature with two simulated workers. Run
`node --import tsx --test v2/orchestration/*.test.ts` for fault cases.

The trusted coordinator uses the [R2 journal](../execution/README.md).
Submit an immutable array of starts, settings and jobs for one parent run.
The original order breaks priority ties across submissions. Jobs depend
on successful operation IDs in their own submission. This rehearsal
assumes that a trusted caller verified each finished receipt. Never feed
a raw worker claim, checklist completion or archive marker into resolve.

The journal validates and records the whole tree together. A separate
scan reserves eligible operations across trees in one transaction. Startup,
submission, pickup and reconciliation trigger scans. The caller must signal
changes to outside load, time or policy with `refresh()`. A queued job
retains its reservation until pickup, explicit reconciliation or expiry.
A pickup with uncertain outcome continues to hold capacity after expiry.
The target inspection must verify the local account and exact live pin.
A policy change blocks pickup until reconciled. Changing plan terms requires
new operation IDs. No host can pick up a reserved operation twice.

The demo is a local SQLite experiment with synthetic receipts, fixed host
assignments and deadlines. It does not run a daemon, launch T3, emit live
board events, prove delivery, enforce provider token limits or replace
the O1 and R2 gates. Scans read the entire small fixture queue.

Use `compareAdministration` with matched, observed runs following the
[O2 trial](../../llp/0011-ledger-v2-implementation.plan.md#o2-agent-administration-trial).
Record each manual step even when batched. The synthetic demo cannot
measure agent effort. Without matched observations the result is unknown.

## Trusted local workers

The [local CLI](local-cli.ts) writes progress to real canvas cards. Use
a trusted planning executable, a fresh run directory and distinct placed
task IDs. Share the same paths with each worker on one host. Each unique
worker label identifies one assignment. `after` lists prerequisite labels.

```sh
plan="$HOME/Library/Application Support/Ledger-v2-canvas/plan"
run="$(mktemp -d)/run"
handoff() { node --import tsx v2/orchestration/local-cli.ts "$plan" "$run" "$@"; }
handoff init '[{"worker":"Docs","card":"REPLACE_DOCS_ID","after":[]},{"worker":"Check","card":"REPLACE_CHECK_ID","after":["Docs"]}]'
handoff claim Docs    # Worker, before editing. Reports Working.
handoff review Docs   # Worker, after handing the result to the parent. Reports Review.
handoff verify Docs   # Parent, after checking the result. Reports Verified and releases Check.
handoff sync          # Rescan and retry pending reports.
```

Repeat the claim, review and verification steps for Check. The CLI
coordinates externally started workers by convention. Anyone with the
same local access can act as parent. Each run has two slots and a shared
30-minute pickup deadline. A claim stays `uncertain` through review and
holds its slot until verified, even past the deadline.

Journal changes can commit before reporting fails. Run `sync` after a
lost reply and inspect the run before resuming work. Never repeat an
uncertain pickup. A stale report revision requires manual reconciliation.

Exit code 2 prints committed assignment states with pending canvas reports.
Resolve conflicts before retrying sync. No background process retries reports.

## Two-machine trial

Keep the same coordinator directory on the first host. For one assignment
generate a fresh 32-byte random token as lowercase hex and deliver it in
private files on the two hosts. Never put the token in a prompt or URL.
Start the following on the coordinator, substituting the assigned label.

```sh
node --import tsx v2/orchestration/gateway-cli.ts "$plan" "$run" M5-2 "$token_file"
```

Forward the printed port through an authenticated SSH connection to the
worker host with a loopback-only reverse forward. Copy the standalone
[client](remote.mjs) there and verify its digest. On that host run
`node remote.mjs "$token_file" "$forwarded_port" claim` once. Proceed
only on 204. Run the approved work, return evidence separately, then
use the same command with `review`. On any error stop and have the parent
inspect the journal with sync. The parent verifies locally. Close the
forward and gateway and remove both token files after the trial.

The gateway expires after 15 minutes. Its bearer can claim and request
review for one assignment. This trusted trial uses one coordinator capacity
pool. Machine labels do not attest remote identity or prove results.
T3 dispatch and evidence inspection remain parent responsibilities.

### Budget checks in the rehearsal

Pass `withBudget(inspect, meter, terms)` as the coordinator's hub inspection.
The caller restores the same trusted terms by operation and policy revision
on restart. An empty policy opts out. Missing terms defer admission. The
adapter reads tree usage again before pickup, including newly uploaded child
usage. Supply a UTC deadline basis for shared time boxes. The hub cannot
interpret another process's monotonic clock.

Call `refresh()` after usage or capacity changes. A blocked pickup retains
its reservation until recovery, confirmed non-use or the job deadline.
This fixture checks observed consumption at admission and pickup. It cannot
reserve future spend across concurrent jobs, interrupt a running worker or
prove that a provider enforces a requested hard cap.

### Two-child administration replay

Run `node --import tsx v2/orchestration/replay-admin.ts`. The scripted
replay counted 20 explicit bookkeeping actions in v1 and 10 in v2. The
resumed v2 parent reads execution status and planning context separately.
Both runs found the second child after restart and showed both deliveries
once. The verdict remains unknown. This comparison covers the selected
scripts only. V1 attached evidence while v2 recorded review markers.
Verify durable review evidence and observe real agent turns and operator
interventions before treating the difference as a workflow improvement.

The question-flow tests exercise a trusted local coordinator with a
companion SQLite question log. An unanswered question blocks completion
and dependent pickup across restart. Recording an answer in this fixture
does not prove a T3 session consumed it. Use synthetic answers only.

The remote-pickup tests in `../integration` connect placement, transactional
subscription reservation and target verification. Only simulated pickup
is permitted. The live adapter remains unverified.

## Reservation and subscription checks

Pass `{ concurrency, deadline }` as the second argument to `submit` for a
bounded tree. The deadline is absolute UTC milliseconds. The same parent
run retains those terms on resubmission, additional batches and restart.
A worker must satisfy both the live preflight and the stricter of the job
and tree deadlines. Expiry during a reservation rolls back the transaction.
Capacity returning by itself makes no calls. An explicit check-in can
reserve eligible work. Only a successful pickup crosses the simulated
handoff boundary.

With `withSubscriptions`, return a freshly checked `observedBinding` from
the target inspection. Never copy the expected pin as proof. The coordinator
checks the active pin, machine, provider, instance, subscription and minimum
fresh quota under the pickup lock. A missing observation, zero quota or
stale data leaves the reservation queued until rechecked or reconciled.

Use `stopped` for interrupted execution. It releases the slot without
satisfying dependent jobs. Before replacing a stopped pinned worker, show
the exact previous stop, replacement start, settings and proposed account
to the trusted approver. Record `replacementDigest(previous, proposed)`
only after approval and supply it as `approvedReplacement` from the trusted
hub inspection at admission and pickup. Computing the digest is not consent.
A changed account rolls back its provisional pin. A replacement that expires
before pickup still requires approval for a new attempt. The tests simulate
approval and target observations. They do not enrol accounts or run agents.

### D.1 capacity and interruption trial

Run `node --import tsx --test v2/integration/capacity.test.ts` for two local
clients. Prefix with `LEDGER_D1_M5_2=1` on M5 Pro 1 to use a second client
over the pinned SSH alias `mini2`. Both clients issue a claim after a barrier.
Independent hub processes compete for one parent slot in a disposable SQLite
journal. The active priority wins, the client loses its reply, and the reopened
journal holds the uncertain operation until reconciliation. The other task
can be picked up only on request. No remote files or actual launches.
Capacity observations and the completion receipt are fixtures. SSH binds
the peer in this trial and does not establish a provider account.

# LLP 0011 R1 placement replay

`resolvePlacement(scenario, models)` takes a fixed clock, dispatch settings,
host and T3 observations, account usage and a model registry. It reuses v1's
machine ranking, requirement checks, usage parser and Claude account ranking.
Checkout classification can come from `heavyOverride`. Clone setup in the
result describes the proposed checkout. The resolver performs no filesystem
access, network requests, clones or launches.

## Baseline results

The resolver matched all 14 B1 placement captures at the v1 design revision
`495a7fd`, with zero divergences and no comparison exceptions. This includes
hard exclusions and advisory overrides, project setup, local pool picks and
deferred remote pool picks. A valid pool with fewer than two eligible local
instances retains LLP 0007's provider fallback. Malformed account settings
fail validation before the resolver returns a placement.

The deferred account snapshot includes the unchecked v1 MCP fallback for
comparison. R2 must obtain and bind an account selection verified by the
target before releasing a launch.

## Full B1 replay and comparison

`replayB1Baseline(report)` in [`replay.ts`](replay.ts) replays a complete B1
baseline report (`v2/baseline/report.ts`) against both the actual v2 shadow
resolver (`resolvePlacement`) and the narrower v1 fix
(`startTaskWithEarlyLocalSettingsCheck`), failing (`ok: false`) on any
unexplained drift in contract digest, placement decisions, workflow baselines,
narrower-v1 local trials, meter baselines or inventory metadata.

### Expected differences

- **Placement suite (14 B1 captures):** `resolvePlacement` and the narrower v1
  fix both match 14/14 captured B1 placement and account decisions with zero
  divergences. The deferred remote account snapshot retains v1's unchecked
  fallback for R1 parity; R2 must replace it with target-verified account
  binding before launching.
- **Invalid `dispatch.accounts.pool` preflight (`refused-start-invalid-account-pool-backlog-gap`):**
  - *B1 v1:* throws after `createBacklogTask` persists `b1-bad-pool`, stranding
    a backlog task requiring manual cleanup.
  - *Narrower v1 fix (measured across all 6 isolated local B1 workflows):*
    matches 5/6 local workflows identically and changes only the invalid-pool
    workflow (`store.backlogSlugs: ['b1-bad-pool'] -> []`,
    `strandedState: true -> false`, `manualRepairRequired: true -> false`,
    `observedGaps: ['new-task-persisted-before-account-settings-validation'] -> []`,
    with zero T3 calls). Explicit providers, in-place starts, local
    `runtimeMode` refusals and missing-T3 refusals remain unchanged.
  - *v2 shadow placement preflight:* `resolvePlacement` rejects the same
    malformed `dispatch.accounts.pool` before returning any placement decision,
    performing zero writes or launches.

### Explicitly unavailable comparisons (no invented v2 outcomes)

- **v2 workflow execution (12/12 B1 workflows — `unavailable`):** R1 performs
  shadow placement replay only. v2 task execution, reservations, worktrees,
  local `runtimeMode` enforcement, remote inbox pickup, reporting and crash
  recovery are tracked by LLP 0011 **P1 / W1a / R2**. No v2 execution outcomes
  are fabricated in R1.
- **Narrower v1 fix on remote mailbox workflows (6/12 B1 workflows —
  `not-applicable`):** Moving local dispatch settings validation ahead of
  `createBacklogTask` in `writeNew` does not alter existing-task `--on` mailbox
  request/pickup/report/recovery paths or their observed v1 gaps.
- **Meter and usage attribution (3 synthetic scenarios + 2-task / 7-gap real
  `routingReport` baseline — v2 `unavailable`, narrower v1 `not-applicable`):**
  R1 has no v2 metering or transcript extraction pipeline; real usage,
  deduplication and Codex transcript coverage are tracked by **R2 / O1**.

## Running R1 checks

Fast placement and R1 replay tests (avoids rerunning the ~14s remote git B1
baseline by verifying against the pinned B1 contract digest):

```sh
npx tsx --test v2/placement/*.test.ts
npm run typecheck:v2
```

Replay directly against a fresh full B1 report (or a saved B1 JSON report):

```sh
npx tsx v2/placement/replay.ts
npx tsx v2/placement/replay.ts --b1 /path/to/b1-report.json [--json]
```

Full v2 suite: `npm run test:v2` and `npm run typecheck:v2`.

## Live Codex suggestion

The Machines panel runs `advise` on the latest fleet snapshot. A machine
needs a current heartbeat, a known T3 run count and a positive Codex CLI
quota reading. Unknown load never counts as idle. Prefer fewer active runs,
then higher remaining quota. Show all equally ranked machines. Percentages
may refer to the same subscription and are never summed. Recent Neon
activity provides no evidence of remaining allowance.

This preview is for a generic Codex task. It cannot establish repository
access, runtime support, available slots or the target account. It never
reserves capacity or triggers execution. The v1 comparison above remains
separate from this live preview.

## Per-task preview

Open a task's details and expand **Where to run this task · Codex**.
Choose a local checkout, the worker's Node major version and optionally
Xcode. A fresh report must satisfy all requirements together. Leave
the Xcode version blank for any Xcode (`tool.xcode`), enter a minimum
(`tool.xcode>=27.3`), or select **Match exactly** (`tool.xcode=27.3`).
Only the active developer directory counts. A machine with an unknown
version cannot satisfy a version constraint.
A saved requirement remains selected even when no machine reports it.
Choose **Save requirements** to share the selection across every space
containing the task. Old browser choices are private drafts until saved.
A shared empty list overrides old browser preferences. The task revision
guards against stale saves. Reopen task details to load another device's
edits. The local planning command accepts `set-requirements` with the task
ID, revision, operation ID and a requirements array.

The start preview uses the saved title and open, unpromoted inline rows.
It proposes a new Codex thread using Astra 6.3 High with approval required.
It shows the current machine suggestions and visible prerequisites only.
The preview cannot verify other prerequisites, claim a slot, confer
approval, send messages or create a thread.

For the metrics-enabled reporter and hub, set `LEDGER_CHECKOUTS` to a JSON
object mapping lowercase GitHub owner/repository names to absolute local
checkout paths. Example: `{"org/app":"/work/app"}`. An empty object opts
into toolchain evidence alone. Each report checks up to 12 configured
checkout roots, origin identity and a local HEAD commit. Owner and repo
components accept letters, digits, underscores and hyphens. The encoded
label must fit 48 characters. Only matching names are published. No file
contents, paths or remote URLs are sent. Node identifies the reporter
runtime. Xcode means xcodebuild returned a version. Other installed Node
versions, SDK readiness, clean worktrees and forge permissions are unverified.

## D.1 · On-demand Codex placement advice

From the repository root, run the same ranking used by the canvas.

```sh
node --import tsx v2/placement/advice-cli.ts fleet.json repo.chrfalch.ledger runtime.node26
```

Exit 0 returns all tied best matches, 2 means no match and 1 means invalid
input. A missing report, a reading older than 60 seconds, unknown load or
unverified quota cannot win. An empty fleet has no candidates. Never add
percentages across machines. Two workers can share the same subscription.

For an explicit one-time comparison without a running hub, sample each
trusted host locally, replacing the label and absolute path as appropriate.

```sh
LEDGER_CHECKOUTS='{"chrfalch/ledger":"/Users/agent/work/ledger"}' \
  node --import tsx v2/telemetry/demo.ts --machine m5-1
```

Place the returned rows in a temporary JSON object with a `machines` array
and an empty `events` array. Keep the observation times intact. Use that
file for advice only and leave the authoritative fleet file untouched.
The label, clock and readings are supplied by the caller. This is no proof
of installation identity, disk capacity, budget or a reserved account.
It never admits, starts or moves work.

## D.1 and D.2 · Parallel placement advice

Run `node --import tsx v2/placement/parallel.ts INPUT.json` or call
`parallelAdvice(input, now)`. Pass only independent, ready tasks, in
enqueue order. Active priority wins first. Given equal priority the
original order wins. The planner greedily uses the eligible machine
with the fewest projected active runs, then higher verified pool quota, then ID.
Within that machine it uses the subscription picker. Each proposed
assignment deducts one machine slot, the estimated disk footprint and
one shared subscription slot from the rest of this batch. It never
credits a new slot for a second binding to the same subscription.

A disposable example, with synthetic evidence only, can be run from the
repository root.

```sh
input=$(mktemp)
node --input-type=module >"$input" <<'JS'
const at = Date.now()
const machines = ['a','b'].map(id => ({id, lastSeen:at, capabilities:[],
  runningTasks:0, maxRuns:2, freeBytes:8000000000}))
const bindings = machines.map(({id:machine}) => ({
  machine, instance:'local', provider:'codex', subscription:'shared'
}))
const tasks = ['one','two'].map(id => ({id, provider:"codex", required:[], diskBytes:1000000000,
  budget:{dispatchAllowed:true, validUntil:at+30000}}))
console.log(JSON.stringify({machines, tasks, verified:bindings.map(b=>({...b, at})),
  pool:{subscriptions:[{id:'shared',provider:'codex',slots:2}], bindings,
    reservations:[], reports:[{subscription:'shared',at,remaining:75}]}}))
JS
node --import tsx v2/placement/parallel.ts "$input"
rm "$input"
```

- Use an independent host reading for available worktree bytes and a
  configured maximum concurrent run count. A task may specify `machine`,
  `model` (requires a matching host `models` list), `priority` and
  `priorityUntil`. Times are Unix milliseconds. Use a fresh task ID as
  the proposed session key. Existing sessions need separate recovery.
- Use trusted, unexpired budget decisions. The caller evaluates pinned
  budget policy and supplies its validity deadline. The planner does
  not infer budget allowance from quota or cost.
- Supply the current enrolled pool from [the picker](../subscriptions/pick.ts)
  including all active reservations. Supply one independent target
  verification per binding. Machine readings, quota reports and target
  verification expire after 60 seconds. Use opaque IDs only.
- If subscriptions cannot be verified, pass `verified:[]` and empty arrays
  for the four pool properties. Inspect `rankedHosts` for machine-only
  evidence and `candidates` for exclusions. Host-wide quota is ignored.
- Exit 0 means all tasks have proposals, 2 means at least one is blocked,
  and 1 means invalid input. This is a single snapshot with no writes,
  live authentication, parent admission, account reservation or launches.
  Recheck all evidence before real admission.

Any orchestrator can use this command. Set each task's `provider` to the
opaque worker provider ID used in its enrolled bindings. Omitting it gives
host rankings only. Earlier inputs that implicitly requested Codex must now
specify `"provider":"codex"` to receive a proposal. Count an active parent
against its own pool using `pool.reservations`. Neither the parent's login
nor another worker's quota can establish the requested worker's capacity.

## D.18 · Explain a provider-specific choice offline

Use the parallel planner above with one task for a single recommendation.
The original D.1 fleet CLI still reads only Codex observations. In the
disposable example, replace the tasks array with this one to pin a worker.

```js
const tasks = [{
  id: 'one', provider: 'codex', machine: 'b', account: 'shared',
  required: [], diskBytes: 1000000000,
  budget: { dispatchAllowed: true, validUntil: at + 30000 }
}]
```

Run `node --import tsx v2/placement/parallel.ts INPUT.json` with the resulting
snapshot. The optional `account` is an opaque enrolled subscription ID.
Supply explicit `provider` even with an account pin. Never include login
details or credentials. A missing or stale binding cannot fall back to
another account. If no independent binding evidence exists, leave
`verified` empty. Historical Neon activity and host Codex percentages
cannot establish Antigravity capacity.

Read `decisions[].picks` for equally ranked eligible machines. A tie still
consumes only one simulated slot, on the first machine in stable order.
`rankedHosts` describes machine checks alone. Inspect `candidates` for
host observation time, projected load and reported active Xcode version,
then binding and quota timestamps for eligible choices. Use `reason` to
explain an unmet pin once at assignment time. An empty pick list means
there is no verified proposal. The planner trusts the supplied observations.
It never contacts providers, reserves capacity, dispatches work or enables
automatic subscription balancing.

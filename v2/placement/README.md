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

## Narrow v1 comparison

Move the existing dispatch settings validation ahead of `createBacklogTask`
for a local combined create-and-start that opens a new thread with an implicit
provider. Keep the existing account conditions for explicit providers, in-place
starts and parent threads. This changes when the parser runs, so the B1
placement and account decisions for valid inputs are the same.

| Workflow | v1 | Early local v1 check | R1 resolver |
| --- | --- | --- | --- |
| Valid B1 inputs | Captured placement and account decision | Same decision, with the local settings check moved earlier | 14 exact matches |
| Local create-and-start with a duplicate account ID | Fails after creating the backlog task, before reservation or launch | Fails before creating the task | Rejects the same settings while evaluating placement |
| Remote start with missing target validation | Mailbox requests can precede pickup and its settings check | Same remote path | Returns a shadow decision from the supplied observations. R2 must defer creation until the target replies |

The local failure comparison runs the actual v1 start against an isolated
store and fake T3, then trials the early check with the same invalid settings.
Both attempts make zero T3 calls. The remote row follows from v1's
`startElsewhere` and mailbox pickup ordering. Target refusal and timeout,
explicit backlog creation, and start recovery need workflow verification in R2.

Run `npm run test:v2` and `npm run typecheck:v2`.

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
Xcode. Each selected requirement must appear in the same fresh report.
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

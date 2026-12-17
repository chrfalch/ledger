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

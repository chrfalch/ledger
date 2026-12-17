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

This is a local SQLite experiment with synthetic receipts, fixed host
assignments and deadlines. It does not run a daemon, launch T3, emit live
board events, prove delivery, enforce provider token limits or replace
the O1 and R2 gates. Scans read the entire small fixture queue.

Use `compareAdministration` with matched, observed runs following the
[O2 trial](../../llp/0011-ledger-v2-implementation.plan.md#o2-agent-administration-trial).
Record each manual step even when batched. The synthetic demo cannot
measure agent effort. Without matched observations the result is unknown.

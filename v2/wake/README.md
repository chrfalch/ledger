# W1b parent wake and answer experiment

**O1 remains blocked.** This fixture uses synthetic data, a private temporary
directory and a trusted in-process adapter. It has no T3 client, launch path,
board route or production database connection. Run from the repository root
with Node's built-in SQLite enabled.

```sh
node --import tsx --test v2/wake/*.test.ts
npm run test:v2
npm run typecheck:v2
```

## Read-only inspection on 2026-12-16

The installed CLI reported T3 0.1.16. Inspection covered CLI help, the MCP
tool schemas and the installed runtime's dispatch code. No live thread,
pending question, queue or T3 database was queried or modified.

| Surface | Observed contract | Remaining gap |
| --- | --- | --- |
| `t3 thread send --help` | A waiting question can consume the message as an answer. | Exclude this path even after a clear preflight. |
| `t3_thread_send` | Explicit `mode: "queue"` selects `queue_after_active` with `explicitQueue`. A caller can supply `clientRequestId`. | No live race, restart or authoritative correlation demonstration. A queued message can leave the queue. |
| `t3_pending_request` | List returns pending user-input IDs. Read returns request ID and questions. Respond takes a specific request ID and answers keyed by question ID. | A successful dispatch returns a sequence. No durable consumption proof bound to the winning bytes and recipient generation was demonstrated. |

## Fixture boundaries

- Record an authorised parent resume once. Scan `outstanding()` on recovery.
  A known question defers notification. The queue-only port must protect a
  question opening during the call and check the exact current session.
  Every notification attempt commits before the call. Reconcile acceptance
  by delivery ID. Only the idempotent wake can get a new delivery ID under
  the original operation after 30, 60, 120, 240 and then 300 seconds.
- One SQLite write transaction claims processing for automatic and manual
  resume and commits a synthetic readiness result. Rebinding needs a verified
  newer generation, settled attempts and no outstanding answer. Old deliveries
  cannot claim processing on the successor.
- The harness supplies authorised ballots for single-question requests.
  SQLite selects one winner. AES-256-GCM binds the private bytes to the exact
  decision, request, offer digest and session with a separate fixture key.
  Only an unattempted winner for the exact pending request may be submitted.
  An exception can leave a committed attempt even if the call never arrived.
  Reopening then permits evidence lookup only. The matching consumption
  receipt and removal of the encrypted payload commit together.
- The adapter stands in for authenticated identity, atomic target checks and
  independent durable receiver evidence. The fixture combines hub and worker
  state. It omits real grants, responder policy, provider enforcement, shared
  task transitions, off-host recovery and key lifecycle management.

Before enabling O1, [LLP 0011](../../llp/0011-ledger-v2-implementation.plan.md)
requires real adapter evidence. In an authorised disposable trial, verify
that queueing during an open question preserves the exact pending request.
Lose replies and restart both sides. Prove that only the winning answer was
consumed by that request on the original session and that a late notification
and manual resume commit one processing result. Missing or conflicting
evidence must remain visible and block the route.

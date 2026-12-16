# Ledger v2 development journal

Use [LLP 0011](../llp/0011-ledger-v2-implementation.plan.md) for task IDs.
Keep implementation branches based on `feature/ledger-v2`. The integration
PR stays in draft. The lab has no access to the installed CLI or task store
through its API. Use synthetic inputs and a private temporary directory.

## 2026-12-16 · First planning fixture

Run `npm run test:v2`, `npm run typecheck:v2` and `npm run llp` from the
repository root. Use a Node build with built-in SQLite enabled.

- F1 implements creation, renaming and promotion. Each command carries
  a caller-generated operation ID. Replay returns the original snapshot.
  `PlanningStore.memory()` is disposable. For disk tests call
  `PlanningStore.create(path)` on a fresh path, close it and use
  `PlanningStore.open(path)` to verify and reopen. Never use production
  files. No network interface or durable off-host acknowledgement yet.
- S1 remains blocked for private data. In the T3 0.1.16 configuration
  examined, thread metadata was visible internally but no independently
  verified caller identity was demonstrated for external MCP. A full-access
  agent can also reach the operator's browser or local files. Keep canvas
  edits direct until both the identity and isolation tests pass.
- W1 remains unproven. The installed CLI lacks explicit runtime selection
  for starts and a generic send may answer a question. Native T3 tools
  expose a client request ID, explicit runtime and queue mode. Verify actual
  enforcement, replay under the same caller after a lost response, and
  pending-question behaviour on isolated machines before enabling launches.
  The capability survey sent no live launches or wakes.

Next connect F2 placements and graph validation to transactional edits.
Keep independent inbox and v1 comparison fixtures outside the planning DB.

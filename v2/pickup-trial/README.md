# Interrupted pickup rehearsal track

Rehearses the [LLP 0011](../../llp/0011-ledger-v2-implementation.plan.md)
interrupted pickup track using disposable on-disk SQLite fixtures only. No
process is spawned and no live T3, CLI, network or board store is touched.

## Components

- [RecordingAdapter](adapter.ts): durable SQLite-backed synthetic adapter that
  cannot start a process. Persists independent synthetic Ed25519 creation and
  runtime authority keys, recorded acceptances, invocation counts, visibility
  delays, fault overrides and decoy threads across reopens. Refuses duplicate
  acceptances for the same `operationId` or `clientRequestId` and emits
  ID-only evidence without credentials or prompt/transcript text.
- [PickupTrial](trial.ts): coordinates hub [ExecutionJournal](../execution/journal.ts)
  (with [FixtureWitness](../execution/barrier.ts) and
  [SubscriptionRegistry](../subscriptions/index.ts)), worker
  [ArrivalJournal](../arrival/index.ts) (with
  [T3ArrivalVerifier](../arrival/t3.ts)) and `RecordingAdapter`.

## Invariants exercised

- **Interrupt before pickup**: reopening while hub state is `queued` preserves
  the original operation, resolved settings and subscription pin with zero
  adapter invocations, then proceeds cleanly to one verified synthetic arrival.
- **Lost acceptance reply**: the adapter durably commits one synthetic launch
  and throws `LostAcceptanceReplyError`. Reopening holds the hub claim and
  subscription pin in `uncertain`, blocks competing starts and never invokes
  the adapter a second time.
- **Verified arrival or held uncertainty**: `recover` requires both independent
  Ed25519 creation (`w1a.creation`, `complete: true`, single matching launch)
  and effective runtime (`w1a.effective`, `sandbox: 'read-only'`,
  `network: 'restricted'`) proofs. Delayed visibility, read faults, decoy
  threads quoting the prompt marker, wrong signers and weakened restrictions
  all keep the attempt `uncertain` and block `complete()`. Once verified,
  reopening online or offline replays the saved arrival from disk.
- **Changed request rejection**: conflicting `Start` fields, hub-to-worker
  mismatches, unsupported runtime modes, relative project roots, changed
  fields on retry after reopen and reused `clientRequestId` values are
  rejected without issuing duplicate effects.
- **Witness outage at pickup**: an `Unconfirmed` hub pickup never calls the
  worker or adapter; reopening repairs the hub tail to `uncertain` and holds
  uncertainty with zero adapter invocations.

## Verification

Run from the repository root:

```sh
node_modules/.bin/tsx --test v2/pickup-trial/*.test.ts
npm run typecheck:v2
```

This track uses synthetic authorities and a non-launching recording adapter.
Live W1a provenance/restriction proof, C2 selection confinement and real
two-machine execution remain outside this fixture.

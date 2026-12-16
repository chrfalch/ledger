# LLP 0011 account and usage rehearsal track

Disposable loopback rehearsal for the **Account and usage** track in
[LLP 0011](../../llp/0011-ledger-v2-implementation.plan.md#two-machine-rehearsal-for-r2).
Combines the actual [execution](../execution/README.md),
[subscriptions](../subscriptions/README.md) and [meter](../meter/README.md) modules
using synthetic inputs, separate disposable SQLite files and a recording pickup adapter
that cannot launch processes. No live data, credentials, board routes or external
launches are used.

```sh
npx tsx --test v2/usage-trial/*.test.ts
npm run typecheck:v2
```

## Modules

- [`http.ts`](http.ts):
  - `startUsageHttpFixture(hub, { workers, readers })`: loopback-only (`127.0.0.1`)
    disposable HTTP server over `HubMeterStore` with random per-principal bearer tokens.
    Workers may `POST /usage/upload` and `POST /usage/offline-gap` only for their own
    authenticated installation; second-device readers may `GET /usage/tasks/:taskId`
    only. Rejects unexpected/raw transcript fields (`400`), bad credentials (`401`),
    role or installation mismatches (`403`), oversized bodies (`413`) and unsupported
    content types (`415`).
  - `UsageHttpClient` (`MeterUploadTransport`) and `UsageReportClient`: loopback-only
    authenticated worker and second-device clients.
  - `startDropReplyRelay(upstreamUrl, { dropNextPosts })`: loopback fault relay that
    forwards authenticated uploads, confirms the hub committed (`HTTP 200`), and drops
    the downstream reply before the worker receives it.
- [`rehearsal.ts`](rehearsal.ts):
  - `inspectTargetPickup` and `RecordingPickupAdapter`: verifies independent target-side
    binding evidence and `SubscriptionRegistry.isPinned(pin)` inside
    `ExecutionJournal.pickup` without launching processes (`simulatedOnly: true`,
    `arrivalProven: false`).
  - `runAccountUsageRehearsal()`: executes the full three-phase rehearsal on fresh
    disposable SQLite files and returns credential-free, transcript-free evidence.

## Faults injected and evidence retained

| Phase | Fault injected | Evidence verified |
| --- | --- | --- |
| Target binding | Local target alias/subscription changes before pickup (and registry drift test) | Refused mismatch (`picked: false`), zero launches, no silent account substitution, pin retained until explicit `reconcile(..., 'unused', ...)` and session retired |
| Usage upload | Loopback relay drops HTTP reply after authenticated hub commit (`HTTP 200`) | Worker outbox retains pending rows across SQLite reopen; retry deduplicates cleanly with exactly one count per immutable message |
| Offline worker | Worker buffers local usage, marks gap and disconnects (SQLite closed) | Authenticated second-device report succeeds offline with visible missing coverage (`unuploaded-offline-gap`, `unknown-price`, `missing-usage`, `unresolved-attempt`), fail-closed hard budgets and clean gap clearance on reconnect |

## Outside this loopback rehearsal

This slice exercises local disposable stores and loopback HTTP only. Two-machine
Tailscale Serve transport, encrypted off-host recovery journal persistence across a real
hub host loss, live transcript extraction, C2 selection grants, W1a arrival proof and
live launches remain separate gates under LLP 0011.

# R2a execution journal fixture

Use synthetic starts for existing tasks only. The caller owns an empty
on-disk Node SQLite connection and a fresh witness path in a private
temporary directory. Create the execution tables before the optional
[subscription registry](../subscriptions/README.md).

```ts
const witness = new FixtureWitness(witnessPath);
const hub = ExecutionJournal.create(db, witness);
SubscriptionRegistry.create(db);
hub.register(start, defaults);
const result = hub.reserve(start, inspect, (tx, request, settings) =>
  new SubscriptionRegistry(tx).reserveNew({
    session: request.session!, machine: request.host, provider: settings.provider,
    now: Date.now(), maxAgeMs: 60_000,
  }));
```

- Register before preflight. Supply all [Start fields](journal.ts), using
  `null` for default settings, no parent or no subscription session.
  An identical retry keeps its first resolved settings. Changed input
  under the same operation ID conflicts. Use `status(operation, caller)`.
- `inspect(op)` synchronously checks trusted local evidence under the
  writer lock. Return `deferred`, terminal `refused` or `ready` with
  policy revision, expiry in epoch milliseconds, host limit, outside
  load excluding journaled work and parent limit when applicable.
  Contention leaves the operation registered. The queued row is both
  assignment and reservation. A non-null session requires a synchronous
  pin callback. Throw to roll back. Use the supplied connection for all
  changes, tables with primary keys and no external calls or commits.
- `pickup(operation, installation, inspect)` rechecks admission. Include
  current target and pin validation in the inspection. The first simulated
  pickup records `uncertain` and retains both slots across restarts.
  No launch occurs. Only after verifying evidence call
  `reconcile(operation, installation, 'unused' | 'stopped' | 'finished', evidence, release)`.
  For pinned work, `release(tx, pin)` must release that exact pin and return true.
- On `Unconfirmed`, withhold acknowledgement and dispatch. Call
  `hub.recover()` or `ExecutionJournal.open(db, witness)` after restart,
  then retry by the same identity. Each mutation saves a linked SQLite
  changeset. Publication requires independent readback after commit.
  Recovery repairs one unpublished tail. Missing, mismatched or damaged
  witness evidence blocks use. Never use direct table reads for delivery.

The second SQLite file simulates independent storage on one host.
Full-chain verification targets small fixtures. Authentication, verified
receipts, grant enforcement, encrypted off-host storage, writer fencing,
snapshot restore and real dispatch remain outside this rehearsal.

Run `node_modules/.bin/tsx --test v2/execution/*.test.ts`.

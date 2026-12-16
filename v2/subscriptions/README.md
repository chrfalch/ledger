# R2b fleet subscriptions

This opt-in LLP 0007 experiment uses synthetic inputs and one central
SQLite authority. Credentials, provider settings and transcripts stay
local. It has no dispatch or launch route.

Call `SubscriptionRegistry.create(db)` once on a fresh fixture, after
creating the R2a journal if used. Reopen with `new SubscriptionRegistry(db)`.
The caller owns the Node `DatabaseSync` connection and its busy timeout.
Standalone allocation uses `BEGIN IMMEDIATE`. Inside R2a it uses a savepoint
on the supplied connection, so admission and its pin commit or roll back
together. An outer transaction must commit before relying on its result.

- `register({ id, provider, slots })` names a logical subscription once.
  `bind({ machine, instance, subscription, provider })` records each verified
  local alias. Matching names or quota readings cannot establish identity.
- `report({ ...binding, at, remaining }, now)` takes an authenticated effective
  percentage after provider window rules. Zero means held. Times are authority
  milliseconds. The lowest fresh report across hosts wins until it ages out.
- `reserve({ machine, provider, session, now, maxAgeMs })` runs the pure
  `pickSubscription` against fresh reports and active fleet pins. It ranks
  by remaining percentage times free slots, then registration order.
  Results are `reserved` or `pinned` with a pin, or `blocked` with a reason.
  A replay identifies an existing pin even during quota loss.
- In R2a's admission callback use `new SubscriptionRegistry(db).reserveNew(request)`
  with the start's host and session and the resolved provider. It returns
  the exact reservation or throws on replay or refusal. At pickup compare
  independent target evidence with the assignment and call `isPinned(pin)`
  for a read-only registry check. A pin alone grants no execution rights.
- After verified reconciliation, `release(pin)` returns true only for the
  exact active assignment. Released session IDs stay retired. After an
  authorised handoff, `rebalance(pin, freshRequest)` atomically releases
  and reserves a new session. Failure leaves the previous pin intact.

The caller supplies authentication, target checks, time policy and
handoff evidence. No automatic expiry releases uncertain work. The
disposable fixture retains usage history and retired IDs.

Run `node_modules/.bin/tsx --test v2/subscriptions/*.test.ts`.

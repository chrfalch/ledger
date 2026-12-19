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
  exact active assignment. Released session IDs stay retired.
  `rebalance(pin, freshRequest, verifyHandoff)` replaces a pin only if the
  trusted synchronous verifier confirms the former session stopped and
  authorisation covers the exact replacement. A refusal rolls back both changes.

The caller supplies authentication, target checks, time policy and
handoff evidence. No automatic expiry releases uncertain work. The
disposable fixture retains usage history and retired IDs.

Run `node_modules/.bin/tsx --test v2/subscriptions/*.test.ts`.

## D.2 · Read the default Codex CLI workspace

Run `node v2/subscriptions/codex.ts MACHINE` from the checkout on Node 26.
This opt-in probe uses Codex CLI 0.179.0 app-server, including the experimental
workspace routing field. It requests no proactive refresh. Two account reads
around the quota response must agree on user, workspace and plan. The quota
must name that workspace and cover the full next minute. Missing evidence
returns exit 1 with a generic diagnostic. A known hold returns zero remaining.

The output identifies the default CLI workspace by a deterministic SHA-256
fingerprint. Treat fingerprints as linkable pseudonyms. Multiple seats in one
workspace share one conservative pool. This cannot identify the account used
by a T3 worker, prove billing identity or grant execution. No credentials,
raw account IDs, email, or workspace names are exported.

Authenticate the machine independently. Compare a new sample to its enrolled
binding with `matchesCodexBinding(binding, sample, now)` before reporting and
again at pickup against the pin. Check quota separately. Keep report age below
60 seconds. An unavailable or changed reading disqualifies that target even
when another machine reports quota. Never register capacity from a sample.

Use `readyForPickup(pin, observedBinding, now, maxAgeMs)` for the scheduled
coordinator's final check. It requires a matching target observation,
active registry pin and positive fresh quota. See the [replacement
approval protocol](../orchestration/README.md#reservation-and-subscription-checks)
for journaled sessions. Direct registry rebalance is a lower-level fixture
and does not reconcile journal state.

### D.2 worker verification boundary

Treat the CLI sample, the machine's enrolled planner key and the running
worker as three distinct observations. A signed plan proves which planner
submitted it. A CLI sample describes that CLI's quota pool. Neither proves
which account a separate worker will use. The M5 Pro 2 session check found
a provider and model but no independent subscription binding.

For a native handoff require a trusted observation of the actual worker
instance, installation, session and subscription tied to the reservation
at pickup. Compare that observation to the pin and recheck fresh quota.
If the runtime cannot provide it, leave the handoff blocked. Keep the pin
on interrupted attempts until the original operation is reconciled. Never
fall back to a machine name, a prompt assertion or a different CLI account.

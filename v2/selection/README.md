# C2 read-only selected context fixture

This exercises the selection rules in [LLP 0009](../../llp/0009-ledger-v2.rfc.md#canvas-and-selected-context)
with synthetic data. S1 in [LLP 0011](../../llp/0011-ledger-v2-implementation.plan.md)
remains blocked. Keep private sharing disabled and use direct canvas edits.

Run `npx tsx --test v2/selection/fixture.test.ts` from the repository root.
The tests use an in-memory PlanningStore, an explicit clock and synchronous
delivery. Run `npm run test:v2` and `npm run typecheck:v2` for integration.

## Trust assumptions

Only the test harness holds the fixture, including its store and controls.

1. The harness simulates a trusted runtime with `openSession`. It supplies
   installation, environment, thread and generation before any task exists.
   The returned channel stands in for an adapter bound to that caller.
   No channel request accepts a caller ID.
2. The channel requests a single-use challenge. The harness simulates an
   authenticated operator confirming the expected identity with `confirm`.
   A challenge lasts 30 seconds. A new challenge replaces the previous one.
3. The operator uses `share` to issue a new grant for each selection.
   Each grant copies item IDs and revisions and inherits the pairing's
   five-minute deadline. The only data operations are `read` and `subscribe`.
   The fixture instance binds these handles to one store. `resetAuthority`
   starts a new authority epoch and discards all sessions and challenges.
4. The harness calls `publish(itemId)` to simulate a refresh. Only selected
   IDs trigger delivery. Each read, subscription and delivery checks the
   entire selection against the store. A stale revision closes that grant's
   streams on the next check. Share the new revision explicitly.
5. `revoke` invalidates the whole pairing, including all its grants and
   open subscriptions. Advancing the clock to expiry or opening a higher
   generation also closes streams immediately. Fresh confirmation is
   required. Delivered content cannot be retracted.

Reads and refreshes expose only ID, revision, kind and title. Sharing a
title shares its literal text. The fixture omits links, parent and source
row IDs, dependencies, placements, rows and history. It has no search or
attachment lookup. The private attachment test uses a promoted row's URL.
There is no write, execution, ownership, operator approval or answer path.

## What S1 still needs

The [v2 journal](../README.md) records the T3 0.1.16 findings. No deployed
adapter was tested here. In-process symbols and closures assume the harness
keeps channels separate. They cannot authenticate a real caller or confine
code with access to the harness. There are no credentials, MCP endpoints,
browser hooks, durable grants or live store event transport.

Before sharing private data, verify runtime identity independently of tool
arguments, operator confirmation and session replacement on the deployed
adapter. Test revocation during real delivery. Attempt to reach a private
canary through integrated and separate browsers, page tools and local files.
Record versions and results. A full-access agent may bypass filtering through
those routes. Scoped, version-checked edits and destination checks remain a
later C2 slice.

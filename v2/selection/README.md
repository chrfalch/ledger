# C2 selected context fixture

This exercises the selection rules in [LLP 0009](../../llp/0009-ledger-v2.rfc.md#canvas-and-selected-context)
with synthetic data. S1 in [LLP 0011](../../llp/0011-ledger-v2-implementation.plan.md)
remains blocked. Keep private sharing disabled and use direct canvas edits.

Run `npx tsx --test v2/selection/*.test.ts` from the repository root.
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
3. The operator uses `share` to issue a read grant for each selection.
   Each grant copies item IDs and revisions and inherits the pairing's
   five-minute deadline. A read grant permits only `read` and `subscribe`.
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
There is no execution, ownership, operator approval or answer path.

## Opting in to one edit

The harness can separately call `grantEdit(pairing, parent, space, placementRevision)`.
It supplies the selected task and destination space as ID and revision pairs,
plus the revision of the task's active placement there. The fixture copies and
checks all three at issue and before each write, including retries. A rename,
layout change, removal or removal followed by re-addition invalidates the edit.
The grant inherits the same pairing deadline and revocation rules. It cannot
read or subscribe. Sharing a child later requires a new read grant.

The channel can use the edit token for just two calls.

1. `addRow(token, { operation, parentId, spaceId, title })` appends one
   incomplete, unlinked row. It returns only `{ rowId, revision }`.
2. `promoteRow(token, { operation, parentId, spaceId, rowId, revision })`
   promotes that original row at revision 1 and places the resulting child
   only in the approved space. It returns only `{ childId, revision }`.
   A later edit to the row prevents promotion even if its revision is known.

Rows and parentage are shared across views of the task. Other spaces can
show the row and its promotion status. Only the approved space gains the
child placement. The channel receives neither sibling counts nor store
errors that might identify hidden data.

Use a distinct operation ID per call and repeat the same inputs after a lost
reply. IDs are local to the grant and allow 1–91 ASCII letters, digits,
underscores or hyphens. The fixture allocates the row, child and placement
operation IDs up front. The store checks canonical inputs and returns the
original receipt on replay. A second operation cannot create another row or
child. Replaying a completed promotion never restores a removed placement.

The synthetic channel commits promotion and placement in one SQLite
transaction. A failed placement leaves the original inline row intact.
Both receipts bind the destination and both operations. Expiry or
revocation after a lost reply blocks retries while preserving the placed
child. These tests cover synchronous fixture calls. They do not establish
durable grants or authorisation across concurrent writers.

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
those routes. Keep both read and edit grants confined to this fixture.

## S1 identity experiment

The standalone pairing verifier tests signed runtime identity, operator
consent, generation changes and isolation evidence for both browser modes.
It is deliberately disconnected from the HTTP server and the local client.
Its in-memory state does not survive a restart. Its per-call signature
identifies a session and an action. It does not authorise specific item IDs
or edit arguments. Bind a verified request to a separate selection grant
and verify its payload before applying any edit. Never enable private
sharing on the strength of these synthetic tests.

## EW.6 · Signed planning request rehearsal

Run `node --import tsx --test v2/selection/pairing.test.ts`. The rehearsal
creates an in-memory store and a loopback HTTP listener. It has no live
configuration path. A trusted test operator selects a parent and approves
one exact inline row or promoted child. The parent is shared across spaces.
Only the named space receives a child placement.

The packet contains an approval ID, a fresh salt and an Ed25519 session
proof. Its signed nonce binds that delivery to the approval. Every delivery
rechecks pairing, scope, selection, parent, placement and space revisions
while holding the SQLite writer. A retry after a lost receipt uses the
same approval with a new proof. Replaying a signature fails. The response
contains only the created ID and revision. The tests cover revocation,
expiry, identity substitution, stale selection and rollback on collision.

The approval registry, clock and identity evidence are synthetic. Restart
discards this trial. Production needs independently verified identity,
operator consent, durable recovery, revocation and isolation evidence.
The installed reader has no edit endpoint or execution privileges.

## D.5 · Signed selection and revocation trial

Run the disposable checks, including the optional Chromium test, from
the repository root with a local Playwright browser installed.

```sh
LEDGER_SELECTION_BROWSER_TRIAL=1 node --import tsx --test v2/selection/*.test.ts
```

The loopback trial now supports POST requests to `/read` and `/subscribe`
alongside `/edit`. Only the local harness can share the current selection
with a synthetic pairing. The peer signs the action, opaque grant and fresh
salt using `selectionNonce`. The grant pins the ordered selection, its
revision, each item revision and each placement revision. Changing the
selection and changing it back still requires a new share.

The NDJSON stream sends only selected IDs, titles, kinds and revisions.
Each refresh validates the snapshot before delivery. Revocation closes
streams immediately. A 250 ms sweep detects expiry and stale snapshots
on quiet connections. A changed title closes the grant before the new
text can be delivered. Already delivered bytes cannot be retracted.
The edit trial rechecks authority inside the SQLite transaction after
applying changes so a concurrent loss of authority rolls back the edit.

A trusted harness must call `invalidateIsolation` when browser permissions
or versions change. This clears pending challenges and active pairings.
Both surfaces need newly signed evidence even if just one changed. Supply
the two current version strings when versions change.

The Chromium check uses a same-origin iframe and a standalone page in
separate contexts. Both attempt valid synthetic packets against the real
loopback listener. This tests the HTTP boundary only. It does not verify
the native T3 webview, OS permissions, access to local files or an agent's
other tools. Version and permission changes use simulated evidence.
No live identity, production endpoint or private sharing is enabled.

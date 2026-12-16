# P1 · LLP 0008 inbox trial

Run from the repository root after installing the existing dependencies.
Use Node with built-in `node:sqlite` enabled (tested on Node 26.13.1).

```sh
npx tsx --test v2/inbox/*.test.ts
npm run test:v2
npm run typecheck:v2
```

Use disposable databases and synthetic notes. The tests give the hub and each
installation separate SQLite files and supply a clock in milliseconds.
The caller owns the connections. Reopen each file with its original role and
installation. A fixture marker guards against accidental reuse of other stores.

- `Mailbox.prepare` resolves the target and saves a complete request.
  Retry `send` with its saved ID. Replacing a host requires a new send.
- `Hub.pending` only reads queued notes. `Mailbox.receive` journals the
  binding, requests an attempt and saves the grant before inserting the note
  and pending receipt in one transaction. Text stays data.
- `Mailbox.reconnect` flushes receipts, matches unresolved hub attempts
  against local history, then picks up queued notes. At the deadline a
  granted attempt becomes `unknown`. A retained journal and intact inbox can
  prove failure under the local write lock. Missing history leaves it unknown.

This is a synchronous in-process model. It trusts installation IDs supplied
by the harness and assumes one intact local store per installation. Expiry
runs on hub calls. Tests simulate missed replies and rollback, with disk
reopens. They do not prove power-loss durability, backup recovery, clock
synchronization or multi-host behavior.

There is no transport, credential verification, CLI, server, hook or execution
adapter. HTTP limits, pagination, retention cleanup, restore fencing and
live pilot tests remain open. The hub drops terminal bodies and keeps
identities and results. Local fixtures retain all data until discarded.

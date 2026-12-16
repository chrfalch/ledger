# LLP 0008 inbox trial

Run from the repository root after installing the existing dependencies.
Use Node with built-in `node:sqlite` enabled (tested on Node 26.13.1).

```sh
npx tsx --test v2/inbox/*.test.ts
npm run test:v2
npm run typecheck:v2
```

Use disposable databases and synthetic notes. The durable tests give the hub
and each installation separate SQLite files and supply a clock in milliseconds.
The caller owns the connections. Reopen each file with its original role and
installation. A fixture marker guards against accidental reuse of other stores.

The Mailbox methods that contact the hub are asynchronous. Pass either the
in-process `Hub` or an `InboxHttpClient` to the same methods.

- `await mailbox.prepare(transport, targetHost, text)` resolves the target
  and saves the bound request. Retry `await mailbox.send(transport, id)`
  with its saved ID if the response is lost. Replacing a host requires a new
  request.
- `await mailbox.receive(transport, note)` journals the binding before
  requesting an attempt, saves the confirmed grant, and writes the inbox note
  and pending receipt in one transaction. Network calls run between local
  transactions. Note text stays data.
- `await mailbox.reconnect(transport)` flushes receipts, pages through
  unresolved attempts to match them against local history, then pages through
  queued notes and flushes again. At expiry a granted attempt becomes
  `unknown`. An intact journal and inbox can prove failure under the local
  write lock. Missing history leaves the hub state unknown.

The mailbox assumes one intact local store per installation. Expiry runs on
hub calls. The receiver also checks its own clock under the inbox write lock
before starting a local insertion. The loopback trial uses a shared clock.

## Loopback HTTP fixture

`startInboxHttpFixture(hub, installations)` binds an ephemeral port on
`127.0.0.1`. Supply a disposable Hub, enroll synthetic installations through
the Hub and close the fixture when the test ends. The fixture returns a URL
and an in-memory map from installation IDs to random bearer credentials.
Each request uses `Authorization: Bearer <credential>`. The Hub checks that
installation's active enrollment and its access to the requested message.

Create a client with `new InboxHttpClient(fixture.url, installation, credential)`.
The client connects directly to IPv4 loopback. When reopening the fixture,
build clients with its new URL and credentials and reopen the original SQLite
files. Outbox requests and receipts survive the credential change.

| Operation | Request |
|---|---|
| Resolve a host | `GET /board/hosts/<label>` |
| Submit or replay a note | `POST /board/messages` with the note envelope |
| Page pending notes and unresolved IDs | `GET /board/messages?view=pending` or `?view=unresolved` |
| Read status | `GET /board/messages/<id>` |
| Retrieve a grant as the recipient | `GET /board/messages/<id>?view=grant` |
| Request an attempt | `POST /board/messages/<id>/ack` with `{ "action": "attempt", "digest": "…" }` |
| Report an outcome | `POST /board/messages/<id>/ack` with `action: "receipt"` and the receipt fields other than the ID |

List results contain `items` and `next`. Pending is the default view. The
default and maximum page size are 100. Pass `limit` for smaller pages and
send `next` back as `after` until `next` is null. Cursors advance in insertion
order through live rows. Start a new traversal to see rows that entered a
view behind the previous cursor. Attempt and grant lookup return JSON null
when no grant is available.

POSTs require UTF-8 JSON. Message submissions allow up to 100 KiB of encoded
JSON and 16 KiB of decoded UTF-8 text. Acknowledgements allow up to 16 KiB of
encoded JSON. The fixture counts streamed bytes, rejects compressed bodies
with 415 and returns 413 for bodies or text above their limits.

The durable HTTP tests drop acceptance, grant and receipt responses at a
loopback relay after the hub commits. They reopen the three SQLite files
with a fresh HTTP listener and exercise paging, concurrent reconnects and
recovery after expiry. The separate in-process tests cover local transaction
rollback and corrupt grant replies.

Remaining pilot work includes production enrollment and transport,
notifications, retention and restore fencing, and tests across two machines
with disconnects and process restarts. Power-loss durability and clock
synchronization remain unverified.
The fixture has no deployment, CLI, hook or execution integration. The hub
drops terminal bodies and retains identities and results. Local fixtures
retain their data until discarded.

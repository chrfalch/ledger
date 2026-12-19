# Live heartbeat hub

## Sender contract (v1)

Send one `POST /fleet/heartbeat` every 15 seconds to the configured private
HTTPS Serve origin. No query, redirects, cookies or browser Origin. Serve
must forward the exact Host (including any nondefault port) and a single
`Tailscale-User-Login` matching the installation. Include
`Authorization: Bearer <token>` (32 random bytes encoded as 64 lowercase hex
characters) and `Content-Type: application/json`. Limit uncompressed UTF-8
JSON to 4096 bytes. Example synthetic report

```json
{
  "machine": "m5-1",
  "installation": "a2bbed11-b038-4726-a41c-7363365b62f5",
  "sequence": 1,
  "sentAt": 1800000000000,
  "capabilities": ["machine.note"],
  "runningTasks": null,
  "subscriptionRemaining": null
}
```

- Required fields are machine (`m5-1` or `m5-2`), installation (lowercase UUIDv4),
  sequence (positive safe integer, strictly increasing per installation,
  gaps allowed) and sentAt (Unix milliseconds within 30 seconds of hub time).
  Persist the sequence before sending. Never reset it on restart.
- The last three fields are optional, defaulting to `[]`, `null`, `null`
  on **each** report. Use only synthetic or explicitly opted-in data.
  Capabilities are up to 16 distinct strings matching `^[a-z][a-z0-9._-]{0,47}$`.
  Running tasks is null or an integer from 0 to 10000. Subscription remaining
  is null or a finite percentage from 0 to 100. No extra fields.
- Success is HTTP 200 with JSON `{"machine":"m5-1","sequence":1,"receivedAt":1800000000123}`.
  Only hub receipt time sets lastSeen. Retrying the latest identical report
  returns the original receipt without refreshing presence, even after
  restart. Older or conflicting sequences and out-of-window reports return
  409. After a lost response retry within the window or send a fresh higher
  sequence. Never reuse a sequence with changed data.
- Expect 400 for invalid data, 401/403 for authentication, binding, expiry
  or revocation failures, 413 for oversize, 415 for unsupported encoding or
  media type and 503 for storage failure. No enrollment or command endpoint.

## Disposable hub

Use a trusted local directory, Node 26 with built-in SQLite and the repo's
installed dependencies. The receiver collects nothing on its own. There
is no task, mailbox, account, remote execution or production integration.

```sh
npx tsx --test v2/fleet/*.test.ts
npm run typecheck:v2

umask 077
d=$(mktemp -d)
node_modules/.bin/esbuild v2/fleet/main.ts --bundle --platform=node --format=esm --outfile="$d/hub.mjs"
host=hub.example.ts.net:8445
node "$d/hub.mjs" enroll "$d" m5-1 pilot@example.test 3600 "$host" "$d/first.json"
node "$d/hub.mjs" enroll "$d" m5-2 pilot@example.test 3600 "$host" "$d/second.json"
node "$d/hub.mjs" serve "$d" "$host" 7424
```

Substitute the exact Serve host and permitted login for each installation.
Omit the port for HTTPS on 443. Enrollment lasts 1–86400 seconds. Each new
mode-0600 reporter config contains `origin`, `machine`, `installation` and
`token`. Verify the private origin and transfer each config only to its own
sender over a trusted channel, then remove the hub-side copy.
Keep the installation IDs printed by enrollment for local revocation.
Never commit the fixtures, pass tokens on the command line or send credentials
over plaintext outside loopback. Use a dedicated tailnet-only HTTPS Serve
mapping to `http://127.0.0.1:7424` and restrict tailnet access to the test
participants. No public exposure. Serve identity headers can be forged
locally, so a bearer credential is also mandatory.

Run `node "$d/hub.mjs" revoke "$d" "$installation"` to remove one installation
while serving. Revoke before replacing even an expired enrollment. Re-enroll
to get a fresh identity and token. The SQLite database stores only token
hashes, bindings and the latest report and receipt per machine. Admission
rechecks expiry and revocation after reading the body. The projection updates
on receipt and checks for changes every second. Expired and revoked machines
disappear. A silent machine retains its last sighting, with metrics and
capabilities cleared after 60 seconds.

## Canvas projection and recovery

Stop the inbox pilot before copying its optional `fleet.json` into the private
directory. Run one hub writer. Point the existing fixture server's
`--fleet-file` at `$d/fleet.json`. Startup reads the existing snapshot through
the canvas validator, keeps its ordered events and rebuilds machines from
authenticated receipts only. Invalid input stops startup. Publication uses a
mode-0600 temporary file and same-directory rename, subject to the reader's
1 MiB limit. Keep the pilot snapshot small enough for both reports.

Restart with the same directory and clock in sync. A failed write after
SQLite commit can return 503. Retry the same report within its time window.
The next successful projection or restart repairs the file from SQLite.
No restart, retry or pilot event advances a sighting. The canvas may retain
an older snapshot while the writer is down. This assumes an intact local
database and trusted clocks. After loss or rollback, discard old credentials
and provision fresh installations in a new directory. Stop the receiver,
remove the temporary mapping and discard private files after the rehearsal.

## Hub machine reporting

When the Serve address is unreachable from its own host, enroll m5-1
with the reserved login `local-m5-1` and pass `--local-metrics <config-file>`
after the port in the serve command. Keep the file private on the hub.
This opts into the [worker sampler](../telemetry/README.md). The local
reporter runs in the trusted hub process, persists sequences in
`local-counter.sqlite` and submits directly to the same authorization and
receipt transaction. The projection picks up local receipts within one
second. Remote reporters still require HTTPS and Serve identity. Local
reporter failure leaves the remote listener running.

The 2026-12-16 pilot used two 24-hour enrollments. M5-2 continued reporting
over Serve after a hub process restart. The MacBook read both sightings
less than 15 seconds old and the three prior note transitions via the
canvas endpoint. This covers reporting only. Quota readings can refer to
the same account and must never be added together.

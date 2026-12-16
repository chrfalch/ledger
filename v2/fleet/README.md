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

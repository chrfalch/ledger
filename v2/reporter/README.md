# Worker heartbeat

Use Node 22.13+ with built-in SQLite. From the repository root run
`npx tsx v2/reporter/main.ts /private/worker/config.json` for presence only.
The CLI sends empty capabilities and null metrics. It reads no task or
subscription data.

Create a dedicated directory (0700) outside the checkout and an owner-only
regular config file (0600, no symlink). Replace the placeholder with the
installation's 64 lowercase hex bearer token. Use the exact private Tailscale
Serve origin provisioned for this hub. Verify that it is tailnet-only with
Funnel disabled. The hostname alone cannot establish that.

```json
{
  "origin": "https://mini.example.ts.net:8445",
  "machine": "m5-1",
  "installation": "a2bbed11-b038-4726-a41c-7363365b62f5",
  "token": "<installation token>"
}
```

Run one sender per installation. Keep the adjacent `heartbeat.sqlite`
through restarts, config moves and token rotations. If lost, provision a new
installation. Each report consumes a sequence before sending. The loop starts
immediately and targets 15 seconds between starts. Network errors, invalid
receipts, 408, 429 and server errors get up to two retries with identical
bytes and a four-second timeout per attempt. A 409 waits for the next fresh
report. Check clock sync and counter state if conflicts persist. Other
rejections including redirects and authentication failures stop the CLI
with exit code 1. SIGINT and SIGTERM cancel requests and waits.

For opted-in metrics import `runReporter` from `./index.js` and supply
`{ config, database, signal, sample }`. The asynchronous sample callback
returns `{ runningTasks, subscriptionRemaining, capabilities }` once per
cycle. Bound its runtime and observe the same shutdown signal in the callback
if needed. The loop waits for sampling to settle before closing. A rejected
or invalid sample skips that cycle. Optional `onFailure` receives only
`sample`, `delivery` or `conflict`.

Append `--metrics` after the config path to opt into the local
[telemetry sampler](../telemetry/README.md). The worker reads aggregate
T3 activity on each report and checks the local Codex CLI quota at most
once a minute. It drops the percentage at the earliest window reset or
cache expiry. Unknown values remain null. The `codex.quota` and
`neon.completed.24h` labels describe observations only. Neither authorizes
work or establishes remaining Neon quota.

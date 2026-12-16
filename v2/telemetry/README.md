# Local worker sample

Import `sample` from `./index.js` and await it once per observation. Run
`npx tsx v2/telemetry/demo.ts` for one JSON line or
`npx tsx --test v2/telemetry/index.test.ts` for offline tests.
The caller supplies machine identity and heartbeat time. Nothing is published here.

- **Running tasks** counts local T3 runs across projects in preparing, starting,
  running or waiting states. Waiting conservatively includes blocked work.
  Queued and terminal runs are excluded. This measures T3 occupancy only.
  A zero gives no guarantee of free compute or provider capacity.
- **Subscription remaining** measures only the local default Codex CLI context.
  It is the floored minimum unused percentage across the returned primary and
  optional secondary windows. Windows must have plausible future resets.
  Multiple buckets, conflicting snapshots, separate individual limits, blocked
  usage or an incomplete response yield null. The CLI context may differ from
  a T3 provider instance and multiple hosts may share one subscription.
  Never add these percentages or use them to authorize dispatch.
- **Capabilities** are fixed evidence labels. `codex.quota` identifies a readable
  percentage. A completed Antigravity run selecting gemini-4-neon within 24 hours
  is historical evidence only. The local T3 usage caches track consumption.
  No supported live Neon allowance was found, so Neon contributes no percentage.

## Sources and limits

On T3 v0.1.16, `t3 thread list` covers one project. The machine-wide fallback
uses sqlite3 with read-only and JSON support on
`$T3CODE_HOME/userdata/statev2.sqlite` (default home `~/.t3`).
The internal v2 projection is version-sensitive. Unknown states, inconsistent
completion markers, a missing or incompatible projection, or a projection
update outside the last 60 seconds suppress the count and Neon evidence.
An idle service can therefore return null. Projection freshness is global,
so a stuck run can still count while other threads advance.

The Codex app-server stdio request uses initialize, initialized and
`account/rateLimits/read` only. It may contact the provider through the CLI's
existing login. Sample sparingly and avoid tying calls to UI polling.
The SQLite and Codex processes have independent two and five second timeouts.
No Claude client, credential files, message tables or session transcripts are
used. Only aggregate SQL results and fixed output fields are exposed.
Raw RPC replies can contain private metadata and must never be logged.

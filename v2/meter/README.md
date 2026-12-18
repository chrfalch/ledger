# R2c isolated token, cost and budget metering

Compact R2c metering slice for [LLP 0009](../../llp/0009-ledger-v2.rfc.md#workflows-resource-limits-and-measurement)
and [LLP 0011](../../llp/0011-ledger-v2-implementation.plan.md#module-boundaries-and-data).
Tests use synthetic provider messages, disposable SQLite databases and fake clocks.

## C.1 · Import one Codex session

Use only an explicitly chosen rollout belonging entirely to one attempt.
A multi-task conversation cannot be attributed this way. Run locally with
a private outbox and replace the sample IDs with known values.

```sh
node --import tsx v2/meter/codex.ts ./rollout.jsonl ./outbox.sqlite \
  '{"installation":"worker-1","taskId":"t1","runId":"r1","attemptId":"a1","sessionId":"s1","workflowVersion":"v1"}'
```

The importer checks session metadata and cumulative token counts. It records
one nonfinal observation per session. Re-reading advances the observation
without summing overlapping totals. Counts can span models, so cost stays
unknown. Counter resets, malformed events and session mismatches prevent
import. Exit 2 means check the input, including missing usage. No files
are discovered automatically and nothing is uploaded by this command.

### Metadata-only Codex snapshot

If a trusted runtime already supplies cumulative counters, pass a single
JSON object (up to 8 KiB) on stdin. This example uses synthetic counters.

```sh
node --import tsx v2/meter/codex.ts --snapshot ./outbox.sqlite \
  '{"installation":"worker-1","taskId":"t1","runId":"r1","attemptId":"a1","sessionId":"s1","workflowVersion":"v1"}' <<'JSON'
{"type":"token_count","sessionId":"s1","timestamp":1796083200000,"total_token_usage":{"input_tokens":10,"cached_input_tokens":7,"output_tokens":3,"total_tokens":13}}
JSON
```

Supply Unix milliseconds and the same rollout ID as the file importer.
Cache reads count toward input and optional reasoning tokens toward output.
Unexpected fields, mismatched sessions and inconsistent counters fail.
The snapshot shares the file importer's identity, replay and coverage rules.
Use one worker journal for that session. Only the caller can confirm that
the entire cumulative session belongs to this attempt. Never infer totals
from a thread ID or quota. No startup hook, discovery or upload is involved.

## C.1 · Import one Claude Code session

Use a trusted regular JSONL file containing one session for one attempt. Supply the
known attribution explicitly. Use a private local directory for the SQLite outbox.

```sh
node --import tsx v2/meter/claude.ts ./session.jsonl ./outbox.sqlite \
  '{"installation":"worker-1","taskId":"t1","runId":"r1","attemptId":"a1","sessionId":"s1","workflowVersion":"v1"}'
```

The importer streams assistant messages and journals IDs, times, model and
usage only. It never scans other files or uploads data. Reuse the same scope
when rescanning after interruption. Each message commits independently.
A changed attribution for an existing message fails the import. An explicit
stop reason marks a final observation. Missing usage or unfinished streams
cannot establish full cost coverage. The printed counters describe input
lines, including partial updates later superseded by final records.
Exit 2 flags malformed, mismatched, missing-usage or empty input. Exit 1
indicates failure. Skipped and malformed input cannot be inferred from
the outbox alone, so retain the import summary for reconciliation.

```sh
npx tsx --test v2/meter/*.test.ts
npm run typecheck:v2
```

### Coverage limits

The structured decoders accept `anthropic`, `openai` and `google`. Other provider
names produce `unsupported-provider`. Reports exclude those records from
token and cost totals, including records from older journals with guessed
pricing. Coverage remains partial or unavailable. A supported provider with
an unknown model price can still contribute measured tokens.

Each recorded attempt needs final observed usage for its task and attempt
ID, matching the run and workflow version when supplied. Otherwise the
report includes `unmetered-attempt`. Legacy events lacking those fields
permit less precise matching. The meter cannot detect an attempt omitted
from both the event stream and usage input.

### Drain the worker journal

Choose one trusted Hub destination per journal. These are alternative commands.
The uploader drains **all** pending usage and events for the installation.
It requires an existing journal and can create the Hub file in a private
directory. The journal tracks acknowledgements independently of destination,
so switching Hubs will leave previously acknowledged rows behind.

```sh
node --import tsx v2/meter/upload.ts local ./outbox.sqlite worker-1 ./hub.sqlite
node --import tsx v2/meter/upload.ts ssh ./outbox.sqlite worker-1 meter-host /srv/ledger /srv/private/hub.sqlite /usr/local/bin/node
```

For SSH, provision the trusted host key in known_hosts first and configure
noninteractive login. Use absolute remote paths and a compatible checkout
with dependencies installed. The last argument defaults to `node` on the
remote PATH. SSH authenticates the host and account. Use only with trusted
workers since they supply their own installation and attribution. The CLI
disables agent forwarding and passes structured batches to the remote
`receive` command on stdin. Credentials and transcript files stay local.

Success prints JSON counts of acknowledged usage rows, events and batches
(up to 256 records each). These include replays. A zero count can mean
there was nothing pending, in which case SSH does not connect. On exit 1,
retry against the same Hub. If a reply was lost after commit, the Hub
deduplicates the replay. An acknowledgement confirms a Hub SQLite commit
only. It does not guarantee an off-host backup or complete input coverage.

## C.2 · Read task and tree usage on demand

On a device with a trusted existing HubMeterStore file or consistent SQLite
backup, run the following command. The worker may be offline.

```sh
node --import tsx v2/meter/usage.ts ./hub.sqlite t1
```

The CLI reads one snapshot without creating a database, uploading or contacting
workers. JSON includes the task alone and the tree including that task. Never
add these totals together. Each scope separates observed tokens from estimates.
USD subtotals apply only to priced tokens and are null without priced tokens.
Check coverage and labels for missing records, failed attempts and pricing gaps.
Quota is unknown. A task without observations reports unavailable coverage.

Elapsed milliseconds span the earliest and latest stored observations or
event boundaries, including idle time. Active milliseconds count the union of
closed attempt and session intervals. Zero active time can mean no recorded
intervals. Neither measure extrapolates to the current time. The report cannot
detect records absent from the snapshot unless a gap was recorded.

## Modules

- [`extract.ts`](extract.ts): Extracts structured usage records from synthetic Anthropic,
  OpenAI/Codex, Google/Gemini, and missing-usage messages while stripping raw transcript
  text. Reuses v1 pricing semantics from [`tools/ledger/cost.ts`](../../tools/ledger/cost.ts)
  (including `longPrompt` multipliers and 5m/1h cache writes) and imports legacy v1
  `MeterEvent` records from [`tools/ledger/meter-log.ts`](../../tools/ledger/meter-log.ts).
  Deduplicates by immutable `(provider, installation, transcriptId, messageId)` and retains
  the final usage snapshot for streamed updates while rejecting immutable field conflicts.
- [`store.ts`](store.ts):
  - `LocalMeterJournal`: Worker-side SQLite outbox that persists structured usage and source
    events before upload, marks rows dirty if a final streamed snapshot supersedes an already
    uploaded partial snapshot, and retries idempotently until hub acknowledgement.
  - `HubMeterStore`: Hub-side SQLite store that commits batches atomically, sums each message
    once across task trees (delegates, context resets, retries, shared transcripts), merges
    overlapping active intervals, tracks unuploaded offline gaps and failed/unresolved
    attempts, and serves offline second-device reports without worker access.
- [`budget.ts`](budget.ts): Pure evaluator (`evaluateTaskBudget`, `evaluateTimeBudget`,
  `evaluateTokenBudget`, `evaluateCostBudget`) enforcing:
  - One pinned `clockBasis` and `firstExecutionAt` across resets and worker moves, stopping
    new dispatch with `stop-and-checkpoint` and overrun reporting at expiry until an explicit
    extension is recorded.
  - Refusal of hard token caps when `providerEnforceable` is false, and strict separation of
    observed usage from excluded estimates.
  - Refusal to infer remaining subscription capacity from estimated USD cost, and fail-closed
    hard cost decisions when cost coverage is incomplete (`unknown-price`, `missing-usage`,
    `unuploaded-offline-gap`, or `unresolved-attempt`).

## Remaining gaps before production R2/O1

1. **Live transcript extraction & hook ingestion**: No real local transcript tailer/scanner
   is wired yet. Claude and Codex support explicit file import. Other providers use synthetic inputs.
2. **Worker authorization & off-host recovery barrier**: Production R2 still requires
   binding each installation to an authenticated principal and gating acknowledgement
   on the encrypted off-host recovery journal barrier.
3. **Live provider enforcement & runtime integration**: Budget decisions are pure evaluations;
   wiring them into admission, checkpoint-bound continuation, and real provider-enforced token
   caps remains part of R2/O1 execution integration.
4. **Pricing table coverage**: Models without entries in `tools/models.json` (currently
   OpenAI/Codex and Google/Gemini subscription models) are explicitly labeled `unknown-price`
   and excluded from observed USD cost until priced or covered by separate quota telemetry.
5. **Remote reporting**: The [portable reader](../everywhere/README.md) and task sheet
   can read task and tree summaries without the worker. Real usage still
   depends on attributed imports and a populated hub.

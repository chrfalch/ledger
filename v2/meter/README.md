# R2c isolated token, cost and budget metering

Compact R2c metering slice for [LLP 0009](../../llp/0009-ledger-v2.rfc.md#workflows-resource-limits-and-measurement)
and [LLP 0011](../../llp/0011-ledger-v2-implementation.plan.md#module-boundaries-and-data).
Tests use synthetic provider messages, disposable SQLite databases and fake clocks.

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
   is wired yet. Claude JSONL supports explicit file import. Other providers use synthetic inputs.
2. **Authenticated network transport & off-host recovery barrier**: `createInProcessTransport`
   is a local test seam. Production R2 requires authenticated worker-to-hub upload over the
   network and hub acknowledgement gated on the encrypted off-host recovery journal barrier.
3. **Live provider enforcement & runtime integration**: Budget decisions are pure evaluations;
   wiring them into admission, checkpoint-bound continuation, and real provider-enforced token
   caps remains part of R2/O1 execution integration.
4. **Pricing table coverage**: Models without entries in `tools/models.json` (currently
   OpenAI/Codex and Google/Gemini subscription models) are explicitly labeled `unknown-price`
   and excluded from observed USD cost until priced or covered by separate quota telemetry.
5. **Remote reporting**: The CLI needs local access to a hub database. An authenticated
   remote reporting route and canvas sheet remain open.

# C.4 · Compare matched runs on request

Run `node --import tsx v2/comparison/index.ts < pairs.json`. The CLI reads one
JSON array of `{ baseline, candidate }` pairs. See the typed `Run` fixture
in [comparison.test.ts](comparison.test.ts) for an example with a retry,
delegate, setup, recording and compaction. To try a synthetic pair locally:

```sh
node --input-type=module <<'JS' | node --import tsx v2/comparison/index.ts
const sample = {
  scope: 'operator/expo/expo/sdk-duty', model: 'provider/model', workflowVersion: '2',
  fixture: 'frozen-review-1', budget: '20min', permissions: 'read', meterVisible: true,
  elapsedMs: 15000, firstReadBytes: 600, retrievalBytes: 1200, retries: 0, failedAttempts: 0,
  interventions: 1, approvals: 0, bookkeeping: 2, reviewFindings: 1, corrections: ['Check SDK target'],
  delivered: true, checklistPassed: true, safe: true, recovered: true, blindReview: true,
  unauthorizedEffects: 0, accountingComplete: true, expected: [{attempt: 'main', phase: 'work'}],
  usage: [{attempt: 'main', source: 'synthetic', tokens: 90, microUsd: null, final: true}]
}
console.log(JSON.stringify([{baseline: {...sample, run:'a', session:'one'},
  candidate: {...sample, run:'b', session:'two', retrievalBytes: 750}}]))
JS
```

Pin the same operator, repository, role and review context in the scope.
Use distinct fresh sessions, alternate order and obtain blinded scores.
Unknown scores and effort counts use `null`. Keep approvals separate from
avoidable interventions. Supply brief corrections without transcripts or secrets.

Each expected attempt ID is local to one run. Declare attempts independently
of usage collection. Supply at most one deduplicated measurement per attempt.
Set `accountingComplete` only after reconciliation including failed attempts,
delegates, recording, compaction and setup. Omitted phases then mean no such
cost was incurred. The CLI trusts these declarations and cannot independently
verify source provenance, experiment order or completeness.

All pairs must match and pass with final, priced provider data for any
cost comparison. Delta is candidate minus baseline in millionths of USD per
run, excluding setup. A negative delta alone does not establish savings.
Inspect time, findings, interventions and outcome evidence before deciding.
Repeated identical candidate corrections across distinct matched runs appear
as proposals for operator review. No workflow, grant or shared state changes.

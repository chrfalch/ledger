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

## C.7.4 · Review an improvement on request

Run `node --import tsx v2/comparison/workflow.ts < approved.json` from the
Ledger checkout. This is a local, offline comparison. It reads stdin,
prints advice and never contacts the host, runs commands or saves a draft.

First ask the operator to approve the exact sanitised summary batch for
this comparison. Use the C.4 pairs above with the following envelope.
The example assumes the approved pairs are already in the variable `pairs`.

```js
const input = {
  approved: true,
  scope: ['alice', 'expo/expo', 'reviewer', 'sdk-duty'],
  current: { version: 2, steps: ['triage'] },
  pairs
}
```

- Read the current plan using `ledger-v2 --space SPACE workflow history
  expo/expo reviewer sdk-duty`. Use a local operator alias in the batch.
  The comparison trusts the caller's approval declaration and aliases.
  It cannot authenticate the operator, verify live versions or detect
  fabricated summaries. The host handles identity and decisions separately.
- Every run needs the same `scope` string (here `alice/expo/expo/reviewer/sdk-duty`)
  and `workflowVersion` (here `"2"`). Use opaque IDs and labels without spaces.
  Use only [supported steps](../procedures/steps.ts) in `corrections`, e.g.
  `["check-backport"]`. An empty list means no corrections. Never supply
  messages, prompts, GitHub content, credentials or additional fields.
- Each proposal appends one missing step observed in at least two distinct
  matched candidate runs. `candidatePairs` gives their one-based indices.
  Review retries, failed attempts, approvals, bookkeeping, findings and
  quality for both arms. Mismatches, failed outcomes and missing effort
  suppress proposals. Missing usage or price suppresses cost comparisons.
  No result establishes savings. Disabled and full plans stay unchanged.
- Show the proposed change and evidence. After review, pass one proposal's
  `args` as separate arguments following `ledger-v2 --space SPACE`.
  This opens the catalog. Compare the current tree with the proposal, edit
  the appropriate task and preview a new version from its run. Discard a stale preview and compare again. Saving
  requires a fresh explicit operator decision. Using a plan and taking any
  protected action require their own decisions.

### Requested workflow review

Run comparison only when the operator asks for a workflow review using
approved matched summaries. A normal PR review triggers no comparison or
preference prompt. Multiple competing corrections or uncertain step order
produce evidence without edit arguments. The SDK reviewer heuristic only
offers one append to a compatible sequence. It never moves existing steps
or saves a workflow. Recheck the version before previewing any suggestion.

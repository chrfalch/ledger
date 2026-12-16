# Ledger v2 Baseline Capture & Shadow Placement Comparison (R1)

This folder implements the **R1 baseline capture** slice from LLP 0011 ("Capture v1 decisions and meter coverage, then compare placement without effects. Explain every divergence") against the Ledger v1 design baseline (`495a7fd`, LLP 0009).

All fixtures are synthetic, deterministic, and isolated: they use a fixed clock (`2026-12-16T10:00:00.000Z`), synthetic host/repo paths, no network calls, no live store access, and no live writes.

## Files

- [`types.ts`](types.ts) — Typed schemas for placement scenarios, normalized v1 placement/account decisions, meter coverage snapshots/gaps, and shadow comparison divergences.
- [`capture.ts`](capture.ts) — Runs scenarios directly through existing v1 modules (`tools/ledger/dispatch.ts`, `tools/ledger/accounts.ts`, `tools/ledger/settings.ts`, `tools/ledger/meter-log.ts`, `tools/ledger/cost.ts`) to capture canonical placement decisions and meter coverage snapshots. Refuses non-`~/` `usageFile` paths so isolated capture cannot touch live host files.
- [`compare.ts`](compare.ts) — Side-effect-free shadow comparator (`comparePlacement`, `comparePlacementSuite`, `formatComparisonSummary`) that diffs candidate placement decisions against captured v1 baselines and requires every divergence to carry an explicit explanation rule or fail the check.
- [`fixtures.ts`](fixtures.ts) — Deterministic synthetic fixture suites:
  - `V1_PLACEMENT_FIXTURES` (14 scenarios): local vs remote load ranking, remote clone & look propagation, heavy-task memory checks and local fallback ask, Xcode requirements (met, unknown-advised, unmet no-machine), child parent-mailbox guards, advisory overridable exclusions (disabled, away window, low disk, mailbox at capacity), hard requirement exclusions (stale, missing environment, unlisted, missing `runtimeMode`, `noRemote` without checkout), local Claude account-pool picks with skips and unused fallback, non-Claude model bypass, and malformed `- requires:` handling.
  - `V1_METER_COVERAGE_FIXTURES` (3 scenarios): complete meter + priced Claude coverage (with message-ID deduplication), partial coverage with explicit gap reporting (`dropped-meter-events`, `worktree-fallback-session`, `unattributed-session`, `unanswered-question`, `missing-usage`, `unpriced-model`), and transcript-only legacy question coverage.
- [`baseline.test.ts`](baseline.test.ts) — `node:test` verification suite for baseline capture, isolation guards, meter coverage, and shadow comparison.

## Running checks

Run the baseline test suite directly with `tsx --test`:

```sh
tsx --test v2/baseline/baseline.test.ts
```

Typecheck strictly without touching root config:

```sh
tsc --ignoreConfig --noEmit --strict --target ES2022 --module NodeNext --moduleResolution NodeNext --types node v2/baseline/*.ts
```

## Handoff to R2

1. Plug the v2 placement resolver into `comparePlacementSuite(baseline.captures, V1_PLACEMENT_FIXTURES, evaluateV2, expectedRulesByScenario)` without executing launches, clones, or writes.
2. Document every intentional LLP 0009 change (for example, moving local account validation earlier into preflight) via `ExpectedDivergenceRule` entries so `unexplainedDivergences` stays `0`.
3. Unresolved outside this offline fixture: real multi-host T3 probing and launch recovery remain in W1/R2, and live-store usage sampling happens separately during isolated trials.

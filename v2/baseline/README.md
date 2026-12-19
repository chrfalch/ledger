# Ledger v2 Baseline Capture & Shadow Placement Comparison (B1 / R1)

This folder implements the **B1 frozen v1 baseline** and **R1 shadow placement comparison** slices from LLP 0011 and LLP 0009 ("Freeze the contract" / "What counts as success") against the Ledger v1 design baseline (`495a7fd`).

All fixtures are synthetic, deterministic, and isolated: they use a fixed clock (`2026-12-16T10:00:00.000Z`), disposable temporary directories in `os.tmpdir()` cleaned up in `finally`, isolated `HOME` + `PATH` with fail-closed shims for external binaries (`gh`, `t3`, `claude`, `codex`, `open`), in-process fake T3 adapters, no live store access, no production writes, and no external launches.

## Files

- [`types.ts`](types.ts) — Typed schemas for placement scenarios/decisions, synthetic & real meter coverage snapshots/gaps, real v1 workflow outcomes, read-only v1 contract inventory, suite timings, and shadow placement comparisons.
- [`capture.ts`](capture.ts) — Runs placement and synthetic meter scenarios directly through v1 modules (`tools/ledger/dispatch.ts`, `tools/ledger/accounts.ts`, `tools/ledger/settings.ts`, `tools/ledger/meter-log.ts`, `tools/ledger/cost.ts`). Refuses non-`~/` `usageFile` paths so isolated capture cannot touch live host files.
- [`workflows.ts`](workflows.ts) — Measures 12 real v1 workflow code paths against disposable local (`fileStore` + git checkout) and two-host (`gitStore` + bare git remote) fixtures:
  - **Successful starts (3):** local new-task start + arrival in real worktree, local in-place start, and end-to-end two-host remote mailbox `startTask(--on)` -> `pickUpStarts` -> idempotent repeat pickup -> `reportRequests` -> `arriveTask`.
  - **Refused starts (6):** already-claimed live session refusal, local `runtimeMode` refusal, invalid `dispatch.accounts.pool` throw (capturing the known v1 stranded-backlog gap), no-T3 outside-checkout refusal, remote mailbox `denied` (`check=root`), and remote mailbox `expired` with immediate reservation release.
  - **Interrupted pickups (3):** crash after `startThread` before logging/pushing (recovered via `findStartThread` with zero duplicate threads), crash after `launching` claim before `startThread` (2-minute `RELAUNCH_MS` holdback then single relaunch), and deadline timeout with no thread found (terminal `unknown` holding reservation past expiry until manual check).
- [`meter-report.ts`](meter-report.ts) — Runs real v1 `tools/ledger/report.ts` (`routingReport`) against a disposable `fileStore` + synthetic Claude transcript tree to measure real v1 attribution and surface coverage gaps (`worktree-fallback-attribution`, `unknown-clear-points`, `unpriced-models`, `unattributed-session-spend`, `transcript-only-rejections`, `missing-codex-transcripts`, `pace-probe-skipped`).
- [`inventory.ts`](inventory.ts) — Read-only capture of design baseline revision (`495a7fd`), repo HEAD revision, Node/package versions, repository mod adapter versions (`mods/ledger`, `mods/ledger-t3`), frozen live routes (`ledger serve` HTTP endpoints, CLI groups, Git mailbox folders, mod hooks), and explicit isolated-capture limitations.
- [`report.ts`](report.ts) — Unified B1 baseline runner (`captureV1BaselineReport`, `computeB1ContractDigest`, `formatB1Summary`) plus standalone CLI (`npx tsx v2/baseline/report.ts [--json]`).
- [`compare.ts`](compare.ts) — Side-effect-free shadow comparator (`comparePlacement`, `comparePlacementSuite`, `formatComparisonSummary`) for R1 shadow placement replay.
- [`fixtures.ts`](fixtures.ts) — Deterministic fixture suites (`V1_PLACEMENT_FIXTURES`, 14 scenarios; `V1_METER_COVERAGE_FIXTURES`, 3 scenarios).
- [`baseline.test.ts`](baseline.test.ts) — Fast unit verification suite for R1 placement capture, isolation guards, synthetic meter coverage, and shadow comparison.
- [`b1.test.ts`](b1.test.ts) — Reproducible B1 verification suite for real v1 workflows, real `routingReport` coverage gaps, route/adapter inventory drift checks, temp-dir hygiene, and pinned `contractDigest`.

## Running checks

Run focused B1 and R1 baseline tests:

```sh
npx tsx --test v2/baseline/baseline.test.ts v2/baseline/b1.test.ts
```

Generate a fresh B1 evidence summary (or machine-readable JSON):

```sh
npx tsx v2/baseline/report.ts
npx tsx v2/baseline/report.ts --json
```

Typecheck `v2/`:

```sh
npm run typecheck:v2
```

## Explicit limitations

- **No external launches:** T3, Claude, Codex, `gh`, and `usage-pace.sh` are never invoked; in-process fakes and fail-closed `PATH` shims stand in. Real launch provenance, runtime-mode enforcement, and queue-only wakes remain in LLP 0011 **W1a / W1b**.
- **No production data:** Live `~/.claude`, `~/.t3`, and `~/ledgers` stores are never read or written. Historical operator usage numbers remain frozen in `docs/freehand-baseline-2026-12.md`.
- **No real forge or Tailscale latency:** Two-host mailbox workflows run against a local disposable bare git remote in `os.tmpdir()` with pre-seeded daily privacy cache. Real transport and forge merge proofs remain in **P1 / D1 / R2**.
- **No Codex transcript metering in v1:** `tools/ledger/report.ts` only reads Claude JSONL transcripts; Codex usage remains unobserved in v1 until **R2 / O1**.

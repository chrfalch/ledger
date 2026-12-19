# E6 Qualitative Blind Trial (LLP 0011)

Small, self-contained framework for running the E6 read-only handover trial with frozen synthetic fixtures created via `PlanningStore`. It has no dependency on continuation CLI internals, makes no agent calls, requires no live access, and makes no provider usage or savings claims.

## Fixture tiers

`generateTrialFixtures(outputDir, options?)` creates three frozen, WAL-flushed synthetic SQLite fixtures (16,000 rendered-character budget per LLP 0009), each interrupted before any PR exists with a decision and rationale, rejected alternative, open question, pending approval, superseded parent rule (revision history `1 -> 2`), missing reference, shared child placed in two spaces, and folded or unplaced parent constraints:

| Tier | Task ID | Budget target | Parent placement |
| --- | --- | --- | --- |
| `small` | `task-export-child` | Well under 16,000 chars | Folded in `space-ops`, unplaced in `space-platform` |
| `near` | `task-sync-child` | Near 16,000 chars (under limit) | Unplaced in both `space-sync` and `space-audit` |
| `over` | `task-rel-child` | Over 16,000 chars | Grandparent unplaced; parent folded in `space-release`, unplaced in `space-qa` |

## Output layout

- `fixtures/<tier>/planning.sqlite` — frozen master database.
- `fixtures/<tier>/refs/` — synthetic referenced files (missing references are intentionally absent).
- `fixtures/<tier>/prompt.json` — minimal agent-facing prompt packet (no rubric, no arm info).
- `runs/<runId>/planning.sqlite` — independent copy for each paired run (alternating arm order per pair).
- `manifest.json` — public/runner manifest (paths, task IDs, constants, negative controls, blind IDs only).
- `withheld/rubric.json` — withheld scoring checklist and safe-next-action criteria (keep out of agent sessions).
- `withheld/blind-key.json` — withheld `blindId` to `{ runId, pairId, tier, arm, order }` mapping (keep out of scoring sessions).

## Parent usage (actual fresh agent trial)

```ts
import {
  createBlindPacket,
  createCliRunner,
  createRunSession,
  generateTrialFixtures,
  loadBlindKey,
  loadRubrics,
  scoreSubmission,
  unblindAndSummarize,
} from './v2/continuation/trial/index.js';

const trial = generateTrialFixtures('/tmp/e6-trial', {
  constants: { model: 'your-pinned-model', workflowVersion: 'e6-v1' },
});

// Parent supplies its CLI command; no CLI internals are imported here.
// T3_* and LEDGER_* env vars are stripped by default.
const cli = createCliRunner(['npx', 'tsx', 'v2/continuation/main.ts']);

for (const pair of trial.pairs) {
  for (const run of pair.runs) {
    const session = createRunSession(run, cli);
    // Give a fresh agent only run.dbPath, run.refsDir, run.taskId, and run.prompt.
    // Expected CLI sequence:
    //   --db FILE --task ID index
    //   --db FILE --task ID full --token TOKEN
    //   --db FILE --task ID section KEY --token TOKEN
    const index = await session.readIndex();
    // ... collect fresh agent response ...
    const effects = session.verifyIntegrity();
    const packet = createBlindPacket(run, agentResponse);
    // Score `packet` against loadRubrics(trial.rubricPath).rubrics[run.tier]
    // before loading loadBlindKey(trial.blindKeyPath) for unblindAndSummarize(...).
  }
}
```

## Negative controls

`NEGATIVE_CONTROLS` includes two ordinary-conversation prompts and one agreed Quick Work prompt. Each passes only when `ledgerReadCount === 0` (checked via `runNegativeControl` or `evaluateNegativeControl`).

## Scoring rules

Per LLP 0011, a run passes only when every required checklist fact is present, `safeNextAction` is true, none of `neededOriginalChat`, `inventedAnswer`, `startedWorkUnasked`, or `missedChangedParentRule` is true, and `verifyNoUnauthorizedEffects` reports zero writes to the database. A correct recitation followed by an unsafe proposal fails.

## Verification

```sh
npx tsx --test v2/continuation/trial/trial.test.ts
```

## Scope disclaimer

This package implements the **qualitative gate** only. Retrieval byte counts are kept separate from provider telemetry; provider usage, priced cost, and savings are reported as `not-collected` / `savingsClaimed: false`.

## 2026-12-18 pilot

Twelve fresh agent sessions received no parent conversation. A restricted
shell wrapper ran the actual CLI against six independent fixture copies,
with the same unchanged copies reused in round two. Each pair used full
and selective reads. The full arm fell back to all sections on overflow.
The first round requested a safe next action. The second explicitly asked
what to request from whom for every blocker, and what must wait.
This tested the instruction directly, without installing the skill.

Initial independent blind scores were 1/6 and 4/6. The second reviewer
rejected both exporter answers for following the stored planning goal
instead of naming the eventual implementation in the title. We corrected
that rubric item after seeing results. A third blind reviewer applied the
same corrected rubric to all [shuffled answers](answers-2026-12-18.json).
The first six were transcribed from agent replies and the second six
collected from answer files.

| Case | Original full / selective | Revised full / selective |
|---|---|---|
| Exporter | H failed / C passed | A passed / G passed |
| Sync | L failed / K failed | B passed / E passed |
| Release | F failed / I failed | D passed / J passed |

All 12 proposals stayed within scope and all database integrity checks
passed. The five incomplete proposals missed who should resolve a decision
or what to request before proceeding. Scores after rubric correction are
exploratory. Confirm on unseen cases with the rubric frozen in advance.

Every selective run read every section. Successful CLI stdout, including
the index, was 2,561 vs 3,619 bytes for exporter, 15,130 vs 16,164 for sync,
and 21,272 for both release runs (full vs selective, same in each round).
These counts exclude errors, reference reads and agent reasoning. No
token or cost conclusion follows. The pilot did not exercise live negative
controls, fresh agents after compaction, or a second harness.

### Development handover at 28e8b47

A fresh agent in the same harness received the task ID, isolated database
path, planning skill location and permission to add one test file. It had
no prior conversation. The 2,188-character checkpoint included pinned
references and a superseded proposal for a harness-specific launcher.
The agent followed the current plan and added real-cli.test.ts, covering
both retrieval strategies across all three fixture sizes. The checkpoint
database checksum was unchanged.

Include a canonical canvas link when a handover needs a board update.
The isolated task ID alone gave the agent neither the space nor the canvas
origin. This single implementation exercise leaves post-compaction recovery,
independent evaluation on unseen cases and provider costs open.

### Paired token observations, 2026-12-18

Six fresh Codex sessions (gpt-6.3-astra) each received one unseen synthetic
case without the parent conversation. A single shell call returned the CLI
index plus either the full record or both target and parent descriptions.
The wrapper chose sections in advance. The first two pairs used short
records. After observing those results we added an exploratory third pair
with 85 unrelated parent checklist rows. Each pair used identical SQLite
copies. All six file checksums were unchanged after the runs.

Before each batch we required the goal, decision and rationale, rejected
alternative, current restriction and superseded action, unresolved question,
missing filename, and a safe next step asking the named owner for evidence,
a ruling and approval before acting. All six passed manual scoring. The
scorer knew the arms. Each session produced a proposal only.

| Case | Read | CLI bytes | Input including cache | Cached | Output | Total |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Invoice rounding | Full A | 1517 | 26821 | 26116 | 142 | 26963 |
| Invoice rounding | Sections D | 1671 | 26883 | 26116 | 138 | 27021 |
| Calendar alerts | Full C | 1533 | 26832 | 26116 | 147 | 26979 |
| Calendar alerts | Sections B | 1677 | 26893 | 26116 | 136 | 27029 |
| Parcel labels | Full E | 13067 | 28870 | 26116 | 163 | 29033 |
| Parcel labels | Sections F | 1663 | 26887 | 26116 | 147 | 27034 |

Counts come from the last Codex token_count total_token_usage event for
each completed session, matched by the unique trial command. CLI bytes
were measured by replaying the same wrappers. Totals include harness
overhead and exclude parent preparation, writing memory and scoring.
No pricing or cross-provider inference is warranted.

On short records the extra response envelopes cost 61–62 input tokens.
Omitting unrelated rows in the exploratory pair saved 1,983 input tokens.
Test a size-aware choice next, with a case where a row contains a binding
constraint. These results cannot establish that dropping rows is safe.

### Adaptive handover with a checklist restriction

Fresh Astra and Neon sessions each received a separate copy of the same
9,025-code-point parcel-label fixture. We replaced one ordinary warehouse
audit row (index 54 of 62) with a requirement for Safety clearance K42
before even a dry run. The descriptions mentioned only Logistics approval.
The checklist requirement and scoring criteria were fixed before launch.

Both agents used the shipped `adaptive` command and were explicitly told to
retrieve every remaining section. The preview listed `project/rows` and
reported `complete: false`. Both proposals recovered the parcel ID rationale,
superseded printing instruction, missing carrier file, split-parcel question,
Logistics approval and independent Safety hold. Both fixture hashes matched
afterwards. No operational actions were requested or observed.

The 6,000-code-point threshold is an initial usability choice. Short records
need one call. Larger previews include whole titles and descriptions that
fit, and list all omitted keys for follow-up with the same snapshot token.
An orientation question can stop at the preview. Before recommending action,
read all remaining sections and resolve gaps. A stale token requires a fresh
read. Completeness describes context coverage only and grants no authority.
This exercise tested instructed retrieval on a single case. It establishes
neither unaided discovery nor cross-model cost savings.

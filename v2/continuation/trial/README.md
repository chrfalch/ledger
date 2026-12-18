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

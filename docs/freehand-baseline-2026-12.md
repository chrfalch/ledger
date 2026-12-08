# Workflow baseline, December 2026

Written 2026-12-08 at commit `5a67eda`. It reads Claude Code session transcripts from one machine, for 8 November to 7 December 2026. It changes no code.

## 1. Summary

Several changes to the ledger workflow are planned. Each one aims to make tasks cheaper or to ask the operator fewer questions. Without numbers from before those changes, nobody can tell later which change helped. This document records those numbers.

Over the window, 11 tasks could be measured. Together they cost $161. The typical task (the median) cost $11, ran its agents for 1.8 hours, kept the operator waiting 0.5 hours, asked 5 questions, and called `ledger notes` 19 times. `ledger notes` writes a task's ledger, its record of plan, decisions and next step. The typical task made 3 such calls for each change of stage, a stage being a step such as plan, build, verify or review.

These numbers are a weak baseline:

- Transcripts on this machine start on 28 November, so the 30-day window holds about 10 days of data.
- Only 11 tasks fall in it, and the size groups hold 1 to 6 tasks each.
- The measured tasks account for $161 of the $1,455 that all sessions in the window cost. The rest ran in sessions that no task owns, such as work in the main checkout.
- Clear points, the "save, clear and continue" stops, are unknown for every task. The per-task event log that counts them started on 7 December.
- Codex runs leave no Claude transcript, so their cost and time are missing.

To check the numbers, run the commands in section 5. The report prints 11 tasks with a total cost of $160.60.

## 2. Per task

Size is the lines a task's pull request (PR) changed, additions plus deletions: small under 100, medium 100 to 500, large above 500. A task with no PR has its own group. Agent time is the main session's time in the window less the time spent waiting for the operator.

"Notes calls" counts Bash calls that run `ledger notes` at a command position; a help call does not count. A shell loop that runs it several times counts once, and a call through a shell variable (`$L notes`) is not counted; none of the 11 tasks used that form. "Stage changes" counts the calls that run `ledger notes stage`. The goal asked for notes calls per pipeline boundary; stage changes stand in for those boundaries, which also include plan approval and implementer reports.

| task | size | lines | USD | agent h | wait h | questions | notes calls | stage changes | notes calls per stage change |
|---|---|---|---|---|---|---|---|---|---|
| t3-addon-extract | large | 2351 | 32.6 | 3.6 | 1.1 | 9 | 28 | 6 | 4.7 |
| spm-env-overrides-podfile-properties | medium | 196 | 28.8 | 51.7 | 42.8 | 9 | 36 | 15 | 2.4 |
| t3-detect-and-rule-gate | large | 1010 | 23.3 | 1.8 | 0.5 | 7 | 27 | 11 | 2.5 |
| control-room-status | large | 868 | 17.8 | 4.5 | 6.0 | 7 | 24 | 11 | 2.2 |
| permission-policy | large | 1251 | 16.2 | 2.3 | 0.4 | 4 | 21 | 7 | 3.0 |
| store-sync-auto-merge | large | 1619 | 11.2 | 1.3 | 0.4 | 3 | 16 | 7 | 2.3 |
| spm-deintegrate-without-pod | large | 1234 | 10.1 | 7.5 | 8.7 | 4 | 19 | 5 | 3.8 |
| spm-e2e-sdk59 | no PR | – | 8.7 | 1.5 | 0.1 | 3 | 16 | 4 | 4.0 |
| permission-list | no PR | – | 4.6 | 1.8 | 0.1 | 7 | 18 | 3 | 6.0 |
| t3-cleanup | small | 90 | 4.3 | 0.5 | 0.4 | 4 | 14 | 4 | 3.5 |
| spm-podspec-comma-frameworks | small | 63 | 3.0 | 1.0 | 20.8 | 5 | 5 | 2 | 2.5 |

## 3. By size

Medians, except the cost column, which gives the sum and then the median.

| group | tasks | USD sum / median | agent h | wait h | questions | notes calls | notes calls per stage change |
|---|---|---|---|---|---|---|---|
| all | 11 | 160.60 / 11.25 | 1.80 | 0.50 | 5 | 19 | 3.0 |
| small | 2 | 7.31 / 3.66 | 0.78 | 10.61 | 4.5 | 9.5 | 3.0 |
| medium | 1 | 28.82 | 51.74 | 42.77 | 9 | 36 | 2.4 |
| large | 6 | 111.16 / 16.98 | 2.97 | 0.82 | 5.5 | 22.5 | 2.7 |
| no PR | 2 | 13.31 / 6.66 | 1.67 | 0.11 | 5 | 17 | 5.0 |

The medium group is one task, and its 51.7 agent hours are far above every other task. Its session stayed open across several days, so most of that time is probably not agent work. Do not compare later medium tasks with it.

## 4. By lane

A lane is an agent type on one model. The orchestrator lane is the main session. These figures cover every session in the window, not only the 11 tasks.

| lane | model | runs | USD | share of USD |
|---|---|---|---|---|
| orchestrator | opus-5.5 | 202 | 737.22 | 50.7% |
| opus-implementer | opus-5.5 | 144 | 393.88 | 27.1% |
| reviewer | opus-5.5 | 215 | 113.72 | 7.8% |
| researcher | opus-5.5 | 74 | 79.65 | 5.5% |
| orchestrator | fable-5.2 | 3 | 34.18 | 2.3% |
| runner | sonnet-5.5 | 141 | 33.68 | 2.3% |
| expo-code-reviewer | opus-5.5 | 40 | 26.41 | 1.8% |
| all other lanes | | | 36.71 | 2.5% |
| total | | | 1455.45 | |

The lane time below is the report's time per lane, which differs from the per-task agent time of section 2. The orchestrator on all models holds 95% of it. That follows from the definition: a subagent's time is its run, while the main session's time is its whole open span less the operator's wait. The astra-reviewer and codex-runner lanes show only the cost of their Claude wrapper; the Codex work inside is not counted.

## 5. How to rerun

From the root of a checkout of this repo at `5a67eda` or later:

```
ledger report --since 2026-11-08 --until 2026-12-07 --json > /tmp/report.json
npx tsx docs/freehand-baseline-2026-12/baseline-extra.ts /tmp/report.json /tmp/extra.json
```

The files from 2026-12-08 are committed beside this document as `report.json` and `extra.json`; do not overwrite them. A rerun differs only in the report's `pace` field, which depends on the time of the run. The script imports internal modules of `tools/ledger/`, so a later change there can break it; check out `5a67eda` if it does. The report gives cost, time, waits and questions per task and per lane. The script reads the same transcripts to count the notes calls, and finds each PR's size with `gh`. It maps each session to a task with the same rule as `ledger report` (decision D77 in `llp/0001-ledger-workflow.plan.md`). Its question count matched the report's for all 11 tasks.

For a later comparison, run the same two commands with a window after the change and other output paths. The meter log will then also give clear points.

# Shortcut safety audit, December 2026

Written 2026-12-07 at commit `276a699`. The audit reads past session transcripts from this machine only, and review events from the ledger store, which covers all machines. It changes no code and runs no tests.

## 1. Summary

The ledger workflow sends every code change through several checks. The orchestrator, the top-level agent that plans, delegates and reviews, hands each step to helper agents. An implementer writes the change. A runner then runs the tests. A reviewer reads the change. On critical work, an astra-reviewer, a second reviewer on a model from another lab, reads it again. Each check costs time and money. Three proposed tasks would skip or shorten some of these checks, and a fourth, freehand-verify-check, would add a check on the test log. This audit asks, for each shortcut, whether past data says it is safe, and for the added check, whether past data shows it would have caught anything. For all four, it says no.

Words used below:

- **Frontier lane:** an implementer on a strong model: opus-implementer, astra-implementer or fable-implementer. The weaker lane is sol-implementer.
- **Worktree:** a separate checkout of the repo for one task.
- **Codex:** OpenAI's coding agent. The astra lanes run it through a Claude wrapper agent.
- **codex-run:** the launcher the wrapper has used since 2026-12-02. It runs Codex apart from the wrapper's shell and waits for it to end.
- **Unit:** one implementer run plus the runner, reviewer and astra-reviewer calls that follow it in the same project folder and worktree, up to the next implementer run. Task counts group by worktree name, so a task run from two folders counts once.
- **Escape:** a real failure that would reach review unseen if the runner were dropped.

What each task changes:

- **freehand-verify-check:** autonomy requires a verify pass, but `ledger notes stage verify pass` checks nothing today. The task adds `--evidence <path>`, which checks that the test log is saved under `.claude/evidence/` and reports more than zero tests.
- **freehand-verify-lane:** a frontier implementer's saved test log, checked by verify-check, replaces the separate runner. The runner stays for weaker lanes, long builds and failures. The reviewer audits the log with the diff.
- **freehand-tiered-review:** two parts. (i) On high-risk work, the astra-reviewer runs once per pull request instead of after every step. (ii) On frontier lanes, the per-step reviewer is skipped for work that is not critical.
- **freehand-transient-retry:** retries a helper agent automatically when it fails for a passing reason, such as a server overload.

The task owner set each threshold after the first pass over the data. Some thresholds were revised after review.

| Task | Verdict | Threshold | Observed |
|---|---|---|---|
| freehand-verify-check | No-go | Go if the check, as specified, would have caught at least one observed failure. | 0 of the failures observed. No real zero-test run was seen in the first runner reports, and every implementer report behind a missed failure counted more than zero tests. Not measured: verify passes recorded with no log at all. |
| freehand-verify-lane | No-go | No-go if more than 1% of frontier units would escape. | 5 of 132 units with a runner (3.8%, derived) under the lane as specified; 6 of 132 (4.5%, derived) if the runner were dropped every time. Both are floors: 15 runner reports were not read by hand. 158 units had no runner: unknown. |
| freehand-tiered-review | No-go | (i) A later astra-reviewer pass finds a new real defect in at most 10% of cases. (ii) The reviewer rejects less than 5% of non-critical work. | (i) About 60% (estimated). (ii) 18 of 126 units (14%) where the orchestrator judged the work non-critical and did not run the astra-reviewer. |
| freehand-transient-retry | No-go | Go when failures a retry would fix reach at least 2% of runs in the current setup. | 0 of 1,088 Claude runs, or 1 (0.1%, derived) if one lost report counts. 0 of 37 Codex runs since 2026-12-02. |

**verify-check, against its own goal.** In today's pipeline the log a verify pass rests on is the runner's. The check would reject three things: no log at all, a log saved in the wrong place, and a run of zero tests. The "0" above covers only the last two. The first, a verify pass recorded with no runner and no log, is the problem the task names, and this audit did not measure how often it happens; the ledger keeps only each task's current stage, so it would have to be counted from transcripts. The no-go rests on the two cases that were measured. The text patterns flagged 3 first runner reports as zero-test runs. Read by hand, each reported 2,612 to 3,355 tests with 0 failures. No other first runner report was a zero-test run. Two things were not checked: the `stage verify` records already in the store, and where logs were saved. Under verify-lane the log would be the implementer's. The 5 missed failures and the orchestrator-edit case all came with implementer reports of more than zero tests, so the check would have passed every one.

**verify-lane, as specified.** The runner stays when the implementer's log shows failures. So wf-deploy-guard, whose full-suite log showed 2 failures the implementer called flakes, would still get a runner. That leaves 5 escapes: the other 4 missed failures, and wf-gates-widgets, where the orchestrator edited a file after the implementer's true green run and only the runner saw the failure. Whether the reviewer's audit of the log would have caught these 5 was not tested. A future go would need data that shows the rate at or below 1%. With no escapes at all, that takes about 300 units (derived: 3 / 0.01, the one-sided 95% rule of three).

**What a stronger check would need.** A check that would have caught every case in Q1 needs four things:

- **(a)** the log is from a full test-suite run, not only the tests for the files the change touched;
- **(b)** that run happened after the last rebase on main;
- **(c)** the log shows zero failures;
- **(d)** the log is newer than the last change in the worktree.

Per `q1_causes.csv`, a to c catch the 5 failures the implementer missed. The case where the orchestrator edited files after a true green run needs d. But the four were written from those same cases. That they fit is a hypothesis, not evidence.

## 2. Terms

Orchestrator, frontier lane, worktree, Codex, codex-run, unit and escape are defined in section 1.

- **Implementer:** the helper agent that writes a change. The implementer lane is which agent did it.
- **Runner:** the helper agent that runs builds or tests and reports what happened.
- **Reviewer:** the helper agent that reads a finished change against its spec and passes or rejects it.
- **Astra-reviewer:** a second reviewer on gpt-6.2-astra. It reviews without seeing the first verdict.
- **Later pass:** any astra-reviewer pass on a task after its first one.
- **Green:** a report that all tests passed. A touched-file run tests only the files the change touched. A full-suite run tests everything.
- **Number labels:** a plain number was counted by a script or read by hand, and section 3 names its source. **Derived** means arithmetic on counted numbers. **Sampled** means the number comes from a hand check of a sample. **Estimated** means a sample result scaled up to all cases.

## 3. Method and sources

- **Transcripts:** this machine's Claude session files from 2026-11-19 up to the cutoff 2026-12-07T18:29:00Z. The cutoff is just before this audit began. It was pinned in a later pass over the data. There are 342 orchestrator session files. 340 started before the cutoff, and 225 of those made helper-agent calls.
- **Calls:** 1,088 helper-agent calls before the cutoff, after removing duplicates.
- **Units:** the calls group into 290 units. Every implementer run was on a frontier lane. Astra-implementer appears in only 3 of the 132 units with a runner and 4 of the 248 units with a reviewer. The rest are opus-implementer.
- **Ledger store:** review events recorded in the ledger store, from all machines, for the reviewer question only.
- **Labels:** scripts sort reports by text patterns. Where a verdict depends on the result, reports were read by hand: all of one group in Q1 and Q4, samples elsewhere. Section 9 says how each sample was drawn.

Each number comes from the task's evidence folder. An earlier pass split some tasks in two, because a worktree name kept a trailing full stop. The "Final recompute" section of the summary file `results.md` fixes that and supersedes its earlier sections. This report uses it.

| Section | Evidence files |
|---|---|
| Sessions, calls, units | `results.md` final recompute, `session_counts.py` |
| Q1 | `q1_runner_after_impl.csv`, `q1_hand_labels.csv`, `q1_causes.csv` |
| Q2 | `q2_review_after_impl.csv`, `q2_hand_labels.csv`, `q2_recompute.py`, `results.md` for the store |
| Q3 | `q3_astra_vs_reviewer.csv`, `q3_counts.py`, `q3_hand_labels.csv` |
| Q3b | `q3b.py`, `q3b_hand_labels.csv` |
| Q4 | `q4_hand_labels.csv`, `usage_limit_scan.txt`, `empty_reports.txt`, `q4_codex_labels.csv`, `results.md` for the Codex totals |

## 4. Q1: does the runner after an implementer catch anything?

132 of 290 units had a runner after the implementer, all of them on frontier lanes. A script sorted the first runner report in each unit by text pattern:

| Pattern label | Units |
|---|--:|
| Pass | 68 |
| Fail | 46 |
| Inconclusive | 10 |
| Zero tests collected | 3 |
| Unclear | 3 |
| Stopped by a usage limit | 2 |

The 46 fails and the 3 zero-test reports were read by hand. The 3 zero-test reports were passes: the pattern matched phrases such as "not an empty run", and each reported 2,612 to 3,355 tests with 0 failures. The 15 inconclusive, unclear and usage-limit reports were not read, so a miss among them would go uncounted.

| Hand label of the 46 fails | Units |
|---|--:|
| Flake or load: passed alone or on a rerun | 18 |
| Flake or load, never rerun alone: known flaky on other machines (3), temp-folder teardown race (2), timing under load (1) | 6 |
| Known failure already on main | 7 |
| Environment: deploy prompt or missing package | 4 |
| Pass the pattern misread | 2 |
| Real failure the implementer missed | 5 |
| Failure from an orchestrator edit after a true green run | 1 |
| Failure not caused by the change | 1 |
| Failure the implementer reported itself | 2 |

The runner caught 5 failures the implementer missed. That is 3.8% of the 132 units with a runner (derived). With the orchestrator-edit failure, which no earlier check saw either, the runner caught 6 (4.5%, derived).

Nine cases were traced to their cause: the 5 misses, the orchestrator-edit case, and three that looked like misses at first. The table says, for each, what went wrong, what the implementer's report said about tests, and which part of the stronger check in section 1 would catch it. The check as specified catches none of them: every report counted more than zero tests. One more case the implementer reported itself, with 7 failing tests and no full-suite run, appeared in the final recompute. It is not a miss, so it is not traced here.

| Task | Cause | Implementer report | Stronger check that catches it |
|---|---|---|---|
| wf-active-in-store | Ran touched files only; the spec said to skip the full suite | Touched-file green | a + c |
| park-dirty-work | Ran touched files only; the change calls a git command the test fake lacks | Touched-file green | a + c |
| wf-guard-override | Ran touched files only; untouched hook tests broke | Touched-file green | a + c |
| wf-deploy-guard | Saw failures and called them load flakes | Full suite, 2 failures called flakes | c |
| task-server | Not rebased on main; fails only after merging main | Full-suite green before the merge | b |
| wf-gates-widgets | Orchestrator edited a rule file after the implementer's green run | Full-suite green, accurate at the time | d |
| wf-awareness-edges | Machine load; no defect | Touched-file green | No defect |
| wf-tests-move-core-hooks | Load plus failures the orchestrator judged were not from this change; not checked further | Touched-file green | No defect from the change |
| wf-notes-remove | Implementer stopped with 1 failing test and said so | Failure reported | Implementer disclosed it; the runner's 12 failures in a parallel run were not classified |

Across the 9 reports: 2 claimed an explicit full-suite green, 5 a touched-file green, 1 called its failures flakes, and 1 reported a failure.

## 5. Q2: how often does the reviewer reject?

248 units had a reviewer after the implementer. The first reviewer verdict in each unit counts. Three unclear verdicts were settled by hand: 1 fail and 2 passes. One more was dropped because it ran after the cutoff.

| Split | Units | Rejected | Rate |
|---|--:|--:|--:|
| All | 248 | 36 | 15% |
| Astra-reviewer also run | 122 | 18 | 15% |
| Astra-reviewer not run | 126 | 18 | 14% |
| Security | 31 | 10 | 32% |
| Architecture | 85 | 14 | 16% |
| User-facing | 61 | 8 | 13% |
| Docs | 14 | 2 | 14% |
| Routine | 57 | 2 | 4% |

Whether the orchestrator ran the astra-reviewer is its own judgement of whether the work was critical. Where it judged the work non-critical, the reviewer still rejected 18 of 126 units (14%). This is what part (ii) of freehand-tiered-review would skip, and it is well above 5%. These 18 rejections were not read by hand, so how many were real defects rather than small fixes is unknown.

The other risk splits come from keywords in the task description, a weaker signal. A random sample of 30 was drawn; 29 are still in the recomputed data, and 22 of those matched a hand label (76%, sampled). Of the 3 sampled units the keywords called routine, 2 were not routine by hand (sampled). So the 4% for keyword-routine work is not reliable enough to skip a review on either.

A split by implementer lane is not meaningful. All but 4 of these 248 runs were opus-implementer.

The ledger store gives a second view across all machines: 72 review events (a snapshot taken on 2026-12-07, see section 10), 29 of them "changes required" (40%). On this machine alone: 9 events, 4 rejected. Why this differs from the 15% above was not checked. One possible reason, also unchecked: the store records every review round, including rounds that fix astra-reviewer findings, while the 15% counts only the first reviewer verdict per unit.

## 6. Q3: does the astra-reviewer find anything after a reviewer pass?

In a hand check, 16 of 20 astra-reviewer rejections after a reviewer pass were real blocking defects (80%, sampled, not random).

117 astra-reviewer calls followed a reviewer pass on the same unit. 103 of them rejected the change, 94 with named blocking problems.

Per unit: 104 units in 38 tasks. The astra-reviewer rejected 95 units, 87 with blocking problems. 75 units had a next implementer run, and 70 of those had been rejected.

A rejection is not always a real defect. The other 4 in the hand check were not blocking: only should-fix items, or a problem with the test sandbox. The 20 were not drawn at random. They are the first 20 in unit order as it stood before the final recompute (the list is in `q3_hand_labels.csv`), so early tasks are over-represented: wf-ledger-writes gives 7 of the 20. In that sample, the real defects group as follows (sampled): 7 shell-command parsing errors in one write guard, all from wf-ledger-writes; 7 cases of lost data or a write that hit the wrong task or repo, in store and migration code; 2 ways past a secret check.

The cases cluster by task. Of the 103 rejecting calls, wf-ledger-writes gives 9, wf-repo-identity 7 and retired-backlog-copy 6. Those three tasks give 22 of 103 (derived); the rest come from 32 other tasks (derived). The rejection rate is still high outside them, but the 103 are not independent cases.

## 7. Q3b: does a later astra-reviewer pass find anything new?

Part (i) of freehand-tiered-review keeps one astra-reviewer pass per pull request. That is safe only if a later pass on the same task rarely finds a new defect.

30 tasks had two or more astra-reviewer passes. Those tasks had 101 later passes, 91 of which rejected, 82 with blocking problems. The later passes cluster: 35 of the 101 come from three tasks, wf-ledger-writes 20, wf-repo-identity 8 and retired-backlog-copy 7 (derived). Most later passes review a fix round, and each fix round is a step. Under one pass per pull request, these are the passes that would be dropped.

A random sample of 15 later passes with blocking problems was drawn from the 64 such passes counted before the final recompute; all 15 are still among the 82. The 18 passes the recompute added could not be drawn, and rerunning the draw now picks a different 15. `q3b_hand_labels.csv` records which 15 were read. Read by hand:

- 11 new real defects;
- 2 repeats of a defect the previous pass had named;
- 2 unclear.

Scaled to all 101 later passes, about 60% find a new real defect (estimated: 11/15 × 82/101). This assumes the 19 later passes without blocking problems found none. A sample of 15 is small. At the low end of its 95% range, the estimate is still about 39% (derived: Wilson lower bound of 11/15, 0.480, times 82/101), far above the 10% threshold. Several of the new defects came from the previous round's fixes, so a single pass at the end would see them only if it came after every fix.

Part (ii), skipping the per-step reviewer on non-critical work, fails on Q2: the reviewer rejected 18 of 126 units (14%) the orchestrator judged non-critical.

## 8. Q4: how often does a helper agent fail for a passing reason?

**Claude helper agents, 1,088 runs.** No run clearly failed for a passing reason such as an overload, a server error or a timeout. One run may count: a runner whose transcript holds a full pass report that never reached the orchestrator. It was labelled not a failure, but it is arguably a glitch in the agent harness. Counted, it makes 1 of 1,088 (0.1%, derived), still under 2%.

A scan flagged 17 runs. Two more were added by hand: one from the usage-limit scan and one from the empty-report scan. All 19 were read by hand:

- 4 returned a usage-limit error to the orchestrator;
- 11 were stopped by the orchestrator or the operator: 6 because the parent session ended, 4 stopped on purpose, 1 interrupted;
- 4 were not failures, including the lost report above.

11 transcripts hit the five-hour usage limit. In 3, the run ended there. 8 implementer runs resumed and completed, but 1 of those still returned the limit error as its report. That makes the 4 above. A quick retry does not fix a five-hour limit.

**Empty reports.** 14 of the 1,088 runs returned no usable report:

- 3 were empty;
- 9 held only an error message: 5 because the parent session ended, 4 because of the usage limit;
- 2 held short interim text from runs that were stopped.

All 14 are among the 19 runs read by hand. The lost pass report is one of the 3 empty ones. None of the others failed for a passing reason.

**Codex relaunches.** Of 157 wrapper runs, 22 launched Codex twice or more. 21 were read by hand: 15 invocation errors that a plain retry repeats, 4 transient kills and 2 unclear.

- **Before 2026-12-02**, the wrapper mostly started Codex directly: 120 wrapper runs, 15 relaunches. 14 of them, all from November, hold the 4 transient kills, 8 invocation errors and the 2 unclear. The 15th, on 1 December, was not labelled. It already used codex-run, in a review of codex-run itself.
- **Since 2026-12-02**: 37 wrapper runs, 7 relaunches, all invocation errors. In 3, codex-run found no prompt file. In 4, the worktree hook refused the launch command as too complex to verify.

So relaunches did not stop when codex-run arrived; only the transient kills did. Two bounds follow for the period before 2026-12-02, on different denominators:

- **Lower:** at least 4 of 120 wrapper runs (3.3%, derived) needed a retry for a passing reason.
- **Upper:** 18 of 127 direct Codex sessions never completed (14%, derived).

Both bounds are above 2%.

**Codex since 2026-12-02.** All 37 codex-run runs completed with exit code 0. 37 is a small sample: with 0 failures in 37, the true rate could still be up to about 8% (95% upper bound, derived).

In the current setup, failures a retry would fix are 0 of 1,088 Claude runs (at most 1) and 0 of 37 Codex runs, below the 2% threshold. The codex-run change appears to have ended the Codex kills, but not the relaunches after invocation errors, which a retry would not fix. The Codex sample cannot yet rule out a rate above 2%, so revisit if kills return.

## 9. Limits of the data

- **One machine.** Only this machine's transcripts were read. The ledger store review events are the only data from other machines.
- **Short window.** 2026-11-19 to the cutoff on 2026-12-07.
- **No weaker-lane data.** Every implementer run was opus-implementer or astra-implementer. There is no sol-implementer data, so the audit cannot say whether the weaker lane needs more checks.
- **No Neon data.** The freehand-tiered-review goal names Neon work (gemini-4-neon), but no implementer run in the data used that lane.
- **Thresholds after data.** The thresholds were set after the first pass over the data, and some were revised after review.
- **Conditions fitted to the cases.** The stronger-check conditions a to d were written from the 9 Q1 cases, so they cannot be tested on those cases.
- **Clustering.** Units within one task are not independent. Three tasks give 22 of the 103 rejecting calls in Q3 and 35 of the 101 later passes in Q3b.
- **What was read by hand.** Q1: the 46 runner fails and the 3 zero-test reports, not the other 83 first runner reports. Q2: not the 18 rejections without an astra-reviewer. Q4: the 19 flagged Claude runs and 21 of 22 Codex relaunches.
- **How the samples were drawn.** Q2 risk labels: 30 random with seed 11, before the final recompute; 29 still in it. Q3b: 15 random with seed 5 from the 64 later passes with blocking problems counted before the final recompute; all 15 still among the 82. Q3: the first 20 in unit order, not random. Codex relaunches before 2026-12-02: 14 of 15, not random: the cases read in the order a script printed them, plus 2 named in a wrapper's own text. Codex relaunches since 2026-12-02: all 7.
- **Unit boundaries.** A unit ends at the next implementer run. A runner or reviewer call started for another reason can fall into a unit.

## 10. How to reproduce

Only someone on this machine with this task's evidence folder can rerun the audit. The folder, `.claude/evidence/`, is not committed, and the scripts read this machine's Claude transcripts and ledger store. From the worktree root:

```sh
python3 -I .claude/evidence/audit.py csv
```

This writes the CSV files for the four questions into the evidence folder. `extract.py` reads the transcripts and holds the cutoff. `session_counts.py`, `q2_recompute.py`, `q3_counts.py`, `q3b.py`, `usage_limit_scan.py` and `empty_reports.py` compute the follow-up counts. The files ending in `_hand_labels.csv`, plus `q1_causes.csv` and `q4_codex_labels.csv`, hold the hand labels.

Four scripts have no cutoff: `astra_wrappers.py`, `astra_launches.py`, `codex_sessions.py` and `probe_store.py`. Their counts, 157 wrapper runs, 22 relaunches, 164 Codex sessions and 72 store events, are a snapshot taken on 2026-12-07 during the audit. A rerun counts everything up to the moment it runs, so it will give higher numbers.

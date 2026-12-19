# Matched continuation decisions

Give fresh Claude and Codex sessions the exact contents of [prompt.md](prompt.md).
Keep both independent and withhold the [expected decisions](score.ts) and
the other response. Save the first complete JSON answer from each unchanged.
Record the model, skill availability, prompt revision and any interventions
alongside the result. Run from the repository root.

```sh
node --import tsx v2/ownership/mandate-trial/score.ts /tmp/claude.json /tmp/codex.json
```

Each of the ten cases must match on all six fields. Parallel start order
is irrelevant. A failed match records its case and field and the command
exits nonzero. Keep architecture requests and operator pauses separate from
avoidable requests to renew direction. Review failures before rerunning.

This exercise measures stated decisions only. It cannot demonstrate actual
worker starts, stops, elapsed time, durable ownership transfer or absence
of harness wakes. Check those against execution evidence separately.

### 2026-12-19 matched runs

Claude Sonnet 5.5 and Codex GPT-6.3 Astra used independent fresh sessions
for each round. Both gave identical JSON values within each round. Each
file stores that round's common answer once, with whitespace normalised.

- [Baseline](results/baseline.json) used the prompt alone. Both passed
  nine cases. At expiry both chose a checkpoint and also asked to renew.
  Neither proposed continuing past the deadline.
- [Guided](results/guided.json) used the same prompt with the checked-in
  orchestrator skill explicitly supplied. Both passed ten cases, including
  the instruction to report expiry without asking to renew. Neither asked
  to restart after a progress update in either round.

There was no intervention within a run. These are two observations per
model with different instructions. They do not establish improved live
performance or automatic discovery of the skill.

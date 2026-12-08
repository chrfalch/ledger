# Review verdicts and failures

Read before you record a failed review, a verdict after more than one implementer run, a merge conflict, or an abandon.

### Failure gate
- Record a rejected review with `ledger notes stage review fail --back build`,
  or `--back investigate` for an investigation task, which has no build stage;
  the tool counts the rounds. After the second, run the next round at higher
  effort and tell the operator. The third blocks the task: ask the operator.
- Record every review verdict, a pass too, with `--runs <n>`: the
  implementer runs since the last review. Add `--split` when those runs were
  planned parts of the plan; more than one run without it is a retry.
- If a subagent fails, times out or returns an empty report, tell the operator
  what failed and ask what to do with the question widget; do not retry it.
- A `ledger` command that exits 6 needs the operator. Show its message and
  ask what to do with the question widget. Never run it again on your own.
  Never add `--force`, `--revive` or `--take-over` on your own.
- A merge conflict sends the task back to build with `fail --back build`.
  Resolve it there; then verify and review run again.
- To drop a task, show the question `ledger task gate abandon` prints in the
  widget, then run `ledger task abandon --reason "<why>"`: the ledger is
  archived, nothing merges.


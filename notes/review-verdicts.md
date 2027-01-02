# Review verdicts and failures

Read before you send back a rejected review, on a merge conflict, or before you drop work.

### Failure gate
- A rejected review sends the work back to build, or back to the investigation
  when there is nothing to build. Count the rounds. After the second, run the
  next round at higher effort and tell the operator. After the third, stop and
  ask the operator.
- If a subagent fails, times out or returns an empty report, tell the operator
  what failed and ask what to do with the question widget; do not retry it.
- A `ledger` command that exits 6 needs the operator. Show its message and
  ask what to do with the question widget. Never run it again on your own, and
  never add `--force` on your own.
- A merge conflict sends the work back to build. Resolve it there; then verify
  and review run again.
- To drop work, ask the operator first. Then mark its Ledger task, if it has
  one, as Abandoned and say why. Nothing merges.

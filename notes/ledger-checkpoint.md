# Saving the state of the work

Read when you save the state of the work, or when the operator asks to stop or clear.

### Checkpoint gate
- Save at every pipeline boundary. The boundaries are after plan approval, after
  red tests, after each implementer report and after each review verdict.
- Save the goal, the status of each plan step, reports, open questions, worktree,
  branch and next step. Save each decision with its reason as you make it.
- Work with a Ledger task: report the progress on the task, and keep decisions
  and context in its description. The `ledger-everywhere` skill says how.
  Save an operator decision with `ledger-v2 --space SPACE save-decision TASK TEXT`.
- Work without one: write it to one file in the worktree's `.claude/evidence/`
  and name that file in your reply. Never commit it.
- Keep long reports and logs there, not in the scratchpad.
- A fact still true next week goes in a rule file or auto memory.
- After each review verdict with work left, a rejected verdict too, save and
  continue.
- **Clear point.** When the operator asks to stop or clear, save first. Then
  tell them to type `/clear`, and after it `go` with the task link or the file.

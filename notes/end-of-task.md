# End of a task

Read before a merge, goal, retro or finalize question, or before you retire or archive a task.

- **Merge.** When the PR check says a task's checks and review passed, ask
  the question `ledger task gate merge` prints. Merge only on "Merge now":
  merge the PR, run `ledger task done <slug>`, then follow End of task.
- **Goal met.** A task with no PR is done only when the operator answers
  "Goal met". When its last stage passes, or the operator calls it
  finished, ask the question `ledger task gate goal` prints. On "Goal met",
  run `ledger task done`, then follow End of task.
- **End of task.** When a task becomes done, look back. Did the
  operator correct you, did a decision change the workflow, or was a mistake
  costly? If so, ask the question
  `ledger task gate retro --lesson "<label> — <description>"` prints, with at
  most three lessons. Saving nothing is a normal result. Save each ticked
  lesson to auto memory, or to a rule file; never to the ledger.
  Then always ask the questions `ledger task gate finalize` prints, in one
  widget. Each chosen option is the operator's approval to run it; Keep
  retires nothing.
  1. Run `/ledger:retire <slug> --dry-run` for each ticked retire. Stop on any
     problem it names, and say what is missing. Ask before you discard any
     change.
  2. `ExitWorktree` with `keep`, if a retire removes this session's worktree.
  3. Retire each ticked task with `/ledger:retire <slug>`, this task first;
     never with a raw `ledger task retire` in Bash. Send any printed wake line.
  4. Start the next task, if ticked.

  Retiring a child updates the parent ledger. Write its `## Report` first.
  A child retires, sends any printed wake line and stops; it starts no
  sibling and finalizes no parent. No parent and no child left: say the tree
  is done.
- Never commit a ledger.

### Archiving a ledger
Never pass `--force`. Retire a parent
task only after all its child tasks are retired. Never remove or delete a
worktree whose ledger is unarchived. Archive the ledger unchanged.


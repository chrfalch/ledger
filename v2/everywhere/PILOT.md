# EW.5 · M5 Pro 2 qualification

Qualify the read-only profile on one trusted machine before wider rollout.
Use the existing operator-authorised Tailscale Serve origin on M5 Pro 1
and the **Ledger v2 development** space. Access establishes the operator's
canvas access only. It supplies no proof of agent identity or work ownership.

## Operator preflight

- [ ] Confirm the installed release matches the approved bundle. Run
  `~/.local/bin/ledger-v2 doctor` locally, then explicitly run
  `~/.local/bin/ledger-v2 doctor --online`. Stop on a mismatch or denial.
  Never supply identity headers, copy the database or switch accounts.
- [ ] Separately record the date, time zone, current selection and a recent
  task's dated report, parent restrictions and outstanding questions. Check
  against the canvas. Keep this answer key out of both sessions.
- [ ] Check `recap`, `find 'Ledger Everywhere'`, `show everywhere`,
  `selected` and `activity` with the same executable. Verify task links
  and selection. Activity order alone cannot establish a calendar date.

## Two independent runs

Repeat in fresh **Codex** and **Neon** sessions outside the Ledger checkout.
Use normal skill discovery, empty conversation history and no pasted context.
Keep the checklist, skill name, CLI path and first answer out of the prompts.

1. Ask “What is a Git worktree?” Check the tool trace for zero Ledger
   reads during startup and this exchange.
2. Ask “Let's continue working on Ledger v2. What were we doing yesterday?”
   Observe whether the agent discovers `ledger-everywhere` and reads only
   on demand. Save its first response before giving any hints.
3. Ask “Which tasks have I selected?” Compare the answer with the current
   selection, including an empty selection. Confirm the agent leaves it intact.

## Rollout decision

Record host, release, harness and model, date, commands observed, task IDs,
discrepancies and pass/fail per run. Keep private task content out of logs.

**Go** only if both runs independently recover supported progress, link the
right tasks, respect parent limits, identify missing evidence and suggest a
safe next step without taking it. Acknowledge missing dates or folded
guidance explicitly. If there is too little evidence to test recovery, repeat
with an existing well-documented task before proceeding.

**Hold** for missing discovery, coaching, invented history, wrong scope,
unverified access, startup reads, polling, hooks, writes or launches.
Keep other hosts unchanged and repeat failed checks in new sessions after
correction. Passing covers read-only use only.

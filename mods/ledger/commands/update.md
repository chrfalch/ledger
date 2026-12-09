---
description: Write the latest results to this task's ledger
---

If `ledger show` succeeds in the current working directory, this session is
in a task worktree, and that is its ledger. Update it:

1. Read the ledger with `ledger show` in this session's folder. Change it with
   one `ledger notes batch` call that holds every item of this update. It
   reads a JSON array on stdin. Each item is the words of one notes command
   after `ledger notes`, such as `["step", "2", "--status", "green"]`. It
   writes all the items, or none when one is wrong. Run `ledger notes stage`
   and `ledger notes label` on their own: a batch cannot hold them.
   `ledger notes --help` lists the commands. Never edit the files of the
   ledger store.

   ```sh
   ledger notes batch <<'EOF'
   [
     ["step", "2", "--status", "green"],
     ["report", "--step", "2", "--file", ".claude/evidence/step-2.txt"],
     ["decide", "Keep files", "--because", "they are simple", "--tag", "observed"],
     ["next", "Review step 2 with reviewer, medium effort"]
   ]
   EOF
   ```

   The quotes around `'EOF'` keep the shell from changing the JSON.
2. Write facts, not narrative. Each fact is an item of the batch, shown here
   as its command:
   - the status of each plan step: `ledger notes step <n> --status <status>`;
   - each subagent's structured report, not its transcript: save it under
     `.claude/evidence/` in the worktree, then
     `ledger notes report --step <n> --file <path>`;
   - each decision, with its reason:
     `ledger notes decide "<decision>" --because "<reason>" --tag <tag>`;
   - the exact next step: `ledger notes next "<one action>"`.
   Add plan steps, constraints, questions and notes with
   `ledger notes plan add`, `constraint`, `question` and `note`.
3. Roll each finished step into one line:
   `ledger notes step <n> --note "<one line>"`. Keep the ledger under about 4k
   tokens.
4. Write one line saying the ledger is updated. Then, if a review verdict just
   came in and work remains, a rejected verdict included, continue with the
   next step. After the last review verdict, accept the work and finish. Leave
   the last line of your reply for the size advice, if any.

If `ledger show` fails, there is no ledger: create nothing. Tell the operator to use
`/ledger:task <what the task is>`. This command only saves an open task.

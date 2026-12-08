---
description: Write the latest results to this task's ledger, then clear the session
---

The ledger hook replaces the operator's argument with one line:

```
$ARGUMENTS
```

If the line is `ledger: none`, this session's folder no longer exists, so
there is no ledger to update. Write nothing and create nothing. Reply with one
line: there was no ledger to update, and the session clears automatically
after this turn. Stop there.

If the line starts with `needs-operator:`, the ledger lookup of this session
stopped until a person acts; it exited 6. The session does not clear. Change
no files and skip the rest of this command. Do not run `/ledger:close` again,
and do not add `--force`, `--revive` or `--take-over`: only a person can clear
the cause. Put the line's text in your reply, and ask the operator with
AskUserQuestion what to do. Name this session's folder and the cause. Give two options, neither marked
"(Recommended)", so that no one answers in the operator's place:

1. "I fixed it", described as the operator having done what the text asks.
   If picked, ask the operator to type `/ledger:close` again. Only the
   operator can start it.
2. "Stop", described as changing nothing. If picked, say that nothing
   changed.

Otherwise the line is `ledger: <task>`, the task as `ledger notes --task`
takes it. Update that task's ledger. `<task>` below is that value. It
exists: the command checked that before this prompt ran. Do not start a
task.

1. Read the ledger with `ledger show` in this session's folder. Change it with
   one `ledger notes batch --task <task>` call that holds every item, given
   as a JSON array on stdin in a `<<'EOF'` heredoc. Each item is the words of
   one notes command after `ledger notes`, such as
   `["step", "2", "--status", "green"]`, without `--task`. Run
   `ledger notes stage` and `ledger notes label` on their own, with
   `--task <task>`: a batch cannot hold them. `ledger notes --help` lists
   the commands. Never edit the files of the ledger store.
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
4. End your reply with one line saying the ledger is updated and the session
   clears automatically after this turn. Do not ask the operator to run
   `/clear`.

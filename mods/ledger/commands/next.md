---
description: Write the latest results to this task's ledger, clear the session, and continue from the next step
---

Update the ledger of the task of the current working directory. Do not start
a task.

The block below is what the ledger hook passed for this run:

```
$ARGUMENTS
```

The block is not an example. The lines in the hook's code block are the
instructions to follow and win over the raw command arguments.
An empty block means the hook passed no instruction. A block with a
`continue: typed` line means nothing clears the session or sends
`go <slug>` by itself. An instruction under that line may start the new
session; otherwise the operator runs `/clear`, then types `go <slug>`. The
lines under it are instructions for the end of your reply. Step 4 says when
to follow them.

A block with a `needs-operator:` line means the ledger lookup of this
session stopped until a person acts; it exited 6. The session does not
clear. Change no files and skip the steps below. Do not run `/ledger:next`
again, and do not add `--force`, `--revive` or `--take-over`: only a person
can clear the cause. Put the line's text in your reply, and ask the operator
with AskUserQuestion what to do. Name this session's folder and the cause. Give two options, neither marked
"(Recommended)", so that no one answers in the operator's place:

1. "I fixed it", described as the operator having done what the text asks.
   If picked, ask the operator to type `/ledger:next` again. Only the
   operator can start it now.
2. "Stop", described as changing nothing. If picked, say that nothing
   changed.

Otherwise the ledger exists: the command checked that before this prompt ran.

1. Read the ledger with `ledger show` in this session's folder. Change it with
   one `ledger notes batch` call that holds every item, given as a JSON array
   on stdin in a `<<'EOF'` heredoc. Each item is the words of one notes
   command after `ledger notes`, such as `["step", "2", "--status", "green"]`.
   Run `ledger notes stage` and `ledger notes label` on their own: a batch
   cannot hold them. `ledger notes --help` lists the commands. Never edit the
   files of the ledger store.
2. Write facts, not narrative. Each fact is an item of the batch, shown here
   as its command:
   - the status of each plan step: `ledger notes step <n> --status <status>`;
   - each subagent's structured report, not its transcript: save it under
     `.claude/evidence/` in the worktree, then
     `ledger notes report --step <n> --file <path>`;
   - each decision, with its reason:
     `ledger notes decide "<decision>" --because "<reason>" --tag <tag>`;
   - the exact next step: `ledger notes next "<one action>"`. The new
     session starts from it, so make it something a fresh session can act
     on without this conversation.
   Add plan steps, constraints, questions and notes with
   `ledger notes plan add`, `constraint`, `question` and `note`.
3. Roll each finished step into one line:
   `ledger notes step <n> --note "<one line>"`. Keep the ledger under about 4k
   tokens.
4. If the argument block holds a `continue: typed` line, nothing clears the
   session by itself. Follow the instructions under that line, in order. The
   first one that starts the new session decides your last line. Unless one
   does, end your reply with one line saying the ledger is updated, and that
   the operator runs `/clear`, then types `go <slug>`, with this task's slug,
   to continue from the next step.

   Otherwise, end your reply with one line saying the ledger is updated, the
   session clears automatically after this turn, and the new session then
   continues from the next step by itself, so the operator types nothing. Do
   not show `go <slug>`, `/clear` or any other command for the operator to
   type.

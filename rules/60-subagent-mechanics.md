## Subagent mechanics

Before you set thinking options or `max_tokens` on a subagent, or change a Codex
wrapper, read `~/.claude/notes/subagent-mechanics.md`.
<!-- needs: codex, codex-runner -->
- Every Codex run goes through a wrapper agent. The orchestrator never runs `codex exec` or `codex review` itself, not even in the background.
<!-- /needs -->
<!-- needs: gpt-6.3-astra -->
- ⚠ Astra: never `--approve-for-me`, `-a never`,
  `--dangerously-bypass-approvals-and-sandbox` or `approval_policy = "never"`.
<!-- /needs -->
<!-- needs: codex -->
- Parallel Codex implementers use `isolation: 'worktree'`.
<!-- /needs -->
<!-- needs: t3 -->
- A delegated T3 task wakes you with its report. A thread you launch does not,
  so launch it with `notifyOnCompletion`, and put your thread ID in its brief for
  reports and questions. Then end your turn, say what you wait for, never poll.
<!-- /needs -->

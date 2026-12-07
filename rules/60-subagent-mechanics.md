## Subagent mechanics

- Claude models run via the Agent/Workflow model parameter with `effort` per
  delegation. `max_tokens` caps thinking plus response.
<!-- needs: opus-5.5 -->
- opus-5.5: thinking always on; `thinking: disabled` → 400 at any effort.
<!-- /needs -->
<!-- needs: sonnet-5.5 -->
- sonnet-5.5: thinking always on; `thinking: disabled` → 400 at any effort.
<!-- /needs -->
<!-- needs: haiku-5.5 -->
- haiku-5.5: `thinking: disabled` → 400 only at xhigh/max.
<!-- /needs -->
<!-- needs: fable-5.2 -->
- fable-5.2: adaptive thinking is always on; `thinking` set to enabled or
  disabled → 400. Forced tool use (`tool_choice` any or tool) → 400. Only Fable
  5.2 and Mythos 5.2 can read its thinking blocks.
<!-- /needs -->
<!-- needs: codex -->
- OpenAI models run only through the Codex CLI (`codex exec` / `codex review`).
  `~/.codex/config.toml` sets its own default model, which can be any model. Always
  pass `-m` explicitly to `codex exec`: `-m gpt-6.2-sol`, or `-m gpt-6.2-astra`.
  Never rely on the config default. Reasoning effort is a config override, not a
  flag: `-c model_reasoning_effort=high|xhigh|max`. Codex also accepts `ultra`,
  which spawns subagents; never use it in a wrapper. `codex review` accepts
  neither `-m` nor `-s`; set its model with `-c model="gpt-6.2-astra"`.
<!-- /needs -->
<!-- needs: gpt-6.2-sol -->
- On `model_not_found`, upgrade with `brew upgrade codex`.
<!-- /needs -->
<!-- needs: gpt-6.2-astra -->
- ⚠ Astra: `approval_policy = "on-request"`, set globally in `~/.codex/config.toml`.
  Never `--approve-for-me`, `-a never`, `--dangerously-bypass-approvals-and-sandbox`
  or `approval_policy = "never"`. Reviews `-s read-only`. Log tool results with a
  `post_tool_use` hook.
<!-- /needs -->
<!-- needs: codex, codex-runner -->
- Every Codex run goes through a wrapper agent. The orchestrator never runs `codex exec` or `codex review` itself, not even in the background.
<!-- /needs -->
<!-- needs: codex -->
- Inside a wrapper, a Codex run can exceed Bash's 10-minute foreground limit. The
  wrapper starts Codex with `codex-run start`, which runs Codex apart from the
  wrapper's shell and returns at once. It then calls `codex-run wait` in the
  foreground, again and again while the run is still going. The wrapper never
  returns before Codex ends. When the state is `failed` or `killed`, the wrapper
  reports blocked, with the output tail that `codex-run wait` printed. Each
  wrapper agent file gives the wait steps.
<!-- /needs -->
<!-- needs: codex -->
- Parallel Codex implementers use `isolation: 'worktree'`.
<!-- /needs -->
<!-- needs: codex -->
- Workflow budgets count Claude tokens only. Sol and Luna are plan-covered; track Astra spend via
  Codex thread metadata (`model` / `reasoningEffort`) until the plan allowance is
  confirmed.
<!-- /needs -->
<!-- needs: antigravity, gemini-4-neon, t3 -->
- Gemini runs only through T3's `delegate_task`, never a CLI from Bash.
- Always pass `providerInstanceId: "antigravity"` and `model: "gemini-4-neon"`.
  Never rely on a default model.
- Effort maps to `thought_level`: medium→medium, high→high, max→xhigh.
- Use `runtimeMode: "auto"`. Gemini then runs commands without asking, in a
  sandbox: no network, and no writes outside its work folders. It fits code
  changes and tests.
- Work that needs the network or an Xcode build needs
  `runtimeMode: "full-access"`. Use it only when the operator says so for
  that task.
- Never `approval-required` or `auto-accept-edits`: each shell command then
  pauses for the operator.
- Put the task's worktree path and the whole delegation contract in `task`.
  The child has no history.
- Follow the delegate's `next`. Do not poll.
<!-- /needs -->
<!-- needs: t3 -->
- In T3, start the children of a parent task only with `/ledger:go <parent>`.
  Never start a child by hand with `ledger go` and `t3_thread_launch`: that
  child cannot send its questions to you, and a hook refuses the launch.
- After the children start, end your turn. A child's question or its retire
  starts your next turn. Never poll for children with `t3_thread_wait` or
  `t3_pending_request`: a message from a child waits until your turn ends.
<!-- /needs -->

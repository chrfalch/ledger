# Subagent mechanics

Read before you set thinking options or `max_tokens` on a subagent, or change a Codex wrapper.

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
  pass `-m` explicitly to `codex exec`: `-m gpt-6.2-sol`, or `-m gpt-6.3-astra`.
  Never rely on the config default. Reasoning effort is a config override, not a
  flag: `-c model_reasoning_effort=high|xhigh|max`. Codex also accepts `ultra`,
  which spawns subagents; never use it in a wrapper. `codex review` accepts
  neither `-m` nor `-s`; set its model with `-c model="gpt-6.3-astra"`.
<!-- /needs -->
<!-- needs: gpt-6.2-sol -->
- On `model_not_found`, upgrade with `brew upgrade codex`.
<!-- /needs -->
<!-- needs: gpt-6.3-astra -->
- ⚠ Astra: `approval_policy = "on-request"`, set globally in `~/.codex/config.toml`.
  Never `--approve-for-me`, `-a never`, `--dangerously-bypass-approvals-and-sandbox`
  or `approval_policy = "never"`. Reviews `-s read-only`. Log tool results with a
  `post_tool_use` hook.
<!-- /needs -->
<!-- needs: codex, codex-runner -->
- Every Codex run goes through a wrapper agent. The orchestrator never runs `codex exec` or `codex review` itself, not even in the background.
<!-- /needs -->
<!-- needs: codex -->
- A wrapper starts Codex with `codex-run start`, calls `codex-run wait` until the
  run ends, and reports `failed` or `killed` as blocked; the steps are in
  `~/.claude/notes/codex-wait.md`.
- Parallel Codex implementers use `isolation: 'worktree'`.
- Workflow budgets count Claude tokens only. Sol and Luna are plan-covered; track Astra spend via
  Codex thread metadata (`model` / `reasoningEffort`) until the plan allowance is
  confirmed.
<!-- /needs -->

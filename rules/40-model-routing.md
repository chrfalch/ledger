## Model routing

Before routing work these lanes do not cover, read `~/.claude/notes/model-routing.md`.

- For anything that ships: intelligence > taste > cost.
- Effort: medium routine, high hard, xhigh/max difficult or taste-critical.
- Implementation:
<!-- needs: gpt-6.2-sol, sol-implementer -->
  - Volume work (migrations, codemods, test scaffolding, bulk renames) → `sol-implementer`.
    Needs high reasoning → not volume.
<!-- /needs -->
<!-- needs: opus-implementer -->
  - Judged or taste work (features, user-facing, API design) → `opus-implementer`.
<!-- /needs -->
<!-- needs: fable-5.2, fable-implementer -->
  - The hardest judged or taste work, chosen at planning → `fable-implementer`
    (xhigh/max).
<!-- /needs -->
<!-- needs: gpt-6.3-astra, astra-implementer -->
  - Hard, crisply specified work with no taste → `astra-implementer`. In doubt, Opus.
<!-- /needs -->
  - Untrusted input → opus-5.5 only. Ambiguous spec → nobody until resolved.
<!-- needs: runner, researcher -->
- Errors → `runner` first; `researcher` when their cause is not obvious.
<!-- /needs -->
<!-- needs: codex-runner, gpt-6.2-sol -->
- Deep investigation with a self-contained brief → `codex-runner`.
<!-- /needs -->
- Usage-pace line → read `~/.claude/notes/usage-pace.md`.
<!-- needs: gemini-4-neon, opus-implementer, opus-5.5, t3 -->
- Neon request or recorded Neon switch → read `~/.claude/notes/gemini.md`.
<!-- /needs -->
<!-- needs: gemini-4-neon, researcher, t3 -->
- Low-level planning question → read `~/.claude/notes/gemini.md`.
<!-- /needs -->

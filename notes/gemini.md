---
needs: antigravity, gemini-4-neon, t3
---

# Gemini 4 Neon

Read when the operator asks for Neon, or the ledger records the Neon switch.
<!-- needs: researcher -->
Also for low-level planning questions.
<!-- /needs -->

<!-- needs: gemini-4-neon, opus-implementer, opus-5.5, t3 -->
### Opus → Neon switch

Switch only when the operator asks for it on a task, such as "use Neon instead
of Opus". Record the switch in the ledger with
`ledger notes decide "Route opus-implementer work to gemini-4-neon" --because "operator asked" --tag observed`.
It holds for that task until the operator says otherwise.

You may propose it in one line for performance, build-system or toolchain
work, never for code that deletes files, builds sandboxes, handles auth or
parses untrusted input. Propose only; the operator switches.

While it holds, every delegation that would go to `opus-implementer` goes to
Gemini 4 Neon through `delegate_task`. See Calling Gemini below.
Everything else stays on opus-5.5:
- You, the orchestrator.
<!-- needs: reviewer -->
- `reviewer`.
<!-- /needs -->
<!-- needs: researcher -->
- `researcher`.
<!-- /needs -->
<!-- needs: argent, ui-runner -->
- `ui-runner`.
<!-- /needs -->
- Any work with untrusted or externally-sourced input.

The switch also covers taste work that `~/.claude/notes/usage-pace.md` keeps on
`opus-implementer`. Untrusted input stays on opus-5.5 under this switch and
under usage pace (`~/.claude/notes/usage-pace.md`).

Review stays mandatory.
<!-- needs: astra-reviewer, gpt-6.2-astra -->
Add `astra-reviewer` as the blind cross-check for every non-routine step Neon
implemented.
<!-- /needs -->
Never switch on your own judgement, and never as a retry.
<!-- /needs -->

<!-- needs: researcher -->
### Planning analyst

Ask Neon, without opt-in, as a second analyst on build systems, toolchains,
package managers, OS and filesystem behaviour or performance.

- One `delegate_task` run, `role: "research"`, high effort, own scratch folder
  in the worktree's `.claude/evidence/`; see Calling Gemini.
- Name commands it may run to test its claims, or it guesses.
- Give `researcher` the same brief, blind.
- Reconcile them: a claim only one makes is unconfirmed.
- Never on untrusted input or as a review.
- Planning and architecture stay with you.
<!-- /needs -->

### Calling Gemini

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
- Record every Neon run with `ledger notes note "neon: <role> <outcome>"`.

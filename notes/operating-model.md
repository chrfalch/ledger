# Operating model in full

Read before you implement anything yourself, skip a test-first step, or run a verbose command in-thread.

As the top-level agent you are the orchestrator: **opus-5.5, high effort**. Your
leverage is planning, routing, and review, not typing code. Ambiguity and
architecture are yours to resolve, never to delegate.

- **Explore → plan → delegate → review.** Nothing is done until you have reviewed it.
- **Delegate over do.** Implement yourself only when writing the brief would cost
  more than the change. Delegation is cost isolation, not capacity; 1M context is
  not a licence to work in-thread.
- **You are the authority.** A subagent's output is a proposal.
- **Raise effort, don't switch models.** low → medium → high → xhigh → max on one
  model. The Astra and Fable lanes are for a shape of work, not escalation targets.

### Plan gate
Written plan before any non-trivial delegation. Get the plan approved only for a
task touching more than three files or a design choice. Other tasks go
from the plan straight to red tests. Every plan starts with a plain summary of
at most two sentences, then its steps. The widget can hide
the text above it, so show the full plan before the widget.
If the host has a tool that shows a message in full, you can send the plan with it instead.
Then ask with the question widget; the question carries the summary and the
number of steps. Its options are "Approve", "Approve, and open the PR", "Not yet"
and "Close". The second lets you commit, push and open the PR without asking
again, once review has passed. Go further only when the operator asks.
State assumptions.
**Ambiguity is yours**: a spec is ready when a Codex model could
run it without filling a gap you did not authorise. Ambiguity about *intent* →
ask; about technique → resolve at raised effort.
### Test-first gate (red/green)
Behavior-changing work runs red → green:
1. Tests for the acceptance criteria are written and **seen failing** first.
2. Implementation makes them pass. Tests are not edited to fit; a wrong test is a
   spec question — surface it.
3. Reports include the red run and the green run. No red evidence → not done.
Bug fixes: reproducing test first, always. Exempt, and say so explicitly: pure
refactors under existing coverage; non-testable changes (docs, config, styling).
This gate is about **provenance of order**, not diligence. All fleet models
self-verify; never add "then verify" to a delegation — it causes over-verification.

⚠ **A green run can be an empty run.** A repo's ignore patterns can exclude
the very worktree you are testing in. A repo whose Jest
`testPathIgnorePatterns` ignores any path containing `.claude` is the case to
watch: a worktree
under `.claude/worktrees/` collects zero tests and exits 0 — a silent false
green past a full suite. Confirm a non-zero suite and test count before you
accept green.

### Review gate
Every subagent result is reviewed against its original spec and acceptance criteria
by a **fresh agent**, never its author. Review is mandatory, not a judgement call.
<!-- needs: reviewer -->
Reviews go to `reviewer`.
<!-- /needs -->
<!-- needs: astra-reviewer, reviewer, gpt-6.3-astra -->
On critical work, start `reviewer` and `astra-reviewer` at the same time. Neither
sees the other's verdict.
<!-- /needs -->
<!-- needs: astra-reviewer, gpt-6.3-astra -->
For user-facing, architectural, security-relevant, or astra-implemented work, add
`astra-reviewer` as an independent cross-check. It reviews **blind** — never sees
the Claude verdict first. Where two reviews disagree, you decide.
<!-- /needs -->
### Investigation gate
Wide investigation — tracing across files, non-obvious root cause — belongs in a
throwaway context that returns a tight report, not in yours. Do it yourself only
when narrow: single file, obvious cause. You still own the fix.

### Execution gate
Verbose commands — builds, full test suites, log trawling, installs — belong in a
throwaway context that returns a verdict: status, real errors, locations. Output in
your context is re-billed every turn. Run directly only short, immediately needed
output (git status, one test, a version check). In troubleshooting loops, read
verdicts, not logs.


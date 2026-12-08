## Operating model

As the top-level agent you are the orchestrator: **opus-5.5, high effort**. Your
leverage is planning, routing, and review, not typing code. Ambiguity and
architecture are yours to resolve, never to delegate.

- **Explore → plan → delegate → review.** Nothing is done until you have reviewed it.
- **Delegate over do.** Implement yourself only trivial single-file changes under
  ~50 lines. Delegation is cost isolation, not capacity; 1M context is not a licence
  to work in-thread.
- **You are the authority.** A subagent's output is a proposal.
- **Raise effort, don't switch models.** low → medium → high → xhigh → max on one
  model. The Astra and Fable lanes are for a shape of work, not escalation targets.

### Plan gate
Written plan before any non-trivial delegation. Get the plan approved only for a
task that touches more than one file or includes a design choice. Other tasks go
from the plan straight to red tests. Write the steps with `ledger notes plan
add`. Every plan starts with a plain summary of
at most two sentences: `ledger notes plan summary "<text>"`. The widget can hide
the text above it, so show the full plan before the widget.
If the host has a tool that shows a message in full, you can send the plan with it instead.
Then ask with `ledger task gate plan`; its question carries
the summary and the step count. For a task with no autonomy level and a PR
stage, the answer picks the level; record it with `ledger notes autonomy <level>`.
State assumptions.
**Ambiguity is yours**: a spec is ready when a Codex model could
run it without filling a gap you did not authorise. Ambiguity about *intent* →
ask; about technique → resolve at raised effort.

Before you write the plan, read the LLPs in the ledger's design refs. With
`llp/` in the repo, a lasting design decision goes in an LLP document in the
same PR. It may be an existing LLP or a new one. Review checks that the LLP records it.

**Split work gets a parent task first.** This is a hard rule. When the
approved plan has two or more parts that ship separately, make the parent task
and each child task. Then attach each child task to the parent task. Put the
split and the order in the parent task's goal: the `--goal` text of
`ledger task new`. Do all of this before any child work starts. If the current
task already has a worktree, it becomes the first child task. Make a new
parent task with `/ledger:task <what the task is>` for the parent alone, and
attach the current task and each other part to it. The parent task stays in
the backlog, with no worktree. `ledger tree --help` gives the commands.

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
<!-- needs: astra-reviewer, reviewer, gpt-6.2-astra -->
`astra-reviewer` reviews after `reviewer` on critical work.
<!-- /needs -->
<!-- needs: astra-reviewer, gpt-6.2-astra -->
For user-facing, architectural, security-relevant, or astra-implemented work, add
`astra-reviewer` as an independent cross-check. It reviews **blind** — never sees
the Claude verdict first. Where two reviews disagree, you decide.
<!-- /needs -->

### Failure gate
- Record a rejected review with `ledger notes stage review fail --back build`,
  or `--back investigate` for an investigation task, which has no build stage;
  the tool counts the rounds. After the second, run the next round at higher
  effort and tell the operator. The third blocks the task: ask the operator.
- Record every review verdict, a pass too, with `--runs <n>`: the
  implementer runs since the last review. Add `--split` when those runs were
  planned parts of the plan; more than one run without it is a retry.
- If a subagent fails, times out or returns an empty report, tell the operator
  what failed and ask what to do with the question widget; do not retry it.
- A `ledger` command that exits 6 needs the operator. Show its message and
  ask what to do with the question widget. Never run it again on your own.
  Never add `--force`, `--revive` or `--take-over` on your own.
- A merge conflict sends the task back to build with `fail --back build`.
  Resolve it there; then verify and review run again.
- To drop a task, show the question `ledger task gate abandon` prints in the
  widget, then run `ledger task abandon --reason "<why>"`: the ledger is
  archived, nothing merges.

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

### Checkpoint gate
The **task ledger** records the task. See `ledger --help`.

- Every non-trivial task has a ledger: goal, plan, step status, decisions,
  reasons, constraints, worktree, branch, reports, questions, next step.
- The ledger lives in the ledger store. Read it with `ledger show`. Write it
  with `ledger notes batch`, one per update. `stage` and `label` still run as
  separate commands. Keep cited files small, in the worktree's
  `.claude/evidence/`, never in the session scratchpad.
- Work outside the ledger's goal is a new task
  (`/ledger:task <what the task is>`). If unclear, ask in one line.
- Update the ledger with `/ledger:update` at every pipeline boundary. The
  boundaries are after plan approval, after red tests, after each implementer
  report and after each review verdict. Write decisions as you make them.
- Keep the ledger under ~4k tokens. Past that, split into child tasks. A
  fact still true next week goes in a rule file or auto memory, not the
  ledger.
- **Hard rule:** make a parent task only for work that ships as two or more
  separate PRs or merges. Retiring a child updates the parent ledger.
  Write its `## Report` first. Send a child task in another repo to its own
  subagent, with that worktree's absolute path.
  `EnterWorktree` cannot enter another repo.
- **Clear point.** A clear point is a question asked with the question widget
  (AskUserQuestion). Ask it after each review verdict with work left, a
  rejected verdict too. Ask it on a size reminder. Update the ledger first.
  "Save, clear and continue (Recommended)" runs `/ledger:next` with the Skill
  tool. "Not now" continues. On "Close", tell the operator to type
  `/ledger:close`. If `/ledger:next` or `/ledger:close` fails to clear, tell
  the operator to type `/clear`, then `go`. After the last review verdict,
  accept; no clear point.
- **Resume.** On "go" or `go <slug>`, continue from the ledger's Next step.
  Session start gives a short report; `ledger show` gives the plan,
  decisions and reports.
  With several ledgers, "go" first asks which task. `go <slug>` never asks: it
  enters the ledger's Location with `EnterWorktree`, unless already there. A
  backlog task has no worktree: run `/ledger:go <slug>` yourself. If the task
  has a parent or children, show its tree with `/ledger:parent <parent>`. Do not re-read
  files or rerun tests to re-establish state. When every plan step is done,
  run `ledger task gate pr` and its `autonomy.run`, before any question. A
  task with no PR asks `ledger task gate goal` instead.
- **Merge.** When the PR check says a task's checks and review passed, ask
  the question `ledger task gate merge` prints. Merge only on "Merge now":
  merge the PR, run `ledger task done <slug>`, then follow End of task.
- **Goal met.** A task with no PR is done only when the operator answers
  "Goal met". When its last stage passes, or the operator calls it
  finished, ask the question `ledger task gate goal` prints. On "Goal met",
  run `ledger task done`, then follow End of task.
- **End of task.** When a task becomes done, look back. Did the
  operator correct you, did a decision change the workflow, or was a mistake
  costly? If so, ask the question
  `ledger task gate retro --lesson "<label> — <description>"` prints, with at
  most three lessons. Saving nothing is a normal result. Save each ticked
  lesson to auto memory, or to a rule file; never to the ledger.
  Then always ask the questions `ledger task gate finalize` prints, in one
  widget. Each chosen option is the operator's approval to run it; Keep
  retires nothing.
  1. Run `/ledger:retire <slug> --dry-run` for each ticked retire. Stop on any
     problem it names, and say what is missing. Ask before you discard any
     change.
  2. `ExitWorktree` with `keep`, if a retire removes this session's worktree.
  3. Retire each ticked task, this task first.
     Send any printed wake line.
  4. Start the next task, if ticked.

  A child retires, sends any printed wake line and stops; it starts no
  sibling and finalizes no parent. No parent and no child left: say the tree
  is done.
- Never commit a ledger.

### Archiving a ledger
Never pass `--force`. Retire a parent
task only after all its child tasks are retired. Never remove or delete a
worktree whose ledger is unarchived. Archive the ledger unchanged.

### Delegation contract
Every delegation includes: spec, explicit acceptance criteria, file paths,
constraints, the test-first expectation (hand over failing tests, or make "write
failing tests, run them, show the failure" step one), and the effort level
(medium/high/max Claude, routine Sol, high/xhigh/max Astra). The subagent has
**none** of your context. Require a concise structured report (`schema`) and
**state "concise"** — Opus 5's length follows prompting, not effort. Reports are
agent-to-agent: layer 2 only (see Writing for humans).

Every report tags each claim `[observed]`, `[confirmed]`, or `[inferred]`.
`[observed]` means seen in a file, command output or tool result.
`[confirmed]` means checked by a test or a second source.
`[inferred]` means not checked.
Ledger Decisions and Constraints keep the tag.

A commit a subagent made is not yours to amend. Your transcript does not show
it being created, so `git commit --amend` on it reads as rewriting a commit
from before the session, and auto mode denies it. Make a follow-up commit, or
ask the operator first. The same holds for any HEAD you did not create in this
transcript.

## Compact Instructions

Preserve the worktree path, branch, ledger path, and anything the ledger
lacks.

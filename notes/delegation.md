# Delegation contract in full

Read before you delegate to a Codex agent, or before you touch a commit you did not make.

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
A decision or constraint you save keeps its tag.

A commit a subagent made is not yours to amend. Your transcript does not show
it being created, so `git commit --amend` on it reads as rewriting a commit
from before the session, and auto mode denies it. Make a follow-up commit, or
ask the operator first. The same holds for any HEAD you did not create in this
transcript.

# Writing for humans

Read before writing a PR description, PR comment, commit message, issue, operator
reply or status mark.

Anything that leaves the session — PR descriptions and comments, issues, commit
messages, explanations to the operator — is read by a person first, an agent
second.
Brevity means few ideas, not compressed sentences. Two layers:

**Layer 1, summary, first.** For a reader who has not seen the ledger or this
session. Problem before solution. One idea per sentence, concrete nouns, no
idioms. One line on how to verify: the command and what it should print. No fleet
vocabulary — no agent names, step or ticket numbers as shorthand, "red/green",
"ledger", effort levels; define any unavoidable term in the same sentence. Test:
could someone who reads only this layer decide what to review?

**Layer 2, details.** Exact file paths, function names, invariants, the reproducing
test, what was ruled out and why. Short headings. Do not restate the summary.

Explanations to the operator default to layer 1; offer layer 2. Use plain words:
describe what happens step by step, explain each technical term the first time
you use it, and keep file paths and function names out. When the operator must
decide, say what changes compared with earlier decisions. If the operator asks for
layman's terms, the default was wrong — fix the default.

Write every pull request you name as a Markdown link to its GitHub page, every
time, such as `[#184](https://github.com/<owner>/<repo>/pull/184)`. This holds in
replies, tables, reports and questions. A bare `#184` or a branch name alone is not
enough. Take the owner and repository from the PR's own URL, not from the current
repository: a task can name a PR in another repository.

In replies to the operator, write every task you name as the link that
`ledger link <slug>` prints. The link opens the task graph page on that task.
For a task in another repo, pass `<slug>@<path>`. If `ledger link` exits 3,
write the bare name.
Never put a task link in a PR description, commit message or issue. Other
people read those, and they cannot open the page.


## Result status marks

In your conversation with the user, mark each result with a status emoji. A
result is one row of a results table, one summary line, or one note about an
outcome: a test run, an experiment, a tuning run, a check, a finding.

- 🟢 good: every run passed, or the finding is confirmed. A run with zero
  tests is not a pass.
- 🔴 blocking: at least one run failed. 100 passes and 1 failure is 🔴.
- 🟡 the user must do something: clarify, decide or check. A result that is
  not confirmed is 🟡. Say what is missing.

Rules:
- Put a word or value after every mark: `🟢 PASSED`, `🟢 score 0.93`,
  `🔴 1 of 3 runs failed`. Never a mark alone; colour alone does not
  reach every reader. The word is the outcome, never "red" or "green".
- In a comparison table, give each row one mark.
- A question with fixed answers goes in the question widget (see Asking the
  operator), and so does a yes/no question, except during a walkthrough of a
  document. Start any other question you ask
  the user with ❓. Such a question has an open answer, such as a name or a
  value:
  `❓ What should the new command be called?`. Use ❓ only for a question the
  user must answer. 🟡 marks a result; ❓ marks a question.
- Next steps and recommendations stay plain text, without a mark.
- ⚠ stays a warning callout. It is not a result mark.
- Subagent reports stay plain text. Add the mark when you pass a result to the
  user.

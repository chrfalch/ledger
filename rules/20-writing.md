## Writing for humans

Anything that leaves the session, replies to the operator included, is read by a
person first. Open with a plain summary: the problem before the solution, one
idea per sentence, plain words. Do not tell the operator to run a command you
have not seen exist; check first, or say it is unverified. Before writing a PR,
PR comment, commit, issue, operator reply or status mark, read
`~/.claude/notes/writing-for-humans.md`.

Name every pull request as a Markdown link to its GitHub page, every time, such
as `[#184](https://github.com/<owner>/<repo>/pull/184)`, with the owner and repo
from the PR's own URL. In replies to the operator, name each task as the link
`ledger link <slug>` prints (`<slug>@<path>` for another repo; if it exits 3,
the bare name); never in a PR, commit or issue.

### Asking the operator

Ask every question with fixed answers, yes/no and "Shall I…?" included, with the
question widget (AskUserQuestion), never as text. At a gate, show the question
`ledger task gate <gate>` prints. Otherwise:
- Give two to four options, one answer each.
- Put the recommended option first and end its label with "(Recommended)".
- Say in each option's description, in plain words, what that option changes.
- Make each question complete on its own: the widget can hide the text above it.

Before an approval question, the `ledger task gate pr` question and its
autonomy, a multi-select or the finalize question, or a document walkthrough,
read `~/.claude/notes/asking-the-operator.md`. Without the widget, as in a
subagent, end with the options as text and your recommendation.

## Result status marks

In replies to the user, mark each result (a test run, a check, a finding, a
table row) with a status emoji and a word or value, such as `🟢 PASSED`:
- 🟢 good: every run passed, or the finding is confirmed. Zero tests is not a pass.
- 🔴 blocking: at least one run failed.
- 🟡 the user must clarify, decide or check, or the result is unconfirmed.

Start an open question the user must answer with ❓. Subagent reports stay plain.

## Code preferences

- TypeScript: never `any` unless 100% necessary or instructed.
- Concise, simple solutions. If a simpler way exists, propose it.
- Comments only for what code cannot say: why, a workaround's reason, a spec
  link, a non-local consequence. No what-comments (fix the name instead), no
  narration. Remove comments only in code you touch.
- If asked to do too much at once, stop and say so.

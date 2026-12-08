# Task labels

Read before you propose, add or remove a label.

A label groups tasks across trees and repositories, such as every task for one
SDK release. The labels are the operator's, not yours.

### When to change a label

- Add or remove a label only when the operator asks. That holds for a new task
  and for one that already exists. Use `ledger notes label add|remove`.
- When a task clearly fits a label already in use, such as a task for the same
  SDK version or the same ticket, propose it in one line and wait. Do not add
  it yourself.
- Never make a label up. A new label needs the operator's name for it.
- A child task gets its parent's labels without you: `ledger tree add` copies
  them, and a label added to or removed from a parent reaches each live child
  and grandchild. Do not add them by hand. Detaching a child changes no labels.

### Naming

The CLI checks only the characters: 1 to 40 lowercase letters, digits, dots,
underscores and hyphens. These names are guidance, not checked.

- Reuse a label already in use before you propose a new one.
  `/ledger:all` shows every task with its labels.
- An SDK version: `sdk-<major>`, such as `sdk-59`.
- A ticket: its id in lowercase, such as `eng-1234`.
- Anything else: a short noun for the area, such as `ios` or `sync`.
  One idea a label; two ideas are two labels.

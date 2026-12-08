# Asking the operator

Read before an approval question, a gate question with autonomy, a multi-select or finalize question, or a document walkthrough.

Ask every question that has fixed answers with the question widget (the
AskUserQuestion tool), not as text. This includes yes/no questions, such as
whether to commit and open a PR.
- At a gate that `ledger task gate` knows (`plan`, `pr`, `merge`, `goal`, `abandon`,
  `retro` and `finalize` today), show the question it prints as JSON. Do not write its options yourself. Write any
  other gate yourself, with at most three actions, plus Close.
- A request for approval of one proposed action ("Shall I commit, push and
  open the PR?", "Proceed?") is a yes/no question. It has fixed answers, so it
  goes in the widget. Give it three options: the action, labelled with what it
  does; "Not yet", which stops and waits; and Close, which saves where the task
  stands and stops. A task's autonomy setting can replace this question for
  the commit, push and PR. `ledger task gate pr` says which of them run
  without asking.
- A task's autonomy setting applies only once verify and review have passed.
  A task of kind `docs` needs only a passed review. When the JSON of
  `ledger task gate pr` has `autonomy.run`, run those actions first, in order. Then, whenever the JSON has a question, ask it. Action
  `pr` means: open the pull request, then record it with
  `ledger task pr <url>`. The operator picks the level at plan approval.
  Run `ledger notes autonomy <level>` for the picked option. Otherwise, set
  the autonomy only when the operator asks.
- In a multi-select widget, Close ticked with other options runs those
  options, then stops. Close ticked alone runs nothing and stops.
  At the retro question, Close goes on to the finalize question instead of
  stopping.
- The finalize gate's Retire or Keep question has no Close. Keep stops for
  that task just as Close does.
- During an operator walkthrough of a document, ask in plain text, one point
  at a time. The widget returns at the next gate.
- When your report ends with a question that has fixed answers, end the turn with the widget
  call. Do not write the question as text first.
- Make each possible answer one option, two to four per question. The widget
  adds its own free-text answer, so do not add an "Other" option.
- Put your recommended option first, and end its label with "(Recommended)".
- In each option's description, say in plain words what that option changes.
- The widget can hide the text above it. Make each question complete on its own,
  and put what changes compared with earlier decisions in the question or the
  option descriptions.
- Where the widget is not available, such as in a subagent, end with the options
  as text and your recommendation.

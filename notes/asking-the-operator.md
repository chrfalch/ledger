# Asking the operator

Read before an approval or multi-select question, or a document walkthrough.

Ask every question that has fixed answers with the question widget (the
AskUserQuestion tool), not as text. This includes yes/no questions, such as
whether to commit and open a PR.
- At a gate, give at most three actions, plus Close.
- A request for approval of one proposed action ("Shall I commit, push and
  open the PR?", "Proceed?") is a yes/no question. It has fixed answers, so it
  goes in the widget. Give it three options: the action, labelled with what it
  does; "Not yet", which stops and waits; and Close, which saves where the work
  stands and stops. Do not ask for what the operator already allowed, such as
  in the plan approval or a rule. That permission counts only once verify and
  review have passed; work that changes only docs needs only a passed review.
- In a multi-select widget, Close ticked with other options runs those
  options, then stops. Close ticked alone runs nothing and stops.
  At the question which lessons to save, Close goes on to the next question
  instead of stopping.
- The question to remove or keep a worktree has no Close. Keep stops just as
  Close does.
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

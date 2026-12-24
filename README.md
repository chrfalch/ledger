<img src="docs/ledger-icon.svg" width="76" align="left" alt="">

# Ledger

**Pick up where you left off, even when you’ve changed agents, machines, or both.**

Ledger gives you and your coding agents a shared record of the work. Plan in conversation, see the tasks on a live canvas, and come back tomorrow with a fresh session. The next agent can find the decision you made, the evidence behind it, and the question you still need to answer.

[Try the canvas](#try-the-canvas) · [Connect an agent](#connect-an-agent) · [Release scope](#release-scope) · [Ledger v1 guide](README-v1.md)

![The Ledger canvas follows search tasks as keyboard navigation is verified, folded results become accessible, and Safari testing begins.](docs/ledger-v2-search.gif)

*Canvas search in 26 seconds. Simulated Claude and Codex reports drive the live canvas. Watch “Reveal folded tasks” go from blocked to working, then see its parent turn verified.*

## One feature, three pull requests, two days

Imagine you’re fixing a crash in Expo. The fix also needs two changes in React Native. You want to keep the whole investigation together, even though the patches belong in different repositories.

**Monday, with Claude**

> Plan the startup crash fix. Put the Expo change and the two React Native patches under one parent. Record why we ruled out a retry. Don’t start coding yet.

The parent holds the shared decision. Each child has its own acceptance criteria and dependencies. You can put the Expo task in a release space too. Both spaces show the same task, and each keeps its own layout.

**Tuesday, with Codex on another machine**

> Use canvas 042. What changed on the tasks I selected? Remind me why we ruled out a retry.

The number in the toolbar identifies the exact tab you’re looking at. The agent can read its selection and follow the task links back to the plan. Selecting a card never wakes an agent. Asking for a recap leaves the work where it is.

**When you’re ready**

> Take the first unblocked patch. Work until the tests pass or you need a decision. Leave the other two alone.

You choose the scope. The agent uses the tools and permissions available in its own session. Ledger keeps the handoff visible to whoever comes next.

## Try the canvas

Use a recent Node.js release with built-in SQLite. Node 26 is the tested version. From a checkout of the v2 development branch, run

```sh
npm ci
npm run canvas:v2
```

Open the local URL printed in the terminal. The demo starts with two spaces and sample tasks. You can try it without an agent, a GitHub account, or a running Ledger installation.

1. In **Canvas workshop**, open **Verify independent layouts for shared items**. Rename it to **Check the release layout** and save.
2. Move the card. Switch to **v2 release planning** using the space chooser. The new name follows you. The card keeps its position and bookmark in this space.
3. Open **Activity** to see the recorded changes. Use **⌘K** or **Ctrl+K** to find the task again.

Each launch creates a fresh temporary directory. To keep experimenting, save the printed fixture directory and reopen it with `npm run canvas:v2 -- --fixture-dir /path/to/fixture`. Stop with **Ctrl+C**.

> The demo listens on loopback and has no user authentication. Keep it local and use sample data only.

## Capture a task graph

From a Ledger checkout with dependencies and Playwright Chromium installed,
pass a space ID, one or more task IDs and a new PNG path.

```sh
npm run --silent screenshot:v2 -- --space SPACE TASK_ID --phone --out /tmp/task.png
npm run --silent screenshot:v2 -- --space SPACE FIRST_ID SECOND_ID --light --out /tmp/pair.png
```

The tool builds the current checkout and reads the Mac host's local planning
database in read-only mode. Use `--db /path/to/planning.sqlite` for a fixture
or `--origin https://HOST` for one space read from a trusted Ledger server.
The isolated browser has no access to your live tabs. It uses the board’s
layout and folds without your personal camera, filters or unread state.

Expanded parents include their visible descendants. Linked PRs, releases
and issues are included by default. Use `--cards-only` to hide them.
The default is dark desktop. `--phone` uses a 390 × 844 viewport.
Output is cropped at 2× resolution. Standard output includes node rectangles,
connection labels and SVG paths in graph coordinates. Compare the same IDs
and options before and after a change. Keep both the PNG and JSON private.

For offline design work, [ten synthetic examples](v2/canvas/graphExamples.md)
cover checklists, shared PRs, ordered releases and parallel tasks.
Run `npm run graphs:examples` to render the examples or
`npm run graphs:compare` to check both layout engines.

## Connect an agent

For an existing trusted canvas, follow the [Ledger Everywhere setup guide](v2/everywhere/README.md). It installs a small CLI and a [skill](v2/everywhere/skill/SKILL.md) that Claude Code, Codex, or another compatible agent can use from any repository. The client reads on request. It needs no startup hook or background process.

Once installed, try these commands from any directory. Replace `042` with the number in your canvas toolbar.

```sh
ledger-v2 doctor --online
ledger-v2 recap yesterday
ledger-v2 --canvas 042 selected
ledger-v2 --canvas 042 selected-changes
```

The default profile is read-only. Canvas controls and signed planning edits require additional permissions. A canvas number tells the agent **where** to look. It grants no access by itself.

## Organise spaces

Open the space chooser and select **New subspace** to group related boards
under the current space. For example, Expo can contain SDK duty and Siri.
Use the chevron to expand Expo, or select its name to open its own board.
Search by name or path to jump straight to a nested space.

**Space settings** in the same menu shows the name, the space it is inside, the
repositories and the team. Choose a value to change it. It is saved at once and
**Undo** puts it back. Links, tasks and repositories stay with each board when
it moves. Move or remove child spaces before removing their parent.

## What deserves your attention?

- **A task needs attention.** When the final prerequisite is verified, the dependent task gets a Ready badge. Starting work clears that signal. New blockers and review requests appear where they need a response. Expected delivery successes stay in history without an extra badge.
- **Inspect updates.** A red marker on the space chooser leads to counts by space and badges on individual tasks. Open **What’s new** on a task to see the recorded updates, including changes to linked pull requests. Mark them seen when you’re ready.
- **Someone needs a review.** A review request names the reviewer, what to check, and the evidence. An all-spaces planner can run `ledger-v2 reviews` to find pending requests even inside folded parents.
- **You want the details.** Open the space’s live **Activity** log to follow edits, agent reports, and recorded PR checks. Usage reports distinguish observed costs from estimates and gaps. Missing data never means the work was free.

## Release scope

Ledger v2.0 is ready for everyday planning on a trusted fleet. Automatic subscription balancing, private sharing across trust boundaries, and protected PR delivery remain deferred to v2.1. The signed worker admission trial used disposable fixtures. Live worker dispatch remains disabled.

Read the [readiness review](docs/ledger-v2-readiness-2026-12-19.md) for the evidence and limits, the [development guide](v2/README.md) to run the tests, or the [implementation plan](llp/0011-ledger-v2-implementation.plan.md) to follow the roadmap.

Still using the original Claude Code plugin? The [v1 manual](README-v1.md) covers its commands, hooks, worktrees, and installation.

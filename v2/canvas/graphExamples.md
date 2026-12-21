# Choosing a Ledger graph

Use these synthetic fixtures to decide how to model work and to test
[LLP 0019](../../llp/0019-display-graph.decision.md). They grant no authority
to start work. All observations and timestamps are invented.

| Example | When to use it | What to check |
| --- | --- | --- |
| `fix` | One owner can finish several small checks alongside a PR. | Rows increase the card height. Promote a row only if it needs its own state or dependency. |
| `reviewTools` | A CLI change must merge before publication, then the bump PR can merge. | Group the two tasks. Gate the bump PR on the exact package version so the bump can be prepared early. |
| `parallel` | Two independent implementations share a prerequisite. | Both can start after the contract. Require both for the round trip. |
| `stacked` | One task delivers two ordered PRs. | Make the upper PR require the base merge. Keep both links on the task. |
| `onCall` | Triage an issue alongside a related PR. | Both links track changes. Stale observations remain visibly historical. Neither link gates completion. |
| `releaseTrain` | Two publications need one PR that a writer is also watching. | Both versions require the merge independently. Keep the writer's tracking link visible. Announce after publication and notes. |
| `large` | Stress a nested 200-node board. | Keep siblings inside their frame and out of its heading at both widths. |

In [graphExamples.ts](graphExamples.ts), `sourceExamples` contains the card
content and external observations. `examples` projects that same data into
layout inputs. To try a variation, clone the source, change one requirement,
then call `projectGraph(cards, external)` again. Do not infer execution order
from containment, screen position or a missing shortcut arrow.

From the repository root, run the checks and compare layouts offline.

```sh
node_modules/.bin/tsx --test v2/canvas/graphExamples.test.ts
node_modules/.bin/tsx v2/canvas/compareLayouts.ts
```

Run `npm run graphs:examples` with Playwright Chromium installed. The command
prints a fresh private directory with desktop and phone PNGs. It uses the
real canvas with synthetic responses and does not read the shared board.
Desktop captures use the standard presentation. Phone captures exercise
the compact prototype. To try it on a local build, open
`/?deliveries=inline#SPACE_ID`. Remove the query parameter to restore the
default. This never changes a saved preference.

A single expanded leaf can embed its own PRs and npm versions. Shared links,
cross-task gates, issues and folded cards keep their separate nodes. Within
a card, read the explicit prerequisite text to distinguish required order
from two independent deliveries. In the graph, follow a delivery arrow
toward its prerequisite. A task arrow flows from earlier to later work.

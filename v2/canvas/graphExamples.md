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
| `shared` | One PR gates releases owned by sibling tasks. | Show #70 once in the common group. Point it at both packages. Either can publish first. |
| `mixed` | A format decision gates a task with local checks and a PR. | Point the decision at the CLI task. Inside that task, the merge gates publication. The checklist has no edges. |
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

Both sizes use the same presentation. Follow arrows from prerequisites to
what waits. If the whole task must wait, point at its boundary. If a draft
can proceed but its merge must wait, point at that PR. Keep private
deliveries inside their task and draw shared deliveries once in their
nearest common group. Tracking has no arrowhead. Fold a task to see its
summary, then expand to inspect exact endpoints.

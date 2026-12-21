# Choosing a Ledger graph

Use these synthetic fixtures to decide how to model work and to test
[LLP 0019](../../llp/0019-display-graph.decision.md). They grant no authority
to start work. All observations and timestamps are invented.

| Example | When to use it | What to check |
| --- | --- | --- |
| `fix` | One owner can finish several small checks alongside a PR. | Rows increase the card height. Promote a row only if it needs its own state or dependency. |
| `reviewTools` | A CLI change must merge before publication, then the bump PR can merge. | Group the two tasks. Gate the bump PR on the exact package version so the bump can be prepared early. |
| `completedTools` | The CLI fix includes adoption in Expo. | The publication arrow lands on the compact child. Its title and repository stay above #55849. |
| `parallel` | Two independent implementations share a prerequisite. | Both can start after the contract. Require both for the round trip. |
| `stacked` | One task delivers two ordered PRs. | Show #51 → #52 inside the task. Merge #51 first. |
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

On both phone and desktop, follow arrows from prerequisites to what waits.
Keep the task title and repository above stacked deliveries.

- Within one task, connect the exact deliveries. In `shared`, each sibling
  owns a link to #70. Draw that PR once in their common group and fork to
  the two independent publications.
- Across tasks, land on the receiving task boundary when the waiting
  delivery has a single owner. For a shared target, point to the delivery
  itself. Inspect the arrow to see the exact condition before deciding
  whether work can start.
- Tracking has no arrowhead. Compact tasks keep their delivery rows.
  Collapsing a group hides its interior. Expand it to inspect the chain.

## Review Tools delivery pipeline

For work spanning repositories, default to a separate coordination parent named for the outcome. In the `reviewTools` fixture, the CLI
fix and adoption in Expo are sibling tasks under one outcome. The CLI task
can finish on publication. If the fix itself must include adoption, make
the bump its child. The fix then waits for that child as well. Keep the
same delivery order in both trees. A task-level dependency on the entire
fix would delay draft work and, in the child model, create a cycle.

| Delivery that waits (`source`) | Owner | Required event (`prerequisites`) |
| --- | --- | --- |
| Publish `@expo/code-review-cli@0.27.1` | CLI fix | Merge `expo/code-review-cli#124` |
| Merge `expo/expo#55849` | Expo bump | Publish that exact version |

Read the drawing as **CLI PR #124 → npm 0.27.1 → Expo bump task**.
The second arrow lands on the task boundary because it crosses tasks.
Inspect it to confirm that only the merge of #55849 waits for publication.
The draft can already be open.

Use `schema apply set-delivery-order` and copy real identities from the
task links. Fixture repository IDs are synthetic. Reconcile each owner
after editing. Keep local tests on its checklist. An expected bot run
after the bump belongs in context unless it is an acceptance requirement.

Read the completed chain from top to bottom as **Merged → Published →
Merged**. Stale CI does not erase a confirmed merge. If the version is
withdrawn or replaced, inspect the new evidence before acting. Expand a
compact task for details such as checks and reviews. Neither presentation
changes the conditions or authorises an action.

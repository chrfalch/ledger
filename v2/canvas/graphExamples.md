# Choosing a Ledger graph

Use these synthetic fixtures to decide how to model work and to test
[LLP 0019](../../llp/0019-display-graph.decision.md). They grant no authority
to start work. All observations and timestamps are invented.

## Six patterns for planning work

Start with the outcome and ask what can start today. Use a task prerequisite
when the work itself must wait. Use delivery order when only a merge or
publication must wait. Containment groups work and rolls up completion.
A tracking link provides information without adding a completion condition.

| Pattern and fixture | Model the work | Mistake to avoid |
| --- | --- | --- |
| Simple fix · `fix` | Keep reproduction and migration tests on one task’s checklist. Link PR #42 to that task. | Giving every local check a task of its own. Promote a row when it needs independent status or dependencies. |
| Package release · `mixed` | The CLI task waits for the format decision. Inside it, publication of `@acme/cli@0.27.1` waits for #124 to merge. | Adding a separate verification task when publication already meets the acceptance criteria. |
| Cross-repository adoption · `reviewTools` | Give the CLI fix and Expo bump a coordination parent. The [bump merge waits for the release](#review-tools-delivery-pipeline). | Making the entire bump wait when a draft can start early. |
| Parallel work · `parallel` | Both reader and writer depend on the format contract. Either can finish first. | Making the writer wait for the reader just because it appears second. |
| Join · `parallel` | Round-trip verification requires both reader and writer. When both finish, verification can start. | Adding a direct dependency on the format contract already required by both branches, or treating readiness as completion. |
| Shared delivery · `shared` | Link the same #70 to Core and UI. Each version independently requires that merge. | Duplicating the PR or inventing an order between the two publications. |

## Before writing a plan

1. Preview the proposed JSON with `create-tree --dry-run -` or
   `update-tree --dry-run -` in the intended space. Supply the JSON on stdin.
2. Inspect `quality.findings` alongside the preview result. Check every
   flagged dependency or parent against the requested acceptance criteria.
   Keep justified exceptions. Revise accidental constraints and preview again.
   A clean preview cannot establish intent or grant permission.
3. After an authorised edit, reconcile the affected tasks and their parent.
   Verify the owner, links and exact waiting event for each delivery.
   Check which branches can start now and what remains after each finishes.

## Additional rendering cases

- `completedTools` covers the alternate hierarchy where adoption is part of
  the fix itself. The compact child keeps its heading above PR #55849.
- `stacked` orders two merges inside one task, #51 before #52.
- `onCall` tracks an issue and PR without requiring either to close. Stale
  observations remain visibly historical.
- `releaseTrain` requires #70 for two publications and tracks it for the
  release notes. Announcing requires both publication work and notes.
- `large` checks that 200 nested nodes stay inside their frames and clear
  of headings at both widths.

## Test the layouts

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

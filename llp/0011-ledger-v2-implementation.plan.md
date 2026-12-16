# LLP 0011: Building Ledger v2 alongside v1

**Type:** Plan
**Status:** Draft
**Date:** 2026-12-16
**Related:** LLP 0002, LLP 0008, LLP 0009, LLP 0010

## First use

Plan Ledger's remaining work on its own canvas. Open a space, create ideas
and tasks, move and fold branches, and ask a T3 thread to edit a selected
plan. Reopen it from disk. Keep real execution on v1 during this trial.
Use [the working model](0010-ledger-v2-vision.explainer.md) for outcomes
and [the RFC](0009-ledger-v2.rfc.md) for the production gates.

Target small PRs at `feature/ledger-v2`. Keep its integration PR in draft.
No changes to the installed CLI, default server, deploy scripts or live
data during these trials. Discard isolated fixtures to roll back. Never
open a v1 database as a fixture. Track work by the IDs below in PRs until
the canvas can hold the plan. Record test commands, unresolved evidence
and the next dependency at each handoff.

## Work breakdown

| ID | Needs | Work and exit test |
|---|---|---|
| F1 | — | Isolated TypeScript service and SQLite file. Create, rename and promote an idea. Prove replay, stale edit rejection, atomic history and reopen. |
| F2 | F1 | Add spaces, placements, child and dependency edges, inline rows and promotion. Show one task in two spaces. Move a view without changing parentage. Reject cycles. |
| C1 | F2 | Local fixture API and React canvas. Reuse graph layout and sheets where separable. Exercise editing, folding and position recovery after refresh. |
| S1 | — | Prove caller identity and selection confinement in T3. See experiments below. |
| C2 | C1, S1 | Share selected tasks, add a row from T3 and promote it. Verify another thread cannot read them. Plan the next slices here. |
| W1 | — | Probe remote launch and recovery on two opted-in machines. |
| R1 | F1 | Capture v1 decisions and meter coverage, then compare placement without effects. Explain every divergence. |
| R2 | R1, W1, C1 | Add enrolment, durable operations, recovery, placement and target-side account checks. Prove one start through CLI and canvas against disposable stores. |
| O1 | R2, C2 | Meter one time-boxed research child through reset, question and parent wake. Replay history on a second device. |
| O2 | O1 | Exercise parallel trees, priority, capacity, budgets, permission changes, workflow versions and recovery under contention. |
| D1 | — | Probe actual forge merge enforcement on a disposable repo as specified in LLP 0009. Keep unsupported routes off. |
| D2 | O2, D1 | Verify single-PR delivery and retirement, then independently qualify stack and merged modes. |
| M1 | D2 | Compare v1 outcomes, rehearse whole-store import, restore and reverse migration against the full RFC matrix before any cutover decision. |

Run S1, W1 and design review independently of F1. An unavailable adapter
blocks only its dependent routes. Keep direct canvas editing usable.
No implementation may substitute an agent's assertion for a protected
decision. No merge to main follows automatically from finishing this list.

## Module boundaries and data

Keep the prototype under `v2/` with its own typecheck and fast test entry.
Use Node 22.13+ with built-in SQLite available for the prototype. Leave
v1's Node support untouched. Start with in-process methods. Add HTTP and
MCP as clients of the same validated commands. The service alone owns the
database. Keep UI components independent of storage and T3.

- F1 stores stable item ID, kind, title and revision. Each append-only
  event also holds its operation ID, canonical request and original result.
  Use one transaction and unique constraints. Reject an ID reused with
  different inputs. Only synthetic non-sensitive planning data is allowed.
- F2 adds spaces, membership keyed by space and item, per-view layout,
  ordered rows and typed edges. Validate the graph before committing edits.
- R2 introduces separate authenticated operations, claims, grant records,
  private payload storage, pending work and receipts. Replace prototype
  acknowledgement with the RFC recovery protocol before shared execution.
  Import fixtures explicitly or discard them. Never silently upgrade.
- O1 records metering by source event, session, attempt and workflow
  version. Reuse v1 pricing and attribution tests. Keep estimates distinct
  from observed usage. Record unresolved work and failed attempts too.

Reuse v1 worktree guards, identity checks, hooks, account selection and
model registry behind tested adapters. Keep Git mailbox readers until
drain and rollback rehearsal. Remove duplicate paths only against the
replacement map in LLP 0009. Defer custom graphs, embedded HTML, full
playback controls and workflow experiments until the primary path works.

## Experiments and feedback

**S1.** Use two sessions, two selections and a private canary outside
both. Verify the hub can authenticate the calling session independently
of tool arguments. Try stale selection, revoked access, indirect links
and broader browser access. Record adapter versions and actual outcomes.
If confinement fails, use synthetic fixtures only and report the gap.

**W1.** Send one uniquely identified harmless request to a disposable
checkout. Lose the launch reply, restart the worker and distinguish a
quoted marker from the real launch. Require verified provenance and one
arrival. Record uncertainty without retrying an ambiguous effect. Verify
the adapter can queue a wake during an open question without answering it.

**Test loop.** Run `npm run test:v2` and `npm run typecheck:v2` on each
slice. Use deterministic in-process fixtures, fake clocks and injected
failures. Keep one disk reopen check. Aim for a core suite under two
seconds locally, measuring elapsed time before adopting any hard limit.
Separate network, browser, real T3 and forge checks. Record which were
actually run. Run `npm run llp` for document changes.

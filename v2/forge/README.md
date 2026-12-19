# D1 forge capability analysis and merge decision fixture

Implements the D1 merge-enforcement decision logic and disposable local fixtures for
[LLP 0009](../../llp/0009-ledger-v2.rfc.md#when-a-merge-becomes-irrevocable) and
[LLP 0011](../../llp/0011-ledger-v2-implementation.plan.md#work-breakdown).

Run `npx tsx --test v2/forge/forge.test.ts` and `npm run typecheck:v2` from the
repository root. All tests use deterministic in-process fixtures and disposable
temporary SQLite files with zero live forge calls, repository creation, PRs, commits,
or pushes.

## GitHub capability verification (official documentation)

Checked on 2026-12-16 against official GitHub documentation (`docs.github.com`):

| LLP 0009 requirement | Documented GitHub behaviour | D1 verdict | Official references |
| --- | --- | --- | --- |
| Atomic head SHA pinning at merge/enqueue | Supported via `sha` (REST sync/async) and `expectedHeadOid` (GraphQL `MergePullRequestInput`, `EnqueuePullRequestInput`, `EnablePullRequestAutoMergeInput`). | Supported | [Merge a pull request](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request), [GraphQL pull request inputs](https://docs.github.com/en/graphql/reference/pulls) |
| Atomic destination base ref pinning at merge | Not supported. `PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge`, `PUT .../merge-async`, and `MergePullRequestInput` accept no expected base ref or destination repository parameter. Retargeting a PR while preserving head SHA bypasses head-SHA-only checks. | **Gap** | [Merge a pull request](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request), [Merge a pull request asynchronously](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request-asynchronously), [Changing the base branch of a pull request](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/proposing-changes-to-your-work-with-pull-requests/changing-the-base-branch-of-a-pull-request) |
| Atomic reviewed base SHA pinning at merge | Not supported. No merge API parameter pins the reviewed base SHA. Under loose status checks (or unprotected target branches), advancing base with an unchanged head still merges. Strict up-to-date checks check only the current target branch, not an approved base ref + SHA pair, and rulesets/protections can allow bypass actors. | **Gap** | [Available rules for rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets), [About protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) |
| No silent entry into merge queue / auto-merge | `PUT .../merge-async` defaults `merge_action` to `default` (automatically enqueuing when a merge queue is configured). `gh pr merge` and **Merge when ready** also enqueue or enable auto-merge automatically. Auto-merge is only disabled automatically when an actor *without* write permissions pushes or changes the base branch. | **Gap** | [Merge a pull request asynchronously](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request-asynchronously), [Merging a pull request with a merge queue](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/merging-a-pull-request-with-a-merge-queue), [Automatically merging a pull request](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/automatically-merging-a-pull-request) |
| Fail-closed dequeue-time final authorisation | Not supported. Merge queues dispatch asynchronous `merge_group` webhooks (`checks_requested`, `destroyed`) on `gh-readonly-queue/{base_branch}` commits. `dequeuePullRequest` is asynchronous best-effort cancellation; there is no synchronous forge-enforced final authorisation boundary at dequeue. | **Gap** | [Managing a merge queue](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue), [Webhook `merge_group`](https://docs.github.com/en/webhooks/webhook-events-and-payloads#merge_group), [GraphQL `DequeuePullRequestInput`](https://docs.github.com/en/graphql/reference/pulls) |
| Atomic automatic-merge predicates (≥1 check, all checks including optional, live reviews) | Not supported. Rulesets and branch protection enforce only explicitly named required checks, never optional checks or a global zero-check ban. A skipped job reports status as `Success` and does not block merge even when required. | **Gap** | [About status checks](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/collaborating-on-repositories-with-code-quality-features/about-status-checks), [Available rules for rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets) |
| Merge-time evidence after a lost reply | Partial. `GET /repos/{owner}/{repo}/pulls/{pull_number}` populates `merge_commit_sha` *before* merge with the temporary test merge commit while `mergeable: true`, and `base.sha` is set when opened rather than updated as the base branch advances. Verification therefore requires `merged: true`, immutable repo/PR IDs, and merge-time base commit proof (not PR `base.sha`, test merge commits, or today's branch tip). | **Partial** | [Get a pull request](https://docs.github.com/en/rest/pulls/pulls#get-a-pull-request), [Changing the base branch of a pull request](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/proposing-changes-to-your-work-with-pull-requests/changing-the-base-branch-of-a-pull-request) |

## Route status on GitHub

| Route | Status | Blocking gaps |
| --- | --- | --- |
| `manual-direct` | **Disabled** | `missing-atomic-base-ref`, `missing-atomic-base-sha`, `missing-merge-time-evidence`, `automatic-queue-entry-risk` |
| `manual-queued` | **Disabled** | Same as `manual-direct` (excluding direct queue-entry risk) plus `missing-atomic-dequeue-authorisation` |
| `automatic-direct` | **Disabled** | Same as `manual-direct` plus `missing-atomic-at-least-one-check`, `missing-atomic-all-checks-including-optional`, `missing-atomic-live-review-predicates` |
| `automatic-queued` | **Disabled** | Union of `manual-queued` and `automatic-direct` gaps |

Per LLP 0011, keeping protected merges disabled on GitHub gates **protected merges only** (`D2b`). It does not block draft publication trials (`D2a`), canvas work, inbox trials, or restore/migration rehearsals (`M1`).

## Decision logic and disposable fixtures

- [`capabilities.ts`](capabilities.ts): `GITHUB_DOCUMENTED_CAPABILITIES`, `GITHUB_OFFICIAL_DOCS`, `ATOMIC_CAPABLE_FIXTURE_CAPABILITIES`, and fail-closed route policy evaluation (`evaluateRouteCapability`, `evaluateForgeCapabilities`).
- [`decision.ts`](decision.ts): Pure hub decision evaluators (`evaluateMergeSubmission`, `evaluateDequeueAuthorisation`, `reconcileMergeOutcome`) enforcing retarget rejection, base advancement rejection, stale approval/head checks, zero-check/optional-check/skipped-check/review-change blocks, child automatic-merge authority bounds, dequeue fail-closed checks, and merge-time reconciliation without fabricating consent.
- [`fixture.ts`](fixture.ts): `DisposableLocalForge` (both `github-documented` and `atomic-capable` profiles) and SQLite-backed `DisposableMergeHub` proving serialized dispatch-vs-revocation transitions, single-use grant consumption, and idempotent lost-reply reconciliation across restart.
- [`forge.test.ts`](forge.test.ts): Deterministic tests covering all scenarios above.

## What remains unproven

No live GitHub repository was created or mutated during this slice. While official GitHub documentation already establishes API-level gaps that keep protected merge routes disabled under LLP 0009, the following behaviours remain empirically unproven against a real disposable GitHub repository:

1. **Live retarget & base-advance race behaviour** across `PUT .../merge`, `PUT .../merge-async` (`direct_merge` vs `default`), and GraphQL `mergePullRequest` under both strict and loose rulesets, including exact HTTP/GraphQL error payloads.
2. **Live `base.sha` / `baseRefOid` vs merge-commit parent evidence** after `merge`, `squash`, and `rebase` merges when the base branch has advanced prior to merge, and whether GitHub's GraphQL/REST commit-parent lookups reliably recover the exact merge-time base commit for all three merge methods (especially multi-commit `rebase` merges).
3. **Live stale-review dismissal behaviour** under rulesets when retargeting a PR base branch or when the base branch advances without changing the merge base.
4. **Live merge-queue and auto-merge edge behaviour** (`enqueuePullRequest`, `merge_group` timing, `dequeuePullRequest` race window, and write-user base switch / push while auto-merge is active).
5. **Live lost-reply recovery** after a real mid-flight network drop/timeout between GitHub committing a merge and returning a response.

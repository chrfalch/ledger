---
name: ledger-v2-quick-work
description: Offer Quick Work for a small, self-contained implementation request or carry out an agreed quick fix outside the Ledger task graph.
---

## Agree on the boundary

Use the conversation alone to decide. Skip ordinary discussion, review and
existing tracked assignments. Never consult Ledger for Quick Work, including
selection, planning, context, search or status updates. Follow repository rules.

> Quick Work for [fix] and [check] in an isolated checkout, without task tracking? **OK / Cancel**

Wait for explicit agreement unless the user already agreed to this scope.
On Cancel, ambiguity or silence, stop before any tools, writes or checkout.
OK covers the named local work only. Commit, push, PR creation, follow-up,
cleanup and task creation each need their own authority.

If the fix grows into a migration, coordinated changes or multiple deliveries,
pause before expanding. Preserve work and explain what changed.

> [Finding] needs [extra work]. Create a Ledger task for [scope] in [space]? **OK / Cancel**

Only after explicit approval and a clear target, switch to the planning
workflow for the agreed task or tree. This grants no execution authority.
Otherwise stay within the original agreement if safe, or report the blocker.

## Work locally

Use the trusted Ledger source checkout with dependencies as the command
directory. Set `repo` to the absolute target main checkout, `slug` to a unique
short slug, `owner` to a stable writer ID and `sha` to the agreed full base
commit. Verify the repo ignores `.claude/worktrees/`. Keep these values for
resume. Stop on missing prerequisites, unexpected edits or ownership drift.

```sh
quick_work() { node --import tsx v2/worktrees/main.ts quick "$repo" "$slug" "$owner" "$sha" "$@"; }
quick_work open
```

Edit and test only in the returned `path`, with one writer. Use the project's
recipe from `v2/worktrees/README.md` with a checkout-relative project path.
For example, build a root TypeScript project from the command directory.

```sh
quick_work build . tsc
quick_work status
```

If isolation is unavailable, stop and report it. Never build in the main
checkout. After an authorized commit run `quick_work advance "$new_sha"`
with the old pin, then update `sha` on success. Report changes, checks,
checkout and retained outputs. Stop writers and inspect status even on build
failure. Follow the worktree skill's separate cleanup previews and confirmations.
Keep everything by default. A receipt or digest never grants permission.

## Optional standalone follow

Only for a resulting PR, offer separately unless already requested.

> Follow [PR URL] on demand without a task? **OK / Cancel**

On explicit approval only, set `follow_db` to a separate PR SQLite file in a
private directory and `pr` to the exact GitHub URL or owner/repo#number.
This reads GitHub via gh and stores a snapshot locally. Omit the task argument.

```sh
node --import tsx v2/follow/cli.ts "$follow_db" follow "$pr"
```

Report success or failure. Later, only on request, use `check` in place of
`follow` to refresh. No background polling, review or merge.

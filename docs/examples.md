# Examples

> **The v1 task list is off.** Since 2027-01-02 a deploy turns off the `/ledger`
> commands and the list at session start. These examples show v1
> as it was. [How to turn it on again](installation.md#the-v1-task-list-is-off).

Two longer walk-throughs of the ledger in use. The usage guide has two short
ones, in [Several tasks at once](usage.md#several-tasks-at-once).

The repository is `expo/expo`, with its main checkout at `~/repos/expo/expo`.
The tasks, commits, files and results are made up.

## Start a new task, then continue with `/ledger:next`

No task is open. You are in the main checkout.

**You:** `/ledger:task Fix: expo-image clearDiskCache() does not delete cached files on Android`

The agent runs `ledger task new`, which writes the task to the backlog and
prints a `start:` line. `/ledger:task` never starts the task.

**You:** `/ledger:go image-clear-disk-cache`

`ledger go` prints:

```
worktree ~/repos/expo/expo/.claude/worktrees/image-clear-disk-cache
branch   image-clear-disk-cache
base     main @ 4f2a9c1
ledger   ~/.claude/ledger-active/github.com%2Fexpo%2Fexpo/image-clear-disk-cache.json
```

The session clears and continues in the new worktree.

**Agent:** The researcher found the cause. On Android, `clearDiskCache()`
clears the Glide memory cache only. The disk cache is never touched. Plan:
1. Write a test for Android that fails now. 2. Fix Android. 3. Check whether
iOS has the same problem. Do you approve?

**You:** yes

**Agent:** (writes the plan into the ledger, writes the test and sees it fail,
makes the fix and gets it reviewed. During the review, the session passes
300,000 tokens. The agent finishes the review, updates the ledger and ends its
turn.)

**Agent:** Step 2 is reviewed and the ledger is updated. The session has passed
300,000 tokens; type `/ledger:next` to save, clear and continue from step 3.

At this point the ledger holds:

```markdown
## Plan (approved 2026-10-26)
| # | step                      | status   | owner            | note                    |
|---|---------------------------|----------|------------------|-------------------------|
| 1 | reproducing test, Android | done     | opus-implementer | failed first, 1 of 1    |
| 2 | fix, Android              | reviewed | opus-implementer | 38 of 38 passed; ACCEPT |
| 3 | check iOS                 | todo     | researcher       |                         |

## Decisions
- Clear the disk cache on a background thread — because Glide forbids it on the main thread

## Next step
Step 3: researcher, medium effort. Does SDWebImage clear the disk cache on iOS?
```

**You:** `/ledger:next`

The session clears. A hook reads the ledger
into the fresh session, and `go image-clear-disk-cache` is sent for you.

**Agent:** Continuing `image-clear-disk-cache` from step 3: check iOS.

You did three things: typed the task, typed `yes`, and typed `/ledger:next`.

## Put a second task in the backlog, start it later

You are working on `image-clear-disk-cache` and see an unrelated problem.

**You:** Also, the expo-router modal e2e test fails on CI about one run in
five. Can you look at that?

**Agent:** That is a separate task. It runs `/ledger:task`, which prints:

```
ledger:  ~/.claude/ledger-backlog/github.com%2Fexpo%2Fexpo/router-modal-e2e-flake.md
status:  backlog
repo:    github.com/expo/expo
start:   /ledger:go router-modal-e2e-flake
```

**Agent:** I wrote it to the backlog and added one line about it to this
task's Decisions. I am continuing with `image-clear-disk-cache`.

The new task has a ledger with its goal, but no branch or worktree yet. The
current task is not changed. `/ledger:all` lists it in its **Backlog** section.
`ledger show router-modal-e2e-flake` prints the ledger in a terminal. With
SQLite storage, the `ledger:` line is
`~/.claude/ledgers.db:backlog/expo/router-modal-e2e-flake`, a place in the
database and not a file.

When you are ready for it:

**You:** `/ledger:go router-modal-e2e-flake`

This does four things:

1. It writes the latest results to the ledger of `image-clear-disk-cache`.
2. It creates the branch `router-modal-e2e-flake` and its worktree at
   `.claude/worktrees/router-modal-e2e-flake`.
3. It makes the backlog ledger the active ledger of that worktree.
4. It clears the session, and the fresh session continues in the new task.

Both tasks now have a worktree. Each has its own branch and its own ledger, so
work on one does not touch the other.

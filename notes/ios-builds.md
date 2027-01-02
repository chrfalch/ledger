# iOS build folders

Read before an Xcode build in another repo, a clean build, or freeing disk space.

One build folder per worktree and configuration, reused by every later build.

A session scratchpad is `/tmp/claude-<uid>/<project>/<session-id>/scratchpad`. Every
session gets a new id, so a build folder written there can never be reused. It is
pure cost. Measured on one machine on 2026-10-08: three such folders held 17.4 GB,
and the scratchpad root held 23 GB.

- Get the folder with `bin/cc-dd-path <configuration>` from the ledger repo.
  It prints one fixed path and creates it:
  `<main checkout>/.claude/worktrees/.build/<worktree>/<configuration>`.
  `<worktree>` is the worktree's folder name. In the main checkout it is `.main`.
- The folder sits in `.claude/worktrees/` beside the linked worktrees, outside each
  of them. Metro, Jest, editor file watchers and Spotlight ignore `.gitignore`, so
  they would walk a build folder inside a linked worktree.
- `cc-dd-path` hides the folder from git. It adds `/.claude/worktrees/.build/` to
  the repo's `.git/info/exclude`.
- Pass that path to `xcodebuild -derivedDataPath`. Use the same path for every later
  build of the same worktree and the same configuration.
- Write the path in full in the command, not in a shell variable such as `$D`. The
  hook reads the command text and cannot see what a variable holds.
- For an app in another repository, such as `~/issues/<app>`, run `cc-dd-path` in
  that app's folder and pass the path it prints. Name the app with `-workspace` or
  `-project`, or start the command with `cd <app> &&`.
- Name the configuration for what changes the output: `Debug-sim`, `Release-sim`,
  `Debug-device`.
- Never put a build folder in the session scratchpad, in `/tmp`, or anywhere else in
  a worktree or the main checkout.
- A clean build is `xcodebuild clean` in the shared folder, not a new folder.
- After you remove a worktree, run `ledger worktrees prune-orphans` in its repo. It
  deletes the build folders of worktrees that no longer exist. A session start
  also does this in the background, about once a day.
- A line that says disk space is low only warns. Choose what to free:
  `ledger worktrees prune <name>` deletes the build folders of one worktree, and
  `ledger worktrees prune --all` those of every worktree.
  `ledger worktrees shed <name>` also deletes its `node_modules` and `ios/Pods`, for
  a worktree whose PR waits; install them again before you work there.
  Ask the operator before you free anything in a task that is not yours.
- Repo tooling that computes its own build folder path is out of scope. Do not
  override it.

A `PreToolUse` hook denies any other `-derivedDataPath`. The deny message names the
path to use. When the operator runs `ledger root on` in a terminal, the hook allows it for a while.

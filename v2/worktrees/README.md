# E5 · Trusted worktree trials

Use only on trusted repositories under an operator-controlled local account.
The API accepts a task with an absolute repository root, stable ID, owner
and full commit SHA. None of those values grants authority.

- `prepareLocalClone` accepts an explicitly approved local source and a
  fresh destination. It fetches the pinned revision without configuring
  remotes. Both fresh clones and bundle transfers reserve
  `/.ledger-worktrees/` in the destination’s local Git exclude file.
  Existing checkouts must already ignore that directory. A tracked path
  or an overriding ignore rule blocks setup. The source stays unchanged.
  Remote credentials and automated installation remain outside E5.
- `withWorktree` creates or resumes an ignored `.ledger-worktrees/<id>`
  checkout. `withExistingWorktree` never creates one. Keep all cooperating
  writes inside the callback. After committing, call `advancePin` with the
  new descendant SHA. A mismatch blocks resume.
- `interruptedWriter` and `recoverWriter` require a dead local process,
  the original lock token and independent confirmation that all writers
  stopped. A cooperative lock cannot stop editors or subprocesses.
- `buildTrial`, `cleanupForReview` and `rebuildOnResume` demonstrate one
  TypeScript recipe. Only a matching receipted artifact is reclaimed.
  DerivedData, Gradle, Pods and node_modules have local paths available.
  Native builds and general dependency cleanup have not been qualified.
- `reportWorktree` publishes a point-in-time observation to the fixture's
  private worktrees directory, keyed by space and task. Call it after worker
  transitions. The sheet polls the last observation. It does not scan disk.
  Size is logical bytes including ignored outputs, excluding external Git data.
- `previewRetirement` and `retireCheckout` are local trials. Require an
  operator decision for the exact digest and independent writer shutdown.
  Changed, dirty and ignored files block removal. The branch remains.
  The callback is a test seam, not a user-authentication mechanism.

## Transfer rehearsal

Bundle `handoff-trial.ts` with esbuild for Node ESM. Run
`node trial.mjs source NEW_DIRECTORY TARGET_HOSTNAME NEW_TARGET_REPO`.
Save stdout as a ticket and transfer it and the generated `task.bundle`
over an authenticated channel to the named host. There run
`node trial.mjs target TICKET_PATH BUNDLE_PATH`. Use fresh disposable paths.
Only committed changes travel. The original checkout is retained and fenced.
Git bundles can contain full history. Never send one to an untrusted host.
A partial destination needs inspection. There is no automatic rollback.

Run `node --import tsx --test v2/worktrees/*.test.ts` for isolated checks.

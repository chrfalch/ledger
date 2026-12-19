# Local worktrees for implementation and Quick Work

Run from the Ledger source tree against trusted local projects. This CLI is
opt-in during the transition. V1 remains installed. Do not run its cleanup
tools on these paths while the v2 worker owns them. Existing v1 checkouts
are never adopted. The main repo must ignore `.claude/worktrees/` (a local
`/.claude/worktrees/` rule in Git's info/exclude suffices).

```sh
repo=/absolute/path/to/main-checkout
sha=$(git -C "$repo" rev-parse HEAD)
worktree() { node --import tsx v2/worktrees/main.ts quick "$repo" fix-one owner-name "$sha" "$@"; }
worktree open
worktree build ios xcode MyApp 'platform=iOS Simulator,name=iPhone 17' Debug
worktree build android gradle :app:assembleDebug
worktree status
```

Use `task` instead of `quick` for tracked implementation. The two modes
use the same ownership and writer checks. Quick prefixes the slug with
`quick-` and requires no task tree. Open creates or resumes
`.claude/worktrees/<slug>` on `ledger/<slug>`. Edit only that checkout.
After a commit run `worktree advance NEW_FULL_SHA` with the old pin, then
set sha to the new value. Keep owner and slug stable.

## Build settings

`build PROJECT TOOL [ARGS...]` resolves PROJECT inside the checkout. Use
`.` for its root. The launcher sets the working directory and temporary
directory for child processes. It reuses an unchanged directory per recipe
and project. Xcode follows v1's `.claude/worktrees/.build/<slug>/<key>`
in the main checkout. Other recipes prefer the checkout's ignored
`.build/<key>`, falling back to the same per-slug area as Xcode.

| Tool and arguments | Settings |
| --- | --- |
| xcode SCHEME [DESTINATION] [CONFIGURATION] | -derivedDataPath |
| swiftpm [debug or release] | --scratch-path |
| gradle [TASK] | ./gradlew, --project-cache-dir, init script for layout.buildDirectory, --no-daemon |
| cmake [TARGET] | -S and -B, then --build |
| tsc | --outDir, --incremental and --tsBuildInfoFile |

Build logs precede the final JSON line. These are launch settings for
trusted projects. They cannot contain arbitrary scripts, IDE builds,
toolchain caches, project overrides or detached processes. Global caches
remain shared. Ignored dependencies and incidental metadata outside the
managed output are preserved. Verify a project's actual outputs before
relying on cleanup. Only cooperating commands honor the writer lock.

## Reclaiming disk

Stop all writers. Status checks receipts and reports logical bytes,
including failed builds. Ask the operator to confirm the exact output and
size before `worktree clean NAME APPROVAL`. These values come from status.
Every rebuild invalidates previous consent. Unexpected changes, missing
receipts or interruptions require inspection. Never force removal.

## E10 · Release and restore an idle checkout

To retain a checkout, use Git's own override
`git -C "$repo" worktree lock --reason "keep for review" CHECKOUT_PATH`.
The worker never clears that lock.

1. Stop writers, including editors and detached builds. Keep them stopped
   throughout review and release. Save evidence outside the checkout.
2. Run `worktree preview`. It checks the exact branch tip on origin, build
   receipts, Git locks, dirty, untracked and ignored files. Uncertain states
   such as hidden index changes and submodules block release.
3. Show the operator the path, branch, owner, machine, SHA and removal
   action. Only on explicit approval of this preview and independent
   confirmation of writer shutdown run `worktree retire DIGEST --writers-stopped`.
   The command repeats the checks under the cooperative lock. The digest
   identifies the plan. The trusted caller supplies the actual consent.
4. Run `worktree open` with the original owner, slug and full SHA to
   reconstruct from the retained local branch, even if origin has advanced.
   A moved local branch requires inspection. Keep the main repository
   and its state directory intact. The per-task record under
   `.claude/worktrees/.state` preserves the latest approval digest, SHA and
   timestamp through restoration. A new release requires a fresh preview.

No unattended pruning, system-wide hooks or background jobs are installed.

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

### Expo and React Native component trial

On M5-1, disposable local clones with no remote and separate task checkouts
passed these recipes (project, tool and arguments after `build`):

- Expo `5dd9abec88d4`, Quick Work, Xcode 27.2, iOS Simulator arm64.
  Both `packages/expo-json-utils xcode expo-json-utils 'platform=iOS Simulator,name=iPhone 17' Debug`
  and `packages/expo-structured-headers xcode expo-structured-headers 'platform=iOS Simulator,name=iPhone 17' Debug`
  produced object files and rebuilt using the existing output paths.
- React Native `94aee19ac970`, tracked task, JDK 17, Gradle 9.4.1.
  `packages/gradle-plugin gradle :react-native-gradle-plugin:jar` produced
  the plugin and shared JARs. A second run after reclamation with
  `GRADLE_OPTS=-Dorg.gradle.caching=false` executed all six actionable tasks.
  The trial used a private copy of the wrapper distribution and Gradle caches.

ScreenInspector failed package resolution because its Swift tools 5.5
manifest uses the 5.7 iOS v16 API. This exposed Xcode writing diagnostics
outside TMPDIR. Each invocation now gets a fresh -resultBundlePath under
the managed output. Result bundles accumulate until approved cleanup.
The failing case and both successful builds produced managed bundles.
The final cleanup removed 47,276,741 logical bytes across five outputs.
Both checkouts passed retirement preview. This covers native components,
not full apps, signing, Android SDK builds or cross-machine deployment.

### Android app build constraints

Gradle uses `android/build` inside the managed output so Expo's Kotlin
inline-module generator sees an Android directory. Included builds get
separate directories derived from their canonical project roots. React
Native settings write the autolinking manifest to the Android project's
own `build/generated/autolinking` before project evaluation. When present,
the root project keeps its default build directory so the plugin can read
that manifest. This directory stays inside the checkout, outside the
managed output receipt. Inspect any remaining files before retirement.

The launcher passes `-Pandroid.builder.sdkDownload=false`. Preinstall
the required SDK components. For trials use a disposable GRADLE_USER_HOME.
An SDK, Gradle cache or dependency install can be shared outside a checkout.
Changing the generated init script invalidates reuse of older Gradle
outputs. Review and clean those receipts before rebuilding.

Set LEDGER_TEST_GRADLE to a local Gradle executable to include the
composite build and autolinking regression test. React Native HelloWorld
at `94aee19ac970` expects the CI-prepared local Maven distribution and
Hermes setup. A source checkout alone requests react-android 1000.0.0
which was unavailable in the trial.

Composite builds detected through includeBuild or Expo autolinking keep
their own checkout-local .gradle caches. After Gradle exits, the launcher
copies hard-linked native libraries in Android CXX object directories to
private files before recording the receipt. Other hard links and symlinks
still prevent reclamation.

Disposable Android trials produced debug APKs for Expo minimal-tester
(5dd9abec88d4, workspace plugins transpiled without type checking) and
React Native HelloWorld (temporary settings using the published 0.89.0-rc.3
Android dependency and matching plugin). Both package identities were
checked with aapt. HelloWorld passed CLI cleanup. Expo passed receipt
verification and reclamation after running the native library step separately
on the completed output. These trials cover packaging and output cleanup
only. Stock React Native CI inputs and a full iOS app build remain unverified.

## E11 · Inspect stock HelloWorld build inputs

Run this read-only inventory from Ledger before spending time on a build.
Supply the React Native checkout and optionally its CI staging directory
(default `/tmp`). The expected file layout comes from `94aee19ac970`.

```sh
DEVELOPER_DIR="$(xcode-select -p)" node --import tsx v2/worktrees/preflight.ts ~/work/react/react-native
```

Check the missing list for the chosen target. The Android check uses
ANDROID_HOME or ANDROID_SDK_ROOT. Set CMAKE_DIR to the CMake installation
prefix if 3.22.1 is outside the SDK. This inventory checks file presence only.
Once HelloWorld has its own React Native package, the Maven check uses that
package’s stamped ReactAndroid version. For pin `94aee19ac970`, the npm
package has version `1000.0.0` and Maven uses `1000.0.0-94aee19ac`.
Use artifacts from the same [push run](https://github.com/facebook/react-native/actions/runs/46116932134)
and verify their digests. The stock CocoaPods action uses `third-party` and
`ReactCore` under the staging root. The SwiftPM conversion workflow has
its own archive layout. SwiftPM and CocoaPods use different
artifact sets. File presence cannot establish provenance or compatibility.
The result always leaves buildVerified false. Run the actual isolated build
and inspect the output receipt separately before asking to clean up.

### Receive a worker patch (D.12)

Use an existing managed review worktree at the agreed base. Supply the expected
SHA-256 through a trusted channel and list the approved repository-relative files.

```sh
node --import tsx v2/worktrees/receive.ts "$repo" "$id" "$owner" "$base" "$digest" src/a.ts src/a.test.ts < worker.patch
```

The receiver checks up to 4 MiB against a temporary Git index. It accepts additions
and edits to ordinary 100644 files with simple ASCII paths. It stages the result
for review and returns the tree ID. A matching staged tree with clean working
files returns `already-staged`. Inspect any unexpected local changes before retrying.
Use trusted repositories and workers. The checksum does not authenticate a sender.
Transport, tests, commits and cleanup remain separate.

### Pull a worker patch over SSH (D.13)

The parent can retrieve and stage a contribution in one command. Use a trusted
SSH alias with an already verified host key. Obtain the expected digest from the
worker's separate handoff and choose the target and approved paths yourself.

```sh
node --import tsx v2/worktrees/pull.ts "$repo" "$id" "$owner" "$base" mini2 \
  /Users/Shared/ledger-d11.fVuAeokA/d11-receipts.patch "$digest" \
  v2/follow/receipt.test.ts v2/follow/recent.ts v2/follow/work.ts
```

The example path is illustrative. The worker must make a patch readable to the
SSH account in a dedicated directory under /Users/Shared with a ledger- prefix.
Use a private directory or a targeted ACL for confidential work. The transport
uses noninteractive SSH with a 30-second deadline and the same 4 MiB cap as the
receiver. A nonzero exit discards even complete output. After a lost reply,
repeat the same command and check the returned tree. Review the staged diff
and run the agreed tests before committing. No remote cleanup runs on receipt.

### Export a staged contribution (D.14)

From the root of an isolated worker checkout, stage the approved files and
check for local edits. Choose a fresh output path outside the checkout.

```sh
node --import tsx v2/worktrees/export.ts "$base" "$out/result.patch" src/a.ts src/a.test.ts
```

The base must be the full current HEAD. The file list must match the staged
changes exactly. The exporter refuses untracked files outside ignore rules,
unstaged tracked changes, unsupported modes, deletions and overwrites.
It creates the patch with private permissions. Grant only the parent account
read access and directory traversal. Return the path, base, digest, staged tree
and test results to the parent via the assignment channel.

The parent runs the D.13 pull with its own approved base and paths, compares
the resulting tree to the worker receipt and checks the diff and tests.
An identical retry returns `already-staged`. Stop on any mismatch. Export
and pull grant no commit, publication or cleanup authority.
